// Google Apps Script - レシートスキャナー（確定申告対応版・画像保存対応）
const SHEET_ID = '1pHP4in7kYs-m2q4tIBqwCZiPKvZhs_OpTR_A5Gy0LQM';
const SHEET_NAME = 'Sheet1';
const SUMMARY_SHEET_NAME = '月別集計';
const DRIVE_FOLDER_NAME = 'レシート画像';
const COLS = 16; // 14列 + 画像URL（原本URL）+ 区分（スキャン／電子取引）
const EDOC_FOLDER_NAME = '電子取引'; // メールで届いた領収書の原本（年度ごとのフォルダ）
const GMAIL_DONE_LABEL = '経費取込済';
const INBOX_SHEET_NAME = '_inbox'; // iPhoneの共有（ショートカット）で届いた領収書の受付簿
const INBOX_FOLDER_NAME = '受付';
const CHROME_SAVE_FOLDER_NAME = 'Saved from Chrome'; // iPhoneのChromeで「Save…→Drive」した領収書の保存先 // 電子取引/受付 に一時保存し、登録時に年フォルダへ移す // 取り込んだメールに付けるラベル（二重取込み防止）
const SETTINGS_SHEET_NAME = '_settings';
const AUDIT_SHEET_NAME = '変更履歴'; // 電子帳簿保存法：登録・訂正・削除の履歴

// アクセストークン（アプリの設定画面の「アクセストークン」と同じ値にする）
// 空欄のままだとトークン無しで誰でも呼べる（旧動作）。必ず長いランダム文字列を入れること
const ACCESS_TOKEN = '';

