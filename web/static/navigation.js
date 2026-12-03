const routeTitles = {
  home: 'Home', apps: 'Applications', services: 'Services & Processes',
  files: 'Files', ssh: 'Terminal', network: 'Network & VPN', storage: 'Storage',
  permissions: 'Permissions', settings: 'Settings'
};

const navigation = document.getElementById('sidebar');
const menuButton = document.getElementById('menu');
const narrowNavigation = matchMedia('(max-width:700px)');

function closeNavigation() {
  const restore = navigation.classList.contains('open') && navigation.contains(document.activeElement);
  navigation.classList.remove('open');
  document.getElementById('scrim').classList.remove('show');
  menuButton.setAttribute('aria-expanded', 'false');
  if (restore) menuButton.focus();
  navigation.inert = narrowNavigation.matches;
}
narrowNavigation.addEventListener('change', closeNavigation);

// The terminal is the only heavy feature in the shell: xterm.js is 488 KB
// (121 KB compressed) and the page never needs it until the owner opens
// Terminal. Loading it per-route keeps every other page's first visit free of
// it, and the files are fetched once because the service worker caches them.
let terminalLoad = null;
function loadTerminal() {
  if (terminalLoad) return terminalLoad;
  const add = (tag, attrs) => new Promise((resolve, reject) => {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) node[name] = value;
    node.addEventListener('load', resolve, { once: true });
    node.addEventListener('error', () => reject(new Error(`Could not load ${attrs.href || attrs.src}`)), { once: true });
    document.head.append(node);
  });
  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.href = '/vendor/xterm/xterm.css';
  document.head.append(style);
  terminalLoad = add('script', { src: '/vendor/xterm/xterm.js' })
    .then(() => add('script', { src: '/vendor/xterm/addon-fit.js' }))
    .then(() => add('script', { src: '/terminal.js' }));
  return terminalLoad;
}

function showRoute(route) {
  if (!Object.hasOwn(routeTitles, route)) route = 'home';
  for (const page of document.querySelectorAll('[data-view]')) {
    const active = page.dataset.view === route;
    page.hidden = !active;
    page.classList.toggle('active', active);
  }
  for (const link of document.querySelectorAll('[data-route]')) {
    const active = link.dataset.route === route;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (route === 'ssh') loadTerminal().catch(() => {});
  document.title = `${routeTitles[route]} · Turtle Shell`;
  const search = document.getElementById('search');
  if (search.value) {
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  }
  closeNavigation();
  window.scrollTo(0, 0);
  window.dispatchEvent(new CustomEvent('ts-route', { detail: route }));
}

function readRoute() {
  const route = location.hash.startsWith('#/') ? location.hash.slice(2) : 'home';
  if (route in routeTitles) showRoute(route);
  else {
    history.replaceState(null, '', `${location.pathname}${location.search}#/home`);
    showRoute('home');
  }
}

window.addEventListener('hashchange', readRoute);
document.addEventListener('click', event => {
  const link = event.target.closest('[data-route]');
  if (link) closeNavigation();
});
menuButton.addEventListener('click', () => {
  if (navigation.classList.contains('open')) return closeNavigation();
  navigation.inert = false;
  navigation.classList.add('open');
  document.getElementById('scrim').classList.add('show');
  menuButton.setAttribute('aria-expanded', 'true');
  navigation.querySelector('a[aria-current="page"]').focus();
});
document.getElementById('scrim').addEventListener('click', closeNavigation);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeNavigation();
  if (event.key === 'Tab' && narrowNavigation.matches && navigation.classList.contains('open')) {
    const links = [...navigation.querySelectorAll('a[href]')];
    const first = links[0], last = links.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first.focus();
    }
  }
});
readRoute();

const themeButton = document.getElementById('theme');
const themeSetting = document.getElementById('theme-setting');
themeSetting.value = document.documentElement.dataset.theme;
themeButton.addEventListener('click', () => {
  themeSetting.value = document.documentElement.dataset.theme;
});
themeSetting.addEventListener('change', () => {
  if (themeSetting.value !== document.documentElement.dataset.theme) themeButton.click();
});

const applicationLinkSetting = document.getElementById('application-link-setting');
const savedApplicationLinkBehavior = localStorage.getItem('applicationLinkBehavior');
applicationLinkSetting.value = savedApplicationLinkBehavior === 'current' ? 'current' : 'new-tab';
window.applyApplicationLinkTargets = (root = document) => {
  for (const link of root.querySelectorAll('[data-app-shortcut][href]')) {
    if (applicationLinkSetting.value === 'current') link.removeAttribute('target');
    else link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
};
window.applyApplicationLinkTargets();
applicationLinkSetting.addEventListener('change', () => {
  localStorage.setItem('applicationLinkBehavior', applicationLinkSetting.value);
  window.applyApplicationLinkTargets();
});

const refreshSetting = document.getElementById('refresh-interval');
const allowedIntervals = ['5000', '10000', '15000', '30000'];
const savedInterval = localStorage.getItem('metricsRefreshMs');
refreshSetting.value = allowedIntervals.includes(savedInterval) ? savedInterval : '5000';
refreshSetting.addEventListener('change', () => {
  localStorage.setItem('metricsRefreshMs', refreshSetting.value);
  window.dispatchEvent(new CustomEvent('metrics-refresh-change', { detail: Number(refreshSetting.value) }));
});

const metricSettings = [...document.querySelectorAll('[data-metric-setting]')];
const metricIds = metricSettings.map(setting => setting.dataset.metricSetting);
const defaultVisibleMetrics = new Set(metricIds);
let visibleMetrics = defaultVisibleMetrics;
try {
  const savedMetrics = JSON.parse(localStorage.getItem('dashboardVisibleMetrics') || 'null');
  if (Array.isArray(savedMetrics)) {
    const migratedMetrics = savedMetrics.map(metric => metric === 'zram' ? 'swap' : metric);
    if (migratedMetrics.every(metric => metricIds.includes(metric))) visibleMetrics = new Set(migratedMetrics);
  }
} catch {
  // An invalid browser preference falls back to showing every metric.
}

function renderMetricPreferences() {
  for (const setting of metricSettings) {
    const visible = visibleMetrics.has(setting.dataset.metricSetting);
    setting.checked = visible;
    document.querySelector(`[data-metric="${setting.dataset.metricSetting}"]`).hidden = !visible;
  }
}

function saveMetricPreferences() {
  visibleMetrics = new Set(metricSettings.filter(setting => setting.checked).map(setting => setting.dataset.metricSetting));
  localStorage.setItem('dashboardVisibleMetrics', JSON.stringify([...visibleMetrics]));
  renderMetricPreferences();
}

metricSettings.forEach(setting => setting.addEventListener('change', saveMetricPreferences));
document.getElementById('metrics-reset').addEventListener('click', () => {
  visibleMetrics = new Set(defaultVisibleMetrics);
  localStorage.setItem('dashboardVisibleMetrics', JSON.stringify([...visibleMetrics]));
  renderMetricPreferences();
});
renderMetricPreferences();
