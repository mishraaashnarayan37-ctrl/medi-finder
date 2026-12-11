// MedFinder: alert the customer when a pharmacy says it has their medicine.
// Watches the results page's own update checks (GET /api/requests/<token>) and, when a new
// "available" or "can get it" reply appears: beeps, vibrates, shows a banner, flashes the tab title
// and, if the page isn't on screen, shows a browser notification. Works while the results page is open.
(() => {
  const POSITIVE = { available: true, arrange: true };
  const seen = new Map(); // token -> Set of reply keys already known
  let audio = null;
  let swReg = null;
  const isHi = () => document.documentElement.lang === 'hi';
  const canNotify = () => 'Notification' in window;

  function registerSw() {
    if (swReg || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/mf-sw.js').then((r) => { swReg = r; }).catch(() => {});
  }
  if (canNotify() && Notification.permission === 'granted') registerSw();

  // Sound can only start after a tap, so unlock it on any tap.
  document.addEventListener('pointerdown', () => {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === 'suspended') audio.resume();
    } catch { /* no audio */ }
  }, true);

  // Ask for notification permission when the customer sends a search (the form with the area picker).
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (!form || !form.querySelector || !form.querySelector('#area')) return;
    registerSw();
    if (canNotify() && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  }, true);

  // Watch the results page's update checks.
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

  // The results page only checks for replies while it's on screen. While the customer is in another
  // app or tab, keep checking every 10 seconds (for up to 30 minutes per search) so the alert can fire.
  const BG_EVERY_MS = 10_000;
  const BG_FOR_MS = 30 * 60_000;
  const started = new Map(); // token -> when we first saw its results page
  const currentToken = () => {
    const m = /^#\/r\/([A-Za-z0-9_-]{16,64})/.exec(location.hash);
    return m && m[1];
  };
  setInterval(() => {
    const t = currentToken();
    if (!t) return;
    if (!started.has(t)) started.set(t, Date.now());
    if (document.visibilityState === 'visible' || Date.now() - started.get(t) > BG_FOR_MS) return;
    window.fetch(`/api/requests/${t}`, { credentials: 'same-origin' }).catch(() => {});
  }, BG_EVERY_MS);

  function check(token, d) {
    const found = [];
    for (const ph of d.pharmacies || []) {
      (ph.answers || []).forEach((a, i) => {
        if (POSITIVE[a.status]) found.push({ key: `${ph.name}|${i}|${a.status}`, ph, a, i });
      });
    }
    const known = seen.get(token);
    if (!known) { seen.set(token, new Set(found.map((x) => x.key))); return; } // first look: no alert
    const fresh = found.filter((x) => !known.has(x.key));
    fresh.forEach((x) => known.add(x.key));
    if (fresh.length) alertCustomer(token, fresh[0], d, fresh.length);
  }

  function message(x, d, count) {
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
    const msg = message(x, d, count);
    beep();
    try { navigator.vibrate && navigator.vibrate([250, 120, 250, 120, 400]); } catch { /* no vibration */ }
    banner(msg);
    flashTitle(msg.title);
    if (document.visibilityState !== 'visible') notify(token, msg);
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

  function banner(msg) {
    let el = document.getElementById('mf-alert');
    if (!el) {
      el = document.createElement('div');
      el.id = 'mf-alert';
      el.setAttribute('role', 'status');
      el.style.cssText = 'position:fixed;left:12px;right:12px;bottom:84px;z-index:9999;padding:14px 16px;'
        + 'border-radius:14px;background:#0b5d43;color:#fff;font:600 16px/1.35 Hind,system-ui,sans-serif;'
        + 'box-shadow:0 8px 24px rgba(0,0,0,.25);cursor:pointer;max-width:560px;margin:0 auto';
      el.addEventListener('click', () => { el.remove(); window.scrollTo({ top: 0, behavior: 'smooth' }); });
      document.body.appendChild(el);
    }
    el.textContent = `✓ ${msg.title} ${msg.body}`;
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
    setTimeout(stop, 4000); // if they're already looking at the page, stop flashing soon
  }

  function notify(token, msg) {
    if (!canNotify() || Notification.permission !== 'granted') return;
    const opts = { body: msg.body, tag: `mf-${token}`, renotify: true, icon: '/favicon.svg', data: { url: location.href } };
    if (swReg) { swReg.showNotification(msg.title, opts).catch(() => {}); return; }
    try {
      const n = new Notification(msg.title, opts);
      n.onclick = () => { window.focus(); n.close(); };
    } catch { /* phones need the service worker; it registers on the next search */ }
  }
})();
