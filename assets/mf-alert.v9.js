// Dawakhana extras that run next to the app:
// 1. Customers: alert (beep, vibration, banner, title, notification) when a pharmacy says it has the medicine
//    or sends a message.
// 2. Pharmacies: "Turn on alerts" so the phone gets new-enquiry notifications even when Dawakhana is closed.
// 3. Installed app: opens straight to the pharmacy's page on a pharmacy phone.
// When this file changes, give it a new name (mf-alert.vN.js) and update index.html: /assets is cached for a year.
(() => {
  const isHi = () => document.documentElement.lang === 'hi';
  const hasSw = 'serviceWorker' in navigator;
  const canNotify = 'Notification' in window;
  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
    del: (k) => { try { localStorage.removeItem(k); } catch { /* private mode */ } },
  };
  let swReg = null;
  const registerSw = () => {
    if (!hasSw) return Promise.resolve(null);
    return navigator.serviceWorker.register('/mf-sw.js').then((r) => (swReg = r)).catch(() => null);
  };

  // ---------------------------------------------------------------- 3. installed app on a pharmacy phone
  const portalKey = () => (/^#\/p\/([A-Za-z0-9_-]{16,64})/.exec(location.hash) || [])[1] || null;
  if (standalone() && /[?&]source=app\b/.test(location.search) && (!location.hash || location.hash === '#/')) {
    const saved = store.get('mf-portal');
    if (saved && saved.startsWith(location.origin + '/#/p/')) location.replace(saved);
  }

  // ---------------------------------------------------------------- 1. customer alerts
  const POSITIVE = { available: true, arrange: true };
  const seen = new Map(); // token -> Set of reply keys already known
  const last = new Map(); // token -> latest request data
  let audio = null;

  if (canNotify && Notification.permission === 'granted') registerSw();
  if (hasSw) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'mf-push') window.dispatchEvent(new Event('mf-refresh'));
    });
  }

  document.addEventListener('pointerdown', () => {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === 'suspended') audio.resume();
    } catch { /* no audio */ }
  }, true);

  // Ask for notification permission when the customer sends a search (the form with the area picker)
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (!form || !form.querySelector || !form.querySelector('#area')) return;
    registerSw();
    if (canNotify && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  }, true);

  const realFetch = window.fetch;
  window.fetch = function (input, init) {
    const p = realFetch.apply(this, arguments);
    try {
      const url = typeof input === 'string' ? input : input && input.url;
      const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      const m = /\/api\/requests\/([A-Za-z0-9_-]{16,64})(?:[?#]|$)/.exec(url || '');
      if (m && method === 'GET') {
        p.then((res) => { if (res.ok) res.clone().json().then((d) => check(m[1], d)).catch(() => {}); }).catch(() => {});
      }
    } catch { /* never break the app */ }
    return p;
  };

  // The results page only checks while on screen; keep checking in the background so alerts can fire.
  // Every 20 s while the search is open, every 60 s after it closes (late replies), for up to 2 hours (several 30-minute rounds).
  const started = new Map();
  let tick = 0;
  setInterval(() => {
    tick++;
    const t = (/^#\/r\/([A-Za-z0-9_-]{16,64})/.exec(location.hash) || [])[1];
    if (!t) return;
    if (!started.has(t)) started.set(t, Date.now());
    if (document.visibilityState === 'visible' || Date.now() - started.get(t) > 120 * 60_000) return;
    const d = last.get(t);
    if (tick % 2 !== 0) return;
    if (d && (d.closed || d.outcome) && tick % 6 !== 0) return;
    realFetch(`/api/requests/${t}`, { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json().then((x) => check(t, x)) : null)).catch(() => {});
  }, 10_000);

  function check(token, d) {
    last.set(token, d);
    const found = [];
    for (const ph of d.pharmacies || []) {
      (ph.answers || []).forEach((a, i) => {
        if (POSITIVE[a.status]) found.push({ key: `${ph.name}|${i}|${a.status}`, ph, a, i });
      });
      (ph.messages || []).forEach((m, n) => { if (!m.fromCustomer) found.push({ key: `${ph.name}|msg|${n}`, ph, msg: m }); });
    }
    const known = seen.get(token);
    if (!known) { seen.set(token, new Set(found.map((x) => x.key))); return; } // first look: no alert
    const fresh = found.filter((x) => !known.has(x.key));
    fresh.forEach((x) => known.add(x.key));
    if (fresh.length) alertCustomer(token, fresh[0], d, fresh.length);
  }

  function customerMessage(x, d, count) {
    if (x.msg) {
      const said = x.msg.text || (isHi() ? 'कृपया हमें कॉल करें।' : 'Please call us.');
      return isHi()
        ? { title: `${x.ph.name} का संदेश`, body: said }
        : { title: `Message from ${x.ph.name}`, body: said };
    }
    const med = (d.items && d.items[x.i] && d.items[x.i].name) || (isHi() ? 'आपकी दवा' : 'your medicine');
    const more = count > 1 ? (isHi() ? ` (+${count - 1} और)` : ` (+${count - 1} more)`) : '';
    if (isHi()) {
      return x.a.status === 'available'
        ? { title: 'दवा मिल गई!', body: `${x.ph.name} के पास ${med} है${more}` }
        : { title: 'दवा मिल सकती है', body: `${x.ph.name} ${med} मँगवा सकते हैं${more}` };
    }
    return x.a.status === 'available'
      ? { title: 'Medicine found!', body: `${x.ph.name} has ${med}${more}` }
      : { title: 'A pharmacy can get it', body: `${x.ph.name} can get ${med} for you${more}` };
  }

  function alertCustomer(token, x, d, count) {
    const msg = customerMessage(x, d, count);
    beep();
    try { navigator.vibrate && navigator.vibrate([250, 120, 250, 120, 400]); } catch { /* no vibration */ }
    banner(`✓ ${msg.title} ${msg.body}`);
    flashTitle(msg.title);
    if (document.visibilityState !== 'visible') notify(msg, `mf-${token}`);
  }

  function beep() {
    try {
      if (!audio) return;
      const t = audio.currentTime;
      [880, 1175, 1568].forEach((f, n) => {
        const o = audio.createOscillator();
        const g = audio.createGain();
        o.type = 'sine';
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t + n * 0.18);
        g.gain.exponentialRampToValueAtTime(0.35, t + n * 0.18 + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + n * 0.18 + 0.16);
        o.connect(g).connect(audio.destination);
        o.start(t + n * 0.18);
        o.stop(t + n * 0.18 + 0.17);
      });
    } catch { /* no sound */ }
  }

  const css = document.createElement('style');
  css.textContent = `
  .mfx{position:fixed;left:12px;right:12px;z-index:9999;max-width:560px;margin:0 auto;border-radius:14px;
    font:500 16px/1.4 Hind,system-ui,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.22)}
  .mfx-banner{bottom:calc(84px + env(safe-area-inset-bottom,0px));padding:14px 16px;background:var(--ink,#0A5C45);
    color:var(--on-ink,#fff);font-weight:600;cursor:pointer}
  .mfx-card{bottom:calc(16px + env(safe-area-inset-bottom,0px));padding:16px;background:var(--surface,#fff);
    color:var(--text,#13201B);border:1px solid var(--line,#D5E2DB)}
  .mfx-card b{display:block;font-size:17px;margin-bottom:4px}
  .mfx-card p{margin:0 0 12px;color:var(--muted,#4D5E56)}
  .mfx-row{display:flex;gap:8px;flex-wrap:wrap}
  .mfx-btn{font:600 16px Hind,system-ui,sans-serif;border-radius:10px;padding:10px 16px;border:1px solid var(--line,#D5E2DB);
    background:transparent;color:var(--text,#13201B);cursor:pointer;min-height:44px}
  .mfx-btn.main{background:var(--ink,#0A5C45);color:var(--on-ink,#fff);border-color:transparent}
  .mfx-pill{bottom:calc(16px + env(safe-area-inset-bottom,0px));left:auto;right:12px;margin:0;padding:8px 12px;
    background:var(--surface,#fff);color:var(--text,#13201B);border:1px solid var(--line,#D5E2DB);font-size:14px;
    display:flex;align-items:center;gap:10px}
  .mfx-pill button{font:600 14px Hind,system-ui,sans-serif;background:none;border:0;color:var(--ink,#0A5C45);
    text-decoration:underline;cursor:pointer;padding:6px 0;min-height:32px}`;
  document.head.appendChild(css);

  function banner(text) {
    let el = document.getElementById('mf-alert');
    if (!el) {
      el = document.createElement('div');
      el.id = 'mf-alert';
      el.className = 'mfx mfx-banner';
      el.setAttribute('role', 'status');
      el.addEventListener('click', () => { el.remove(); window.scrollTo({ top: 0, behavior: 'smooth' }); });
      document.body.appendChild(el);
    }
    el.textContent = text;
    clearTimeout(el._t);
    el._t = setTimeout(() => el.remove(), 12000);
  }

  let titleTimer = null;
  function flashTitle(text) {
    if (titleTimer) return;
    const original = document.title;
    let on = false;
    titleTimer = setInterval(() => { on = !on; document.title = on ? `✓ ${text}` : original; }, 1000);
    const stop = () => {
      if (document.visibilityState !== 'visible') return;
      clearInterval(titleTimer); titleTimer = null; document.title = original;
      document.removeEventListener('visibilitychange', stop);
    };
    document.addEventListener('visibilitychange', stop);
    setTimeout(stop, 4000);
  }

  function notify(msg, tag) {
    if (!canNotify || Notification.permission !== 'granted') return;
    const opts = { body: msg.body, tag, renotify: true, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', data: { url: location.href } };
    if (swReg) { swReg.showNotification(msg.title, opts).catch(() => {}); return; }
    try {
      const n = new Notification(msg.title, opts);
      n.onclick = () => { window.focus(); n.close(); };
    } catch { /* phones need the service worker; it registers on the next search */ }
  }

  // ---------------------------------------------------------------- 2. pharmacy alerts (web push)
  const T = {
    en: {
      title: 'Get alerts for new enquiries',
      text: 'Your phone will ring for each new enquiry, even when Dawakhana is closed.',
      on: 'Turn on alerts', later: 'Not now', pill: '🔔 Alerts on', off: 'Turn off',
      ios: 'On iPhone: tap Share, then “Add to Home Screen”. Open Dawakhana from your home screen and turn on alerts there.',
      blocked: 'Alerts are blocked for this site. Allow notifications for this site in your browser settings, then try again.',
      failed: 'Couldn’t turn on alerts. Check your internet and try again.',
    },
    hi: {
      title: 'नई पूछताछ के अलर्ट पाएँ',
      text: 'हर नई पूछताछ पर आपका फ़ोन बजेगा, दवाखाना बंद होने पर भी।',
      on: 'अलर्ट चालू करें', later: 'अभी नहीं', pill: '🔔 अलर्ट चालू', off: 'बंद करें',
      ios: 'iPhone पर: Share दबाएँ, फिर “Add to Home Screen”। होम स्क्रीन से दवाखाना खोलें और वहाँ अलर्ट चालू करें।',
      blocked: 'इस साइट के अलर्ट बंद हैं। ब्राउज़र सेटिंग में इस साइट के लिए नोटिफ़िकेशन की अनुमति दें, फिर दोबारा कोशिश करें।',
      failed: 'अलर्ट चालू नहीं हो सके। इंटरनेट देखें और दोबारा कोशिश करें।',
    },
  };
  const t = (k) => (isHi() ? T.hi : T.en)[k];
  let vapidKey; // undefined: not asked yet; null: alerts not set up on the server
  let uiFor = null;

  const b64ToBytes = (s) => {
    const raw = atob((s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  };
  const api = (key, path, body) => realFetch(path, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'medfinder', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  const clearUi = () => document.querySelectorAll('.mfx-card,.mfx-pill').forEach((el) => el.remove());

  async function portalPage() {
    const key = portalKey();
    if (!key) { uiFor = null; clearUi(); return; }
    if (uiFor === key) return;
    uiFor = key;
    // A one-time invite only sets the PIN: no alerts or saved page until the phone is signed in.
    const me = await realFetch('/api/portal/me', { headers: { authorization: `Bearer ${key}` } })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!me || me.needsPin) { uiFor = null; clearUi(); return; }
    store.set('mf-portal', location.origin + '/#/p/' + key); // the installed app opens here
    if (hasSw && 'caches' in window) {
      caches.open('mf').then((c) => c.put('/__mf/portal-url', new Response(location.origin + '/#/p/' + key))).catch(() => {});
    }
    const pushable = hasSw && 'PushManager' in window && canNotify;
    const iosBrowser = /iPhone|iPad|iPod/.test(navigator.userAgent) && !standalone();
    if (!pushable && !iosBrowser) return;
    if (vapidKey === undefined) {
      vapidKey = await realFetch('/api/push/key').then((r) => r.json()).then((d) => d.key || null).catch(() => null);
    }
    if (!vapidKey) return;
    if (iosBrowser && !pushable) { showCard(key, true); return; }
    const reg = await registerSw();
    const sub = reg && await reg.pushManager.getSubscription().catch(() => null);
    if (sub && Notification.permission === 'granted') {
      // Make sure this phone is linked to this pharmacy (also after a new link)
      if (store.get('mf-push-key') !== key) {
        const ok = await api(key, '/api/portal/push', { subscription: sub.toJSON() }).then((r) => r.ok).catch(() => false);
        if (ok) store.set('mf-push-key', key);
      }
      showPill(key);
      return;
    }
    if (store.get('mf-push-later') && Date.now() - Number(store.get('mf-push-later')) < 24 * 3600_000) return;
    showCard(key, false);
  }

  function showCard(key, iosHelp, note) {
    clearUi();
    const el = document.createElement('div');
    el.className = 'mfx mfx-card';
    el.setAttribute('role', 'region');
    el.setAttribute('aria-label', t('title'));
    const b = document.createElement('b'); b.textContent = t('title');
    const p = document.createElement('p'); p.textContent = note || (iosHelp ? t('ios') : t('text'));
    const row = document.createElement('div'); row.className = 'mfx-row';
    if (!iosHelp) {
      const on = document.createElement('button');
      on.className = 'mfx-btn main'; on.type = 'button'; on.textContent = t('on');
      on.addEventListener('click', () => turnOn(key, on));
      row.appendChild(on);
    }
    const later = document.createElement('button');
    later.className = 'mfx-btn'; later.type = 'button'; later.textContent = t('later');
    later.addEventListener('click', () => { store.set('mf-push-later', String(Date.now())); el.remove(); });
    row.appendChild(later);
    el.append(b, p, row);
    document.body.appendChild(el);
  }

  function showPill(key) {
    clearUi();
    window.mfPushOn = true; // the pharmacy page can check less often: new enquiries arrive as alerts
    const el = document.createElement('div');
    el.className = 'mfx mfx-pill';
    const s = document.createElement('span'); s.textContent = t('pill');
    const off = document.createElement('button'); off.type = 'button'; off.textContent = t('off');
    off.addEventListener('click', () => turnOff(key));
    el.append(s, off);
    document.body.appendChild(el);
  }

  async function turnOn(key, btn) {
    btn.disabled = true;
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { showCard(key, false, t('blocked')); return; }
      const reg = await registerSw();
      await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription())
        || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(vapidKey) }));
      const res = await api(key, '/api/portal/push', { subscription: sub.toJSON() });
      if (!res.ok) throw new Error(String(res.status));
      store.set('mf-push-key', key);
      store.del('mf-push-later');
      showPill(key);
    } catch {
      showCard(key, false, t('failed'));
    }
  }

  async function turnOff(key) {
    const reg = await registerSw();
    const sub = reg && await reg.pushManager.getSubscription().catch(() => null);
    if (sub) {
      await api(key, '/api/portal/push-off', { endpoint: sub.endpoint }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
    store.del('mf-push-key');
    window.mfPushOn = false;
    uiFor = null;
    clearUi();
    store.set('mf-push-later', String(Date.now()));
  }

  const route = () => { portalPage().catch(() => {}); };
  window.addEventListener('hashchange', route);
  // React renders after this script; wait a moment so the card sits on top of the page
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(route, 400));
  else setTimeout(route, 400);
  new MutationObserver(() => { // language switch: redraw the card in the new language
    if (uiFor) { const k = uiFor; uiFor = null; clearUi(); if (k === portalKey()) route(); }
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
})();
