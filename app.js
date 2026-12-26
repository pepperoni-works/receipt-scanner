// Claude APIのモデル。廃止されたらここだけ差し替える
const CLAUDE_MODEL = 'claude-sonnet-5-6';

// 勘定科目（画面の選択肢・AIへの指示・集計で共通）
const CATEGORIES = ['消耗品費', '旅費交通費', '通信費', '接待交際費', '会議費', '新聞図書費', '地代家賃', '水道光熱費', '修繕費', 'リース料',
  '外注工賃', '給料賃金', '福利厚生費', '広告宣伝費', '損害保険料', '減価償却費', '雑費', 'その他'];
['filterCategory', 'filterCategoryMonthly', 'editCategory', 'categorySelect'].forEach(id => {
  const el = document.getElementById(id);
  el.insertAdjacentHTML('beforeend', CATEGORIES.map(c => `<option value="${c}">${c}</option>`).join(''));
});

// 応答から文章部分だけを取り出す（新しいモデルは先頭に text 以外のブロックを返すことがある）
function claudeText(data) {
  const blocks = (data && Array.isArray(data.content)) ? data.content : [];
  const text = blocks.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim();
  if (!text) {
    const e = new Error('AIの応答に本文がありませんでした' + (data && data.stop_reason ? `（${data.stop_reason}）` : ''));
    e.noRetry = true;
    throw e;
  }
  return text;
}

// --- 画面の明るさ（自動・ライト・ダーク） ---
const themeSelect = document.getElementById('themeSelect');
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const v = localStorage.getItem('receipt_theme') || 'auto';
  const dark = v === 'dark' || (v === 'auto' && darkQuery.matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  document.querySelector('meta[name="theme-color"]').content = dark ? '#14171A' : '#E8EBEE';
  themeSelect.value = v;
}
themeSelect.addEventListener('change', () => { localStorage.setItem('receipt_theme', themeSelect.value); applyTheme(); });
darkQuery.addEventListener('change', applyTheme);
applyTheme();

// --- DOM Elements ---
const dropZone = document.getElementById('dropZone');
const cameraInput = document.getElementById('cameraInput');
const fileInput = document.getElementById('fileInput');
const uploadSection = document.getElementById('uploadSection');
const previewSection = document.getElementById('previewSection');

// --- 撮る前に選ぶ経費区分（事業・家事按分・個人） ---
window.preExpenseTypeSelected = localStorage.getItem('receipt_pre_expense_type') || '事業';
if (window.preExpenseTypeSelected === '家事按分') window.preExpenseTypeSelected = '按分';
const preExpBtns = document.querySelectorAll('.pre-exp-btn');
const syncPreExp = () => preExpBtns.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.exp === window.preExpenseTypeSelected)));
preExpBtns.forEach(btn => btn.addEventListener('click', () => {
  window.preExpenseTypeSelected = btn.dataset.exp;
  localStorage.setItem('receipt_pre_expense_type', btn.dataset.exp);
  syncPreExp();
}));
syncPreExp();
const previewImage = document.getElementById('previewImage');
const analyzingIndicator = document.getElementById('analyzingIndicator');
const editSection = document.getElementById('editSection');
const receiptForm = document.getElementById('receiptForm');
const saveBtn = document.getElementById('saveBtn');
const cancelBtn = document.getElementById('cancelBtn');
const toastContainer = document.getElementById('toastContainer');
const apiKeyInput = document.getElementById('apiKeyInput');
const gasUrlInput = document.getElementById('gasUrlInput');
const settingsModal = document.getElementById('settingsModal');
const openSettingsBtn = document.getElementById('openSettingsBtn');
const closeSettingsBtn = document.getElementById('closeSettingsBtn');

// Form fields
const storeInput = document.getElementById('storeInput');
const dateInput = document.getElementById('dateInput');
const amountInput = document.getElementById('amountInput');
const categorySelect = document.getElementById('categorySelect');
const memoInput = document.getElementById('memoInput');

// --- State ---
let currentBase64 = null;
let currentMediaType = null;

// --- Settings ---
const sheetUrlInput = document.getElementById('sheetUrlInput');

const gasTokenInput = document.getElementById('gasTokenInput');

function loadSettings() {
  apiKeyInput.value = localStorage.getItem('receipt_api_key') || '';
  if (gasTokenInput) gasTokenInput.value = localStorage.getItem('receipt_gas_token') || '';
  gasUrlInput.value = localStorage.getItem('receipt_gas_url') || '';
  sheetUrlInput.value = localStorage.getItem('receipt_sheet_url') || '';
}

function saveSettings() {
  localStorage.setItem('receipt_api_key', apiKeyInput.value.trim());
  localStorage.setItem('receipt_gas_url', gasUrlInput.value.trim());
  localStorage.setItem('receipt_sheet_url', sheetUrlInput.value.trim());
  if (gasTokenInput) localStorage.setItem('receipt_gas_token', gasTokenInput.value.trim());
  showToast('設定を保存しました', 'success');
  updateSheetLink();
  if (getGasUrl()) {
    fetchAllHistory();
    backupSettingsToGas(); // GASにも自動バックアップ
  }
}

async function backupSettingsToGas() {
  const gasUrl = getGasUrl();
  if (!gasUrl) return;
  const settings = {
    apiKey: getApiKey(),
    gasUrl: gasUrl,
    gasToken: getGasToken(),
    sheetUrl: localStorage.getItem('receipt_sheet_url') || ''
  };
  try {
    await fetch(gasUrl, {
      method: 'POST', mode: 'no-cors',
      body: JSON.stringify({ action: 'saveSettings', settings })
    });
  } catch (err) {
    console.warn('設定バックアップ失敗:', err);
  }
}

async function restoreSettingsFromGas(gasUrl) {
  if (!gasUrl) throw new Error('GAS URLが必要です');
  const res = await fetch(`${gasUrl}?action=loadSettings`, { redirect: 'follow' });
  const data = await res.json();
  if (!data.success) throw new Error(data.error || '復元失敗');
  if (!data.settings) throw new Error('バックアップが存在しません');
  return data.settings;
}

function getApiKey() {
  return localStorage.getItem('receipt_api_key') || '';
}

function getGasUrl() {
  return localStorage.getItem('receipt_gas_url') || '';
}

function getGasToken() {
  return localStorage.getItem('receipt_gas_token') || (gasTokenInput ? gasTokenInput.value.trim() : '');
}

// GAS（script.google.com）宛てのリクエストには全部アクセストークンを付ける
const _nativeFetch = window.fetch.bind(window);
window.fetch = (input, init) => {
  if (typeof input === 'string' && input.startsWith('https://script.google.com/macros/')) {
    const tok = getGasToken();
    if (tok) input += (input.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(tok);
  }
  return _nativeFetch(input, init);
};

function generateToken() {
  const a = new Uint8Array(24);
  crypto.getRandomValues(a);
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}

// 旧ボタンの互換性（削除済み）
// saveSettingsBtn.addEventListener('click', saveSettings);
openSettingsBtn.addEventListener('click', () => { settingsModal.classList.remove('hidden'); updateQR(); });
closeSettingsBtn.addEventListener('click', () => settingsModal.classList.add('hidden'));
settingsModal.addEventListener('click', (e) => {
  if (e.target === settingsModal) settingsModal.classList.add('hidden');
});
loadSettings();

// --- Settings sharing via URL hash ---
// URLに#config=...が付いていたら設定を復元
function importSettingsFromUrl() {
  const hash = window.location.hash;
  if (!hash.startsWith('#cfg=') && !hash.startsWith('#config=')) return false;
  try {
    let json;
    if (hash.startsWith('#cfg=')) {
      json = decodeURIComponent(escape(atob(hash.slice('#cfg='.length))));
    } else {
      json = decodeURIComponent(hash.slice('#config='.length));
    }
    const cfg = JSON.parse(json);
    if (cfg.apiKey) { localStorage.setItem('receipt_api_key', cfg.apiKey); apiKeyInput.value = cfg.apiKey; }
    if (cfg.gasUrl) { localStorage.setItem('receipt_gas_url', cfg.gasUrl); gasUrlInput.value = cfg.gasUrl; }
    if (cfg.sheetUrl) { localStorage.setItem('receipt_sheet_url', cfg.sheetUrl); sheetUrlInput.value = cfg.sheetUrl; }
    if (cfg.gasToken) { localStorage.setItem('receipt_gas_token', cfg.gasToken); if (gasTokenInput) gasTokenInput.value = cfg.gasToken; }
    // ハッシュをクリア（APIキーをURL履歴に残さない）
    window.history.replaceState(null, '', window.location.pathname);
    settingsModal.classList.add('hidden');
    showToast('設定を自動読み込みしました', 'success');
    return true;
  } catch { return false; }
}
const imported = importSettingsFromUrl();

// QRコード生成（設定モーダル開くたびに自動更新）
const qrContainer = document.getElementById('qrContainer');

function updateQR() {
  if (typeof qrcode === 'undefined') return;
  const cfg = {
    apiKey: getApiKey(),
    gasUrl: getGasUrl(),
    gasToken: getGasToken(),
    sheetUrl: localStorage.getItem('receipt_sheet_url') || ''
  };
  let base = 'https://pepperoni-works.github.io/receipt-scanner/';
  const shareUrl = base + '#cfg=' + btoa(unescape(encodeURIComponent(JSON.stringify(cfg))));
  try {
    const qr = qrcode(0, 'L');
    qr.addData(shareUrl);
    qr.make();
    qrContainer.innerHTML = qr.createSvgTag({ cellSize: 3, margin: 2 });
  } catch {}
}

// --- Save & Connection Check ---
const saveAndCheckBtn = document.getElementById('saveAndCheckBtn');
const checkResults = document.getElementById('checkResults');

function checkItemHtml(id, label, status, detail) {
  const icons = { loading: '<span class="check-spinner"></span>', ok: '&#10003;', ng: '&#10007;', warn: '!' };
  return `<div class="check-item ${status}" id="check-${id}">
    <span class="check-icon">${icons[status]}</span>
    <span>${label}${detail ? ' — ' + detail : ''}</span>
  </div>`;
}

function renderChecks(items) {
  checkResults.innerHTML = items.map(i => checkItemHtml(i.id, i.label, i.status, i.detail)).join('');
  checkResults.classList.remove('hidden');
}

// --- 設定復元ボタン ---
const restoreSettingsBtn = document.getElementById('restoreSettingsBtn');
if (restoreSettingsBtn) {
  restoreSettingsBtn.addEventListener('click', async () => {
    const gasUrl = gasUrlInput.value.trim() || getGasUrl();
    if (!gasUrl) {
      showToast('まずGAS URLを入力してください', 'error');
      gasUrlInput.focus();
      return;
    }
    restoreSettingsBtn.disabled = true;
    restoreSettingsBtn.textContent = '復元中...';
    try {
      const settings = await restoreSettingsFromGas(gasUrl);
      if (settings.apiKey) { localStorage.setItem('receipt_api_key', settings.apiKey); apiKeyInput.value = settings.apiKey; }
      if (settings.gasUrl) { localStorage.setItem('receipt_gas_url', settings.gasUrl); gasUrlInput.value = settings.gasUrl; }
      if (settings.sheetUrl) { localStorage.setItem('receipt_sheet_url', settings.sheetUrl); sheetUrlInput.value = settings.sheetUrl; }
      updateSheetLink();
      if (getGasUrl()) fetchAllHistory();
      showToast('設定を復元しました', 'success');
    } catch (err) {
      showToast('復元失敗: ' + err.message, 'error');
    } finally {
      restoreSettingsBtn.disabled = false;
      restoreSettingsBtn.textContent = 'バックアップから復元';
    }
  });
}

saveAndCheckBtn.addEventListener('click', async () => {
  // まず保存
  saveSettings();
  // 接続チェック開始
  saveAndCheckBtn.disabled = true;
  saveAndCheckBtn.textContent = 'チェック中...';

  const checks = [
    { id: 'apikey', label: 'Anthropic API Key', status: 'loading', detail: '' },
    { id: 'gas', label: 'Google Apps Script', status: 'loading', detail: '' },
  ];
  renderChecks(checks);

  // 1. API Key チェック
  const apiKey = getApiKey();
  if (!apiKey) {
    checks[0] = { ...checks[0], status: 'ng', detail: '未入力' };
  } else {
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true'
        },
        body: JSON.stringify({
          model: CLAUDE_MODEL,
          max_tokens: 1024,
          output_config: { effort: 'low' },
          messages: [{ role: 'user', content: 'hi' }]
        })
      });
      if (res.ok) {
        checks[0] = { ...checks[0], status: 'ok', detail: '接続OK' };
      } else {
        const err = await res.json().catch(() => ({}));
        if (res.status === 401) {
          checks[0] = { ...checks[0], status: 'ng', detail: 'APIキーが無効です' };
        } else {
          checks[0] = { ...checks[0], status: 'ng', detail: (err.error?.message || 'エラー') + '（' + res.status + '）' };
        }
      }
    } catch (err) {
      checks[0] = { ...checks[0], status: 'ng', detail: '接続エラー' };
    }
  }
  renderChecks(checks);

  // 2. GAS URL チェック
  const gasUrl = getGasUrl();
  if (!gasUrl) {
    checks[1] = { ...checks[1], status: 'ng', detail: '未入力' };
  } else {
    try {
      // まずCORS対応のfetchを試す
      const res = await fetch(gasUrl, { redirect: 'follow' });
      const text = await res.text();
      try {
        const data = JSON.parse(text);
        if (data.error === 'unauthorized') {
          checks[1] = { ...checks[1], status: 'ng', detail: 'アクセストークンがGAS側と一致しません' };
        } else {
          const count = data.records ? data.records.length : 0;
          const tokNote = getGasToken() ? '' : '／トークン未設定（誰でも呼べる状態）';
          checks[1] = { ...checks[1], status: getGasToken() ? 'ok' : 'warn', detail: `接続OK（${count}件の記録）${tokNote}` };
        }
      } catch {
        // JSONでなくてもレスポンスがあればOK（テキスト応答など）
        if (text && !text.includes('スクリプト関数が見つかりません')) {
          checks[1] = { ...checks[1], status: 'ok', detail: '接続OK' };
        } else {
          checks[1] = { ...checks[1], status: 'ng', detail: 'GASにdoGet関数がありません。再デプロイしてください' };
        }
      }
    } catch (err) {
      // CORSエラーの場合はno-corsで到達確認
      try {
        await fetch(gasUrl, { mode: 'no-cors' });
        checks[1] = { ...checks[1], status: 'ok', detail: '接続OK（CORS制限のため詳細は取得不可）' };
      } catch {
        checks[1] = { ...checks[1], status: 'ng', detail: '接続できません。URLを確認してください' };
      }
    }
  }
  renderChecks(checks);

  saveAndCheckBtn.disabled = false;
  saveAndCheckBtn.textContent = '保存して接続チェック';
});

