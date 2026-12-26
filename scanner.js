// =============================================================
// scanner.js — カメラでレシートの四隅を検出して、まっすぐに切り取る
//   ・ライブ映像にレシートの枠（ターゲット）を重ねて表示
//   ・撮影後に四隅を指で微調整 → 台形補正して切り取り
//   ・連続撮影（まとめ撮り）モード：枠が安定したら自動で撮影
//   OpenCV.js は初回スキャン時だけ読み込む（約10MB、2回目以降はキャッシュ）
// =============================================================
(function () {
  'use strict';

  const OPENCV_URL = 'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js';
  const DETECT_SIZE = 480;     // 検出用に縮小する長辺(px)
  const LIVE_SIZE = 360;       // ライブ表示用（速さ優先）
  const CAPTURE_SIZE = 900;    // 撮影後の切り取り用（精度優先）
  const OUTPUT_MAX = 2400;     // 切り取り後の長辺上限(px)

  // ---------- モーション ----------
  const reduceMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const EASE_OUT = 'cubic-bezier(.2,.8,.2,1)';
  function animateIn(el, frames, opts) {
    if (reduceMotion() || !el.animate) return Promise.resolve();
    return el.animate(frames, Object.assign({ duration: 260, easing: EASE_OUT, fill: 'both' }, opts)).finished.catch(() => {});
  }
  // 画面から消す前にフェードアウト
  function fadeOutAndRemove(el, ms = 200) {
    if (reduceMotion() || !el.animate) { el.remove(); return Promise.resolve(); }
    return el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: ms, easing: 'ease-in', fill: 'forwards' })
      .finished.catch(() => {}).then(() => el.remove());
  }

  // 四隅のカギ括弧（ロゴの [ ] と同じモチーフ）を描く path 文字列
  function bracketPaths(q) {
    const out = [];
    for (let i = 0; i < 4; i++) {
      const p = q[i], a = q[(i + 3) % 4], b = q[(i + 1) % 4];
      const len = Math.max(14, Math.min(34, Math.min(dist(p, a), dist(p, b)) * 0.22));
      const ua = { x: (a.x - p.x) / (dist(p, a) || 1), y: (a.y - p.y) / (dist(p, a) || 1) };
      const ub = { x: (b.x - p.x) / (dist(p, b) || 1), y: (b.y - p.y) / (dist(p, b) || 1) };
      out.push(`M${p.x + ua.x * len},${p.y + ua.y * len} L${p.x},${p.y} L${p.x + ub.x * len},${p.y + ub.y * len}`);
    }
    return out;
  }

  // ---------- OpenCV 読み込み ----------
  let cvPromise = null;
  function loadOpenCV(timeoutMs = 45000) {
    if (cvPromise) return cvPromise;
    cvPromise = new Promise((resolve) => {
      const done = (cv) => resolve(cv && cv.Mat ? cv : null);
      const timer = setTimeout(() => { console.warn('OpenCV読み込みタイムアウト'); done(null); }, timeoutMs);
      const finish = async () => {
        try {
          let cv = window.cv;
          if (!cv) { clearTimeout(timer); return done(null); }
          if (cv.Mat) { clearTimeout(timer); return done(cv); }
          if (typeof cv.then === 'function') {
            // Emscripten の Module は thenable。await すると無限ループするので then で受ける
            cv.then((m) => {
              clearTimeout(timer);
              if (m && m.then) { try { delete m.then; } catch (_) {} }
              window.cv = m;
              done(m);
            });
            return;
          }
          cv.onRuntimeInitialized = () => { clearTimeout(timer); done(window.cv); };
        } catch (err) {
          console.warn('OpenCV初期化失敗', err);
          clearTimeout(timer); done(null);
        }
      };
      if (window.cv && (window.cv.Mat || window.cv.then)) { finish(); return; }
      const s = document.createElement('script');
      s.src = OPENCV_URL;
      s.async = true;
      s.onload = finish;
      s.onerror = () => { clearTimeout(timer); console.warn('OpenCV読み込み失敗'); done(null); };
      document.head.appendChild(s);
    }).then((cv) => { if (!cv) cvPromise = null; return cv; }); // 失敗時は次回再試行
    return cvPromise;
  }

  // ---------- 幾何ユーティリティ ----------
  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

  // 四点を 左上・右上・右下・左下 の順に並べる
  function orderPoints(pts) {
    const cx = pts.reduce((s, p) => s + p.x, 0) / 4;
    const cy = pts.reduce((s, p) => s + p.y, 0) / 4;
    const sorted = pts.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    // atan2 順だと 左上(-135°付近)から時計回りにならぶ
    let start = 0, best = Infinity;
    sorted.forEach((p, i) => { const v = p.x + p.y; if (v < best) { best = v; start = i; } });
    return [0, 1, 2, 3].map(i => sorted[(start + i) % 4]);
  }

  function polygonArea(q) {
    let a = 0;
    for (let i = 0; i < 4; i++) { const p = q[i], n = q[(i + 1) % 4]; a += p.x * n.y - n.x * p.y; }
    return Math.abs(a) / 2;
  }

  // 四角形として妥当か（凸・角度・辺の長さ）。レシートらしくない形を弾く
  function quadAngle(a, b, c) {
    const v1x = a.x - b.x, v1y = a.y - b.y, v2x = c.x - b.x, v2y = c.y - b.y;
    const d = Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y);
    if (!d) return 0;
    return Math.acos(Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / d))) * 180 / Math.PI;
  }
  function isPlausibleQuad(q, w, h) {
    const o = orderPoints(q);
    const minSide = Math.max(w, h) * 0.08;
    let cross0 = 0;
    for (let i = 0; i < 4; i++) {
      const a = o[(i + 3) % 4], b = o[i], c = o[(i + 1) % 4];
      const ang = quadAngle(a, b, c);
      if (ang < 40 || ang > 140) return false;          // 鋭すぎ・鈍すぎる角
      if (dist(b, c) < minSide) return false;            // 短すぎる辺
      const cr = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (i === 0) cross0 = Math.sign(cr); else if (Math.sign(cr) !== cross0) return false; // 凸でない
    }
    // 向かい合う辺の長さが極端に違う（台形がきつすぎる）ものは除外
    const r1 = dist(o[0], o[1]) / Math.max(1, dist(o[3], o[2]));
    const r2 = dist(o[0], o[3]) / Math.max(1, dist(o[1], o[2]));
    if (r1 < 0.3 || r1 > 3.3 || r2 < 0.3 || r2 > 3.3) return false;
    return true;
  }

  // 近似で角を内側に削ってしまうのを補正：輪郭の点を4辺に振り分けて直線を当て、交点を新しい角にする
  function fitLineTLS(pts) {
    const n = pts.length;
    let mx = 0, my = 0;
    for (const p of pts) { mx += p.x; my += p.y; }
    mx /= n; my /= n;
    let sxx = 0, syy = 0, sxy = 0;
    for (const p of pts) { const dx = p.x - mx, dy = p.y - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    return { x: mx, y: my, dx: Math.cos(ang), dy: Math.sin(ang) };
  }
  function intersect(l1, l2) {
    const den = l1.dx * l2.dy - l1.dy * l2.dx;
    if (Math.abs(den) < 1e-6) return null;
    const t = ((l2.x - l1.x) * l2.dy - (l2.y - l1.y) * l2.dx) / den;
    return { x: l1.x + l1.dx * t, y: l1.y + l1.dy * t };
  }
  function refineQuad(quad, pts, w, h) {
    const q = orderPoints(quad);
    const buckets = [[], [], [], []];
    const tol = Math.max(w, h) * 0.05;
    for (const p of pts) {
      let bi = -1, bd = tol;
      for (let i = 0; i < 4; i++) {
        const a = q[i], b = q[(i + 1) % 4];
        const L = dist(a, b) || 1;
        const t = ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / (L * L);
        if (t < 0.12 || t > 0.88) continue;               // 角の丸み・折れは使わない
        const d = Math.abs((b.x - a.x) * (a.y - p.y) - (a.x - p.x) * (b.y - a.y)) / L;
        if (d < bd) { bd = d; bi = i; }
      }
      if (bi >= 0) buckets[bi].push(p);
    }
    if (buckets.some(b => b.length < 6)) return quad;
    const lines = buckets.map(fitLineTLS);
    const out = [];
    for (let i = 0; i < 4; i++) {
      const c = intersect(lines[(i + 3) % 4], lines[i]);
      if (!c) return quad;
      out.push({ x: Math.min(w, Math.max(0, c.x)), y: Math.min(h, Math.max(0, c.y)) });
    }
    const a0 = polygonArea(q), a1 = polygonArea(out);
    if (!isPlausibleQuad(out, w, h) || a1 < a0 * 0.9 || a1 > a0 * 1.4) return quad;
    return out;
  }

  function defaultQuad(w, h, inset = 0.08) {
    return [
      { x: w * inset, y: h * inset }, { x: w * (1 - inset), y: h * inset },
      { x: w * (1 - inset), y: h * (1 - inset) }, { x: w * inset, y: h * (1 - inset) }
    ];
  }

  // ---------- 四隅検出 ----------
  // source: canvas / video / image。戻り値は source 座標系の四点（見つからなければ null）
  const detCanvas = document.createElement('canvas');
  // size: 検出に使う長辺(px)。ライブは軽く、撮影後は細かく
  function detectQuad(cv, source, sw, sh, size = DETECT_SIZE) {
    if (!cv) return null;
    const scale = size / Math.max(sw, sh);
    const w = Math.max(1, Math.round(sw * scale)), h = Math.max(1, Math.round(sh * scale));
    detCanvas.width = w; detCanvas.height = h;
    const ctx = detCanvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, w, h);
    const ks = (base) => { const v = Math.max(3, Math.round(base * size / 480)); return v % 2 ? v : v + 1; };

    const mats = [];
    const M = (m) => { mats.push(m); return m; };
    try {
      const src = M(cv.matFromImageData(ctx.getImageData(0, 0, w, h)));
      const imgArea = w * h;

      // 1つの二値画像から、レシートらしい四角形を探す
      const evalMap = (map) => {
        let best = null;
        const contours = M(new cv.MatVector());
        const hier = M(new cv.Mat());
        cv.findContours(map, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
        for (let i = 0; i < contours.size(); i++) {
          const c = contours.get(i);
          const area = cv.contourArea(c);
          if (area < imgArea * 0.05 || area > imgArea * 0.85) { c.delete(); continue; }
          let quad = null;
          // 凸包にしてから四角形に近似（端に小さな出っ張りがあっても4点に落とせる）
          const hull = new cv.Mat();
          cv.convexHull(c, hull, false, true);
          const hperi = cv.arcLength(hull, true);
          for (const eps of [0.02, 0.03, 0.04, 0.05, 0.07, 0.09]) {
            const approx = new cv.Mat();
            cv.approxPolyDP(hull, approx, eps * hperi, true);
            if (approx.rows === 4 && cv.isContourConvex(approx)) {
              quad = [];
              for (let j = 0; j < 4; j++) quad.push({ x: approx.data32S[j * 2], y: approx.data32S[j * 2 + 1] });
            }
            const n = approx.rows;
            approx.delete();
            if (quad || n < 4) break;
          }
          hull.delete();
          if (!quad) {
            // 角が丸い・折れているレシートは外接矩形で近似（充填率が高い時だけ）
            const rr = cv.minAreaRect(c);
            const rArea = rr.size.width * rr.size.height;
            if (rArea > 0 && area / rArea > 0.82) quad = cv.RotatedRect.points(rr).map(p => ({ x: p.x, y: p.y }));
          }
          if (quad) {
            const pts = [];
            const step = Math.max(1, Math.floor(c.rows / 600));
            for (let j = 0; j < c.rows; j += step) pts.push({ x: c.data32S[j * 2], y: c.data32S[j * 2 + 1] });
            quad = refineQuad(quad, pts, w, h);
          }
          c.delete();
          if (!quad) continue;
          const qa = polygonArea(quad);
          if (qa <= 0 || !isPlausibleQuad(quad, w, h)) continue;
          const fill = Math.min(1, area / qa);               // 輪郭が四角をどれだけ埋めているか
          if (fill < 0.8) continue;
          const mg = Math.max(w, h) * 0.03;
          const edgeHits = quad.filter(p => p.x < mg || p.y < mg || p.x > w - mg || p.y > h - mg).length;
          if (edgeHits >= 3 || qa > imgArea * 0.85) continue;   // 画面ほぼ全体＝机や背景
          const score = qa * fill * fill * (edgeHits >= 2 ? 0.3 : 1);
          if (!best || score > best.score) best = { quad, score, fill };
        }
        return best;
      };

      // W: 「白くて色の薄い所」＝紙。木目のように明るくても色味がある背景と区別できる
      const rgb = M(new cv.Mat()), hsv = M(new cv.Mat()), white = M(new cv.Mat());
      cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
      cv.GaussianBlur(rgb, rgb, new cv.Size(5, 5), 0);
      cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
      const lo = M(new cv.Mat(h, w, cv.CV_8UC3, new cv.Scalar(0, 0, 140)));
      const hi = M(new cv.Mat(h, w, cv.CV_8UC3, new cv.Scalar(180, 40, 255)));
      cv.inRange(hsv, lo, hi, white);
      cv.morphologyEx(white, white, cv.MORPH_CLOSE, M(cv.Mat.ones(ks(15), ks(15), cv.CV_8U)));  // 印字や黒帯の穴を埋める
      cv.morphologyEx(white, white, cv.MORPH_OPEN, M(cv.Mat.ones(ks(9), ks(9), cv.CV_8U)));     // 隣の白い物との細いつながりを切る
      let best = evalMap(white);
      if (best && best.fill > 0.9) return finish(best);     // はっきり取れたら他は計算しない（速さ優先）

      // B: 明るさ（白いレシート×暗い机）を大津の二値化で
      const gray = M(new cv.Mat()), blur = M(new cv.Mat()), bin = M(new cv.Mat());
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
      const k3 = M(cv.Mat.ones(3, 3, cv.CV_8U));
      cv.threshold(blur, bin, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      cv.morphologyEx(bin, bin, cv.MORPH_OPEN, k3);
      const b2 = evalMap(bin);
      if (b2 && (!best || b2.score > best.score)) best = b2;
      if (best && best.fill > 0.9) return finish(best);

      // A: エッジ（Canny）→ 太らせて閉じる
      const edges = M(new cv.Mat());
      cv.Canny(blur, edges, 40, 120);
      cv.dilate(edges, edges, k3, new cv.Point(-1, -1), 2);
      cv.morphologyEx(edges, edges, cv.MORPH_CLOSE, k3);
      const b3 = evalMap(edges);
      if (b3 && (!best || b3.score > best.score)) best = b3;
      return best ? finish(best) : null;
    } catch (err) {
      console.warn('四隅検出エラー', err);
      return null;
    } finally {
      mats.forEach(m => { try { m.delete(); } catch (_) {} });
    }

    function finish(best) {
      const inv = 1 / scale;
      return orderPoints(best.quad.map(p => ({
        x: Math.min(sw, Math.max(0, p.x * inv)),
        y: Math.min(sh, Math.max(0, p.y * inv))
      })));
    }
  }

  // ---------- 台形補正して切り取り ----------
  // canvas: 元画像, quad: canvas 座標の四点 → JPEG Blob
  function warpToBlob(cv, canvas, quad) {
    const q = orderPoints(quad);
    let outW = Math.max(dist(q[0], q[1]), dist(q[3], q[2]));
    let outH = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
    const s = Math.min(1, OUTPUT_MAX / Math.max(outW, outH));
    outW = Math.max(1, Math.round(outW * s)); outH = Math.max(1, Math.round(outH * s));
    const out = document.createElement('canvas');
    out.width = outW; out.height = outH;

    if (cv) {
      const src = cv.imread(canvas);
      const dst = new cv.Mat();
      const srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, [q[0].x, q[0].y, q[1].x, q[1].y, q[2].x, q[2].y, q[3].x, q[3].y]);
      const dstTri = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, outW, 0, outW, outH, 0, outH]);
      const Mt = cv.getPerspectiveTransform(srcTri, dstTri);
      cv.warpPerspective(src, dst, Mt, new cv.Size(outW, outH), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
      cv.imshow(out, dst);
      [src, dst, srcTri, dstTri, Mt].forEach(m => m.delete());
    } else {
      // OpenCVが無い時は外接矩形で切るだけ
      const xs = q.map(p => p.x), ys = q.map(p => p.y);
      const x0 = Math.min(...xs), y0 = Math.min(...ys);
      const bw = Math.max(...xs) - x0, bh = Math.max(...ys) - y0;
      const ss = Math.min(1, OUTPUT_MAX / Math.max(bw, bh));
      out.width = Math.round(bw * ss); out.height = Math.round(bh * ss);
      out.getContext('2d').drawImage(canvas, x0, y0, bw, bh, 0, 0, out.width, out.height);
    }
    return canvasToBlob(out);
  }

  function canvasToBlob(canvas, quality = 0.9) {
    return new Promise((res, rej) => canvas.toBlob(b => b ? res(b) : rej(new Error('画像の書き出しに失敗')), 'image/jpeg', quality));
  }

  function blobToFile(blob, name) {
    return new File([blob], name || `receipt_${Date.now()}.jpg`, { type: 'image/jpeg' });
  }

  // ---------- 画像 → canvas（長辺上限つき） ----------
  function loadImageToCanvas(fileOrBlob, maxSide = 4096) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(fileOrBlob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const s = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像を読み込めません')); };
      img.src = url;
    });
  }

  // ---------- 四隅の手動調整エディタ ----------
  // 戻り値: Promise<Blob|null>（null はキャンセル）
  function openCropEditor(canvas, initialQuad, cv) {
    return new Promise((resolve) => {
      const root = document.createElement('div');
      root.className = 'scan-editor';
      root.innerHTML = `
        <div class="scan-editor-stage">
          <canvas class="scan-editor-canvas"></canvas>
          <svg class="scan-editor-svg"><polygon class="scan-quad"></polygon></svg>
        </div>
        <p class="scan-hint">四隅の○をドラッグして調整</p>
        <div class="scan-editor-bar">
          <button type="button" class="scan-btn" data-act="cancel">撮り直す</button>
          <button type="button" class="scan-btn" data-act="full">全体を使う</button>
          <button type="button" class="scan-btn scan-btn-primary" data-act="ok">切り取る</button>
        </div>`;
      document.body.appendChild(root);
      const stage = root.querySelector('.scan-editor-stage');
      const view = root.querySelector('.scan-editor-canvas');
      const svg = root.querySelector('.scan-editor-svg');
      const poly = root.querySelector('.scan-quad');

      let quad = (initialQuad || defaultQuad(canvas.width, canvas.height)).map(p => ({ ...p }));
      let fit = { s: 1, ox: 0, oy: 0 };
      const handles = quad.map((_, i) => {
        const hd = document.createElement('div');
        hd.className = 'scan-handle';
        hd.dataset.i = i;
        stage.appendChild(hd);
        return hd;
      });

      function layout() {
        const r = stage.getBoundingClientRect();
        const s = Math.min(r.width / canvas.width, r.height / canvas.height);
        const vw = Math.round(canvas.width * s), vh = Math.round(canvas.height * s);
        fit = { s, ox: (r.width - vw) / 2, oy: (r.height - vh) / 2 };
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        view.width = vw * dpr; view.height = vh * dpr;
        view.style.width = vw + 'px'; view.style.height = vh + 'px';
        view.style.left = fit.ox + 'px'; view.style.top = fit.oy + 'px';
        view.getContext('2d').drawImage(canvas, 0, 0, view.width, view.height);
        svg.setAttribute('width', r.width); svg.setAttribute('height', r.height);
        draw();
      }
      const toView = (p) => ({ x: fit.ox + p.x * fit.s, y: fit.oy + p.y * fit.s });
      function draw() {
        const vp = quad.map(toView);
        poly.setAttribute('points', vp.map(p => `${p.x},${p.y}`).join(' '));
        vp.forEach((p, i) => { handles[i].style.left = p.x + 'px'; handles[i].style.top = p.y + 'px'; });
      }

      let drag = null;
      stage.addEventListener('pointerdown', (e) => {
        const r = stage.getBoundingClientRect();
        const px = e.clientX - r.left, py = e.clientY - r.top;
        let bi = -1, bd = 48; // 指で掴みやすいよう半径48px以内の一番近い角
        quad.forEach((p, i) => { const v = toView(p); const d = Math.hypot(v.x - px, v.y - py); if (d < bd) { bd = d; bi = i; } });
        if (bi < 0) return;
        drag = { i: bi, id: e.pointerId };
        handles[bi].classList.add('active');
        stage.setPointerCapture(e.pointerId);
        e.preventDefault();
      });
      stage.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const r = stage.getBoundingClientRect();
        quad[drag.i] = {
          x: Math.min(canvas.width, Math.max(0, (e.clientX - r.left - fit.ox) / fit.s)),
          y: Math.min(canvas.height, Math.max(0, (e.clientY - r.top - fit.oy) / fit.s))
        };
        draw();
        e.preventDefault();
      });
      const endDrag = () => { if (drag) handles[drag.i].classList.remove('active'); drag = null; };
      stage.addEventListener('pointerup', endDrag);
      stage.addEventListener('pointercancel', endDrag);

      const close = (val) => { window.removeEventListener('resize', layout); fadeOutAndRemove(root, 160); resolve(val); };
      animateIn(root, [{ opacity: 0 }, { opacity: 1 }], { duration: 200 });
      animateIn(stage, [{ opacity: 0, transform: 'scale(.97)' }, { opacity: 1, transform: 'none' }], { duration: 320 });
      handles.forEach((hd, i) => animateIn(hd, [{ opacity: 0, scale: '.4' }, { opacity: 1, scale: '1' }], { duration: 260, delay: 160 + i * 50 }));
      root.querySelector('.scan-editor-bar').addEventListener('click', async (e) => {
        const act = e.target.closest('button')?.dataset.act;
        if (!act) return;
        if (act === 'cancel') return close(null);
        try {
          if (act === 'full') return close(await canvasToBlob(canvas));
          close(await warpToBlob(cv, canvas, quad));
        } catch (err) {
          console.error(err);
          close(await canvasToBlob(canvas));
        }
      });
      window.addEventListener('resize', layout);
      requestAnimationFrame(layout);
    });
  }

  // 撮影済み・選択済みの画像ファイルを切り取る（ライブカメラが使えない時の経路）
  async function cropImageFile(file) {
    const canvas = await loadImageToCanvas(file);
    const cv = await loadOpenCV(20000);
    const quad = detectQuad(cv, canvas, canvas.width, canvas.height, CAPTURE_SIZE);
    const blob = quad ? await warpToBlob(cv, canvas, quad) : await openCropEditor(canvas, null, cv);
    return blob ? blobToFile(blob, file.name.replace(/\.[^.]+$/, '') + '_crop.jpg') : null;
  }

  // ---------- ライブスキャナー ----------
  // opts.onCapture(file)       … 1枚撮影モードで切り取りが終わった時
  // opts.onBatchCapture(blob)  … 連続撮影モードで1枚撮れるたび
  // opts.onFallback()          … カメラが使えない時（標準カメラへ）
  // opts.batchCount()          … 連続撮影トレイの現在枚数
  async function openScanner(opts = {}) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      opts.onFallback && opts.onFallback();
      return;
    }
    const root = document.createElement('div');
    root.className = 'scanner';
    root.innerHTML = `
      <video class="scanner-video" playsinline muted autoplay></video>
      <svg class="scanner-svg"><defs><mask id="scanHole"><rect width="100%" height="100%" fill="#fff"/><polygon class="scan-hole" fill="#000"/></mask></defs><rect class="scan-dim" width="100%" height="100%" mask="url(#scanHole)"/><polygon class="scan-quad live"></polygon><g class="scan-brackets"><path/><path/><path/><path/></g></svg>
      <div class="scanner-flash"></div>
      <div class="scan-shot-msg" role="status" aria-live="assertive" hidden></div>
      <div class="scanner-top">
        <button type="button" class="scan-round" data-act="close" aria-label="閉じる">✕</button>
        <div class="scanner-center">
          <div class="start-lights" role="status" aria-live="polite" aria-label="Hold"><span class="pod"><i></i><i></i></span><span class="pod"><i></i><i></i></span><span class="pod"><i></i><i></i></span><span class="pod"><i></i><i></i></span></div>
          <span class="scanner-status">カメラを起動中…</span>
        </div>
        <span class="scan-round-spacer"></span>
      </div>
      <div class="scanner-bottom">
        <div class="scanner-mode">
          <button type="button" class="scan-mode-btn active" data-mode="single">1枚</button>
          <button type="button" class="scan-mode-btn" data-mode="batch">まとめ撮り</button>
        </div>
        <div class="scanner-controls">
          <button type="button" class="scan-round scan-alt" data-act="native" aria-label="標準カメラで撮る"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg></button>
          <button type="button" class="scan-shutter" data-act="shoot" aria-label="撮影"></button>
          <button type="button" class="scan-round scan-done hidden" data-act="done"><span class="scan-done-count">0</span><small>完了</small></button>
          <span class="scan-round-spacer scan-done-spacer"></span>
        </div>
        <p class="scanner-tip">まとめ撮り：シグナルが緑で少し止まると自動で撮影</p>
      </div>`;
    document.body.appendChild(root);
    document.body.classList.add('scanner-open');
    animateIn(root, [{ opacity: 0 }, { opacity: 1 }], { duration: 220 });
    animateIn(root.querySelector('.scanner-bottom'), [{ opacity: 0, transform: 'translateY(24px)' }, { opacity: 1, transform: 'none' }], { duration: 380, delay: 80 });

    const video = root.querySelector('video');
    const svg = root.querySelector('svg');
    const poly = root.querySelector('.scan-quad');
    const brackets = [...root.querySelectorAll('.scan-brackets path')];
    const hole = root.querySelector('.scan-hole');
    const bracketGroup = root.querySelector('.scan-brackets');
    const status = root.querySelector('.scanner-status');
    const lightsEl = root.querySelector('.start-lights');
    const lamps = [...lightsEl.querySelectorAll('.pod')];   // 縦長の灯体（1本に2灯）
    let lastLit = -1, lastGo = null;
    // スタートシグナル：枠が落ち着くほどレッドが1つずつ点き、4つ揃ったらグリーンで撮影OK
    function setLights(lit, go) {
      if (lit === lastLit && go === lastGo) return;
      lamps.forEach((l, i) => l.classList.toggle('on', i < lit));
      lightsEl.classList.toggle('go', go);
      lightsEl.setAttribute('aria-label', go ? 'OK' : 'Hold');
      if (go && !lastGo && lightsEl.animate && !reduceMotion()) {
        lightsEl.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.08)' }, { transform: 'scale(1)' }], { duration: 300, easing: EASE_OUT });
      }
      lastLit = lit; lastGo = go;
    }
    const flash = root.querySelector('.scanner-flash');
    const doneBtn = root.querySelector('[data-act="done"]');
    const doneSpacer = root.querySelector('.scan-done-spacer');
    const doneCount = root.querySelector('.scan-done-count');
    const tip = root.querySelector('.scanner-tip');

    let mode = 'single';
    let stream = null, cv = null, timer = null, closed = false, busy = false;
    let goSince = 0, shotHoldUntil = 0, shotMsgTimer = 0, audioCtx = null;
    const GO_HOLD_MS = 450;     // 緑になってからこの時間止まっていたら自動撮影（緑が見えてから撮る）
    const SHOT_HOLD_MS = 1000;  // 撮影後、緑＋「撮影OK」を見せておく時間
    const shotMsg = root.querySelector('.scan-shot-msg');
    function showShotMsg(text, kind) {
      shotMsg.textContent = text;
      shotMsg.className = 'scan-shot-msg ' + (kind || 'ok');
      shotMsg.hidden = false;
      clearTimeout(shotMsgTimer);
      shotMsgTimer = setTimeout(() => { shotMsg.hidden = true; }, 1300);
    }
    // シャッター音（画面を開いたタップで音声を解禁しておく）
    function unlockAudio() {
      try {
        if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === 'suspended') audioCtx.resume();
      } catch (e) { audioCtx = null; }
    }
    function playShutter() {
      if (!audioCtx) return;
      try {
        const t = audioCtx.currentTime;
        [[1400, 0], [900, 0.06]].forEach(([f, d]) => {
          const o = audioCtx.createOscillator(), g = audioCtx.createGain();
          o.type = 'square'; o.frequency.value = f;
          g.gain.setValueAtTime(0.0001, t + d);
          g.gain.exponentialRampToValueAtTime(0.12, t + d + 0.005);
          g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.05);
          o.connect(g).connect(audioCtx.destination);
          o.start(t + d); o.stop(t + d + 0.06);
        });
      } catch (e) { /* 音が出せない端末は無音 */ }
    }
    root.addEventListener('pointerdown', unlockAudio);
    let lastCost = 0, raf = 0, targetQuad = null, shownQuad = null, targetStable = false, lastQuad = null, pendingQuad = null, stableFrames = 0, needsReset = false, lastShotQuad = null;
    const shotCount = () => (opts.batchCount ? opts.batchCount() : 0);

    function updateDone() {
      const n = shotCount();
      doneCount.textContent = n;
      const show = mode === 'batch' || n > 0;
      doneBtn.classList.toggle('hidden', !show);
      doneSpacer.classList.toggle('hidden', show);
      tip.style.visibility = mode === 'batch' ? 'visible' : 'hidden';
    }
    updateDone();

    // ボタン操作（カメラ起動前でも反応するよう先に登録）
    root.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.dataset.mode) {
        mode = btn.dataset.mode;
        root.querySelectorAll('.scan-mode-btn').forEach(b => b.classList.toggle('active', b === btn));
        needsReset = false; stableFrames = 0;
        updateDone();
        return;
      }
      const act = btn.dataset.act;
      if (act === 'close') { close(); if (shotCount() > 0) opts.onDone && opts.onDone(); }
      else if (act === 'shoot') shoot(false);
      else if (act === 'done') { close(); opts.onDone && opts.onDone(); }
      else if (act === 'native') { close(); opts.onFallback && opts.onFallback(); }
    });

    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      cancelAnimationFrame(raf);
      if (stream) stream.getTracks().forEach(t => t.stop());
      document.body.classList.remove('scanner-open');
      fadeOutAndRemove(root, 180);
    }

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } }
      });
    } catch (err) {
      console.warn('カメラ起動失敗', err);
      close();
      if (typeof showToast === 'function') showToast('カメラを使えないため標準カメラで撮影します', 'error');
      opts.onFallback && opts.onFallback();
      return;
    }
    if (closed) { stream.getTracks().forEach(t => t.stop()); return; }
    video.srcObject = stream;
    video.style.opacity = '0';
    await video.play().catch(() => {});
    video.style.transition = reduceMotion() ? 'none' : 'opacity .45s ease';
    requestAnimationFrame(() => { video.style.opacity = '1'; });
    status.textContent = '';
    root.classList.add('lights-mode');

    loadOpenCV().then((c) => {
      cv = c;
      if (!c && !closed) { lightsEl.classList.remove('loading'); status.textContent = '自動検出を使えません（手動で四隅を合わせます）'; }
    });
    if (!cv) { status.textContent = ''; lightsEl.classList.add('loading'); }

    // 映像座標 → 画面座標（object-fit: cover）
    function videoToScreen(p) {
      const r = video.getBoundingClientRect();
      const s = Math.max(r.width / video.videoWidth, r.height / video.videoHeight);
      const ox = (r.width - video.videoWidth * s) / 2, oy = (r.height - video.videoHeight * s) / 2;
      return { x: ox + p.x * s, y: oy + p.y * s };
    }

    // 検出結果は「目標」として渡し、描画は毎フレーム目標へなめらかに寄せる
    function drawQuad(q, stable) {
      targetQuad = q ? q.map(videoToScreen) : null;
      targetStable = !!stable;
      if (!raf) raf = requestAnimationFrame(render);
    }
    let wasStable = false;
    function render() {
      raf = 0;
      if (closed) return;
      const r = video.getBoundingClientRect();
      svg.setAttribute('width', r.width); svg.setAttribute('height', r.height);
      if (targetQuad) {
        const k = reduceMotion() ? 1 : 0.28;
        shownQuad = shownQuad ? shownQuad.map((p, i) => ({ x: p.x + (targetQuad[i].x - p.x) * k, y: p.y + (targetQuad[i].y - p.y) * k })) : targetQuad.map(p => ({ ...p }));
        const ptsStr = shownQuad.map(p => `${p.x},${p.y}`).join(' ');
        poly.setAttribute('points', ptsStr);
        hole.setAttribute('points', ptsStr);
        bracketPaths(shownQuad).forEach((d, i) => brackets[i].setAttribute('d', d));
        svg.classList.add('has-quad');
        svg.classList.toggle('stable', targetStable);
        if (targetStable && !wasStable && bracketGroup.animate && !reduceMotion()) {
          // 枠がロックした瞬間に小さくスナップ
          bracketGroup.animate([{ strokeWidth: 11 }, { strokeWidth: 7 }], { duration: 260, easing: EASE_OUT });
          if (navigator.vibrate) navigator.vibrate(8);
        }
        wasStable = targetStable;
        const moving = shownQuad.some((p, i) => dist(p, targetQuad[i]) > 0.5);
        if (moving) raf = requestAnimationFrame(render);
      } else {
        svg.classList.remove('has-quad', 'stable');
        wasStable = false;
        shownQuad = null;
      }
    }

    function loop() {
      if (closed) return;
      if (cv && video.videoWidth && !busy) {
        const t0 = performance.now();
        const raw = detectQuad(cv, video, video.videoWidth, video.videoHeight, LIVE_SIZE);
        lastCost = performance.now() - t0;
        // 1フレームだけ出た変な枠は表示しない：前回と近い時だけ採用し、角はなめらかに追従
        let q = null;
        if (raw) {
          const jump = Math.max(video.videoWidth, video.videoHeight) * 0.06;
          if (pendingQuad && raw.every((p, i) => dist(p, pendingQuad[i]) < jump)) {
            q = lastQuad && raw.every((p, i) => dist(p, lastQuad[i]) < jump)
              ? raw.map((p, i) => ({ x: lastQuad[i].x * 0.5 + p.x * 0.5, y: lastQuad[i].y * 0.5 + p.y * 0.5 }))
              : raw;
          }
          pendingQuad = raw;
        } else {
          pendingQuad = null;
        }
        if (q && lastQuad) {
          const tol = Math.max(video.videoWidth, video.videoHeight) * 0.03;
          const moved = q.some((p, i) => dist(p, lastQuad[i]) > tol);
          stableFrames = moved ? 0 : stableFrames + 1;
        } else {
          stableFrames = 0;
        }
        // 前回撮った位置から枠が外れた／大きく動いた（次のレシートに替えた）ら次の自動撮影を許可
        if (!q) needsReset = false;
        else if (needsReset && lastShotQuad) {
          const far = Math.max(video.videoWidth, video.videoHeight) * 0.08;
          if (q.some((p, i) => dist(p, lastShotQuad[i]) > far)) needsReset = false;
        }
        lastQuad = q;
        const stable = stableFrames >= 3;            // ランプ4つ点灯 = 安定
        drawQuad(q, stable);
        const now = performance.now();
        const waitNext = mode === 'batch' && needsReset;
        const ok = !!q && stable && !waitNext;
        goSince = ok ? (goSince || now) : 0;
        if (cv) {
          if (now < shotHoldUntil) {
            setLights(4, true);                       // 撮った直後はしばらく緑のまま
          } else {
            setLights(q && !waitNext ? Math.min(4, stableFrames + 1) : 0, ok);
          }
          const waitText = waitNext && now >= shotHoldUntil ? '次のレシートへ' : '';
          if (status.textContent !== waitText) status.textContent = waitText;
          lightsEl.classList.remove('loading');
        }
        // 自動撮影は「緑が見えてから少し止まった」時だけ
        if (mode === 'batch' && ok && goSince && now - goSince >= GO_HOLD_MS && !busy) {
          needsReset = true;
          lastShotQuad = q;
          goSince = 0;
          shoot(true);
        }
      }
      timer = setTimeout(loop, Math.max(30, 90 - lastCost));   // 検出が速い端末ほど高頻度で回す
    }
    loop();

    function grabFrame() {
      const c = document.createElement('canvas');
      c.width = video.videoWidth; c.height = video.videoHeight;
      c.getContext('2d').drawImage(video, 0, 0);
      return c;
    }

    // 撮った1枚が枠の位置から「完了」ボタンへ吸い込まれる
    function flyToTray(blob, screenQuad) {
      if (reduceMotion()) return;
      const url = URL.createObjectURL(blob);
      const img = document.createElement('img');
      img.className = 'scan-fly';
      img.src = url;
      const vr = video.getBoundingClientRect();
      let box = { x: vr.width * 0.25, y: vr.height * 0.2, w: vr.width * 0.5, h: vr.height * 0.6 };
      if (screenQuad) {
        const xs = screenQuad.map(p => p.x), ys = screenQuad.map(p => p.y);
        box = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
      }
      Object.assign(img.style, { left: box.x + 'px', top: box.y + 'px', width: box.w + 'px', height: box.h + 'px' });
      root.appendChild(img);
      const tr = doneBtn.getBoundingClientRect();
      const dx = tr.left + tr.width / 2 - (box.x + box.w / 2), dy = tr.top + tr.height / 2 - (box.y + box.h / 2);
      const sc = Math.min(tr.width / box.w, tr.height / box.h) * 0.9;
      img.animate([
        { transform: 'translate(0,0) scale(1)', opacity: 1, borderRadius: '4px' },
        { transform: 'translate(0,-10px) scale(1.03)', opacity: 1, offset: 0.18 },
        { transform: `translate(${dx}px,${dy}px) scale(${sc})`, opacity: 0.2, borderRadius: '40%' }
      ], { duration: 620, easing: 'cubic-bezier(.5,0,.2,1)', fill: 'forwards' })
        .finished.catch(() => {}).then(() => { img.remove(); URL.revokeObjectURL(url); });
    }

    async function shoot(auto) {
      if (busy || !video.videoWidth) return;
      busy = true;
      flash.classList.remove('on'); void flash.offsetWidth; flash.classList.add('on');
      try {
        const frame = grabFrame();
        const q = (cv && detectQuad(cv, frame, frame.width, frame.height, CAPTURE_SIZE)) || lastQuad;
        if (mode === 'batch') {
          needsReset = true; lastShotQuad = q || lastQuad; // 手動で撮った時も同じ位置での自動連写を防ぐ
          const blob = q ? await warpToBlob(cv, frame, q) : await canvasToBlob(frame);
          flyToTray(blob, q ? q.map(videoToScreen) : null);
          await (opts.onBatchCapture && opts.onBatchCapture(blob));
          updateDone();
          shotHoldUntil = performance.now() + SHOT_HOLD_MS;
          playShutter();
          showShotMsg(`✓ ${shotCount()}枚目を撮影しました${q ? '' : '（枠なし・全体）'}`, q ? 'ok' : 'warn');
          if (doneBtn.animate && !reduceMotion()) doneBtn.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.18)' }, { transform: 'scale(1)' }], { duration: 360, delay: 380, easing: EASE_OUT });
          if (navigator.vibrate) navigator.vibrate(30);

        } else {
          video.pause();
          // 四隅が取れていればそのまま切り取り。取れなかった時だけ手で合わせる画面を出す
          const blob = q ? await warpToBlob(cv, frame, q) : await openCropEditor(frame, null, cv);
          if (blob) {
            close();
            opts.onCapture && opts.onCapture(blobToFile(blob));
            return;
          }
          await video.play().catch(() => {});
        }
      } catch (err) {
        console.error('撮影エラー', err);
        if (mode === 'batch') { needsReset = false; showShotMsg('✕ 撮影できませんでした。もう一度', 'ng'); }
        if (typeof showToast === 'function') showToast('撮影に失敗しました: ' + err.message, 'error');
      } finally {
        busy = false;
        stableFrames = 0;
      }
    }

  }

  window.ReceiptScanner = { openScanner, cropImageFile, loadOpenCV, detectQuad, warpToBlob, orderPoints, loadImageToCanvas };
})();
