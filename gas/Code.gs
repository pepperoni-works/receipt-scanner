// Google Apps Script - レシートスキャナー（確定申告対応版・画像保存対応）
const SHEET_ID = '1pHP4in7kYs-m2q4tIBqwCZiPKvZhs_OpTR_A5Gy0LQM';
const SHEET_NAME = 'Sheet1';
const SUMMARY_SHEET_NAME = '月別集計';
const DRIVE_FOLDER_NAME = 'レシート画像';
const COLS = 18; // 14列 + 画像URL + 区分（スキャン／電子取引）+ 受付ID + 画像ハッシュ
const EXTRA_HEADERS = ['画像URL', '区分', '受付ID', '画像ハッシュ(SHA-256)']; // O〜R列
const EDOC_FOLDER_NAME = '電子取引'; // ネット・メールで届いた領収書の原本（年度ごとのフォルダ）
const GMAIL_DONE_LABEL = '経費取込済'; // 取り込んだメールに付けるラベル（二重取込み防止）
const INBOX_SHEET_NAME = '_inbox'; // 届いた領収書の受付簿
const INBOX_FOLDER_NAME = '受付'; // 電子取引/受付 に一時保存し、登録時に年フォルダへ移す
const CHROME_SAVE_FOLDER_NAME = 'Saved from Chrome'; // iPhoneのChromeで「Save…→Drive」した領収書の保存先
const TZ = 'Asia/Tokyo';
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

function sha256Hex(bytes) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes)
    .map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