// --- GAS Code Display ---
const GAS_CODE = `// Google Apps Script - レシートスキャナー（確定申告対応版・画像保存対応）
const SHEET_ID = 'ここにスプレッドシートIDを貼り付け';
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
  return String(s || '').replace(/[\\/\\\\:*?"<>|\\s]+/g, '_').slice(0, max || 60) || 'receipt';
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
    const day = /^\\d{8}$/.test(d) ? d : '00000000';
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
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(String(data.date || ''))) return jsonOut({ success: false, error: '日付が正しくありません' });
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
  var s = String(v), p = s.match(/(\\d{4})[\\/\\-](\\d{1,2})[\\/\\-](\\d{1,2})/);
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
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(String(u.date || ''))) return jsonOut({ success: false, error: '日付が正しくありません' });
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
      const m = u.match(/\\/d\\/([\\w-]+)/) || u.match(/[?&]id=([\\w-]+)/);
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
    const d = normDate(r[0]), m = d.match(/(\\d{4})[\\/\\-](\\d{1,2})/);   // 日付セルはDate型で返るので文字列にそろえる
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
    .filter(a => /pdf|image\\//i.test(a.getContentType()));
  atts.forEach((a, i) => {
    const ext = (a.getName().match(/\\.[A-Za-z0-9]+$/) || ['.pdf'])[0];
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
  const b64 = String(data.fileBase64).replace(/\\s/g, '');
  const bytes = Utilities.base64Decode(b64);
  let type = data.mediaType || '';
  if (!type) {
    const head = bytes.slice(0, 4).map(b => (b + 256) % 256);
    type = (head[0] === 0x25 && head[1] === 0x50) ? 'application/pdf'
      : (head[0] === 0x89 && head[1] === 0x50) ? 'image/png' : 'image/jpeg';
  }
  const ext = type === 'application/pdf' ? '.pdf' : type === 'image/png' ? '.png' : '.jpg';
  let name = String(data.fileName || '').replace(/[\\/\\\\:*?"<>|]/g, '_').slice(0, 80) || 'receipt';
  if (!/\\.[A-Za-z0-9]+$/.test(name)) name += ext;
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
    if (!/pdf|image\\//i.test(type)) continue;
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
  const ext = (String(hit.values[2]).match(/\\.[A-Za-z0-9]+$/) || ['.pdf'])[0];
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
  const text = html.replace(/<script[\\s\\S]*?<\\/script>/gi, '').replace(/<style[\\s\\S]*?<\\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\\s+/g, ' ').trim();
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
`;

const gasCodeEl = document.getElementById('gasCode');
const copyGasCodeBtn = document.getElementById('copyGasCodeBtn');

// スプレッドシートURLからIDを抽出
function extractSheetId(url) {
  const match = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : '';
}

// IDをGASコードに埋め込んで表示を更新
function getGasCodeWithId() {
  const sheetUrl = sheetUrlInput.value.trim();
  const sheetId = extractSheetId(sheetUrl);
  let code = GAS_CODE;
  if (sheetId) code = code.replace("'ここにスプレッドシートIDを貼り付け'", `'${sheetId}'`);
  const tok = gasTokenInput ? gasTokenInput.value.trim() : '';
  if (tok && /^[A-Za-z0-9_-]+$/.test(tok)) code = code.replace("const ACCESS_TOKEN = '';", `const ACCESS_TOKEN = '${tok}';`);
  return code;
}

const genTokenBtn = document.getElementById('genTokenBtn');
if (genTokenBtn) genTokenBtn.addEventListener('click', () => {
  if (gasTokenInput.value && !confirm('今のトークンを作り直しますか？（GAS側も入れ替えが必要です）')) return;
  gasTokenInput.value = generateToken();
  gasTokenInput.classList.add('revealed');
  updateGasCodeDisplay();
  showToast('トークンを生成しました。GASコードをコピーして再デプロイ→「保存して接続チェック」', 'success');
});
if (gasTokenInput) gasTokenInput.addEventListener('input', updateGasCodeDisplay);

function updateGasCodeDisplay() {
  if (gasCodeEl) gasCodeEl.textContent = getGasCodeWithId();
}

updateGasCodeDisplay();

// スプレッドシートURL入力時にリアルタイムでGASコード更新
if (sheetUrlInput) {
  sheetUrlInput.addEventListener('input', updateGasCodeDisplay);
}

if (copyGasCodeBtn) {
  copyGasCodeBtn.addEventListener('click', async () => {
    const code = getGasCodeWithId();
    let copied = false;

    // 1. Clipboard API（HTTPS環境）
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(code);
        copied = true;
      } catch {}
    }

    // 2. execCommand フォールバック
    if (!copied) {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = code;
        textarea.setAttribute('readonly', '');
        textarea.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(textarea);
        textarea.select();
        copied = document.execCommand('copy');
        document.body.removeChild(textarea);
      } catch {}
    }

    // 3. 最終フォールバック：コードを選択状態にする
    if (!copied) {
      const range = document.createRange();
      range.selectNodeContents(gasCodeEl);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      showToast('コードを選択しました。Cmd+Cでコピーしてください', 'success');
      return;
    }

    copyGasCodeBtn.textContent = 'コピー済み';
    setTimeout(() => { copyGasCodeBtn.textContent = 'コピー'; }, 2000);
  });
}

// Open settings if API key is not set (unless imported from QR)
if (!getApiKey() && !imported) {
  settingsModal.classList.remove('hidden');
  setTimeout(updateQR, 100);
}

// --- お知らせ ---
function showToast(message, type = 'success') {
  toastContainer.innerHTML = ''; // 最新の1つだけ出す
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
  toast.textContent = message;
  toast.addEventListener('click', () => toast.remove());
  toastContainer.appendChild(toast);
  setTimeout(() => toast.remove(), type === 'error' ? 8000 : 3500); // エラーは読み終わるまで残す
}

// --- Unified Input Switching ---
const inputMain = document.getElementById('inputMain');
const inputAlt = document.getElementById('inputAlt');
const inputBackBtn = document.getElementById('inputBackBtn');
const inputAltTitle = document.getElementById('inputAltTitle');
const altPanels = document.querySelectorAll('.alt-panel');
const modeTitles = { csv: 'CSV一括取込', gmail: 'Gmail', url: 'URL', text: 'テキスト' };

document.querySelectorAll('.secondary-action-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.mode;
    inputMain.classList.add('hidden');
    inputAlt.classList.remove('hidden');
    inputAltTitle.textContent = modeTitles[mode] || mode;
    altPanels.forEach(p => p.classList.toggle('active', p.id === 'alt' + mode.charAt(0).toUpperCase() + mode.slice(1)));
  });
});

inputBackBtn.addEventListener('click', () => {
  inputAlt.classList.add('hidden');
  inputMain.classList.remove('hidden');
});

// --- 日付 ---
// 今日の日付（端末の時計の日付。UTCにすると朝9時まで前日になる）
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 日付を YYYY-MM-DD にそろえる。UTC表記（…Z）で届いた時は日本時間に直す
function normDateStr(v) {
  const s = String(v || '');
  if (/^\d{4}-\d{2}-\d{2}T.*Z$/.test(s)) return new Date(new Date(s).getTime() + 9 * 3600e3).toISOString().slice(0, 10);
  const m = s.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
}

// --- 金額の計算（フォーム・まとめ撮り・Gmail・CSV・編集で共通） ---
const yen = (n) => '¥' + Math.round(Number(n) || 0).toLocaleString('ja-JP');

// 経費区分は「事業・按分・個人」の3つにそろえる
function normExpenseType(v) {
  return v === '家事按分' || v === '按分' ? '按分' : v === '個人' ? '個人' : '事業';
}

// レシートに消費税額が印字されていればそれを使い、無ければ税率から計算する
function splitTax(amount, taxRate, printedTax) {
  const p = Math.round(Number(printedTax) || 0);
  if (p > 0 && p <= amount * 0.1) return { exTax: amount - p, tax: p };
  const rate = taxRate === '8%' ? 0.08 : taxRate === '非課税' ? 0 : 0.10;
  const exTax = Math.round(amount / (1 + rate));
  return { exTax, tax: amount - exTax };
}

function prorationFor(expenseType, value) {
  if (expenseType === '事業') return 100;
  if (expenseType === '個人') return 0;
  const n = Number(value);
  return Number.isFinite(n) && value !== '' && value != null ? Math.min(100, Math.max(0, n)) : 50;
}

// 経費に入る金額。0円（私用）を「未入力」と取り違えない
function bizAmount(r) {
  if (r.businessAmount === '' || r.businessAmount == null) return Number(r.amount) || 0;
  return Number(r.businessAmount) || 0;
}

// --- Claude API（呼び出しはここ1か所） ---
const TAX_RATES = ['10%', '8%', '混在', '非課税', '不明'];
const PAYMENTS = ['クレジットカード', '現金', '電子マネー', 'QRコード決済', '銀行振込', 'その他', '不明'];
const CURRENCIES = ['JPY', 'USD', 'EUR', 'GBP', 'CNY', 'KRW', 'TWD', 'THB', 'MYR', 'SGD', 'HKD'];

async function askClaude(content, { effort = 'low', maxTokens = 6000, schema = null, apiKey = getApiKey() } = {}) {
  const send = (useSchema) => fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: maxTokens, // 考える分もここに含まれるので余裕を持たせる
      output_config: Object.assign({ effort }, useSchema ? { format: { type: 'json_schema', schema } } : {}),
      messages: [{ role: 'user', content }]
    })
  });
  let res = await send(!!schema);
  if (res.status === 400 && schema) res = await send(false); // 形式の指定が通らない時は、指定なしで1回だけやり直す
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const msg = res.status === 401 ? 'APIキーが無効です。設定を確認してください'
      : res.status === 429 ? '混み合っています。少し待ってからやり直してください'
        : (body.error?.message || `API Error: ${res.status}`);
    throw Object.assign(new Error(msg), { status: res.status });
  }
  const data = await res.json();
  if (data.stop_reason === 'max_tokens') throw Object.assign(new Error('AIの応答が途中で切れました'), { noRetry: true });
  const text = claudeText(data);
  const m = text.match(/[\[{][\s\S]*[\]}]/);
  if (!m) throw Object.assign(new Error('AIの応答から項目を取り出せませんでした'), { noRetry: true });
  try { return JSON.parse(m[0]); }
  catch (_) { throw Object.assign(new Error('AIの応答の形が崩れていました'), { noRetry: true }); }
}

const RECEIPT_SCHEMA = {
  type: 'object',
  properties: {
    store: { type: 'string' },
    date: { type: 'string' },
    amount: { type: 'number' },
    currency: { type: 'string', enum: CURRENCIES },
    taxAmount: { type: 'number' },
    category: { type: 'string', enum: CATEGORIES },
    taxRate: { type: 'string', enum: TAX_RATES },
    payment: { type: 'string', enum: PAYMENTS },
    invoice: { type: 'string' },
    memo: { type: 'string' },
    unsure: { type: 'array', items: { type: 'string', enum: ['store', 'date', 'amount', 'taxRate', 'payment', 'invoice'] } }
  },
  required: ['store', 'date', 'amount', 'currency', 'taxAmount', 'category', 'taxRate', 'payment', 'invoice', 'memo', 'unsure'],
  additionalProperties: false
};

function categoryRules() {
  return `勘定科目の目安: ガソリン・駐車場・高速・電車・飛行機・宿泊=旅費交通費 / 取引先との飲食=接待交際費 / 打合せの飲食=会議費 / 工具・部品・撮影小物=消耗品費 / 回線・郵送・クラウド利用料=通信費`;
}

