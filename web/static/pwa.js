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