function safeFileName(s, max) {
  return String(s || '').replace(/[\/\\:*?"<>|\s]+/g, '_').slice(0, max || 60) || 'receipt';
}

// 標準のファイル名：取引年月日_金額_取引先_受付ID
function docBaseName(date, amount, store, id) {
  return normDate(date || new Date()).replace(/-/g, '') + '_' + (Number(amount) || 0) + '_' + safeFileName(store) + (id ? '_' + id : '');
}

// 戻り値は { url, hash }。hash は保存した中身そのもののSHA-256（あとから書き換わっていないかの点検に使う）
function saveImageToDrive(base64Data, mediaType, baseName) {
  const bytes = Utilities.base64Decode(base64Data);
  const type = mediaType || 'image/jpeg';
  const ext = (type.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
  const file = getOrCreateFolder().createFile(Utilities.newBlob(bytes, type, baseName + '.' + ext));
  // 共有設定は変えない（非公開のまま。オーナーのGoogleアカウントでのみ閲覧可）
  return { url: file.getUrl(), hash: sha256Hex(bytes) };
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
const AUDIT_HEADERS = ['記録日時', '操作', '日付', '店舗名', '金額', '変更前', '変更後', '受付ID', '送信ID'];

function getAuditSheet() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let s = ss.getSheetByName(AUDIT_SHEET_NAME);
  if (!s) {
    s = ss.insertSheet(AUDIT_SHEET_NAME);
    s.setFrozenRows(1);
  }
  if (s.getRange(1, AUDIT_HEADERS.length).getValue() !== '送信ID') {
    s.getRange(1, 1, 1, AUDIT_HEADERS.length).setValues([AUDIT_HEADERS]).setFontWeight('bold');
    // 手で書き換えようとした時に警告を出す（このスクリプトからの追記は通る）
    try { s.protect().setDescription('変更履歴は手で書き換えない').setWarningOnly(true); } catch (e) { console.warn(e.message); }
  }
  return s;
}

function stampText(v) {
  return v instanceof Date ? Utilities.formatDate(v, TZ, 'yyyy/M/d H:mm:ss') : String(v || '');
}

// 「50%」「10%」はシート側で 0.5・0.1 という数値になるので、読む時に元の表記へ戻す
function percentText(v) {
  if (typeof v !== 'number') return String(v || '');
  return Math.round(v <= 1 ? v * 100 : v) + '%';
}

function rowToObj(r) {
  return {
    date: normDate(r[0]), store: r[1], amount: r[2], category: r[3], taxRate: percentText(r[4]),
    payment: r[5], invoice: r[6], memo: r[7], expenseType: r[8], proration: percentText(r[9]),
    exTax: r[10], tax: r[11], businessAmount: r[12], createdAt: stampText(r[13]), driveUrl: r[14] || '', source: r[15] || '',
    id: r[16] || '', hash: r[17] || ''
  };
}

function logChange(action, before, after, clientId) {
  const ref = after || before || {};
  getAuditSheet().appendRow([
    stampText(new Date()), action, normDate(ref.date), ref.store || '', Number(ref.amount) || 0,
    before ? JSON.stringify(before) : '', after ? JSON.stringify(after) : '', ref.id || '', clientId || ''
  ]);
}

// 同じ送信（オフライン待ちからの再送など）をもう登録していないか。登録済みなら受付IDを返す
function findSentId(clientId) {
  const hit = CacheService.getScriptCache().get('cid_' + clientId);
  if (hit) return hit;
  const s = getAuditSheet(), lr = s.getLastRow();
  if (lr <= 1) return '';
  const from = Math.max(2, lr - 999);
  const rows = s.getRange(from, 8, lr - from + 1, 2).getValues();
  for (let i = rows.length - 1; i >= 0; i--) if (String(rows[i][1]) === String(clientId)) return String(rows[i][0] || 'OK');
  return '';
}

// --- 受付ID（R-登録日-連番）。シート・ファイル名・変更履歴で同じ1件を指す番号。欠番は使い回さない ---
function nextReceiptId(ymd8) {
  const props = PropertiesService.getScriptProperties();
  const key = 'seq_' + ymd8;
  const n = (Number(props.getProperty(key)) || 0) + 1;
  props.setProperty(key, String(n));
  return 'R-' + ymd8 + '-' + ('000' + n).slice(-4);
}

// 受付IDが無い古い行に番号を付ける（値を足すだけ。ほかの列は触らない）
function backfillReceiptIds(sheet) {
  const lr = sheet.getLastRow();
  if (lr <= 1) return 0;
  const rows = sheet.getRange(2, 1, lr - 1, COLS).getValues();
  if (rows.every(r => r[16])) return 0;
  const props = PropertiesService.getScriptProperties();
  const all = props.getProperties(), seq = {};
  let n = 0;
  const ids = rows.map(r => {
    if (r[16]) return [r[16]];
    const d = normDate(r[13] || r[0]).replace(/-/g, '');
    const day = /^\d{8}$/.test(d) ? d : '00000000';
    seq[day] = (seq[day] || Number(all['seq_' + day]) || 0) + 1;
    n++;
    return ['R-' + day + '-' + ('000' + seq[day]).slice(-4)];
  });
  sheet.getRange(2, 17, ids.length, 1).setValues(ids);
  const upd = {};
  Object.keys(seq).forEach(k => { upd['seq_' + k] = String(seq[k]); });
  props.setProperties(upd);
  return n;
}

function getMainSheet() {
  return SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_NAME);
}

// --- POST ---
function doPost(e) {
  let lock = null;
  try {
    if (!isAuthorized(e)) return jsonOut({ success: false, error: 'unauthorized' });
    const data = JSON.parse(e.postData.contents);
    if (data.action === 'saveSettings') return handleSaveSettings(data);

    // 同時に届いた登録・訂正が混ざらないよう、1件ずつ処理する
    lock = LockService.getScriptLock();
    lock.waitLock(60000);
    if (data.action === 'inbox') return handleInboxAdd(data);
    if (data.action === 'inbox_skip') return handleInboxSkip(data);
    const sheet = getMainSheet();
    ensureHeaders(sheet);
    if (data.action === 'delete') return handleDelete(sheet, data);
    if (data.action === 'update') return handleUpdate(sheet, data);
    if (data.action) return jsonOut({ success: false, error: '知らない操作です: ' + data.action });
    return handleCreate(sheet, data);
  } catch (err) {
    return jsonOut({ success: false, error: err.message });
  } finally {
    if (lock) { SpreadsheetApp.flush(); lock.releaseLock(); }
  }
}

function prorationText(v) {
  return (v === 0 || v === '0' ? 0 : (Number(v) || 100)) + '%';
}

function handleCreate(sheet, data) {
  if (data.clientId) {
    const sent = findSentId(data.clientId);
    if (sent) return jsonOut({ success: true, duplicate: true, id: sent });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(data.date || ''))) return jsonOut({ success: false, error: '日付が正しくありません' });
  if (!(Number(data.amount) > 0)) return jsonOut({ success: false, error: '金額が入っていません' });

  const now = new Date();
  const id = nextReceiptId(Utilities.formatDate(now, TZ, 'yyyyMMdd'));
  const base = docBaseName(data.date, data.amount, data.store, id);
  const isPdf = data.imageMediaType === 'application/pdf';
  let source = data.source || (isPdf ? '電子取引' : (data.imageBase64 ? 'スキャン' : ''));
  let doc = { url: '', hash: '' }, warning = '';

  // 原本の保存に失敗しても記録そのものは残し、アプリに警告を返す
  try {
    if (data.gmailId) {
      source = '電子取引';
      doc = archiveGmailOriginal(data.gmailId, data.date, base);
    } else if (data.inboxId) {
      source = '電子取引';
      doc = fileInboxItem(data.inboxId, data.date, base);
    } else if (data.imageBase64) {
      doc = isPdf ? savePdfToEdocFolder(data.imageBase64, data.date, base) : saveImageToDrive(data.imageBase64, data.imageMediaType, base);
    }
  } catch (docErr) {
    warning = '原本を保存できませんでした: ' + docErr.message;
    doc = { url: '画像保存失敗: ' + docErr.message, hash: '' };
  }

  const amt = Number(data.amount);
  const newRow = [
    data.date, data.store, amt, data.category || '雑費',
    data.taxRate || '', data.payment || '', data.invoice || '',
    data.memo || '', data.expenseType || '事業', prorationText(data.proration),
    Number(data.exTax) || 0, Number(data.tax) || 0,
    (data.businessAmount === 0 ? 0 : (Number(data.businessAmount) || amt)),
    stampText(now), doc.url, source, id, doc.hash
  ];
  sheet.appendRow(newRow);
  logChange('登録', null, rowToObj(newRow), data.clientId);
  if (data.clientId) CacheService.getScriptCache().put('cid_' + data.clientId, id, 21600);
  afterChange(sheet);
  return jsonOut({ success: true, id: id, driveUrl: doc.url, warning: warning });
}

// 日付順に並べ直し、月別集計を作り直す
function afterChange(sheet) {
  const lr = sheet.getLastRow();
  if (lr > 2) sheet.getRange(2, 1, lr - 1, COLS).sort({ column: 1, ascending: true });
  try { updateMonthlySummary(); } catch (err) { console.warn('月別集計の更新に失敗: ' + err.message); }
}

// --- 行検索ヘルパー ---
function normDate(v) {
  if (v instanceof Date) {
    return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  }
  var s = String(v), p = s.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  return p ? p[1] + '-' + ('0' + p[2]).slice(-2) + '-' + ('0' + p[3]).slice(-2) : s;
}

function findRow(sheet, data) {
  const lr = sheet.getLastRow();
  if (lr <= 1) return -1;
  const rows = sheet.getRange(2, 1, lr - 1, COLS).getValues();
  if (data.id) {
    for (let i = 0; i < rows.length; i++) if (String(rows[i][16]) === String(data.id)) return i + 2;
    return -1;
  }
  // 受付IDを送らない古いアプリ用
  const td = normDate(data.date);
  for (let i = 0; i < rows.length; i++) {
    if (normDate(rows[i][0]) === td && String(rows[i][1]) === String(data.store) && Number(rows[i][2]) === Number(data.amount)) return i + 2;
  }
  return -1;
}

const NOT_FOUND = '元の記録が見つかりません。一覧を更新してからやり直してください';

// 行は消すが、消す前の内容（画像URL・ハッシュを含む）は変更履歴に、画像はDriveに残る
function handleDelete(sheet, data) {
  const row = findRow(sheet, data);
  if (row < 0) return jsonOut({ success: false, error: NOT_FOUND });
  const before = rowToObj(sheet.getRange(row, 1, 1, COLS).getValues()[0]);
  logChange('削除', before, null);
  sheet.deleteRow(row);
  afterChange(sheet);
  return jsonOut({ success: true, id: before.id });
}

function handleUpdate(sheet, data) {
  const row = findRow(sheet, data);
  if (row < 0) return jsonOut({ success: false, error: NOT_FOUND });
  const u = data.updated, amt = Number(u.amount) || 0;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(u.date || ''))) return jsonOut({ success: false, error: '日付が正しくありません' });
  const b = sheet.getRange(row, 1, 1, COLS).getValues()[0];
  const afterRow = [
    u.date, u.store, amt, u.category || '雑費', u.taxRate || '', u.payment || '',
    u.invoice || '', u.memo || '', u.expenseType || '事業', prorationText(u.proration),
    Number(u.exTax) || 0, Number(u.tax) || 0, (u.businessAmount === 0 ? 0 : (Number(u.businessAmount) || amt)),
    b[13], b[14] || '', b[15] || '', b[16] || '', b[17] || '' // 登録日時・原本・受付IDは変えない
  ];
  logChange('訂正', rowToObj(b), rowToObj(afterRow));
  sheet.getRange(row, 1, 1, COLS).setValues([afterRow]);
  afterChange(sheet);
  return jsonOut({ success: true, id: b[16] || '' });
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
    if (action === 'verify') return handleVerify(e);
    return handleGetRecords();
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ success: false, error: err.message })).setMimeType(ContentService.MimeType.JSON);
  }
}