function receiptPrompt(kind) {
  return `この${kind}から、経費として記録する情報を読み取り、JSONだけで返してください。
今日は${todayStr()}です。

- store: 店舗名・サービス名（支店名まで。法人名だけの時は法人名）
- date: 取引日を YYYY-MM-DD で。令和・2桁の年は西暦に直す。今日より先の日付にはしない。読めなければ今日
- amount: 支払った税込合計（数値。値引き後。ポイント払いの分も含める）。読めなければ 0
- currency: 金額の通貨
- taxAmount: 印字されている消費税額の合計。無ければ 0
- category: ${CATEGORIES.join(' / ')} のどれか。${categoryRules()}
- taxRate: ${TAX_RATES.join(' / ')} のどれか。8%と10%の両方があれば「混在」
- payment: ${PAYMENTS.join(' / ')} のどれか。印字が無ければ「不明」
- invoice: T+13桁の登録番号。無ければ空文字
- memo: 品目や数量など、後で見て内容が分かる要点を60字以内で
- unsure: かすれ・手書き・見切れなどで読み取りに自信がない項目名の配列（無ければ空）`;
}

// 画像・PDF・文章のどれでも、同じ形の結果を返す
function extractReceipt(parts, kind, opts = {}) {
  return askClaude([...parts, { type: 'text', text: receiptPrompt(kind) }], { schema: RECEIPT_SCHEMA, ...opts });
}

function callAnthropicForReceipt(b64 = currentBase64, mediaType = currentMediaType) {
  return extractReceipt([{ type: 'image', source: { type: 'base64', media_type: mediaType, data: b64 } }], 'レシート画像', { effort: 'medium' });
}

// --- 解析中の画面 ---
function showWorking(text) {
  uploadSection.classList.add('hidden');
  previewSection.classList.remove('hidden');
  analyzingIndicator.classList.remove('hidden');
  analyzingIndicator.querySelector('p').textContent = text;
}

function setPreview(src) {
  previewImage.src = src || '';
  document.getElementById('previewWrap').classList.toggle('hidden', !src);
}

function requireSetup(needGas) {
  if (!getApiKey()) { showToast('APIキーを設定してください', 'error'); settingsModal.classList.remove('hidden'); return false; }
  if (needGas && !getGasUrl()) { showToast('GAS URLを設定してください', 'error'); settingsModal.classList.remove('hidden'); return false; }
  return true;
}

// 読み取り → フォーム。失敗したら入力画面に戻す（貼り付けた文章は消さない）
let runSeq = 0; // 「やめる」を押した後に届いた結果を捨てるための番号
async function runExtraction(label, work, onDone) {
  const run = ++runSeq;
  setPreview('');
  showWorking(label);
  try {
    const result = await work(() => run === runSeq);
    if (run !== runSeq) return;
    populateForm(result);
    if (onDone) onDone();
  } catch (err) {
    if (run !== runSeq) return;
    console.error('解析エラー:', err);
    showToast(`読み取れませんでした: ${err.message}`, 'error');
    resetToUpload();
  } finally {
    if (run === runSeq) analyzingIndicator.classList.add('hidden');
  }
}

// --- テキスト ---
const textReceiptInput = document.getElementById('textReceiptInput');
document.getElementById('analyzeTextBtn').addEventListener('click', () => {
  const text = textReceiptInput.value.trim();
  if (!text) { showToast('テキストを入力してください', 'error'); return; }
  if (!requireSetup()) return;
  runExtraction('AIが読み取り中…', () => extractReceipt([{ type: 'text', text: `<document>\n${text.slice(0, 20000)}\n</document>` }], '文章（領収書・注文確認メールなど）'),
    () => { textReceiptInput.value = ''; });
});

// --- PDF ---
function isPdf(file) {
  return file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
}

async function handlePdf(file) {
  if (!requireSetup()) return;
  setPreview('');
  showWorking('PDFを読み込み中…');
  try {
    // ネットで受け取った領収書PDFは電子取引の原本なので、そのままDriveに保存する
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    currentBase64 = btoa(bin);
    currentMediaType = 'application/pdf';
    window.currentSource = '電子取引';
    showPdfPreview(bytes.slice()).catch(err => console.warn('PDFのプレビューを省略', err));
  } catch (err) {
    showToast(`PDFを開けませんでした: ${err.message}`, 'error');
    resetToUpload();
    return;
  }
  await analyzeReceipt();
}

// 1ページ目を画像にして確認用に見せる
async function showPdfPreview(bytes) {
  if (typeof pdfjsLib === 'undefined') return;
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
  const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;
  const page = await pdf.getPage(1);
  const base = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: Math.min(3, 1400 / base.width) });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  if (currentMediaType === 'application/pdf') setPreview(c.toDataURL('image/jpeg', 0.85));
}

// --- URL ---
const urlInput = document.getElementById('urlInput');
document.getElementById('analyzeUrlBtn').addEventListener('click', () => analyzeUrl());
urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') analyzeUrl(); });

function analyzeUrl() {
  const url = urlInput.value.trim();
  if (!url) { showToast('URLを入力してください', 'error'); return; }
  if (!requireSetup(true)) return;
  runExtraction('ページを取得中…', async (alive) => {
    const data = await gasGet({ action: 'fetch_url', url });
    if (!data.text) throw new Error('ページから文字を取得できませんでした');
    if (!alive()) return null;
    showWorking('AIが読み取り中…');
    return extractReceipt([{ type: 'text', text: `<document url="${url}">\n${data.text}\n</document>` }], 'Webページ（領収書・注文確認）');
  }, () => { urlInput.value = ''; });
}

// --- GAS（スプレッドシート側）との通信 ---
async function gasGet(params) {
  const gasUrl = getGasUrl();
  if (!gasUrl) throw new Error('GAS URLが未設定です');
  const res = await fetch(`${gasUrl}?${new URLSearchParams(params)}`, { redirect: 'follow' });
  let data;
  try { data = JSON.parse(await res.text()); }
  catch (_) { throw new Error('スプレッドシート側の応答が読めませんでした'); }
  if (!data.success) throw new Error(gasErrorText(data.error));
  return data;
}

function gasErrorText(e) {
  return e === 'unauthorized' ? 'アクセストークンがGAS側と一致しません。設定を確認してください' : (e || '処理に失敗しました');
}

// 1件送る。スプレッドシート側の結果を読み、書けていなければ例外にする
async function postRecord(payload) {
  const gasUrl = getGasUrl();
  if (!gasUrl) throw Object.assign(new Error('GAS URLが未設定です'), { server: true });
  const body = JSON.stringify(payload);
  let res;
  try {
    res = await fetch(gasUrl, { method: 'POST', body, redirect: 'follow' });
  } catch (err) {
    if (!navigator.onLine) throw err;
    // 応答だけ読めない環境では送りっぱなしにする（送信IDがあるので二重登録にはならない）
    await fetch(gasUrl, { method: 'POST', mode: 'no-cors', body });
    return { success: true, unverified: true };
  }
  let data;
  try { data = JSON.parse(await res.text()); }
  catch (_) { throw Object.assign(new Error('スプレッドシート側の応答が読めませんでした'), { server: true }); }
  if (!data.success) throw Object.assign(new Error(gasErrorText(data.error)), { server: true });
  return data;
}

// --- Gmail ---
const gmailSearchBtn = document.getElementById('gmailSearchBtn');
const gmailQuery = document.getElementById('gmailQuery');
const gmailList = document.getElementById('gmailList');

gmailSearchBtn.addEventListener('click', searchGmail);
gmailQuery.addEventListener('keydown', (e) => { if (e.key === 'Enter') searchGmail(); });

async function searchGmail() {
  if (!requireSetup(true)) return;
  gmailList.innerHTML = '<p class="history-empty is-loading">検索中…</p>';
  gmailSearchBtn.disabled = true;
  try {
    const { emails } = await gasGet({ action: 'gmail', q: gmailQuery.value });
    if (!emails.length) { gmailList.innerHTML = '<p class="history-empty">当てはまるメールがありません（取込済みのメールは出ません）</p>'; return; }
    gmailList.innerHTML = emails.map(m => `<button type="button" class="gmail-item" data-id="${escapeHtml(m.id)}">
        <span class="gmail-item-subject">${escapeHtml(m.subject)}</span>
        <span class="gmail-item-meta">${escapeHtml(m.from)}　${new Date(m.date).toLocaleDateString('ja-JP')}</span>
        <span class="gmail-item-snippet">${escapeHtml(m.snippet)}</span></button>`).join('');
    gmailList.querySelectorAll('.gmail-item').forEach(b => b.addEventListener('click', () => analyzeGmailMessage(b.dataset.id)));
  } catch (err) {
    gmailList.innerHTML = `<p class="history-empty">検索できませんでした。${escapeHtml(err.message)}</p>`;
  } finally {
    gmailSearchBtn.disabled = false;
  }
}

function analyzeGmailMessage(msgId) {
  if (!requireSetup(true)) return;
  runExtraction('メールを読み込み中…', async (alive) => {
    const m = await gasGet({ action: 'gmail_read', id: msgId });
    if (!alive()) return null;
    showWorking('AIが読み取り中…');
    const result = await extractReceipt([{ type: 'text', text: `<email>\n件名: ${m.subject}\n送信者: ${m.from}\n日付: ${m.date}\n\n${m.body}\n</email>` }], 'メール（領収書・注文確認）');
    if (alive()) window.currentGmailId = msgId; // 保存時にメールの原本を電子取引フォルダへ残すため
    return result;
  });
}

// --- 週次Gmail自動チェック ---
const weeklyScanBtn = document.getElementById('weeklyScanBtn');
const weeklyMeta = document.getElementById('weeklyMeta');
const weeklyReview = document.getElementById('weeklyReview');
const weeklyList = document.getElementById('weeklyList');
const weeklyCount = document.getElementById('weeklyCount');
const weeklySelectAllBtn = document.getElementById('weeklySelectAllBtn');
const weeklyDeselectAllBtn = document.getElementById('weeklyDeselectAllBtn');
const weeklyImportBtn = document.getElementById('weeklyImportBtn');

let weeklyCandidates = []; // {checked, confidence, store, date, amount, category, taxRate, payment, invoice, memo, emailId, emailSubject}

function updateWeeklyMeta() {
  if (!weeklyMeta) return;
  const last = localStorage.getItem('receipt_last_weekly_scan');
  if (!last) {
    weeklyMeta.textContent = 'まだ実行されていません';
    return;
  }
  const lastDate = new Date(last);
  const days = Math.floor((Date.now() - lastDate.getTime()) / 86400000);
  const dStr = lastDate.toLocaleDateString('ja-JP');
  if (days >= 7) {
    weeklyMeta.innerHTML = `前回: ${dStr}（${days}日経過）<br><strong>そろそろチェック推奨</strong>`;
  } else {
    weeklyMeta.textContent = `前回: ${dStr}（${days}日前）`;
  }
}
if (weeklyScanBtn) {
  updateWeeklyMeta();
  weeklyScanBtn.addEventListener('click', runWeeklyScan);
  // 範囲プリセットの切り替え
  const scanRangePreset = document.getElementById('scanRangePreset');
  const scanRangeCustom = document.getElementById('scanRangeCustom');
  const scanRangeFrom = document.getElementById('scanRangeFrom');
  const scanRangeTo = document.getElementById('scanRangeTo');
  const weeklyScanBtnLabel = document.getElementById('weeklyScanBtnLabel');
  // デフォルト：先月
  if (scanRangeFrom && scanRangeTo) {
    const today = new Date();
    const lastMonth = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const lastMonthStr = `${lastMonth.getFullYear()}-${String(lastMonth.getMonth()+1).padStart(2,'0')}`;
    scanRangeFrom.value = lastMonthStr;
    scanRangeTo.value = lastMonthStr;
  }
  function updateRangeUI() {
    const v = scanRangePreset?.value;
    if (v === 'custom') scanRangeCustom?.classList.remove('hidden');
    else scanRangeCustom?.classList.add('hidden');
    // ボタンラベル更新
    if (weeklyScanBtnLabel) {
      const labels = { '7': '過去7日間', '30': '過去30日間', 'last-month': '先月', 'this-month': '今月', 'custom': 'カスタム範囲' };
      weeklyScanBtnLabel.textContent = `${labels[v] || ''}の領収書メールをチェック`;
    }
  }
  if (scanRangePreset) scanRangePreset.addEventListener('change', updateRangeUI);
  updateRangeUI();
}

function buildScanRangeParams() {
  const preset = document.getElementById('scanRangePreset')?.value || '7';
  const params = new URLSearchParams({ action: 'gmail', limit: '100' });
  const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  const today = new Date();
  let label;
  if (preset === '7') { params.set('days', '7'); label = '過去7日間'; }
  else if (preset === '30') { params.set('days', '30'); label = '過去30日間'; }
  else if (preset === 'last-month') {
    const first = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const last = new Date(today.getFullYear(), today.getMonth(), 1);
    params.set('after', fmt(first));
    params.set('before', fmt(last));
    label = `${first.getFullYear()}年${first.getMonth()+1}月`;
  } else if (preset === 'this-month') {
    const first = new Date(today.getFullYear(), today.getMonth(), 1);
    const last = new Date(today.getFullYear(), today.getMonth() + 1, 1);
    params.set('after', fmt(first));
    params.set('before', fmt(last));
    label = `${first.getFullYear()}年${first.getMonth()+1}月`;
  } else if (preset === 'custom') {
    const fromVal = document.getElementById('scanRangeFrom')?.value;
    const toVal = document.getElementById('scanRangeTo')?.value;
    if (!fromVal || !toVal) { return { error: '開始月と終了月を指定してください' }; }
    const [fy, fm] = fromVal.split('-').map(Number);
    const [ty, tm] = toVal.split('-').map(Number);
    const after = new Date(fy, fm - 1, 1);
    const before = new Date(ty, tm, 1); // 翌月1日
    if (before <= after) return { error: '終了月は開始月以降にしてください' };
    params.set('after', fmt(after));
    params.set('before', fmt(before));
    label = fromVal === toVal ? `${fy}年${fm}月` : `${fy}年${fm}月〜${ty}年${tm}月`;
  } else { params.set('days', '7'); label = '過去7日間'; }
  return { params, label };
}