function isAuthorized(e) {
  if (!ACCESS_TOKEN) return true;
  const t = (e && e.parameter && e.parameter.token) || '';
  return t === ACCESS_TOKEN;
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// --- Drive画像保存 ---
function getOrCreateFolder() {
  const folders = DriveApp.getFoldersByName(DRIVE_FOLDER_NAME);
  if (folders.hasNext()) return folders.next();
  return DriveApp.createFolder(DRIVE_FOLDER_NAME);
}

function saveImageToDrive(base64Data, mediaType, fileName) {
  const folder = getOrCreateFolder();
  const decoded = Utilities.base64Decode(base64Data);
  const ext = (mediaType || 'image/jpeg').split('/')[1] || 'jpg';
  const safeName = (fileName || 'receipt').replace(/[\/\\:*?"<>|]/g, '_') + '.' + ext;
  const blob = Utilities.newBlob(decoded, mediaType || 'image/jpeg', safeName);
  const file = folder.createFile(blob);
  // 共有設定は変えない（非公開のまま。オーナーのGoogleアカウントでのみ閲覧可）
  return file.getUrl();
}

// 既存のレシート画像を非公開に戻す（GASエディタから一度だけ手動実行する）
function makeExistingImagesPrivate() {
  const files = getOrCreateFolder().getFiles();
  let n = 0;
  while (files.hasNext()) {
    const f = files.next();
    if (f.getSharingAccess() !== DriveApp.Access.PRIVATE) {
      f.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE);
      n++;
    }
  }
  Logger.log(n + '件を非公開にしました');
}

// --- 変更履歴（電子帳簿保存法の訂正・削除履歴） ---
function getAuditSheet() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let s = ss.getSheetByName(AUDIT_SHEET_NAME);
  if (!s) {
    s = ss.insertSheet(AUDIT_SHEET_NAME);
    s.appendRow(['記録日時', '操作', '日付', '店舗名', '金額', '変更前', '変更後']);
    s.getRange(1, 1, 1, 7).setFontWeight('bold');
    s.setFrozenRows(1);
  }
  return s;
}

function rowToObj(r) {
  return {
    date: normDate(r[0]), store: r[1], amount: r[2], category: r[3], taxRate: r[4],
    payment: r[5], invoice: r[6], memo: r[7], expenseType: r[8], proration: r[9],
    exTax: r[10], tax: r[11], businessAmount: r[12], createdAt: String(r[13] || ''), driveUrl: r[14] || '', source: r[15] || ''
  };
}

function logChange(action, before, after) {
  try {
    const ref = after || before || {};
    getAuditSheet().appendRow([
      new Date().toLocaleString('ja-JP'), action, normDate(ref.date), ref.store || '', Number(ref.amount) || 0,
      before ? JSON.stringify(before) : '', after ? JSON.stringify(after) : ''
    ]);
  } catch (err) {
    console.warn('変更履歴の記録に失敗: ' + err.message);
  }
}

// --- POST ---
function doPost(e) {
  try {
    if (!isAuthorized(e)) return jsonOut({ success: false, error: 'unauthorized' });
    const data = JSON.parse(e.postData.contents);
    const sheet = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_NAME);

    if (data.action === 'delete') return handleDelete(sheet, data);
    if (data.action === 'update') return handleUpdate(sheet, data);
    if (data.action === 'saveSettings') return handleSaveSettings(data);
    if (data.action === 'inbox') return handleInboxAdd(data);
    if (data.action === 'inbox_skip') return handleInboxSkip(data);

    // 再送による二重登録を防ぐ（オフライン保存待ちからの再送など）
    if (data.clientId) {
      const cache = CacheService.getScriptCache();
      const key = 'cid_' + data.clientId;
      if (cache.get(key)) return jsonOut({ success: true, duplicate: true });
    }

    // ヘッダー行がなければ追加
    if (sheet.getLastRow() === 0) {
      sheet.appendRow([
        '日付', '店舗名', '金額（税込）', '勘定科目', '税区分', '支払方法',
        'インボイス番号', 'メモ', '経費区分', '按分率', '税抜金額', '消費税額',
        '経費算入額', '登録日時', '画像URL', '区分'
      ]);
      sheet.getRange(1, 1, 1, COLS).setFontWeight('bold');
    }

    // 画像がある場合はDriveに保存
    let driveUrl = '';
    if (data.imageBase64) {
      const fileName = data.date + '_' + (data.store || 'receipt') + '_' + (data.amount || 0);
      try {
        driveUrl = (data.imageMediaType === 'application/pdf')
          ? savePdfToEdocFolder(data.imageBase64, data.date, data.store, data.amount)
          : saveImageToDrive(data.imageBase64, data.imageMediaType || 'image/jpeg', fileName);
      } catch (imgErr) {
        // Driveの権限が無い等で画像保存に失敗しても、記録そのものは残す
        console.warn('画像の保存に失敗: ' + imgErr.message);
        driveUrl = '画像保存失敗: ' + imgErr.message;
      }
    }

    // メールで届いた領収書は原本（添付PDF・メール本文のPDF）を電子取引フォルダに保存
    let source = data.source || (data.imageMediaType === 'application/pdf' ? '電子取引' : (data.imageBase64 ? 'スキャン' : ''));
    if (data.inboxId) {
      source = '電子取引';
      try {
        driveUrl = fileInboxItem(data.inboxId, data.date, data.store, data.amount);
      } catch (inErr) {
        console.warn('受付ファイルの整理に失敗: ' + inErr.message);
      }
    }
    if (data.gmailId) {
      source = '電子取引';
      try {
        driveUrl = archiveGmailOriginal(data.gmailId, data.date, data.store, data.amount);
      } catch (mailErr) {
        console.warn('メール原本の保存に失敗: ' + mailErr.message);
        driveUrl = 'メール原本の保存失敗: ' + mailErr.message;
      }
    }
    ensureHeaderExtras(sheet);

    const amt = Number(data.amount) || 0;
    const newRow = [
      data.date, data.store, amt, data.category || '雑費',
      data.taxRate || '', data.payment || '', data.invoice || '',
      data.memo || '', data.expenseType || '事業',
      (data.proration === 0 || data.proration === '0' ? 0 : (Number(data.proration) || 100)) + '%',
      Number(data.exTax) || 0, Number(data.tax) || 0,
      (data.businessAmount === 0 ? 0 : (Number(data.businessAmount) || amt)),
      new Date().toLocaleString('ja-JP'),
      driveUrl, source
    ];
    sheet.appendRow(newRow);
    logChange('登録', null, rowToObj(newRow));
    if (data.clientId) CacheService.getScriptCache().put('cid_' + data.clientId, '1', 21600);
    try { updateMonthlySummary(); } catch (sumErr) { console.warn('月別集計の更新に失敗: ' + sumErr.message); }

    const lr = sheet.getLastRow();
    if (lr > 2) sheet.getRange(2, 1, lr - 1, COLS).sort({ column: 1, ascending: true });
    updateMonthlySummary();

    return ContentService.createTextOutput(JSON.stringify({ success: true, driveUrl: driveUrl })).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ success: false, error: err.message })).setMimeType(ContentService.MimeType.JSON);
  }
}

