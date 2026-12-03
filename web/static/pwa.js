// Install prompt plumbing. Kept out of the service worker so a browser without
// service-worker support still gets a working dashboard, and kept small so the
// shell does not pay for a feature most visits never use.
(() => {
  'use strict';
  const install = document.getElementById('pwa-install');
  const state = document.getElementById('pwa-state');
  const standalone = window.matchMedia('(display-mode: standalone)').matches
    || window.navigator.standalone === true;
  let deferred = null;
  const hide = (label) => {
    if (install) install.hidden = true;
    if (state) state.textContent = label;
  };
  // The row reports one of three honest states: already installed, installable
  // (the button is there), or not offered by this browser. A permanent
  // "Install" button that does nothing is worse than no button.
  if (standalone) hide('Installed');
  window.addEventListener('beforeinstallprompt', event => {
    // Chrome would otherwise show its own mini-infobar moments after load; the
    // dashboard's Settings row is the only place that offers the install, so a
    // floating prompt never covers the metrics the owner opened the page for.
    event.preventDefault();
    deferred = event;
    if (install && !standalone) {
      install.hidden = false;
      install.dataset.ready = 'true';
      if (state) state.textContent = 'Available';
    }
  });
  window.addEventListener('appinstalled', () => { deferred = null; hide('Installed'); });
  // `beforeinstallprompt` fires before `load` in Chromium, so anything still
  // empty after it is a browser that will never offer the install (Firefox,
  // Safari outside a home-screen save, or a page already installed elsewhere).
  window.addEventListener('load', () => {
    if (!deferred && !standalone && state) state.textContent = 'Browser menu';
    if (!deferred && !standalone && install) install.hidden = true;
  }, { once: true });
  if (install) {
    install.addEventListener('click', async () => {
      if (!deferred) return;
      const event = deferred;
      deferred = null;
      event.prompt();
      try { await event.userChoice; } catch { /* a dismissed prompt is not an error */ }
      hide('Installed');
    });
  }
})();

// Service worker registration and the one-way reload it asks for.
//
// A deploy reaches an open page two ways, and both need the same answer. If
// `sw.js` itself changed the browser installs a new worker and fires
// `controllerchange`; if only the shell changed, the running worker notices the
// new HTML and posts `ts-shell-updated`. Either way the page reloads once, so it
// never keeps running against half-old files. Registration is deferred to the
// load event: the first paint and the first metrics request must not compete
// with the worker's own startup.
(() => {
  'use strict';
  if (!('serviceWorker' in navigator)) return;
  // A plain-HTTP origin that is not localhost cannot register a worker, and the
  // browser only logs an error; skip it rather than fail visibly over the VPN
  // address the owner actually uses.
  const secure = window.isSecureContext
    || ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(location.hostname);
  if (!secure) return;
  const hadController = !!navigator.serviceWorker.controller;
  // One reload per page, whichever signal arrives first: a new worker taking
  // over and a rebuilt shell are the same event from the owner's point of view.
  let reloading = false;
  const reloadOnce = () => {
    if (reloading) return;
    reloading = true;
    location.reload();
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // The first install adopts the page without a reload; later activations
    // mean a new build replaced the shell, so one reload makes them match.
    if (hadController) reloadOnce();
  });
  navigator.serviceWorker.addEventListener('message', event => {
    if (event.data?.type === 'ts-shell-updated') reloadOnce();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .catch(() => { /* offline install is best effort; the dashboard still works */ });
  });
})();