async function runWeeklyScan() {
  const apiKey = getApiKey();
  if (!apiKey) { showToast('API Keyを設定してください', 'error'); return; }
  const gasUrl = getGasUrl();
  if (!gasUrl) { showToast('GAS URLを設定してください', 'error'); return; }

  const range = buildScanRangeParams();
  if (range.error) { showToast(range.error, 'error'); return; }

  weeklyScanBtn.disabled = true;
  const origText = weeklyScanBtn.innerHTML;
  weeklyScanBtn.textContent = `${range.label}のメール取得中...`;
  weeklyReview.classList.add('hidden');

  try {
    const data = await gasGet(Object.fromEntries(range.params));

    if (!data.emails || data.emails.length === 0) {
      showToast(`${range.label}に該当メールはありません`, 'success');
      return;
    }

    weeklyScanBtn.textContent = `AI分類中... (${data.emails.length}件)`;
    const fetchedCount = data.emails.length;

    // 2. AI一括分類＋抽出
    const candidates = await classifyAndExtractEmails(apiKey, data.emails);

    if (candidates.length === 0) {
      showToast(`Gmail検索: ${fetchedCount}件取得 → AI判定: 経費メール 0件`, 'success');
      localStorage.setItem('receipt_last_weekly_scan', new Date().toISOString());
      updateWeeklyMeta();
      return;
    }

    // 3. 重複チェック（既存allRecordsとマッチしたら自動で除外）
    weeklyCandidates = candidates.map(c => ({
      ...c,
      checked: c.confidence === 'high' && !isDuplicate(c),
      duplicate: isDuplicate(c)
    }));

    showToast(`Gmail取得 ${fetchedCount}件 → AI判定 ${candidates.length}件が経費候補`);
    renderWeeklyList();
    weeklyReview.classList.remove('hidden');
    localStorage.setItem('receipt_last_weekly_scan', new Date().toISOString());
    updateWeeklyMeta();
  } catch (err) {
    console.error('週次チェックエラー:', err);
    showToast('チェック失敗: ' + err.message, 'error');
  } finally {
    weeklyScanBtn.disabled = false;
    weeklyScanBtn.innerHTML = origText;
  }
}

function isDuplicate(c) {
  if (!c.date || !c.store || !c.amount) return false;
  return allRecords.some(r =>
    String(r.store) === String(c.store) &&
    Number(r.amount) === Number(c.amount) &&
    r.date === normDateStr(c.date)
  );
}

async function classifyAndExtractEmails(apiKey, emails) {
  const today = todayStr();
  // メールのタイトル+送信元+スニペットを一括投入
  const emailList = emails.map((e, i) => `[${i}] 件名: ${e.subject}\n送信元: ${e.from}\n本文抜粋: ${e.snippet}`).join('\n\n---\n\n');

  const results = await askClaude(`以下は最近のメール一覧です。各メールについて経費・支払い・購入の記録になりうるかを判定してください。

【含めるもの】
- 領収書、レシート、請求書、インボイス
- 注文確認、購入確認、決済完了通知
- サブスクリプションの継続課金通知（Netflix、Spotify、Adobe等）
- API/SaaS利用料の請求（Anthropic、AWS、GitHub等）
- 配送通知でも商品名と金額が明記されているもの
- ホテル・交通機関・飲食店の予約完了通知（金額確定済み）
- 公共料金・通信費の請求

【除外するもの】
- セール案内、クーポン配布、メルマガ
- 未確定の見積もり、仮予約、カート放棄リマインド
- パスワード変更、アカウント通知などの管理メール

判定方針: 迷ったら含める。「金額が判別できる」「発生済みの取引」が判定基準。

confidence の基準:
- high: 金額・店舗・日付がほぼ明確
- medium: いずれかが不明瞭、または推測を要する
- low: 経費可能性はあるが情報不足（金額不明など）

JSON配列のみで返答（前置き・後書きなし）：
[
  {
    "index": 該当メールの番号,
    "confidence": "high"|"medium"|"low",
    "store": "店舗名・サービス名",
    "date": "YYYY-MM-DD（不明なら${today}）",
    "amount": 数値（税込合計、不明なら null）,
    "category": "勘定科目（${CATEGORIES.join('/')}。${categoryRules()}）",
    "taxRate": "${TAX_RATES.join('/')}",
    "payment": "${PAYMENTS.join('/')}",
    "invoice": "T+13桁",
    "memo": "メールの主要情報・備考"
  }
]

メール一覧:
${emailList}`, { apiKey, maxTokens: 16000 });
  if (!Array.isArray(results)) throw new Error('AIの応答の形が崩れていました');
  return results.filter(r => r && typeof r.index === 'number' && emails[r.index]).map(r => ({
    confidence: r.confidence || 'medium',
    store: r.store || '',
    date: r.date || today,
    amount: r.amount || '',
    category: r.category || '雑費',
    taxRate: r.taxRate || '不明',
    payment: r.payment || '不明',
    invoice: r.invoice || '',
    memo: r.memo || '',
    emailId: emails[r.index].id,
    emailSubject: emails[r.index].subject,
    emailFrom: emails[r.index].from
  }));
}

function renderWeeklyList() {
  if (!weeklyList || !weeklyCount) return;
  weeklyCount.textContent = `${weeklyCandidates.length}件（${weeklyCandidates.filter(c => c.checked).length}件選択中）`;
  weeklyList.innerHTML = weeklyCandidates.map((c, i) => {
    const confLabel = { high: '確度高', medium: '確度中', low: '確度低' }[c.confidence] || '';
    const confClass = c.confidence;
    const dupBadge = c.duplicate ? '<span class="weekly-confidence low">登録済みかも</span>' : '';
    const amtStr = c.amount ? `&yen;${Number(c.amount).toLocaleString()}` : '<em>金額不明</em>';
    return `<div class="weekly-item ${c.confidence === 'low' ? 'confidence-low' : ''}" data-idx="${i}">
      <input type="checkbox" data-idx="${i}" ${c.checked ? 'checked' : ''}>
      <div class="weekly-item-body">
        <div class="weekly-item-store">
          <span class="weekly-confidence ${confClass}">${confLabel}</span>${dupBadge}${escapeHtml(c.store || c.emailSubject || '(不明)')}
        </div>
        <div class="weekly-item-meta">${formatDate(c.date)}　${escapeHtml(c.category)}　<button type="button" class="weekly-item-edit" data-idx="${i}">直す</button></div>
      </div>
      <div class="weekly-item-amount">${amtStr}</div>
    </div>`;
  }).join('');

  weeklyList.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', () => {
      weeklyCandidates[Number(cb.dataset.idx)].checked = cb.checked;
      weeklyCount.textContent = `${weeklyCandidates.length}件（${weeklyCandidates.filter(c => c.checked).length}件選択中）`;
    });
  });
  weeklyList.querySelectorAll('.weekly-item-edit').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      openWeeklyEdit(Number(el.dataset.idx));
    });
  });
}

if (weeklySelectAllBtn) weeklySelectAllBtn.addEventListener('click', () => {
  weeklyCandidates.forEach(c => c.checked = true);
  renderWeeklyList();
});
if (weeklyDeselectAllBtn) weeklyDeselectAllBtn.addEventListener('click', () => {
  weeklyCandidates.forEach(c => c.checked = false);
  renderWeeklyList();
});

if (weeklyImportBtn) weeklyImportBtn.addEventListener('click', async () => {
  const selected = weeklyCandidates.filter(c => c.checked);
  if (selected.length === 0) { showToast('項目を選択してください', 'error'); return; }
  const gasUrl = getGasUrl();
  if (!gasUrl) { showToast('GAS URLを設定してください', 'error'); return; }
  if (!confirm(`${selected.length}件をスプレッドシートに登録します。`)) return;

  weeklyImportBtn.disabled = true;
  let n = 0;
  for (const c of selected) {
    if (!(Number(c.amount) > 0)) continue;
    const edited = c.businessAmount != null; // 編集画面で直した分はその内容を使う
    const base = edited ? { ...c, ...splitTax(Number(c.amount), c.taxRate, 0) } : recordFromResult(c, '事業');
    const { date, store, amount, category, taxRate, payment, invoice, memo, expenseType, proration, exTax, tax, businessAmount } = base;
    await ReceiptQueue.addRecord({ date, store, amount, category, taxRate, payment, invoice, memo, expenseType, proration, exTax, tax, businessAmount, gmailId: c.emailId, clientId: ReceiptQueue.newId() });
    n++;
  }
  weeklyImportBtn.disabled = false;
  showToast(n < selected.length ? `${n}件を保存しています（金額不明の${selected.length - n}件は除きました）` : `${n}件を保存しています…`);
  weeklyReview.classList.add('hidden');
  weeklyCandidates = [];
  resetToUpload();
  ReceiptQueue.processQueue();
});

// --- Image Handling ---
const API_SUPPORTED_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const HEIC_TYPES = ['image/heic', 'image/heif'];
const ALL_SUPPORTED_TYPES = [...API_SUPPORTED_TYPES, ...HEIC_TYPES];

function isHeic(file) {
  if (HEIC_TYPES.includes(file.type)) return true;
  const name = file.name.toLowerCase();
  return name.endsWith('.heic') || name.endsWith('.heif');
}

const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024; // 3.5MB（base64で約4.7MBになり5MB制限内に収まる）
const MIN_LONG_SIDE = 2400; // これより小さくしない（A4の長辺で200dpi相当を保つ）

// 画質 → 大きさの順に下げる。大きさは MIN_LONG_SIDE を下回らせない
function compressImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = async () => {
      URL.revokeObjectURL(url);
      const w = img.naturalWidth, h = img.naturalHeight, long = Math.max(w, h);
      const floor = Math.min(1, MIN_LONG_SIDE / long);
      const canvas = document.createElement('canvas');
      let blob = null;
      for (const scale of [1, 0.8, 0.65, 0.5, 0.35, 0].map(s => Math.max(s, floor)).filter((s, k, a) => a.indexOf(s) === k)) {
        canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        for (const q of [0.88, 0.75, 0.6]) {
          blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', q));
          if (blob && blob.size <= MAX_IMAGE_BYTES) return resolve(new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' }));
        }
      }
      reject(new Error('画像が大きすぎます'));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像読み込み失敗')); };
    img.src = url;
  });
}

async function handleFile(file) {
  if (!file) return;

  // PDFの場合はPDF処理へ
  if (isPdf(file)) {
    await handlePdf(file);
    return;
  }

  // HEIC/HEIFの場合はtype空文字の場合もあるのでファイル名でも判定
  const supported = ALL_SUPPORTED_TYPES.includes(file.type) || isHeic(file);
  if (!supported) {
    showToast('対応形式: JPEG, PNG, GIF, WebP, HEIC, PDF', 'error');
    return;
  }

  // HEIC/HEIFの場合はJPEGに変換（heic-toライブラリ使用）
  let processedFile = file;
  if (isHeic(file)) {
    setPreview('');
    showWorking('写真を変換中…');

    try {
      const jpegBlob = await HeicTo({ blob: file, type: 'image/jpeg', quality: 0.9 });
      processedFile = new File([jpegBlob], file.name.replace(/\.heic|\.heif/i, '.jpg'), { type: 'image/jpeg' });
    } catch (err) {
      console.error('HEIC変換エラー:', err);
      // ブラウザが既にJPEGとして渡している場合はそのまま使う
      if (API_SUPPORTED_TYPES.includes(file.type)) {
        processedFile = file;
      } else {
        showToast('HEIC変換に失敗しました。JPEG/PNGで再試行してください', 'error');
        resetToUpload();
        return;
      }
    }
  }

  // 5MB超の場合はJPEG圧縮
  if (processedFile.size > MAX_IMAGE_BYTES) {
    try {
      showWorking('写真を圧縮中…');
      processedFile = await compressImage(processedFile);
    } catch (err) {
      console.error('圧縮エラー:', err);
      showToast('画像の圧縮に失敗しました', 'error');
      resetToUpload();
      return;
    }
  }

  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(processedFile);
  });
  currentMediaType = processedFile.type;
  currentBase64 = dataUrl.split(',')[1];
  setPreview(dataUrl);
  editSection.classList.add('hidden');
  await analyzeReceipt();
}

// Drag & Drop
dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('drag-over');
});

dropZone.addEventListener('dragleave', () => {
  dropZone.classList.remove('drag-over');
});

dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('drag-over');
  const file = e.dataTransfer.files[0];
  if (file) handleFile(file);
});

// --- カメラ：ライブスキャナー（四隅検出・まとめ撮り） ---
function openNativeCamera() {
  window.__nativeCameraOpening = true;
  cameraInput.click();
  setTimeout(() => { window.__nativeCameraOpening = false; }, 500);
}

function handleCapturedFile(file) {
  // 電波が無い時は保存待ちに入れて、戻ったら自動で解析
  if (!navigator.onLine && window.ReceiptQueue) {
    ReceiptQueue.addImage(file, window.preExpenseTypeSelected);
    showToast('オフラインのため保存待ちに入れました。電波が戻ったら自動で解析します');
    return;
  }
  handleFile(file);
}