function handleGetRecords() {
  const sheet = getMainSheet();
  const lock = LockService.getScriptLock();
  if (lock.tryLock(5000)) {
    try { ensureHeaders(sheet); backfillReceiptIds(sheet); SpreadsheetApp.flush(); }
    catch (err) { console.warn('受付IDの補完に失敗: ' + err.message); }
    finally { lock.releaseLock(); }
  }
  const lr = sheet.getLastRow();
  if (lr <= 1) return jsonOut({ success: true, records: [] });
  // 日付は必ず YYYY-MM-DD の文字列で返す（Date型のままだとUTCになり1日前にずれる）
  const records = sheet.getRange(2, 1, lr - 1, COLS).getValues().map(rowToObj).reverse();
  return jsonOut({ success: true, records: records });
}

// 保存した原本が書き換わっていないかの点検（保存時のSHA-256と今の中身を比べる）
function handleVerify(e) {
  const started = Date.now();
  const sheet = getMainSheet(), lr = sheet.getLastRow();
  const targets = lr <= 1 ? [] : sheet.getRange(2, 1, lr - 1, COLS).getValues().map(rowToObj).filter(r => r.hash && r.driveUrl).reverse();
  const offset = Math.max(0, parseInt(e.parameter.offset) || 0);
  const problems = [];
  let i = offset;
  for (; i < targets.length && Date.now() - started < 60000; i++) {
    const r = targets[i], urls = String(r.driveUrl).split(' '), hashes = String(r.hash).split(' ');
    urls.forEach((u, k) => {
      if (!hashes[k]) return;
      const m = u.match(/\/d\/([\w-]+)/) || u.match(/[?&]id=([\w-]+)/);
      let reason = '';
      try {
        const f = DriveApp.getFileById(m[1]);
        if (f.isTrashed()) reason = 'ゴミ箱に入っています';
        else if (sha256Hex(f.getBlob().getBytes()) !== hashes[k]) reason = '保存時と中身が違います';
      } catch (err) { reason = '開けません（削除された可能性）'; }
      if (reason) problems.push({ id: r.id, date: r.date, store: r.store, amount: r.amount, reason: reason });
    });
  }
  return jsonOut({ success: true, total: targets.length, next: i < targets.length ? i : null, problems: problems });
}

