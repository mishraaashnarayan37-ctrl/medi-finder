// Dawakhana photo editor: rotate, crop and cover parts of a medicine or prescription photo before it is sent.
// window.mfEditPhoto(blob, lang) -> Promise<Blob | null>  (null = cancelled). Everything happens on the phone.
// When this file changes, give it a new name (mf-edit.vN.js) and update index.html: /assets is cached for a year.
(() => {
  const TEXT = {
    en: {
      title: 'Edit photo', rotate: 'Rotate', crop: 'Crop', hide: 'Cover', undo: 'Undo', reset: 'Start again',
      cancel: 'Cancel', use: 'Use this photo', apply: 'Apply crop', back: 'Back', close: 'Close',
      hint: 'Rotate it, crop it to the medicine, or cover names and numbers you don’t want to share.',
      hintCrop: 'Drag a box around the part to keep.',
      hintHide: 'Drag over anything to cover it, like a name, address or phone number.',
      err: 'Couldn’t open this photo. Try another one.',
    },
    hi: {
      title: 'फ़ोटो एडिट करें', rotate: 'घुमाएँ', crop: 'काटें', hide: 'छिपाएँ', undo: 'वापस', reset: 'फिर से शुरू',
      cancel: 'रद्द करें', use: 'यह फ़ोटो भेजें', apply: 'काटें', back: 'वापस', close: 'बंद करें',
      hint: 'फ़ोटो घुमाएँ, सिर्फ़ दवा वाला हिस्सा रखें, या नाम और नंबर छिपाएँ जो आप नहीं भेजना चाहते।',
      hintCrop: 'जो हिस्सा रखना है उसके चारों ओर बॉक्स बनाएँ।',
      hintHide: 'जो छिपाना है उस पर उँगली फेरें, जैसे नाम, पता या फ़ोन नंबर।',
      err: 'यह फ़ोटो नहीं खुली। कोई दूसरी फ़ोटो चुनें।',
    },
  };
  const MAX_EDGE = 1600;
  const COVER = '#1d2622';

  const ICON = {
    rotate: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
    crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/>',
    hide: '<rect x="3" y="7" width="18" height="10" rx="2"/><path d="m3 17 18-10"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-1"/>',
    close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  };
  const svg = (k) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k]}</svg>`;

  const css = document.createElement('style');
  css.textContent = `
  .mfe{position:fixed;inset:0;z-index:10000;display:flex;flex-direction:column;background:#0b1511;color:#fff;font-family:Hind,system-ui,sans-serif;touch-action:none}
  .mfe *{box-sizing:border-box}
  .mfe-top{display:flex;align-items:center;gap:8px;padding:max(10px,env(safe-area-inset-top)) 12px 8px}
  .mfe-top h2{flex:1;margin:0;font-size:19px;font-weight:700;color:#fff}
  .mfe-x{display:grid;place-items:center;width:44px;height:44px;border:0;border-radius:50%;background:rgba(255,255,255,.1);color:#fff;cursor:pointer}
  .mfe-hint{margin:0 16px 8px;font-size:14.5px;line-height:1.4;color:#cfe8dd;min-height:2.8em}
  .mfe-stage{position:relative;flex:1;min-height:0;margin:0 12px}
  .mfe-stage canvas{position:absolute;inset:0;width:100%;height:100%;cursor:crosshair}
  .mfe-tools{display:flex;justify-content:center;gap:6px;padding:10px 8px 4px;flex-wrap:wrap}
  .mfe-tool{display:flex;flex-direction:column;align-items:center;gap:3px;min-width:68px;padding:8px 6px;border:0;border-radius:14px;background:transparent;color:#e6f2ec;font:600 13px/1.1 inherit;cursor:pointer}
  .mfe-tool[aria-pressed=true]{background:rgba(242,169,0,.18);color:#F2A900}
  .mfe-tool:disabled{opacity:.35;cursor:default}
  .mfe-foot{display:flex;gap:10px;padding:8px 12px max(12px,env(safe-area-inset-bottom))}
  .mfe-btn{flex:1;min-height:52px;border-radius:14px;border:1.5px solid rgba(255,255,255,.3);background:transparent;color:#fff;font:700 16.5px inherit;cursor:pointer}
  .mfe-btn.go{border-color:#F2A900;background:#F2A900;color:#2B1D00}
  .mfe-btn:disabled{opacity:.4;cursor:default}
  .mfe button:focus-visible{outline:3px solid #F2A900;outline-offset:2px}`;
  document.head.appendChild(css);

  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('bad_image')); };
      img.src = url;
    });
  }

  function canvasOf(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  window.mfEditPhoto = async function mfEditPhoto(blob, lang) {
    const t = TEXT[lang === 'hi' ? 'hi' : 'en'];
    let img;
    try { img = await loadImage(blob); } catch { alert(t.err); return null; }

    // Working copy, scaled down once so editing stays quick on phones
    const s0 = Math.min(1, MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
    let work = canvasOf(img.naturalWidth * s0, img.naturalHeight * s0);
    work.getContext('2d').drawImage(img, 0, 0, work.width, work.height);
    const original = work;
    const history = [];
    let mode = null; // null | 'crop' | 'hide'
    let sel = null; // {x0,y0,x1,y1} in image pixels
    let drag = null;
    let edited = false;

    const prevFocus = document.activeElement;
    const root = document.createElement('div');
    root.className = 'mfe';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', t.title);
    root.innerHTML = `
      <div class="mfe-top"><h2>${t.title}</h2><button type="button" class="mfe-x" data-a="cancel" aria-label="${t.close}">${svg('close')}</button></div>
      <p class="mfe-hint" aria-live="polite"></p>
      <div class="mfe-stage"><canvas></canvas></div>
      <div class="mfe-tools">
        <button type="button" class="mfe-tool" data-a="rotate">${svg('rotate')}<span>${t.rotate}</span></button>
        <button type="button" class="mfe-tool" data-a="crop" aria-pressed="false">${svg('crop')}<span>${t.crop}</span></button>
        <button type="button" class="mfe-tool" data-a="hide" aria-pressed="false">${svg('hide')}<span>${t.hide}</span></button>
        <button type="button" class="mfe-tool" data-a="undo">${svg('undo')}<span>${t.undo}</span></button>
      </div>
      <div class="mfe-foot">
        <button type="button" class="mfe-btn" data-a="cancel">${t.cancel}</button>
        <button type="button" class="mfe-btn go" data-a="use">${t.use}</button>
      </div>`;
    document.body.appendChild(root);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const hint = root.querySelector('.mfe-hint');
    const stage = root.querySelector('.mfe-stage');
    const view = root.querySelector('canvas');
    const btn = (a) => root.querySelector(`.mfe-tools [data-a="${a}"]`);
    const goBtn = root.querySelector('[data-a="use"]');
    const leftBtn = root.querySelector('.mfe-foot [data-a="cancel"]');

    // Image -> screen transform
    let fit = { s: 1, ox: 0, oy: 0 };
    function layout() {
      const r = stage.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      view.width = Math.round(r.width * dpr);
      view.height = Math.round(r.height * dpr);
      const s = Math.min(r.width / work.width, r.height / work.height);
      fit = { s, ox: (r.width - work.width * s) / 2, oy: (r.height - work.height * s) / 2, dpr };
      draw();
    }

    function norm(b) {
      return { x: Math.min(b.x0, b.x1), y: Math.min(b.y0, b.y1), w: Math.abs(b.x1 - b.x0), h: Math.abs(b.y1 - b.y0) };
    }

    function draw() {
      const g = view.getContext('2d');
      const { s, ox, oy, dpr } = fit;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, view.width, view.height);
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.imageSmoothingQuality = 'high';
      g.drawImage(work, ox, oy, work.width * s, work.height * s);
      if (!sel) return;
      const b = norm(sel);
      const x = ox + b.x * s, y = oy + b.y * s, w = b.w * s, h = b.h * s;
      if (mode === 'crop') {
        g.fillStyle = 'rgba(0,0,0,.55)';
        g.beginPath();
        g.rect(ox, oy, work.width * s, work.height * s);
        g.rect(x, y, w, h);
        g.fill('evenodd');
        g.strokeStyle = '#F2A900';
        g.lineWidth = 2;
        g.setLineDash([6, 5]);
        g.strokeRect(x, y, w, h);
        g.setLineDash([]);
      } else if (mode === 'hide') {
        g.fillStyle = 'rgba(29,38,34,.85)';
        g.fillRect(x, y, w, h);
        g.strokeStyle = '#F2A900';
        g.lineWidth = 2;
        g.strokeRect(x, y, w, h);
      }
    }

    function refresh() {
      hint.textContent = mode === 'crop' ? t.hintCrop : mode === 'hide' ? t.hintHide : t.hint;
      btn('crop').setAttribute('aria-pressed', String(mode === 'crop'));
      btn('hide').setAttribute('aria-pressed', String(mode === 'hide'));
      btn('undo').disabled = !history.length;
      btn('rotate').disabled = mode === 'crop';
      if (mode === 'crop') {
        goBtn.textContent = t.apply;
        goBtn.disabled = !(sel && norm(sel).w > 8 && norm(sel).h > 8);
        leftBtn.textContent = t.back;
      } else {
        goBtn.textContent = t.use;
        goBtn.disabled = false;
        leftBtn.textContent = t.cancel;
      }
    }

    function commit(next) {
      history.push(work);
      if (history.length > 12) history.shift();
      work = next;
      edited = true;
      layout();
      refresh();
    }

    function rotate() {
      const next = canvasOf(work.height, work.width);
      const g = next.getContext('2d');
      g.translate(next.width, 0);
      g.rotate(Math.PI / 2);
      g.drawImage(work, 0, 0);
      commit(next);
    }

    function applyCrop() {
      const b = norm(sel);
      const next = canvasOf(b.w, b.h);
      next.getContext('2d').drawImage(work, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h);
      sel = null;
      mode = null;
      commit(next);
    }

    function applyCover() {
      const b = norm(sel);
      sel = null;
      if (b.w < 4 || b.h < 4) { draw(); return; }
      const next = canvasOf(work.width, work.height);
      const g = next.getContext('2d');
      g.drawImage(work, 0, 0);
      g.fillStyle = COVER;
      g.fillRect(b.x, b.y, b.w, b.h);
      commit(next);
    }

    // Pointer -> image pixels (clamped to the picture)
    function toImage(e) {
      const r = view.getBoundingClientRect();
      const x = (e.clientX - r.left - fit.ox) / fit.s;
      const y = (e.clientY - r.top - fit.oy) / fit.s;
      return { x: Math.max(0, Math.min(work.width, x)), y: Math.max(0, Math.min(work.height, y)) };
    }
    view.addEventListener('pointerdown', (e) => {
      if (!mode) return;
      e.preventDefault();
      view.setPointerCapture(e.pointerId);
      const p = toImage(e);
      drag = e.pointerId;
      sel = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
      draw();
    });
    view.addEventListener('pointermove', (e) => {
      if (drag !== e.pointerId || !sel) return;
      const p = toImage(e);
      sel.x1 = p.x;
      sel.y1 = p.y;
      draw();
      if (mode === 'crop') refresh();
    });
    const up = (e) => {
      if (drag !== e.pointerId) return;
      drag = null;
      if (mode === 'hide' && sel) applyCover();
      else refresh();
    };
    view.addEventListener('pointerup', up);
    view.addEventListener('pointercancel', up);

    function setMode(m) {
      mode = mode === m ? null : m;
      sel = null;
      draw();
      refresh();
    }

    async function finish(useIt) {
      if (!useIt || !edited) return useIt && !edited ? blob : null;
      const s = Math.min(1, MAX_EDGE / Math.max(work.width, work.height));
      const out = s < 1 ? canvasOf(work.width * s, work.height * s) : work;
      if (out !== work) out.getContext('2d').drawImage(work, 0, 0, out.width, out.height);
      return new Promise((res) => out.toBlob((b) => res(b || blob), 'image/jpeg', 0.86));
    }

    return new Promise((resolve) => {
      const done = async (useIt) => {
        const result = await finish(useIt);
        window.removeEventListener('resize', layout);
        document.removeEventListener('keydown', onKey, true);
        root.remove();
        document.body.style.overflow = prevOverflow;
        if (prevFocus && prevFocus.focus) prevFocus.focus();
        resolve(result);
      };
      const onKey = (e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        if (mode) setMode(mode); else done(false);
      };
      root.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-a]');
        if (!b || b.disabled) return;
        const a = b.dataset.a;
        if (a === 'rotate') rotate();
        else if (a === 'crop' || a === 'hide') setMode(a);
        else if (a === 'undo' && history.length) { work = history.pop(); edited = work !== original || history.length > 0; sel = null; layout(); refresh(); }
        else if (a === 'use') { if (mode === 'crop') { if (sel) applyCrop(); } else done(true); }
        else if (a === 'cancel') { if (mode === 'crop' && !b.classList.contains('mfe-x')) setMode('crop'); else done(false); }
      });
      document.addEventListener('keydown', onKey, true);
      window.addEventListener('resize', layout);
      layout();
      refresh();
      root.querySelector('.mfe-x').focus();
    });
  };
})();