const cameraHeroBtn = cameraInput.closest('label');
if (cameraHeroBtn && window.ReceiptScanner) {
  cameraHeroBtn.addEventListener('click', (e) => {
    if (window.__nativeCameraOpening) return; // 標準カメラへのフォールバック時はそのまま通す
    e.preventDefault();
    ReceiptScanner.openScanner({
      onCapture: handleCapturedFile,
      onBatchCapture: (blob) => ReceiptQueue.addImage(blob, window.preExpenseTypeSelected),
      batchCount: () => ReceiptQueue.count(),
      onDone: () => {
        ReceiptQueue.render();
        const sec = document.getElementById('queueSection');
        if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
      },
      onFallback: openNativeCamera
    });
  });
}

// File inputs
cameraInput.addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  // 標準カメラで撮った写真も四隅を合わせて切り取る（HEICはそのまま従来処理）
  if (window.ReceiptScanner && !isHeic(f)) {
    try {
      const cropped = await ReceiptScanner.cropImageFile(f);
      cameraInput.value = '';
      if (cropped) handleCapturedFile(cropped);
      return;
    } catch (err) {
      console.warn('切り取りをスキップ', err);
    }
  }
  handleCapturedFile(f);
});

fileInput.addEventListener('change', (e) => {
  if (e.target.files[0]) handleFile(e.target.files[0]);
});

// --- 共有で届いた領収書（iPhoneの共有メニュー → ショートカット → GASの受付） ---
const inboxBox = document.getElementById('inboxBox'); // 共有・Chromeの「Save…→Drive」で届いた分
const inboxList = document.getElementById('inboxList');
const inboxCount = document.getElementById('inboxCount');

async function fetchInbox() {
  const gasUrl = getGasUrl();
  if (!gasUrl || !inboxBox || !navigator.onLine) return;
  try {
    const data = await gasGet({ action: 'inbox_list' });
    const sending = await ReceiptQueue.pendingInboxIds(); // 保存中のものは出さない
    const items = (data.items || []).filter(it => !sending.includes(it.id));
    inboxBox.classList.toggle('hidden', items.length === 0);
    inboxCount.textContent = items.length ? `${items.length}件` : '';
    inboxList.replaceChildren(...items.map((it) => {
      const row = document.createElement('div');
      row.className = 'inbox-item';
      row.dataset.id = it.id;
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'inbox-open';
      const nm = document.createElement('span'); nm.className = 'inbox-name'; nm.textContent = it.name;
      const at = document.createElement('span'); at.className = 'inbox-at'; at.textContent = it.receivedAt;
      open.append(nm, at);
      open.addEventListener('click', () => openInboxItem(it));
      const skip = document.createElement('button');
      skip.type = 'button';
      skip.className = 'inbox-skip';
      skip.setAttribute('aria-label', `${it.name} を経費の対象外にする`);
      skip.textContent = '対象外';
      skip.addEventListener('click', async () => {
        if (!confirm(`「${it.name}」を経費の対象外にします。\nファイルはDriveに残ります。`)) return;
        skip.disabled = true;
        try { await postRecord({ action: 'inbox_skip', id: it.id }); row.remove(); }
        catch (err) { showToast(err.message, 'error'); skip.disabled = false; }
        fetchInbox();
      });
      row.append(open, skip);
      return row;
    }));
  } catch (err) {
    console.warn('受付の取得に失敗', err);
  }
}

function hideInboxItem(id) {
  inboxList.querySelectorAll('.inbox-item').forEach(el => { if (el.dataset.id === id) el.remove(); });
  inboxBox.classList.toggle('hidden', !inboxList.children.length);
}

async function openInboxItem(it) {
  if (!requireSetup(true)) return;
  const run = ++runSeq;
  setPreview('');
  showWorking('Driveから読み込み中…');
  try {
    const data = await gasGet({ action: 'inbox_file', id: it.id });
    if (run !== runSeq) return;
    const bytes = Uint8Array.from(atob(data.base64), c => c.charCodeAt(0));
    // 原本はもうDriveにあるので、保存時は受付のファイルを年フォルダへ移すだけにする
    window.currentInboxId = it.id;
    window.currentSource = '電子取引';
    await handleFile(new File([bytes], data.name || 'receipt', { type: data.mediaType || '' }));
  } catch (err) {
    showToast(`読み込めませんでした: ${err.message}`, 'error');
    resetToUpload();
  }
}

fetchInbox();
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') fetchInbox(); });

// Remove image

function resetToUpload() {
  runSeq++;
  window.currentGmailId = null;
  window.currentInboxId = null;
  window.currentSource = null;
  window.queueEditingId = null;
  currentBase64 = null;
  currentMediaType = null;
  previewSection.classList.add('hidden');
  editSection.classList.add('hidden');
  analyzingIndicator.classList.add('hidden');
  const errEl = document.getElementById('analyzeError');
  if (errEl) errEl.classList.add('hidden');
  uploadSection.classList.remove('hidden');
  // メイン入力に戻す
  inputMain.classList.remove('hidden');
  inputAlt.classList.add('hidden');
  cameraInput.value = '';
  fileInput.value = '';
  setPreview('');
}

// --- レシート画像の解析 ---
const analyzeError = document.getElementById('analyzeError');
const analyzeErrorMsg = document.getElementById('analyzeErrorMsg');
const retryInfo = document.getElementById('retryInfo');

function isRetryableError(err) {
  if (err.noRetry) return false;
  // 通信エラー・混雑・サーバー側のエラーだけやり直す
  return !(err.status >= 400 && err.status < 500 && err.status !== 429);
}

async function analyzeReceipt() {
  const isPdfDoc = currentMediaType === 'application/pdf';
  if (!navigator.onLine && currentBase64 && !isPdfDoc && !window.queueEditingId) {
    const bin = Uint8Array.from(atob(currentBase64), c => c.charCodeAt(0));
    await ReceiptQueue.addImage(new Blob([bin], { type: currentMediaType || 'image/jpeg' }), window.preExpenseTypeSelected);
    showToast('電波がないので保存待ちに入れました。戻ったら自動で読み取ります');
    resetToUpload();
    return;
  }
  if (!requireSetup()) { resetToUpload(); return; }

  analyzeError.classList.add('hidden');
  retryInfo.classList.add('hidden');
  showWorking('AIが読み取り中…');

  const target = currentBase64; // 解析中に別の画像へ切り替わったら結果を捨てる
  const maxAttempts = 3;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      if (attempt > 1) {
        retryInfo.classList.remove('hidden');
        retryInfo.textContent = `${lastError.status === 429 ? '混雑中' : '通信エラー'}。やり直しています（${attempt}/${maxAttempts}）`;
      }
      const result = isPdfDoc
        ? await extractReceipt([{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: currentBase64 } }], '領収書PDF')
        : await callAnthropicForReceipt();
      if (currentBase64 !== target) return;
      analyzingIndicator.classList.add('hidden');
      populateForm(result);
      return;
    } catch (err) {
      if (currentBase64 !== target) return;
      console.error(`解析エラー (${attempt}回目):`, err);
      lastError = err;
      if (!isRetryableError(err) || attempt === maxAttempts) break;
      await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }
  // 画像は残したまま、やり直しか手入力を選べるようにする
  analyzingIndicator.classList.add('hidden');
  analyzeErrorMsg.textContent = `読み取れませんでした。${lastError?.message || ''}`;
  analyzeError.classList.remove('hidden');
}

document.getElementById('retryAnalyzeBtn').addEventListener('click', () => { if (currentBase64) analyzeReceipt(); });
document.getElementById('manualEntryBtn').addEventListener('click', () => {
  analyzeError.classList.add('hidden');
  populateForm({ store: '', date: todayStr(), amount: '', category: '雑費', taxRate: '不明', payment: '不明', invoice: '', memo: '', unsure: [] });
  storeInput.focus();
});

// --- 入力フォーム ---
const taxRateSelect = document.getElementById('taxRateSelect');
const paymentSelect = document.getElementById('paymentSelect');
const invoiceInput = document.getElementById('invoiceInput');
const expenseTypeSelect = document.getElementById('expenseTypeSelect');
const prorationInput = document.getElementById('prorationInput');
const currencySelect = document.getElementById('currencySelect');
const currencyConvertRow = document.getElementById('currencyConvertRow');
const exchangeRateInput = document.getElementById('exchangeRateInput');
const jpyAmountDisplay = document.getElementById('jpyAmountDisplay');
const dupWarning = document.getElementById('dupWarning');
const categoryHint = document.getElementById('categoryHint');
const paymentHint = document.getElementById('paymentHint');

const DEFAULT_RATES = { USD: 150, EUR: 163, GBP: 190, CNY: 21, KRW: 0.11, TWD: 4.7, THB: 4.3, MYR: 33, SGD: 112, HKD: 19 };

// 選択肢をボタンで並べる（中身は元の select のまま）
const chipRefreshers = [];
function chipify(select, labels = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'chips';
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', select.dataset.label || '');
  const btns = [...select.options].map(o => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = labels[o.value] || o.textContent;
    b.addEventListener('click', () => { select.value = o.value; select.dispatchEvent(new Event('change', { bubbles: true })); });
    wrap.appendChild(b);
    return [b, o.value];
  });
  const refresh = () => btns.forEach(([b, v]) => b.setAttribute('aria-pressed', String(select.value === v)));
  select.addEventListener('change', refresh);
  select.classList.add('visually-hidden');
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');
  select.after(wrap);
  chipRefreshers.push(refresh);
  refresh();
}
const refreshChips = () => chipRefreshers.forEach(f => f());

let printedTax = null; // { tax, amount }：レシートに印字された消費税額と、その時の合計

function getJpyAmount() {
  if (currencySelect.value === 'JPY') return Math.round(Number(amountInput.value) || 0);
  return Math.round((Number(amountInput.value) || 0) * (Number(exchangeRateInput.value) || 0));
}

function currentSplit(amount) {
  const usable = printedTax && currencySelect.value === 'JPY' && printedTax.amount === amount;
  return splitTax(amount, taxRateSelect.value, usable ? printedTax.tax : 0);
}

function updateCalc() {
  const foreign = currencySelect.value !== 'JPY';
  currencyConvertRow.classList.toggle('hidden', !foreign);
  if (foreign && !exchangeRateInput.value) exchangeRateInput.value = DEFAULT_RATES[currencySelect.value] || 1;
  const amount = getJpyAmount();
  jpyAmountDisplay.value = foreign ? amount : '';
  const et = expenseTypeSelect.value;
  document.getElementById('prorationRow').classList.toggle('hidden', et !== '按分');
  const { exTax, tax } = currentSplit(amount);
  const biz = Math.round(amount * prorationFor(et, prorationInput.value) / 100);
  document.getElementById('calcExTax').textContent = amount ? yen(exTax) : '—';
  document.getElementById('calcTax').textContent = amount ? yen(tax) : '—';
  document.getElementById('calcBusiness').textContent = amount ? yen(biz) : '—';
  saveBtn.textContent = !amount ? '金額を入れると保存できます'
    : et === '個人' ? `${yen(amount)} を個人の支出として保存` : `経費 ${yen(biz)} で保存`;
  saveBtn.disabled = !amount;
  updateDupWarning(amount);
}

function updateDupWarning(amount) {
  const d = dateInput.value;
  const hits = amount ? allRecords.filter(r => Number(r.amount) === amount && r.date === d) : [];
  dupWarning.classList.toggle('hidden', !hits.length);
  if (hits.length) dupWarning.textContent = `同じ日・同じ金額の記録があります（${hits[0].store}${hits.length > 1 ? ` ほか${hits.length - 1}件` : ''}）。二重登録でないか確かめてください`;
}

currencySelect.addEventListener('change', () => { exchangeRateInput.value = DEFAULT_RATES[currencySelect.value] || ''; updateCalc(); });
expenseTypeSelect.addEventListener('change', () => {
  if (expenseTypeSelect.value === '按分' && (prorationInput.value === '' || ['0', '100'].includes(prorationInput.value))) prorationInput.value = 50;
  updateCalc();
});
[exchangeRateInput, amountInput, prorationInput].forEach(el => el.addEventListener('input', updateCalc));
[taxRateSelect, dateInput].forEach(el => el.addEventListener('change', updateCalc));
// 直した項目の「要確認」は消す
document.getElementById('receiptForm').addEventListener('input', (e) => { const f = e.target.closest('.field'); if (f) f.classList.remove('unsure'); });

// 旧カテゴリ→勘定科目
const CATEGORY_MAP = { '食費': '会議費', '交通費': '旅費交通費', '消耗品': '消耗品費', '接待費': '接待交際費' };
function normCategory(c) {
  c = CATEGORY_MAP[c] || c;
  return CATEGORIES.includes(c) ? c : '雑費';
}

// --- 過去の記録から補う ---
const storeKey = (s) => String(s || '').normalize('NFKC').toLowerCase()
  .replace(/[（(].*?[）)]/g, '').replace(/株式会社|有限会社|合同会社/g, '').replace(/[\s・\-‐ー]/g, '');

// 同じ店の過去の記録で、いちばん多い勘定科目と支払方法（2件以上ある時だけ）
function habitFor(store) {
  const key = storeKey(store);
  if (key.length < 2) return {};
  const same = allRecords.filter(r => storeKey(r.store) === key);
  const top = (vals) => {
    const n = {};
    vals.forEach(v => { n[v] = (n[v] || 0) + 1; });
    const best = Object.entries(n).sort((a, b) => b[1] - a[1])[0];
    return best && best[1] >= 2 && best[1] > vals.length / 2 ? best[0] : '';
  };
  return {
    category: top(same.map(r => r.category).filter(c => CATEGORIES.includes(c))),
    payment: top(same.map(r => r.payment).filter(p => p && p !== '不明'))
  };
}