function handleGetAudit() {
  const s = getAuditSheet();
  const lr = s.getLastRow();
  if (lr <= 1) return jsonOut({ success: true, logs: [] });
  const from = Math.max(2, lr - 499); // 直近500件
  const rows = s.getRange(from, 1, lr - from + 1, 8).getValues();
  const logs = rows.map(r => ({ at: stampText(r[0]), action: r[1], date: normDate(r[2]), store: r[3], amount: r[4], before: r[5], after: r[6], id: r[7] || '' })).reverse();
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
  const out = [['月', '経費合計', '消費税合計', ...cs]];
  ms.forEach(m => {
    const g = monthly[m], [y, mo] = m.split('-');
    out.push([y + '年' + parseInt(mo) + '月', g.total, g.tax, ...cs.map(c => g.cats[c] || 0)]);
  });
  const sum = f => ms.reduce((t, m) => t + f(monthly[m]), 0);
  out.push(['合計', sum(g => g.total), sum(g => g.tax), ...cs.map(c => sum(g => g.cats[c] || 0))]);
  const w = cs.length + 3;
  sm.getRange(1, 1, out.length, 1).setNumberFormat('@'); // 「2026年1月」が日付に変換されないように
  sm.getRange(1, 1, out.length, w).setValues(out);
  sm.getRange(1, 1, 1, w).setFontWeight('bold');
  sm.getRange(out.length, 1, 1, w).setFontWeight('bold');
  sm.getRange(2, 2, out.length - 1, w - 1).setNumberFormat('#,##0');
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
// 見出しが無ければ作り、後から増えた列（O〜R）の見出しを足す
function ensureHeaders(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.appendRow([
      '日付', '店舗名', '金額（税込）', '勘定科目', '税区分', '支払方法',
      'インボイス番号', 'メモ', '経費区分', '按分率', '税抜金額', '消費税額',
      '経費算入額', '登録日時', ...EXTRA_HEADERS
    ]);
    sheet.getRange(1, 1, 1, COLS).setFontWeight('bold');
    return;
  }
  const h = sheet.getRange(1, 15, 1, EXTRA_HEADERS.length);
  const cur = h.getValues()[0];
  if (cur.some((v, i) => v !== EXTRA_HEADERS[i])) h.setValues([EXTRA_HEADERS]).setFontWeight('bold');
}