// --- 行検索ヘルパー ---
function normDate(v) {
  if (v instanceof Date) {
    var y = v.getFullYear(), m = ('0' + (v.getMonth() + 1)).slice(-2), d = ('0' + v.getDate()).slice(-2);
    return y + '-' + m + '-' + d;
  }
  var s = String(v), p = s.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  return p ? p[1] + '-' + ('0' + p[2]).slice(-2) + '-' + ('0' + p[3]).slice(-2) : s;
}

function findRow(sheet, data) {
  const lr = sheet.getLastRow();
  if (lr <= 1) return -1;
  const rows = sheet.getRange(2, 1, lr - 1, COLS).getValues();
  const td = normDate(data.date);
  for (let i = 0; i < rows.length; i++) {
    if (normDate(rows[i][0]) === td && String(rows[i][1]) === String(data.store) && Number(rows[i][2]) === Number(data.amount)) return i + 2;
  }
  return -1;
}

function handleDelete(sheet, data) {
  const row = findRow(sheet, data);
  if (row < 0) return ContentService.createTextOutput(JSON.stringify({ success: false, error: '行が見つかりません' })).setMimeType(ContentService.MimeType.JSON);
  const before = rowToObj(sheet.getRange(row, 1, 1, COLS).getValues()[0]);
  sheet.deleteRow(row);
  logChange('削除', before, null);
  updateMonthlySummary();
  return ContentService.createTextOutput(JSON.stringify({ success: true })).setMimeType(ContentService.MimeType.JSON);
}

function handleUpdate(sheet, data) {
  const row = findRow(sheet, data);
  if (row < 0) return ContentService.createTextOutput(JSON.stringify({ success: false, error: '行が見つかりません' })).setMimeType(ContentService.MimeType.JSON);
  const u = data.updated, amt = Number(u.amount) || 0;
  // 既存の画像URLを保持
  const beforeRow = sheet.getRange(row, 1, 1, COLS).getValues()[0];
  const existingUrl = beforeRow[14] || '';
  const existingSource = beforeRow[15] || '';
  const afterRow = [
    u.date, u.store, amt, u.category || '雑費', u.taxRate || '', u.payment || '',
    u.invoice || '', u.memo || '', u.expenseType || '事業',
    (u.proration === 0 || u.proration === '0' ? 0 : (Number(u.proration) || 100)) + '%',
    Number(u.exTax) || 0, Number(u.tax) || 0, (u.businessAmount === 0 ? 0 : (Number(u.businessAmount) || amt)),
    data.createdAt, existingUrl, existingSource
  ];
  sheet.getRange(row, 1, 1, COLS).setValues([afterRow]);
  logChange('訂正', rowToObj(beforeRow), rowToObj(afterRow));
  try { updateMonthlySummary(); } catch (sumErr) { console.warn('月別集計の更新に失敗: ' + sumErr.message); }
  const lr = sheet.getLastRow();
  if (lr > 2) sheet.getRange(2, 1, lr - 1, COLS).sort({ column: 1, ascending: true });
  updateMonthlySummary();
  return ContentService.createTextOutput(JSON.stringify({ success: true })).setMimeType(ContentService.MimeType.JSON);
}

// --- GET ---
function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || 'records';
  try {
    if (!isAuthorized(e)) return jsonOut({ success: false, error: 'unauthorized' });
    if (action === 'audit') return handleGetAudit();
    if (action === 'gmail') return handleGmailSearch(e);
    if (action === 'gmail_read') return handleGmailRead(e);
    if (action === 'fetch_url') return handleFetchUrl(e);
    if (action === 'loadSettings') return handleLoadSettings();
    if (action === 'inbox_list') return handleInboxList();
    if (action === 'inbox_file') return handleInboxFile(e);
    return handleGetRecords();
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ success: false, error: err.message })).setMimeType(ContentService.MimeType.JSON);
  }
}