// AIの読み取り結果を、記録に使える値へそろえる
function refineResult(result) {
  const r = { ...result };
  r.category = normCategory(r.category);
  r.taxRate = TAX_RATES.includes(r.taxRate) ? r.taxRate : '不明';
  r.payment = PAYMENTS.includes(r.payment) ? r.payment : '不明';
  r.currency = CURRENCIES.includes(r.currency) ? r.currency : 'JPY';
  r.date = normDateStr(r.date) || todayStr();
  r.unsure = Array.isArray(r.unsure) ? r.unsure : [];
  r.hints = {};
  const h = habitFor(r.store);
  if (h.category && h.category !== r.category) { r.hints.category = `この店の過去の記録に合わせました（AIの判断は${r.category}）`; r.category = h.category; }
  if (r.payment === '不明' && h.payment) { r.hints.payment = 'レシートに記載がないので、この店の過去の記録に合わせました'; r.payment = h.payment; }
  return r;
}

function populateForm(result, fixed) {
  const r = fixed ? { unsure: [], hints: {}, currency: 'JPY', ...result } : refineResult(result);
  storeInput.value = r.store || '';
  dateInput.value = r.date;
  amountInput.value = r.amount || '';
  currencySelect.value = r.currency;
  exchangeRateInput.value = r.currency === 'JPY' ? '' : DEFAULT_RATES[r.currency];
  printedTax = Number(r.taxAmount) > 0 ? { tax: Number(r.taxAmount), amount: Math.round(Number(r.amount)) } : null;
  categorySelect.value = normCategory(r.category);
  taxRateSelect.value = r.taxRate || '不明';
  paymentSelect.value = r.payment || '不明';
  invoiceInput.value = r.invoice || '';
  memoInput.value = r.memo || '';
  const et = normExpenseType(fixed ? r.expenseType : window.preExpenseTypeSelected);
  expenseTypeSelect.value = et;
  prorationInput.value = prorationFor(et, fixed ? r.proration : 50);
  categoryHint.textContent = r.hints.category || '';
  paymentHint.textContent = r.hints.payment || (r.payment === '不明' ? 'レシートから読み取れませんでした。選んでください' : '');
  document.querySelectorAll('#receiptForm .field').forEach(f => {
    const k = f.dataset.field;
    f.classList.toggle('unsure', r.unsure.includes(k) || (k === 'payment' && r.payment === '不明') || (k === 'amount' && !r.amount));
  });
  document.getElementById('formDetails').open = ['taxRate', 'invoice'].some(k => r.unsure.includes(k));
  refreshChips();
  updateCalc();
  editSection.classList.remove('hidden');
  window.scrollTo({ top: 0 });
}

// --- 保存（すぐ次に進めるよう、保存待ちに入れて裏で送る） ---
receiptForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!getGasUrl()) { requireSetup(true); return; }
  const amount = getJpyAmount();
  if (!amount) { amountInput.focus(); return; }
  const et = expenseTypeSelect.value;
  const proration = prorationFor(et, prorationInput.value);
  let memo = memoInput.value.trim();
  if (currencySelect.value !== 'JPY') memo = `[${currencySelect.value} ${Number(amountInput.value) || 0} @${Number(exchangeRateInput.value) || 0}] ${memo}`.trim();
  const record = {
    date: dateInput.value, store: storeInput.value.trim(), amount,
    category: categorySelect.value, taxRate: taxRateSelect.value, payment: paymentSelect.value,
    invoice: invoiceInput.value.trim(), memo, expenseType: et, proration,
    ...currentSplit(amount), businessAmount: Math.round(amount * proration / 100)
  };
  if (window.currentGmailId) record.gmailId = window.currentGmailId;
  if (window.currentSource) record.source = window.currentSource;
  if (window.currentInboxId) record.inboxId = window.currentInboxId; // 原本は受付フォルダにある
  else if (currentBase64) { record.imageBase64 = currentBase64; record.imageMediaType = currentMediaType; }
  record.clientId = window.queueEditingId || ReceiptQueue.newId();

  saveBtn.disabled = true;
  try {
    await ReceiptQueue.addRecord(record); // 同じIDの保存待ちがあれば置き換わる
  } catch (err) {
    showToast(`端末に保存できませんでした: ${err.message}`, 'error');
    saveBtn.disabled = false;
    return;
  }
  if (record.inboxId) hideInboxItem(record.inboxId);
  resetToUpload();
  window.scrollTo({ top: 0 });
  showToast(navigator.onLine ? '保存しています…' : '電波が戻ったら自動で保存します');
  ReceiptQueue.processQueue();
});

// AIの結果 → 記録（まとめ撮り用。フォームと同じ計算）
function recordFromResult(result, expenseType) {
  const r = refineResult(result);
  const foreign = r.currency !== 'JPY';
  const rate = foreign ? (DEFAULT_RATES[r.currency] || 1) : 1;
  const amount = Math.round((Number(r.amount) || 0) * rate);
  const et = normExpenseType(expenseType);
  const proration = prorationFor(et, 50);
  return {
    date: r.date, store: r.store || '', amount, category: r.category, taxRate: r.taxRate,
    payment: r.payment, invoice: r.invoice || '',
    memo: foreign ? `[${r.currency} ${r.amount} @${rate}] ${r.memo || ''}`.trim() : (r.memo || ''),
    expenseType: et, proration, ...splitTax(amount, r.taxRate, foreign ? 0 : r.taxAmount),
    businessAmount: Math.round(amount * proration / 100)
  };
}

// 保存待ちの1件をフォームに読み込んで直す
function loadQueueItemIntoForm(item) {
  resetToUpload();
  showView('capture');
  window.queueEditingId = item.id;
  const rec = item.kind === 'record' ? item.record : null;
  currentBase64 = (rec ? rec.imageBase64 : item.imageBase64) || null;
  currentMediaType = (rec ? rec.imageMediaType : item.mediaType) || null;
  if (rec) { window.currentGmailId = rec.gmailId || null; window.currentInboxId = rec.inboxId || null; window.currentSource = rec.source || null; }
  setPreview(currentBase64 && currentMediaType !== 'application/pdf' ? `data:${currentMediaType};base64,${currentBase64}` : '');
  uploadSection.classList.add('hidden');
  previewSection.classList.remove('hidden');
  if (rec) populateForm(rec, true);
  else if (item.result) {
    const prev = window.preExpenseTypeSelected;
    window.preExpenseTypeSelected = item.expenseType || prev;
    populateForm(item.result);
    window.preExpenseTypeSelected = prev;
  } else analyzeReceipt();
}

window.App = {
  analyzeImage: (b64, mediaType) => getApiKey() ? callAnthropicForReceipt(b64, mediaType)
    : Promise.reject(Object.assign(new Error('APIキーが未設定です'), { status: 401 })),
  recordFromResult, postRecord, loadQueueItemIntoForm, getApiKey, getGasUrl,
  onSent: (record, res) => {
    if (res.warning) showToast(res.warning, 'error');
    else showToast(`保存しました　${record.store || ''} ${yen(record.amount)}`);
    scheduleRefresh();
    if (record.inboxId) fetchInbox();
  }
};

cancelBtn.addEventListener('click', resetToUpload);
['stopAnalyzeBtn', 'giveUpBtn'].forEach(id => document.getElementById(id).addEventListener('click', resetToUpload));