function getOrCreateYearFolder(parentName, year) {
  const it = DriveApp.getFoldersByName(parentName);
  const parent = it.hasNext() ? it.next() : DriveApp.createFolder(parentName);
  const sub = parent.getFoldersByName(String(year));
  return sub.hasNext() ? sub.next() : parent.createFolder(String(year));
}

// ネットで受け取った領収書PDF（アプリから送られたもの）を「電子取引/年」に保存
function savePdfToEdocFolder(base64Data, date, base) {
  const bytes = Utilities.base64Decode(base64Data);
  const folder = getOrCreateYearFolder(EDOC_FOLDER_NAME, normDate(date).slice(0, 4));
  const file = folder.createFile(Utilities.newBlob(bytes, 'application/pdf', base + '.pdf'));
  return { url: file.getUrl(), hash: sha256Hex(bytes) };
}

// 添付のPDF・画像はそのまま、メール本文はPDFにして「電子取引/年」に保存。
// 保存したメールには取込済ラベルを付ける。
function archiveGmailOriginal(gmailId, date, base) {
  const msg = GmailApp.getMessageById(gmailId);
  const folder = getOrCreateYearFolder(EDOC_FOLDER_NAME, normDate(date).slice(0, 4));
  const urls = [], hashes = [];
  const keep = (file) => { urls.push(file.getUrl()); hashes.push(sha256Hex(file.getBlob().getBytes())); };

  const esc = (t) => String(t || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const html = '<html><head><meta charset="utf-8"></head><body style="font-family:sans-serif">'
    + '<p style="font-size:12px;color:#555">件名: ' + esc(msg.getSubject()) + '<br>差出人: ' + esc(msg.getFrom())
    + '<br>宛先: ' + esc(msg.getTo()) + '<br>受信日時: ' + esc(msg.getDate().toLocaleString('ja-JP')) + '</p><hr>'
    + msg.getBody() + '</body></html>';
  const pdf = Utilities.newBlob(html, 'text/html', base + '.html').getAs('application/pdf').setName(base + '_メール.pdf');
  keep(folder.createFile(pdf));

  const atts = msg.getAttachments({ includeInlineImages: false })
    .filter(a => /pdf|image\//i.test(a.getContentType()));
  atts.forEach((a, i) => {
    const ext = (a.getName().match(/\.[A-Za-z0-9]+$/) || ['.pdf'])[0];
    keep(folder.createFile(a.copyBlob()).setName(base + '_添付' + (atts.length > 1 ? (i + 1) : '') + ext));
  });

  const label = GmailApp.getUserLabelByName(GMAIL_DONE_LABEL) || GmailApp.createLabel(GMAIL_DONE_LABEL);
  msg.getThread().addLabel(label);
  return { url: urls.join(' '), hash: hashes.join(' ') };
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
  const lock = LockService.getScriptLock();
  if (lock.tryLock(3000)) { // 同時に開いた時に同じファイルを2回受け付けないように
    try { pullChromeSaves(); SpreadsheetApp.flush(); } catch (err) { console.warn('Chrome保存フォルダの取り込みに失敗: ' + err.message); }
    finally { lock.releaseLock(); }
  }
  const s = getInboxSheet();
  const lr = s.getLastRow();
  if (lr <= 1) return jsonOut({ success: true, items: [] });
  const rows = s.getRange(2, 1, lr - 1, 7).getValues();
  const items = rows.filter(r => r[5] === '未処理')
    .map(r => ({ id: String(r[0]), name: r[2], mediaType: r[3], receivedAt: stampText(r[4]) }));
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
function fileInboxItem(id, date, base) {
  const hit = findInboxRow(id);
  if (!hit) throw new Error('受付にファイルがありません');
  const file = DriveApp.getFileById(hit.values[1]);
  const ext = (String(hit.values[2]).match(/\.[A-Za-z0-9]+$/) || ['.pdf'])[0];
  file.setName(base + ext);
  file.moveTo(getOrCreateYearFolder(EDOC_FOLDER_NAME, normDate(date).slice(0, 4)));
  hit.sheet.getRange(hit.row, 6).setValue('登録済');
  return { url: file.getUrl(), hash: sha256Hex(file.getBlob().getBytes()) };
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