function handleGetRecords() {
  const sheet = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_NAME);
  const lr = sheet.getLastRow();
  if (lr <= 1) return ContentService.createTextOutput(JSON.stringify({ success: true, records: [] })).setMimeType(ContentService.MimeType.JSON);
  const cols = Math.max(sheet.getLastColumn(), COLS);
  const data = sheet.getRange(2, 1, lr - 1, cols).getValues();
  const records = data.map(r => ({
    date: r[0], store: r[1], amount: r[2], category: r[3],
    taxRate: r[4], payment: r[5], invoice: r[6], memo: r[7],
    expenseType: r[8], proration: r[9], exTax: r[10], tax: r[11],
    businessAmount: r[12], createdAt: r[13], driveUrl: r[14] || '', source: r[15] || ''
  })).reverse();
  return ContentService.createTextOutput(JSON.stringify({ success: true, records: records })).setMimeType(ContentService.MimeType.JSON);
}

function handleGetAudit() {
  const s = getAuditSheet();
  const lr = s.getLastRow();
  if (lr <= 1) return jsonOut({ success: true, logs: [] });
  const from = Math.max(2, lr - 499); // 直近500件
  const rows = s.getRange(from, 1, lr - from + 1, 7).getValues();
  const logs = rows.map(r => ({ at: String(r[0]), action: r[1], date: normDate(r[2]), store: r[3], amount: r[4], before: r[5], after: r[6] })).reverse();
  return jsonOut({ success: true, logs: logs });
}

// --- 月別集計 ---
function updateMonthlySummary() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let sm = ss.getSheetByName(SUMMARY_SHEET_NAME);
  if (!sm) sm = ss.insertSheet(SUMMARY_SHEET_NAME);
  sm.clear();
  const ds = ss.getSheetByName(SHEET_NAME);
  const lr = ds.getLastRow();
  if (lr <= 1) return;
  const data = ds.getRange(2, 1, lr - 1, COLS).getValues();
  const monthly = {}, cats = new Set();
  data.forEach(r => {
    const d = normDate(r[0]), m = d.match(/(\d{4})[\/\-](\d{1,2})/);   // 日付セルはDate型で返るので文字列にそろえる
    if (!m) return;
    const k = m[1] + '-' + m[2].padStart(2, '0'), c = r[3] || '雑費', ba = Number(r[12]) || 0;
    cats.add(c);
    if (!monthly[k]) monthly[k] = { total: 0, tax: 0, cats: {} };
    monthly[k].total += ba;
    monthly[k].tax += Number(r[11]) || 0;
    monthly[k].cats[c] = (monthly[k].cats[c] || 0) + ba;
  });
  const ms = Object.keys(monthly).sort(), cs = [...cats].sort();
  sm.appendRow(['月', '経費合計', '消費税合計', ...cs]);
  sm.getRange(1, 1, 1, cs.length + 3).setFontWeight('bold');
  ms.forEach(m => {
    const g = monthly[m], [y, mo] = m.split('-');
    const row = [y + '年' + parseInt(mo) + '月', g.total, g.tax];
    cs.forEach(c => row.push(g.cats[c] || 0));
    sm.appendRow(row);
  });
  const tr = ['合計', ms.reduce((s, m) => s + monthly[m].total, 0), ms.reduce((s, m) => s + monthly[m].tax, 0)];
  cs.forEach(c => tr.push(ms.reduce((s, m) => s + (monthly[m].cats[c] || 0), 0)));
  sm.appendRow(tr);
  sm.getRange(sm.getLastRow(), 1, 1, cs.length + 3).setFontWeight('bold');
  if (ms.length > 0) sm.getRange(2, 2, sm.getLastRow() - 1, cs.length + 2).setNumberFormat('#,##0');
}