// --- 画面の切り替え（撮影・一覧・集計） ---
const viewScroll = {};
let currentView = 'capture';
function showView(name) {
  if (name !== currentView) viewScroll[currentView] = window.scrollY;
  const changed = name !== currentView;
  currentView = name;
  document.querySelectorAll('[data-view]').forEach(v => v.classList.toggle('hidden', v.dataset.view !== name));
  document.querySelectorAll('.nav-btn').forEach(b => {
    if (b.dataset.go === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  if (changed) window.scrollTo(0, viewScroll[name] || 0);
  if (name === 'report') refreshTabView();
}
document.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => showView(b.dataset.go)));

// 入力中はほかの画面の部品を隠して、保存ボタンに集中できるようにする
function syncEditing() {
  document.body.classList.toggle('is-editing', !previewSection.classList.contains('hidden') || !editSection.classList.contains('hidden'));
}
[previewSection, editSection].forEach(el => new MutationObserver(syncEditing).observe(el, { attributes: true, attributeFilter: ['class'] }));

// 画像を大きく見る
const zoomBox = document.getElementById('zoomBox');
const zoomImage = document.getElementById('zoomImage');
document.getElementById('zoomBtn').addEventListener('click', () => {
  zoomImage.src = previewImage.src;
  zoomImage.classList.remove('large');
  zoomBox.classList.remove('hidden');
});
zoomImage.addEventListener('click', (e) => { e.stopPropagation(); zoomImage.classList.toggle('large'); });
zoomBox.addEventListener('click', () => zoomBox.classList.add('hidden'));

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function formatDate(d) { return normDateStr(d).replace(/-/g, '/') || String(d || ''); }
const monthLabel = (ym) => `${ym.slice(0, 4)}年${Number(ym.slice(5, 7))}月`;
const dayLabel = (d) => { const x = new Date(d + 'T00:00:00'); return isNaN(x) ? '日付なし' : `${x.getMonth() + 1}/${x.getDate()}（${'日月火水木金土'[x.getDay()]}）`; };

// --- スプレッドシートの記録 ---
const allHistoryList = document.getElementById('allHistoryList');
const allHistoryCount = document.getElementById('allHistoryCount');
const historySummary = document.getElementById('historySummary');
const refreshHistoryBtn = document.getElementById('refreshHistoryBtn');
const filterCategory = document.getElementById('filterCategory');
const filterMonth = document.getElementById('filterMonth');
const filterCheck = document.getElementById('filterCheck');
const sheetLink = document.getElementById('sheetLink');
const RECORDS_CACHE = 'receipt_records_cache';

let allRecords = [];
let lastFetched = 0;
let fetching = null;

function updateSheetLink() {
  const sheetUrl = localStorage.getItem('receipt_sheet_url') || '';
  sheetLink.classList.toggle('hidden', !sheetUrl);
  if (sheetUrl) sheetLink.href = sheetUrl;
}

// 「確認してほしい記録」の理由。空なら問題なし
const ISSUE_OK = 'receipt_issue_ok'; // 「このままでよい」と答えた受付ID
const okIds = () => { try { return JSON.parse(localStorage.getItem(ISSUE_OK) || '[]'); } catch (_) { return []; } };
function markIssues(records) {
  const accepted = new Set(okIds());
  const seen = {};
  const key = r => `${r.date}|${r.amount}|${storeKey(r.store)}`;
  records.forEach(r => { seen[key(r)] = (seen[key(r)] || 0) + 1; });
  const today = todayStr();
  records.forEach(r => {
    const list = [];
    if (!['事業', '按分', '個人'].includes(r.expenseType)) list.push('経費区分が空欄');
    if (r.expenseType !== '個人') {
      if (seen[key(r)] > 1) list.push('重複かも');
      if (!r.payment || r.payment === '不明') list.push('支払方法が不明');
    }
    if (!r.date || r.date > today) list.push('日付を確認');
    if (String(r.driveUrl || '').includes('失敗')) list.push('原本が未保存');
    r.issues = r.id && accepted.has(r.id) ? [] : list;
  });
  return records;
}

function setRecords(raw) {
  allRecords = markIssues((raw || []).map(r => ({
    ...r, date: normDateStr(r.date), amount: Number(r.amount) || 0, expenseType: r.expenseType === '家事按分' ? '按分' : r.expenseType
  })).sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  renderEverything();
}

function renderEverything() {
  fillMonthFilter();
  applyFilters();
  renderHome();
  if (currentView === 'report') refreshTabView();
}

async function fetchAllHistory() {
  if (!getGasUrl()) { allHistoryList.innerHTML = '<p class="history-empty">右上の設定で、スプレッドシートとつないでください</p>'; return; }
  if (fetching) return fetching;
  refreshHistoryBtn.classList.add('is-busy');
  if (!allRecords.length) allHistoryList.innerHTML = '<p class="history-empty is-loading">読み込み中…</p>';
  fetching = (async () => {
    try {
      const data = await gasGet({ action: 'records' });
      lastFetched = Date.now();
      setRecords(data.records);
      try { localStorage.setItem(RECORDS_CACHE, JSON.stringify(data.records)); } catch (_) {}
      document.getElementById('staleNote').classList.add('hidden');
    } catch (err) {
      console.error('履歴取得エラー:', err);
      const note = document.getElementById('staleNote');
      note.textContent = allRecords.length ? `最新を取得できませんでした。前回の内容を表示しています（${err.message}）` : '';
      note.classList.toggle('hidden', !allRecords.length);
      if (!allRecords.length) allHistoryList.innerHTML = `<p class="history-empty">一覧を取得できませんでした。${escapeHtml(err.message)}</p>`;
    } finally {
      fetching = null;
      refreshHistoryBtn.classList.remove('is-busy');
    }
  })();
  return fetching;
}

let refreshTimer = null;
function scheduleRefresh() { clearTimeout(refreshTimer); refreshTimer = setTimeout(fetchAllHistory, 600); }

// --- 撮影画面：今月の合計・最近の記録・確認が必要な件数 ---
function renderHome() {
  const ym = todayStr().slice(0, 7);
  const month = allRecords.filter(r => r.date.startsWith(ym));
  document.getElementById('homeMonth').textContent = `${Number(ym.slice(5))}月の経費`;
  document.getElementById('homeTotal').textContent = yen(month.reduce((s, r) => s + bizAmount(r), 0));
  document.getElementById('homeCount').textContent = `${month.length}件`;
  const nCheck = allRecords.filter(r => r.issues.length).length;
  const checkBtn = document.getElementById('homeCheckBtn');
  checkBtn.classList.toggle('hidden', !nCheck);
  document.getElementById('homeCheckCount').textContent = `${nCheck}件`;
  const recent = [...allRecords].sort((a, b) => stampValue(b.createdAt) - stampValue(a.createdAt)).slice(0, 4);
  document.getElementById('recentSection').classList.toggle('hidden', !recent.length);
  const list = document.getElementById('recentList');
  list.innerHTML = recent.map((r, i) => recordRow(r, i, true)).join('');
  bindRows(list, recent);
}
function stampValue(s) {
  const m = String(s || '').match(/(\d{4})\/(\d+)\/(\d+) (\d+):(\d+):(\d+)/);
  return m ? new Date(m[1], m[2] - 1, m[3], m[4], m[5], m[6]).getTime() : 0;
}
document.getElementById('homeCheckBtn').addEventListener('click', () => {
  clearFilters();
  filterCheck.setAttribute('aria-pressed', 'true');
  applyFilters();
  viewScroll.list = 0;
  showView('list');
});

// --- 1件の行 ---
function recordRow(r, idx, withDate) {
  const biz = bizAmount(r);
  const sub = [withDate ? dayLabel(r.date) : '', r.category, !withDate && r.payment && r.payment !== '不明' ? r.payment : ''].filter(Boolean).map(escapeHtml);
  const note = r.expenseType === '個人' ? '個人' : biz !== r.amount ? `経費 ${yen(biz)}` : '';
  return `<button type="button" class="row${r.expenseType === '個人' ? ' is-private' : ''}" data-ridx="${idx}">
    <span class="row-main"><span class="row-store">${escapeHtml(r.store || '（店名なし）')}</span>
      <span class="row-sub">${sub.map(t => `<span>${t}</span>`).join('')}${r.driveUrl && !r.issues.includes('原本が未保存') ? '<span class="row-doc">原本あり</span>' : ''}</span>
      ${r.issues.length ? `<span class="row-issues">${r.issues.map(escapeHtml).join('、')}</span>` : ''}</span>
    <span class="row-amt"><span class="num">${yen(r.amount)}</span>${note ? `<small>${note}</small>` : ''}</span>
  </button>`;
}
function bindRows(root, records) {
  root.querySelectorAll('.row').forEach(el => el.addEventListener('click', () => openEditModal(records[Number(el.dataset.ridx)])));
}

// --- 一覧：検索と絞り込み ---
const FILTER_IDS = ['filterStore', 'filterAmountMin', 'filterAmountMax', 'filterFrom', 'filterTo'];
const fv = (id) => document.getElementById(id).value;

function fillMonthFilter() {
  const cur = filterMonth.value;
  const months = [...new Set(allRecords.map(r => r.date.slice(0, 7)).filter(Boolean))].sort().reverse();
  filterMonth.innerHTML = '<option value="">すべての月</option>' + months.map(m => `<option value="${m}">${monthLabel(m)}</option>`).join('');
  filterMonth.value = months.includes(cur) ? cur : '';
}

function clearFilters() {
  FILTER_IDS.forEach(id => { document.getElementById(id).value = ''; });
  filterCategory.value = ''; filterMonth.value = '';
  filterCheck.setAttribute('aria-pressed', 'false');
}

function applyFilters() {
  // 電子帳簿保存法の検索要件：取引先・金額の範囲・日付の範囲
  const q = fv('filterStore').trim().toLowerCase();
  const min = fv('filterAmountMin'), max = fv('filterAmountMax'), from = fv('filterFrom'), to = fv('filterTo');
  const cat = filterCategory.value, month = filterMonth.value, check = filterCheck.getAttribute('aria-pressed') === 'true';
  const out = allRecords.filter(r =>
    (!cat || r.category === cat) && (!month || r.date.startsWith(month)) && (!check || r.issues.length)
    && (!q || `${r.store} ${r.memo} ${r.id || ''}`.toLowerCase().includes(q))
    && (min === '' || r.amount >= Number(min)) && (max === '' || r.amount <= Number(max))
    && (!from || r.date >= from) && (!to || r.date <= to));
  filterCheck.textContent = `要確認 ${allRecords.filter(r => r.issues.length).length}`;
  const any = q || min || max || from || to || cat || month || check;
  document.getElementById('filterClearBtn').classList.toggle('hidden', !any);
  renderAllHistory(out);
}

function renderAllHistory(records) {
  allHistoryCount.textContent = records.length ? `${records.length}件` : '';
  historySummary.textContent = records.length ? `経費 ${yen(records.reduce((s, r) => s + bizAmount(r), 0))}` : '';
  if (!records.length) {
    allHistoryList.innerHTML = `<p class="history-empty">${allRecords.length ? '条件に合う記録がありません' : 'まだ記録がありません'}</p>`;
    return;
  }
  let html = '', ym = null, day = null;
  const monthSum = {};
  records.forEach(r => { const m = r.date.slice(0, 7); monthSum[m] = (monthSum[m] || 0) + bizAmount(r); });
  records.forEach((r, i) => {
    const m = r.date.slice(0, 7);
    if (m !== ym) { html += `${ym !== null ? '</div>' : ''}<h3 class="month-head"><span>${m ? monthLabel(m) : '日付なし'}</span><span class="num">${yen(monthSum[m])}</span></h3><div class="rows">`; ym = m; day = null; }
    if (r.date !== day) { html += `<div class="day-head">${dayLabel(r.date)}</div>`; day = r.date; }
    html += recordRow(r, i, false);
  });
  allHistoryList.innerHTML = html + '</div>';
  bindRows(allHistoryList, records);
}

refreshHistoryBtn.addEventListener('click', fetchAllHistory);
[filterCategory, filterMonth].forEach(el => el.addEventListener('change', applyFilters));
filterCheck.addEventListener('click', () => { filterCheck.setAttribute('aria-pressed', String(filterCheck.getAttribute('aria-pressed') !== 'true')); applyFilters(); });
FILTER_IDS.forEach(id => document.getElementById(id).addEventListener('input', applyFilters));
document.getElementById('filterClearBtn').addEventListener('click', () => { clearFilters(); applyFilters(); });

// --- 集計 ---
const tabBtns = document.querySelectorAll('.tab-btn');
let currentTab = 'monthly';
tabBtns.forEach(btn => btn.addEventListener('click', () => {
  currentTab = btn.dataset.tab;
  tabBtns.forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
  document.querySelectorAll('.tab-content').forEach(c => c.classList.toggle('active', c.dataset.tab === currentTab));
  refreshTabView();
}));

function refreshTabView() {
  ({ monthly: () => renderPeriod('monthlyView', 7, monthLabel), yearly: () => renderPeriod('yearlyView', 4, y => `${y}年`), journal: renderJournalView, audit: renderAuditView })[currentTab]();
}

// 月別・年別：経費に入る金額で集計し、科目の内訳を帯で見せる
function renderPeriod(id, len, label) {
  const box = document.getElementById(id);
  const cat = len === 7 ? document.getElementById('filterCategoryMonthly').value : '';
  const groups = {};
  allRecords.forEach(r => {
    const k = r.date.slice(0, len);
    if (!k || (cat && r.category !== cat)) return;
    const g = groups[k] || (groups[k] = { total: 0, paid: 0, cats: {}, recs: [] });
    const b = bizAmount(r);
    g.total += b; g.paid += r.amount; g.recs.push(r);
    if (b) g.cats[r.category] = (g.cats[r.category] || 0) + b;
  });
  const keys = Object.keys(groups).sort().reverse();
  if (!keys.length) { box.innerHTML = '<p class="history-empty">まだ記録がありません</p>'; return; }
  const max = Math.max(...keys.map(k => groups[k].total), 1);
  const open = new Set([...box.querySelectorAll('details[open]')].map(d => d.dataset.key));
  box.innerHTML = keys.map(k => {
    const g = groups[k];
    const cats = Object.entries(g.cats).sort((a, b) => b[1] - a[1]);
    return `<details class="period" data-key="${k}"${open.has(k) ? ' open' : ''}>
      <summary><span class="period-name">${label(k)}</span><span class="period-total num">${yen(g.total)}</span>
        <span class="period-bar"><i style="width:${(g.total / max * 100).toFixed(1)}%"></i></span>
        <span class="period-sub">${g.recs.length}件${g.paid !== g.total ? `、支払総額 ${yen(g.paid)}` : ''}</span></summary>
      <div class="period-cats">${cats.map(([c, v]) => `<div><span>${escapeHtml(c)}</span><span class="num">${yen(v)}</span><span class="num pct">${Math.round(v / g.total * 100)}%</span></div>`).join('') || '<div><span>経費に入る記録はありません</span></div>'}</div>
      <div class="rows">${g.recs.map((r, i) => recordRow(r, i, true)).join('')}</div>
    </details>`;
  }).join('');
  box.querySelectorAll('details').forEach(d => bindRows(d, groups[d.dataset.key].recs));
}
document.getElementById('filterCategoryMonthly').addEventListener('change', refreshTabView);

// --- 変更ログ（登録・訂正・削除の履歴）と原本の点検 ---
async function renderAuditView() {
  const el = document.getElementById('auditView');
  el.innerHTML = '<p class="history-empty is-loading">読み込み中…</p>';
  try {
    const data = await gasGet({ action: 'audit' });
    if (!data.logs.length) { el.innerHTML = '<p class="history-empty">まだ履歴がありません</p>'; return; }
    const FIELD = { date: '日付', store: '店舗名', amount: '金額', category: '科目', taxRate: '税区分', payment: '支払', invoice: 'インボイス', memo: 'メモ', expenseType: '区分', proration: '按分' };
    el.innerHTML = data.logs.map(l => {
      let diff = '';
      if (l.action === '訂正' && l.before && l.after) {
        try {
          const b = JSON.parse(l.before), a = JSON.parse(l.after);
          diff = Object.keys(FIELD).filter(k => String(b[k] ?? '') !== String(a[k] ?? ''))
            .map(k => `<div class="audit-diff">${FIELD[k]}: <s>${escapeHtml(b[k])}</s> → ${escapeHtml(a[k])}</div>`).join('');
        } catch (_) {}
      }
      return `<div class="audit-item"><div class="audit-head"><span class="audit-act a-${escapeHtml(l.action)}">${escapeHtml(l.action)}</span>
        <span>${escapeHtml(l.store)}</span><b class="num">${yen(l.amount)}</b></div>${diff}
        <div class="audit-at num">${escapeHtml(l.at)}${l.id ? `　${escapeHtml(l.id)}` : ''}</div></div>`;
    }).join('');
  } catch (err) {
    el.innerHTML = `<p class="history-empty">変更ログを取得できませんでした。${escapeHtml(err.message)}</p>`;
  }
}

document.getElementById('verifyBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget, out = document.getElementById('verifyResult');
  btn.disabled = true;
  out.textContent = '点検中…';
  try {
    let offset = 0, total = 0;
    const problems = [];
    do {
      const d = await gasGet({ action: 'verify', offset });
      total = d.total; offset = d.next; problems.push(...d.problems);
      if (offset != null) out.textContent = `点検中… ${offset}/${total}件`;
    } while (offset != null);
    out.innerHTML = !total ? '点検できる原本がまだありません（12/26以降に保存した分から対象です）'
      : !problems.length ? `${total}件すべて、保存した時の中身のままです`
        : `${problems.length}件に問題があります<br>` + problems.map(p => `${escapeHtml(formatDate(p.date))} ${escapeHtml(p.store)} ${yen(p.amount)}：${escapeHtml(p.reason)}`).join('<br>');
  } catch (err) {
    out.textContent = `点検できませんでした。${err.message}`;
  } finally { btn.disabled = false; }
});

// --- CSV取込 ---
const csvFileInput = document.getElementById('csvFileInput');
const csvPreview = document.getElementById('csvPreview');
const csvPreviewContent = document.getElementById('csvPreviewContent');
const csvImportBtn = document.getElementById('csvImportBtn');
let csvLines = [];

csvFileInput.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const buf = await file.arrayBuffer();
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch (_) { text = new TextDecoder('shift_jis').decode(buf); } // カード会社のCSVはShift_JISが多い
  csvLines = text.split(/\r?\n/).filter(l => l.trim());
  if (csvLines.length < 2) { showToast('CSVに明細がありません', 'error'); return; }
  csvPreviewContent.innerHTML = `<p class="csv-count">${csvLines.length - 1}行を読み込みました</p>` + csvLines.slice(0, 5).map(l => `<div class="csv-line">${escapeHtml(l)}</div>`).join('');
  csvPreview.classList.remove('hidden');
});

