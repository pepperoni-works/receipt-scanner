// =============================================================
// queue.js — まとめ撮り と 電波がない時の保存待ち
//   ・撮った画像／保存し損ねた記録を iPhone 内（IndexedDB）に溜める
//   ・電波があれば順番にAI解析 → 「確認待ち」に並ぶ → まとめて保存
//   ・確認済みで送れなかった記録は、電波が戻ったら自動で送信
//   ※ iPhoneのWebアプリはバックグラウンドで動けないので、送信はアプリを開いている間に行われる
// 依存（app.js が window.App に用意）:
//   analyzeImage(b64, mediaType) / recordFromResult(result, expenseType) / postRecord(record)
//   loadQueueItemIntoForm(item) / getApiKey() / getGasUrl()
// =============================================================
(function () {
  'use strict';

  const DB_NAME = 'receipt-scanner';
  const STORE = 'queue';
  let dbp = null;

  function db() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }

  async function tx(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(STORE, mode);
      const st = t.objectStore(STORE);
      let out;
      Promise.resolve(fn(st)).then(v => { out = v; });
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }
  const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

  const putItem = (item) => tx('readwrite', st => { st.put(item); });
  const deleteItem = (id) => tx('readwrite', st => { st.delete(id); });
  const getItem = (id) => tx('readonly', st => reqP(st.get(id)));
  const allItems = () => tx('readonly', st => reqP(st.getAll())).then(a => (a || []).sort((x, y) => x.createdAt - y.createdAt));

  // 送り直しても二重登録されないよう、記録ごとにIDを振る
  function newId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  function blobToBase64(blob) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result).split(',')[1]);
      r.onerror = () => rej(r.error);
      r.readAsDataURL(blob);
    });
  }

  function makeThumb(blob, size = 160) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        const s = size / Math.max(img.naturalWidth, img.naturalHeight);
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.naturalWidth * s));
        c.height = Math.max(1, Math.round(img.naturalHeight * s));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.7));
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(''); };
      img.src = url;
    });
  }

  // ---------- 追加 ----------
  let cachedCount = 0;

  // 撮った画像を「解析待ち」に追加
  async function addImage(blob, expenseType) {
    const item = {
      id: newId(), createdAt: Date.now(), kind: 'image', status: 'pending',
      imageBase64: await blobToBase64(blob), mediaType: blob.type || 'image/jpeg',
      thumb: await makeThumb(blob), expenseType: expenseType || window.preExpenseTypeSelected || '事業',
      result: null, error: ''
    };
    await putItem(item);
    cachedCount++;
    render();
    kick();
    return item;
  }

  // 確認済みの記録（送信だけ失敗したもの）を「送信待ち」に追加
  async function addRecord(record) {
    if (!record.clientId) record.clientId = newId();
    const item = {
      id: record.clientId, createdAt: Date.now(), kind: 'record', status: 'unsent',
      record, thumb: '', result: null, error: ''
    };
    if (record.imageBase64 && record.imageMediaType !== 'application/pdf') {
      try {
        const bin = Uint8Array.from(atob(record.imageBase64), c => c.charCodeAt(0));
        item.thumb = await makeThumb(new Blob([bin], { type: record.imageMediaType || 'image/jpeg' }));
      } catch (_) {}
    }
    await putItem(item);
    await render();
    return item;
  }

  async function pendingInboxIds() {
    return (await allItems()).filter(i => i.record && i.record.inboxId).map(i => i.record.inboxId);
  }

  // ---------- 処理 ----------
  let running = false;
  let rerun = false;
  let sendingId = null;      // 今送っている1件

  // 電波はあるのに送れなかった時は、少し待ってもう一度
  let laterTimer = null;
  function retryLater() { clearTimeout(laterTimer); laterTimer = setTimeout(processQueue, 20000); }

  function isOnline() { return navigator.onLine !== false; }

  async function processQueue() {
    if (running) { rerun = true; return; }
    if (!isOnline() || !window.App) return;
    clearTimeout(laterTimer);
    running = true;
    try {
      do {
        rerun = false;
        const items = await allItems();
        // 1) 確認済み記録の送信
        if (App.getGasUrl()) {
          for (const it of items.filter(i => i.status === 'unsent')) {
            if (!isOnline()) break;
            sendingId = it.id; render();
            try {
              const res = await App.postRecord(it.record);
              await deleteItem(it.id);
              App.onSent && App.onSent(it.record, res || {});
            } catch (err) {
              // スプレッドシート側で断られたものは止めて見せる。通信エラーは次の機会に送り直す
              it.error = err.message || String(err);
              if (err.server) it.status = 'error';
              await putItem(it);
              if (!err.server) { retryLater(); break; }
            } finally { sendingId = null; render(); }
          }
        }
        // 2) 画像のAI解析（2枚ずつ並列）
        if (App.getApiKey()) {
          const pend = (await allItems()).filter(i => i.kind === 'image' && (i.status === 'pending' || i.status === 'analyzing'));
          for (let k = 0; k < pend.length; k += 2) {
            if (!isOnline()) break;
            await Promise.all(pend.slice(k, k + 2).map(analyzeOne));
            render();
          }
        }
      } while (rerun);
    } finally {
      running = false;
      render();
    }
  }

  async function analyzeOne(it) {
    it.status = 'analyzing'; it.error = '';
    await putItem(it); render();
    try {
      it.result = await App.analyzeImage(it.imageBase64, it.mediaType);
      it.status = 'ready';
    } catch (err) {
      // ネットワーク系は解析待ちに戻す、それ以外はエラー表示
      const netErr = !err.status || err.status === 429 || err.status >= 500;
      it.status = netErr && !isOnline() ? 'pending' : 'error';
      it.error = (err.status ? `[HTTP ${err.status}] ` : '') + (err.message || String(err));
    }
    await putItem(it);
  }

  let kickTimer = null;
  function kick() { clearTimeout(kickTimer); kickTimer = setTimeout(processQueue, 300); }

  // 確認待ちをまとめて保存（電波が無ければ送信待ちに回す）
  async function saveAllReady() {
    const ready = (await allItems()).filter(i => i.status === 'ready');
    if (!ready.length) return;
    if (!App.getGasUrl()) { showToast('GAS URLを設定してください', 'error'); return; }
    const skipped = ready.filter(i => !(Number(i.result.amount) > 0)).length;
    for (const it of ready) {
      if (!(Number(it.result.amount) > 0)) continue; // 金額が読めていないものは直してから
      const record = App.recordFromResult(it.result, it.expenseType);
      record.imageBase64 = it.imageBase64;
      record.imageMediaType = it.mediaType;
      record.clientId = it.id;
      await putItem({ id: it.id, createdAt: it.createdAt, kind: 'record', status: 'unsent', record, thumb: it.thumb, result: null, error: '' });
    }
    await render();
    if (skipped) showToast(`金額が読めていない${skipped}件は「直す」で金額を入れてください`, 'error');
    processQueue();
  }

  // ---------- 画面 ----------
  const STATUS_LABEL = {
    pending: '読み取り待ち', analyzing: '読み取り中', ready: '確認待ち', saving: '保存中',
    unsent: '保存待ち', error: '止まっています'
  };

  function esc(s) { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }

  async function render() {
    const sec = document.getElementById('queueSection');
    if (!sec) return;
    const items = await allItems();
    cachedCount = items.length;
    const badge = document.getElementById('queueCount');
    if (!items.length) { sec.classList.add('hidden'); return; }
    sec.classList.remove('hidden');
    badge.textContent = items.length;

    const nReady = items.filter(i => i.status === 'ready').length;
    const nWait = items.filter(i => i.status === 'pending' || i.status === 'analyzing').length;
    const nUnsent = items.filter(i => i.status === 'unsent').length;
    const parts = [];
    if (!isOnline()) parts.push('電波がありません。戻ったら自動で続けます');
    if (nWait && isOnline()) parts.push(`${nWait}件を読み取り中`);
    if (nUnsent && isOnline()) parts.push(`${nUnsent}件を保存中`);
    if (!App.getApiKey()) parts.push('APIキーが未設定です');
    document.getElementById('queueStatus').textContent = parts.join('。');

    const saveBtn = document.getElementById('queueSaveAllBtn');
    saveBtn.disabled = !nReady;
    saveBtn.classList.toggle('hidden', !nReady);
    saveBtn.textContent = `${nReady}件をまとめて保存`;

    const listEl = document.getElementById('queueList');
    const seen = new Set([...listEl.querySelectorAll('.queue-item')].map(e => e.dataset.id));
    listEl.innerHTML = items.map(it => {
      const r = it.kind === 'record' ? it.record : it.result;
      const st = it.id === sendingId ? 'saving' : it.status;
      const title = r ? esc(r.store || '（店名なし）') : 'レシート';
      const cur = r && r.currency && r.currency !== 'JPY' ? r.currency + ' ' : '¥';
      const amt = !r ? '' : Number(r.amount) > 0 ? cur + Number(r.amount).toLocaleString() : '金額が読めていません';
      const meta = r ? [esc(r.date || ''), esc(r.category || '')].filter(Boolean).join('　') : '';
      const err = it.error && it.status === 'error' ? `<div class="queue-err">${esc(it.error)}</div>` : '';
      const canEdit = it.status === 'ready' || it.status === 'error';
      const canRetry = it.status === 'error';
      return `<div class="queue-item${seen.has(it.id) ? '' : ' enter'}" data-id="${esc(it.id)}">
        ${it.thumb ? `<img class="queue-thumb" src="${it.thumb}" alt="">` : '<div class="queue-thumb"></div>'}
        <div class="queue-body">
          <div class="queue-title">${title}${amt ? ` <span class="queue-amt">${amt}</span>` : ''}</div>
          <div class="queue-meta"><span class="queue-badge s-${st}">${STATUS_LABEL[st]}</span> ${meta}</div>
          ${err}
        </div>
        <div class="queue-actions">
          ${canRetry ? '<button type="button" class="btn btn-secondary btn-sm" data-q="retry">やり直す</button>' : ''}
          ${canEdit ? '<button type="button" class="btn btn-secondary btn-sm" data-q="edit">直す</button>' : ''}
          <button type="button" class="queue-del"${st === 'saving' ? ' disabled' : ''} data-q="del" aria-label="保存待ちから消す"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg></button>
        </div>
      </div>`;
    }).join('');
  }

  function bindUi() {
    const sec = document.getElementById('queueSection');
    if (!sec) return;
    sec.addEventListener('click', async (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.id === 'queueSaveAllBtn') return saveAllReady();
      const row = btn.closest('.queue-item');
      if (!row) return;
      const id = row.dataset.id;
      const it = await getItem(id);
      if (!it) return render();
      const q = btn.dataset.q;
      if (q === 'del') {
        if (!confirm('この1件を消しますか？（スプレッドシートには保存されません）')) return;
        row.classList.add('leave');
        await new Promise(r => setTimeout(r, 200));
        await deleteItem(id); render();
      } else if (q === 'retry') {
        it.status = it.kind === 'record' ? 'unsent' : 'pending'; it.error = ''; await putItem(it); render(); kick();
      } else if (q === 'edit') {
        App.loadQueueItemIntoForm(it);
      }
    });
    window.addEventListener('online', () => { render(); kick(); });
    window.addEventListener('offline', render);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) kick(); });
  }

  window.ReceiptQueue = {
    addImage, addRecord, pendingInboxIds, processQueue: kick, render, deleteItem, getItem,
    count: () => cachedCount, newId,
    init() { bindUi(); render(); kick(); }
  };
})();