// --- Gmail ---
function handleGmailSearch(e) {
  const uq = (e.parameter.q || '').trim();
  const days = parseInt(e.parameter.days) || 0;
  const after = (e.parameter.after || '').trim(); // YYYY/MM/DD or YYYY-MM-DD
  const before = (e.parameter.before || '').trim();
  const limit = Math.min(parseInt(e.parameter.limit) || 10, 100);
  let query = uq ? uq : '(レシート OR 領収書 OR 注文 OR 購入 OR ご利用 OR ご請求 OR お支払い OR 決済 OR 引き落とし OR お買い上げ OR 確認 OR 完了 OR receipt OR order OR invoice OR purchase OR payment OR billing OR subscription OR confirmation)';
  if (e.parameter.includeDone !== '1') query += ' -label:' + GMAIL_DONE_LABEL;
  if (days > 0) query += ' newer_than:' + days + 'd';
  if (after) query += ' after:' + after.replace(/-/g, '/');
  if (before) query += ' before:' + before.replace(/-/g, '/');
  const threads = GmailApp.search(query, 0, limit);
  const emails = threads.map(t => {
    const m = t.getMessages()[t.getMessageCount() - 1];
    return { id: m.getId(), subject: m.getSubject(), from: m.getFrom(), date: m.getDate().toISOString(), snippet: m.getPlainBody().substring(0, 300) };
  });
  return ContentService.createTextOutput(JSON.stringify({ success: true, emails: emails })).setMimeType(ContentService.MimeType.JSON);
}

function handleGmailRead(e) {
  const msg = GmailApp.getMessageById(e.parameter.id);
  return ContentService.createTextOutput(JSON.stringify({
    success: true, subject: msg.getSubject(), from: msg.getFrom(),
    date: msg.getDate().toISOString(), body: msg.getPlainBody().substring(0, 5000)
  })).setMimeType(ContentService.MimeType.JSON);
}

// --- 電子取引：メール原本の保存 ---
// 見出しに「画像URL」「区分」が無ければ足す
function ensureHeaderExtras(sheet) {
  const h = sheet.getRange(1, 15, 1, 2).getValues()[0];
  if (!h[0]) sheet.getRange(1, 15).setValue('画像URL');
  if (!h[1]) sheet.getRange(1, 16).setValue('区分');
}

function getOrCreateYearFolder(parentName, year) {
  const it = DriveApp.getFoldersByName(parentName);
  const parent = it.hasNext() ? it.next() : DriveApp.createFolder(parentName);
  const sub = parent.getFoldersByName(String(year));
  return sub.hasNext() ? sub.next() : parent.createFolder(String(year));
}