const CSV_CHUNK = 40;
csvImportBtn.addEventListener('click', async () => {
  if (csvLines.length < 2 || !requireSetup(true)) return;
  csvImportBtn.disabled = true;
  const label = csvImportBtn.textContent;
  try {
    const [header, ...rows] = csvLines;
    const found = [];
    for (let i = 0; i < rows.length; i += CSV_CHUNK) { // 長い明細でも後ろが切れないように分けて読む
      csvImportBtn.textContent = `AIが分類中… ${Math.min(i + CSV_CHUNK, rows.length)}/${rows.length}行`;
      const part = await askClaude(`クレジットカードや銀行の明細CSVです。支払いの行をJSON配列だけで返してください。返金・入金・合計・見出しの行は除きます。
形式: [{"date":"YYYY-MM-DD","store":"利用先","amount":正の整数,"category":"勘定科目"}]
勘定科目は ${CATEGORIES.join(' / ')} のどれか。${categoryRules()}
今日は${todayStr()}です。

<csv>
${[header, ...rows.slice(i, i + CSV_CHUNK)].join('\n')}
</csv>`, { maxTokens: 12000 });
      if (Array.isArray(part)) found.push(...part);
    }
    const recs = found.filter(r => Number(r.amount) > 0);
    if (!recs.length) throw new Error('支払いの行が見つかりませんでした');
    const fresh = recs.filter(r => !allRecords.some(a => a.date === normDateStr(r.date) && a.amount === Math.round(Number(r.amount))));
    const skipped = recs.length - fresh.length;
    if (!fresh.length) { showToast(`${recs.length}件とも、同じ日付・金額の記録がもうあります`); return; }
    if (!confirm(`${fresh.length}件を事業の経費として登録します。${skipped ? `\n同じ日付・金額の記録がある${skipped}件は除きます。` : ''}`)) return;
    for (const r of fresh) {
      const record = recordFromResult({ ...r, taxRate: '不明', payment: 'クレジットカード' }, '事業');
      record.clientId = ReceiptQueue.newId();
      await ReceiptQueue.addRecord(record);
    }
    csvPreview.classList.add('hidden');
    csvLines = []; csvFileInput.value = '';
    resetToUpload();
    ReceiptQueue.processQueue();
  } catch (err) {
    console.error('CSVインポートエラー:', err);
    showToast('取り込めませんでした: ' + err.message, 'error');
  } finally {
    csvImportBtn.disabled = false;
    csvImportBtn.textContent = label;
  }
});

// --- 記録の編集・削除 ---
const editModal = document.getElementById('editModal');
const editSaveBtn = document.getElementById('editSaveBtn');
const editDeleteBtn = document.getElementById('editDeleteBtn');
const ed = (id) => document.getElementById('edit' + id);
let editingRecord = null;
let editingWeeklyIdx = -1;

function fillEditForm(r) {
  ed('Store').value = r.store || '';
  ed('Date').value = normDateStr(r.date);
  ed('Amount').value = r.amount || '';
  ed('Category').value = normCategory(r.category);
  ed('Payment').value = PAYMENTS.includes(r.payment) ? r.payment : '不明';
  ed('TaxRate').value = TAX_RATES.includes(r.taxRate) ? r.taxRate : '不明';
  ed('Invoice').value = r.invoice || '';
  ed('Memo').value = r.memo || '';
  const et = normExpenseType(r.expenseType);
  ed('ExpenseType').value = et;
  ed('Proration').value = prorationFor(et, parseInt(r.proration, 10));
  syncEditProration();
  refreshChips();
}
function syncEditProration() { document.getElementById('editProrationRow').classList.toggle('hidden', ed('ExpenseType').value !== '按分'); }
ed('ExpenseType').addEventListener('change', () => {
  if (ed('ExpenseType').value === '按分' && ['0', '100', ''].includes(ed('Proration').value)) ed('Proration').value = 50;
  syncEditProration();
});

function readEditForm() {
  const amount = Math.round(Number(ed('Amount').value) || 0);
  const expenseType = ed('ExpenseType').value;
  const proration = prorationFor(expenseType, ed('Proration').value);
  return {
    date: ed('Date').value, store: ed('Store').value.trim(), amount, category: ed('Category').value,
    taxRate: ed('TaxRate').value, payment: ed('Payment').value, invoice: ed('Invoice').value.trim(), memo: ed('Memo').value.trim(),
    expenseType, proration, businessAmount: Math.round(amount * proration / 100)
  };
}

function openEditModal(record) {
  editingRecord = record;
  editingWeeklyIdx = -1;
  document.getElementById('editTitle').textContent = '記録を直す';
  editSaveBtn.textContent = '変更を保存';
  editDeleteBtn.textContent = '削除';
  fillEditForm(record);
  const issues = document.getElementById('editIssues');
  issues.querySelector('span').textContent = (record.issues || []).join('、');
  issues.classList.toggle('hidden', !(record.issues || []).length);
  const docs = document.getElementById('editDocs');
  const urls = String(record.driveUrl || '').split(' ').filter(u => /^https:\/\//.test(u));
  docs.innerHTML = urls.map((u, i) => `<a class="btn btn-secondary btn-sm" href="${escapeHtml(u)}" target="_blank" rel="noopener">原本を見る${urls.length > 1 ? i + 1 : ''}</a>`).join('')
    + `<span class="edit-id num">${escapeHtml(record.id || '')}</span>`;
  editModal.classList.remove('hidden');
}

document.getElementById('issueOkBtn').addEventListener('click', () => {
  if (!editingRecord || !editingRecord.id) return;
  localStorage.setItem(ISSUE_OK, JSON.stringify([...okIds(), editingRecord.id]));
  closeEditModal();
  markIssues(allRecords);
  renderEverything();
});

function openWeeklyEdit(idx) {
  editingRecord = null;
  editingWeeklyIdx = idx;
  document.getElementById('editTitle').textContent = '取り込む内容を直す';
  editSaveBtn.textContent = '反映';
  editDeleteBtn.textContent = 'やめる';
  fillEditForm({ expenseType: '事業', ...weeklyCandidates[idx] });
  document.getElementById('editIssues').classList.add('hidden');
  document.getElementById('editDocs').innerHTML = '';
  editModal.classList.remove('hidden');
}

const closeEditModal = () => editModal.classList.add('hidden');
document.getElementById('closeEditModalBtn').addEventListener('click', closeEditModal);
editModal.addEventListener('click', (e) => { if (e.target === editModal) closeEditModal(); });

// 受付IDで1件を指定する（同じ日・同じ店・同じ金額があっても取り違えない）
const recordRef = (r) => ({ id: r.id || undefined, date: r.date, store: String(r.store), amount: r.amount });

async function changeRecord(btn, busyText, payload, done) {
  const label = btn.textContent;
  editSaveBtn.disabled = editDeleteBtn.disabled = true;
  btn.textContent = busyText;
  try {
    await postRecord(payload);
    closeEditModal();
    showToast(done);
    await fetchAllHistory();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.textContent = label;
    editSaveBtn.disabled = editDeleteBtn.disabled = false;
  }
}

editSaveBtn.addEventListener('click', () => {
  const u = readEditForm();
  if (!u.date || !u.amount) { showToast('日付と金額を入れてください', 'error'); return; }
  if (editingWeeklyIdx >= 0) {
    Object.assign(weeklyCandidates[editingWeeklyIdx], u);
    closeEditModal();
    renderWeeklyList();
    return;
  }
  const r = editingRecord;
  // 金額と税区分を変えていなければ、レシートどおりの消費税額を保つ
  const same = u.amount === r.amount && u.taxRate === (TAX_RATES.includes(r.taxRate) ? r.taxRate : '不明');
  Object.assign(u, same ? { exTax: Number(r.exTax) || 0, tax: Number(r.tax) || 0 } : splitTax(u.amount, u.taxRate, 0));
  changeRecord(editSaveBtn, '保存中…', { action: 'update', ...recordRef(r), updated: u }, '変更を保存しました');
});

editDeleteBtn.addEventListener('click', () => {
  if (editingWeeklyIdx >= 0) { closeEditModal(); return; }
  if (!confirm('この記録を一覧から削除しますか？\n削除前の内容は変更ログに、原本はDriveに残ります。')) return;
  changeRecord(editDeleteBtn, '削除中…', { action: 'delete', ...recordRef(editingRecord) }, '削除しました');
});

// --- 仕訳帳 ---
const PAYMENT_ACCOUNT_MAP = { '現金': '現金', 'クレジットカード': '未払金', '電子マネー': '現金', 'QRコード決済': '現金', '銀行振込': '普通預金', 'その他': '現金', '不明': '現金' };
const journalYear = document.getElementById('journalYear');
const journalPreview = document.getElementById('journalPreview');

function journalEntries(year) {
  return allRecords.filter(r => r.date.startsWith(year) && bizAmount(r) > 0) // 私用（0円）は仕訳に出さない
    .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
    .map(r => ({ date: formatDate(r.date), debit: r.category || '雑費', amount: bizAmount(r), credit: PAYMENT_ACCOUNT_MAP[r.payment] || '現金', memo: `${r.store || ''}${r.memo ? ' ' + r.memo : ''}`, id: r.id || '' }));
}

function renderJournalView() {
  const years = [...new Set(allRecords.map(r => r.date.slice(0, 4)).filter(Boolean))].sort().reverse();
  const cur = journalYear.value;
  journalYear.innerHTML = years.map(y => `<option value="${y}">${y}年</option>`).join('');
  journalYear.value = years.includes(cur) ? cur : (years[0] || '');
  const entries = journalYear.value ? journalEntries(journalYear.value) : [];
  if (!entries.length) { journalPreview.innerHTML = '<p class="history-empty">仕訳にする記録がありません</p>'; return; }
  const total = entries.reduce((s, e) => s + e.amount, 0);
  journalPreview.innerHTML = `<div class="table-scroll"><table class="journal-table">
    <thead><tr><th>日付</th><th>借方</th><th>貸方</th><th class="amount">金額</th><th>摘要</th></tr></thead>
    <tbody>${entries.map(e => `<tr><td class="num">${escapeHtml(e.date)}</td><td>${escapeHtml(e.debit)}</td><td>${escapeHtml(e.credit)}</td><td class="amount num">${yen(e.amount)}</td><td class="memo">${escapeHtml(e.memo)}</td></tr>`).join('')}</tbody>
    <tfoot><tr><td colspan="3">合計 ${entries.length}件</td><td class="amount num">${yen(total)}</td><td></td></tr></tfoot></table></div>`;
}
journalYear.addEventListener('change', renderJournalView);

document.getElementById('journalCsvBtn').addEventListener('click', () => {
  const year = journalYear.value;
  const entries = year ? journalEntries(year) : [];
  if (!entries.length) { showToast('仕訳にする記録がありません', 'error'); return; }
  const cell = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const csv = '\uFEFF日付,借方科目,借方金額,貸方科目,貸方金額,摘要,受付ID\n'
    + entries.map(e => [e.date, e.debit, e.amount, e.credit, e.amount, cell(e.memo), e.id].join(',')).join('\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `仕訳帳_${year}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

// --- 起動 ---
chipify(paymentSelect);
chipify(expenseTypeSelect, { '事業': '事業', '按分': '家事按分', '個人': '個人' });
chipify(document.getElementById('editPayment'));
chipify(document.getElementById('editExpenseType'), { '事業': '事業', '按分': '家事按分', '個人': '個人' });
updateSheetLink();
// 前回の内容をすぐ出してから、最新を取りに行く
try { const c = JSON.parse(localStorage.getItem(RECORDS_CACHE) || 'null'); if (Array.isArray(c)) setRecords(c); } catch (_) {}
if (!allRecords.length) renderEverything();
fetchAllHistory();
document.addEventListener('visibilitychange', () => { if (!document.hidden && getGasUrl() && Date.now() - lastFetched > 60000) fetchAllHistory(); });

// --- Service Worker + 自動更新検出 ---
function showUpdateBanner(newWorker) {
  // 既に表示中なら何もしない
  if (document.getElementById('updateBanner')) return;
  const banner = document.createElement('div');
  banner.id = 'updateBanner';
  banner.className = 'update-banner';
  banner.innerHTML = `
    <span class="update-banner-text">新しいバージョンがあります</span>
    <button class="update-banner-btn" id="updateBannerBtn">更新</button>
    <button class="update-banner-close" id="updateBannerClose" aria-label="閉じる">&times;</button>
  `;
  document.body.appendChild(banner);
  document.getElementById('updateBannerBtn').addEventListener('click', () => {
    if (newWorker) newWorker.postMessage({ type: 'SKIP_WAITING' });
  });
  document.getElementById('updateBannerClose').addEventListener('click', () => banner.remove());
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').then(reg => {
    // 起動時に更新チェック
    reg.update().catch(() => {});
    // フォアグラウンド復帰時に再チェック（PWAでホーム画面から開いた時にも）
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) reg.update().catch(() => {});
    });
    // 5分ごとに更新チェック
    setInterval(() => reg.update().catch(() => {}), 5 * 60 * 1000);
    // 新SW検出
    reg.addEventListener('updatefound', () => {
      const newWorker = reg.installing;
      if (!newWorker) return;
      newWorker.addEventListener('statechange', () => {
        if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
          // 作業中でなければ自動で切り替え、入力途中ならバナーで知らせる
          const busy = !previewSection.classList.contains('hidden') || document.body.classList.contains('scanner-open')
            || !editModal.classList.contains('hidden') || !settingsModal.classList.contains('hidden');
          if (busy) showUpdateBanner(newWorker);
          else newWorker.postMessage({ type: 'SKIP_WAITING' });
        }
      });
    });
    // 新SWが制御を取得 → 自動リロード
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloaded) return;
      reloaded = true;
      window.location.reload();
    });
  }).catch(() => {});
}

// --- まとめ撮り・保存待ちキュー ---
if (window.ReceiptQueue) ReceiptQueue.init();