// ネットで受け取った領収書PDF（アプリから送られたもの）を「電子取引/年」に保存
function savePdfToEdocFolder(base64Data, date, store, amount) {
  const ymd = normDate(date || new Date());
  const folder = getOrCreateYearFolder(EDOC_FOLDER_NAME, ymd.slice(0, 4));
  const safe = String(store || 'receipt').replace(/[\/\\:*?"<>|]/g, '_').slice(0, 60);
  const name = ymd.replace(/-/g, '') + '_' + (Number(amount) || 0) + '_' + safe + '.pdf';
  const blob = Utilities.newBlob(Utilities.base64Decode(base64Data), 'application/pdf', name);
  return folder.createFile(blob).getUrl();
}

// 添付のPDF・画像はそのまま、メール本文はPDFにして「電子取引/年」に保存。
// ファイル名は「取引年月日_金額_取引先」。保存したメールには取込済ラベルを付ける。
function archiveGmailOriginal(gmailId, date, store, amount) {
  const msg = GmailApp.getMessageById(gmailId);
  const ymd = normDate(date || msg.getDate());
  const folder = getOrCreateYearFolder(EDOC_FOLDER_NAME, ymd.slice(0, 4));
  const safe = String(store || 'mail').replace(/[\/\\:*?"<>|]/g, '_').slice(0, 60);
  const base = ymd.replace(/-/g, '') + '_' + (Number(amount) || 0) + '_' + safe;
  const urls = [];

  const esc = (t) => String(t || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const html = '<html><head><meta charset="utf-8"></head><body style="font-family:sans-serif">'
    + '<p style="font-size:12px;color:#555">件名: ' + esc(msg.getSubject()) + '<br>差出人: ' + esc(msg.getFrom())
    + '<br>宛先: ' + esc(msg.getTo()) + '<br>受信日時: ' + esc(msg.getDate().toLocaleString('ja-JP')) + '</p><hr>'
    + msg.getBody() + '</body></html>';
  const pdf = Utilities.newBlob(html, 'text/html', base + '.html').getAs('application/pdf').setName(base + '_メール.pdf');
  urls.push(folder.createFile(pdf).getUrl());

  const atts = msg.getAttachments({ includeInlineImages: false })
    .filter(a => /pdf|image\//i.test(a.getContentType()));
  atts.forEach((a, i) => {
    const ext = (a.getName().match(/\.[A-Za-z0-9]+$/) || ['.pdf'])[0];
    const f = folder.createFile(a.copyBlob()).setName(base + '_添付' + (atts.length > 1 ? (i + 1) : '') + ext);
    urls.push(f.getUrl());
  });

  const label = GmailApp.getUserLabelByName(GMAIL_DONE_LABEL) || GmailApp.createLabel(GMAIL_DONE_LABEL);
  msg.getThread().addLabel(label);
  return urls.join(' ');
}

// --- 受付（iPhoneの共有メニュー → ショートカット → ここ） ---
function getInboxSheet() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let s = ss.getSheetByName(INBOX_SHEET_NAME);
  if (!s) {
    s = ss.insertSheet(INBOX_SHEET_NAME);
    s.appendRow(['id', 'fileId', 'name', 'mediaType', 'receivedAt', 'status', 'fileUrl']);
    s.setFrozenRows(1);
  }
  return s;
}

// ショートカットから { action:'inbox', fileBase64, fileName, mediaType } が届く
function handleInboxAdd(data) {
  if (!data.fileBase64) return jsonOut({ success: false, error: 'ファイルがありません' });
  const b64 = String(data.fileBase64).replace(/\s/g, '');
  const bytes = Utilities.base64Decode(b64);
  let type = data.mediaType || '';
  if (!type) {
    const head = bytes.slice(0, 4).map(b => (b + 256) % 256);
    type = (head[0] === 0x25 && head[1] === 0x50) ? 'application/pdf'
      : (head[0] === 0x89 && head[1] === 0x50) ? 'image/png' : 'image/jpeg';
  }
  const ext = type === 'application/pdf' ? '.pdf' : type === 'image/png' ? '.png' : '.jpg';
  let name = String(data.fileName || '').replace(/[\/\\:*?"<>|]/g, '_').slice(0, 80) || 'receipt';
  if (!/\.[A-Za-z0-9]+$/.test(name)) name += ext;
  const now = new Date();
  const id = 'in' + now.getTime();
  const folder = getOrCreateYearFolder(EDOC_FOLDER_NAME, INBOX_FOLDER_NAME);
  const file = folder.createFile(Utilities.newBlob(bytes, type, name));
  getInboxSheet().appendRow([id, file.getId(), name, type, now.toLocaleString('ja-JP'), '未処理', file.getUrl()]);
  return jsonOut({ success: true, id: id, message: '経費の受付に追加しました' });
}

// Chromeの「Save…→Drive」で入ったPDF・画像を受付に移す（アプリを開いた時に実行）
function pullChromeSaves() {
  const it = DriveApp.getFoldersByName(CHROME_SAVE_FOLDER_NAME);
  if (!it.hasNext()) return 0;
  const src = it.next();
  const dest = getOrCreateYearFolder(EDOC_FOLDER_NAME, INBOX_FOLDER_NAME);
  const sheet = getInboxSheet();
  const files = src.getFiles();
  let n = 0;
  while (files.hasNext()) {
    const f = files.next();
    const type = f.getMimeType();
    if (!/pdf|image\//i.test(type)) continue;
    const now = new Date();
    const id = 'in' + now.getTime() + '_' + n;
    const stamp = Utilities.formatDate(now, 'Asia/Tokyo', 'yyyyMMdd_HHmmss');
    const name = stamp + '_' + f.getName();
    f.setName(name);
    f.moveTo(dest);
    sheet.appendRow([id, f.getId(), name, type, now.toLocaleString('ja-JP'), '未処理', f.getUrl()]);
    n++;
  }
  return n;
}

function handleInboxList() {
  try { pullChromeSaves(); } catch (err) { console.warn('Chrome保存フォルダの取り込みに失敗: ' + err.message); }
  const s = getInboxSheet();
  const lr = s.getLastRow();
  if (lr <= 1) return jsonOut({ success: true, items: [] });
  const rows = s.getRange(2, 1, lr - 1, 7).getValues();
  const items = rows.filter(r => r[5] === '未処理')
    .map(r => ({ id: String(r[0]), name: r[2], mediaType: r[3], receivedAt: String(r[4]) }));
  return jsonOut({ success: true, items: items });
}

function findInboxRow(id) {
  const s = getInboxSheet();
  const lr = s.getLastRow();
  if (lr <= 1) return null;
  const ids = s.getRange(2, 1, lr - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(id)) return { sheet: s, row: i + 2, values: s.getRange(i + 2, 1, 1, 7).getValues()[0] };
  return null;
}

function handleInboxFile(e) {
  const hit = findInboxRow(e.parameter.id);
  if (!hit) return jsonOut({ success: false, error: '見つかりません' });
  const blob = DriveApp.getFileById(hit.values[1]).getBlob();
  return jsonOut({ success: true, name: hit.values[2], mediaType: hit.values[3], base64: Utilities.base64Encode(blob.getBytes()) });
}

// 登録時：受付のファイルを「電子取引/年」へ移して標準のファイル名にする
function fileInboxItem(id, date, store, amount) {
  const hit = findInboxRow(id);
  if (!hit) return '';
  const file = DriveApp.getFileById(hit.values[1]);
  const ymd = normDate(date || new Date());
  const safe = String(store || 'receipt').replace(/[\/\\:*?"<>|]/g, '_').slice(0, 60);
  const ext = (String(hit.values[2]).match(/\.[A-Za-z0-9]+$/) || ['.pdf'])[0];
  file.setName(ymd.replace(/-/g, '') + '_' + (Number(amount) || 0) + '_' + safe + ext);
  file.moveTo(getOrCreateYearFolder(EDOC_FOLDER_NAME, ymd.slice(0, 4)));
  hit.sheet.getRange(hit.row, 6).setValue('登録済');
  return file.getUrl();
}

// 経費ではなかった時：ファイルは消さず、受付の一覧から外すだけ
function handleInboxSkip(data) {
  const hit = findInboxRow(data.id);
  if (hit) hit.sheet.getRange(hit.row, 6).setValue('対象外');
  return jsonOut({ success: true });
}

// --- URL取得 ---
function handleFetchUrl(e) {
  const url = e.parameter.url;
  if (!url) throw new Error('URLが必要です');
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
  const html = res.getContentText();
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return ContentService.createTextOutput(JSON.stringify({ success: true, text: text.substring(0, 5000) })).setMimeType(ContentService.MimeType.JSON);
}

// --- 設定バックアップ ---
function getSettingsSheet() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let s = ss.getSheetByName(SETTINGS_SHEET_NAME);
  if (!s) {
    s = ss.insertSheet(SETTINGS_SHEET_NAME);
    s.appendRow(['settings_json', 'updated_at']);
    s.hideSheet();
  }
  return s;
}

function handleSaveSettings(data) {
  const s = getSettingsSheet();
  const json = JSON.stringify(data.settings || {});
  const lastRow = s.getLastRow();
  const now = new Date().toLocaleString('ja-JP');
  if (lastRow <= 1) {
    s.appendRow([json, now]);
  } else {
    s.getRange(2, 1, 1, 2).setValues([[json, now]]);
  }
  return ContentService.createTextOutput(JSON.stringify({ success: true })).setMimeType(ContentService.MimeType.JSON);
}

function handleLoadSettings() {
  const s = getSettingsSheet();
  if (s.getLastRow() <= 1) {
    return ContentService.createTextOutput(JSON.stringify({ success: true, settings: null })).setMimeType(ContentService.MimeType.JSON);
  }
  const json = s.getRange(2, 1).getValue();
  let settings = null;
  try { settings = JSON.parse(json); } catch (e) {}
  return ContentService.createTextOutput(JSON.stringify({ success: true, settings: settings })).setMimeType(ContentService.MimeType.JSON);
}
