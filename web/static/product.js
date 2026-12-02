(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  // getRandomValues also works on VPN HTTP origins; randomUUID requires HTTPS
  // or a trusted localhost origin. These IDs identify UI dialogs/rules only.
  const uniqueId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
  const el = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const button = (text, action, className) => {
    const node = el('button', text, className);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  };
  const label = (text, input) => {
    const node = el('label', text); node.append(input); return node;
  };
  const input = (name, value = '', type = 'text') => {
    const node = document.createElement('input'); node.name = name; node.value = value; node.type = type; return node;
  };
  const select = (values, value) => {
    const node = document.createElement('select');
    for (const [key, text] of values) { const option = el('option', text); option.value = key; node.append(option); }
    node.value = value; return node;
  };
  const message = (node, text, error = false, tone = error ? 'error' : 'info') => {
    node.textContent = text;
    node.classList.toggle('product-error', error);
    node.dataset.tone = tone;
  };
  let session = null, csrf = '', loginDialog = null, sessionReady = null;
  const account = $('owner-account');
  const browsers = [];
  function dialog(title) {
    const previous = document.activeElement;
    const node = el('dialog', undefined, 'product-dialog');
    const heading = el('h2', title); heading.id = 'dialog-' + uniqueId();
    node.setAttribute('aria-labelledby', heading.id);
    node.append(heading);
    const status = el('p', '', 'product-status'); status.setAttribute('role', 'status');
    const actions = el('div', undefined, 'dialog-actions');
    const close = () => node.close();
    actions.append(button('Cancel', close));
    node.append(status, actions);
    node.addEventListener('close', () => { node.remove(); if (previous?.isConnected) previous.focus(); else document.querySelector('[data-view]:not([hidden]) button')?.focus(); });
    document.body.append(node);
    node.showModal();
    return { node, status, actions, close, add: (...nodes) => status.before(...nodes) };
  }
  async function ownerFetch(path, options = {}) {
    const publicEndpoint = ['/api/owner/session', '/api/owner/login'].includes(path);
    if (!publicEndpoint && !session) {
      await window.tsSessionReady;
      if (!session) { signIn(); throw new Error('Owner sign in required. Sign in, then retry.'); }
    }
    const headers = new Headers(options.headers);
    if (csrf && path.startsWith('/api/')) headers.set('X-TS-CSRF', csrf);
    const requestSession = session;
    const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...options, headers });
    if (!publicEndpoint && requestSession !== session) throw new Error('Owner session changed. Retry after signing in.');
    if (response.status === 401 && !publicEndpoint) {
      session = null; csrf = ''; account.textContent = 'Owner sign in'; forgetSession();
      for (const browser of browsers) browser.clear();
      for (const open of document.querySelectorAll('.product-dialog')) open.close();
      window.dispatchEvent(new CustomEvent('ts-owner-session', { detail: false }));
      signIn(); throw new Error('Owner session expired. Sign in, then retry.');
    }
    return response;
  }
  window.tsFetch = ownerFetch;
  async function api(path, options = {}) {
    const headers = { ...options.headers };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await ownerFetch(path, { ...options, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
    if (!response.ok) {
      let detail;
      try { const body = await response.json(); detail = body.error || body.message; } catch {}
      throw new Error(typeof detail === 'string' ? detail : 'Request failed (' + response.status + '). Retry after checking access and server status.');
    }
    return response.status === 204 ? {} : response.json();
  }
  async function loadSession(notify = true) {
    // Single flight: every consumer awaits this promise, so a page that loads
    // straight onto a protected route does not race the session. It is dropped
    // whenever the session changes, because a cached `null` would otherwise
    // outlive a successful sign-in.
    if (sessionReady) return sessionReady;
    sessionReady = readSession(notify);
    return sessionReady;
  }
  async function readSession(notify) {
    const data = await api('/api/owner/session');
    session = data.authenticated ? data : null;
    csrf = session ? (data.csrf || csrf) : '';
    account.textContent = session ? session.username + ' · Sign out' : 'Owner sign in';
    if(notify) window.dispatchEvent(new CustomEvent('ts-owner-session', { detail: !!session }));
    return session;
  }
  // `tsSessionReady` is only ever the first answer: it proves that a page load
  // sent no private request before the owner was known. A feature that opens
  // AFTER a sign-in must read the live state, never that stale promise.
  const forgetSession = () => { sessionReady = null; };
  window.tsSession = () => session;
  function signIn() {
    if (loginDialog?.node.isConnected) return loginDialog;
    const d = dialog('Owner sign in'); loginDialog = d;
    const form = el('form'), username = input('username'), password = input('password', '', 'password');
    username.autocomplete = 'username'; password.autocomplete = 'current-password'; username.required = password.required = true;
    const submit = el('button', 'Sign in', 'primary'); submit.type = 'submit';
    form.append(label('Username', username), label('Password', password), submit);
    d.add(el('p', 'Use the owner account configured on this server. Workers cannot administer this dashboard.', 'panel-note'), form);
    form.addEventListener('submit', async (event) => {
      event.preventDefault(); submit.disabled = true; message(d.status, 'Signing in…');
      try {
        const login = await api('/api/owner/login', { method: 'POST', body: { username: username.value, password: password.value } });
        csrf = typeof login.csrf === 'string' ? login.csrf : '';
        if (!csrf) throw new Error('Owner sign-in proof is unavailable. Retry signing in.');
        password.value = ''; sessionReady = null;
        if (!await loadSession()) throw new Error('Owner session could not be confirmed. Retry signing in.'); d.close(); loginDialog = null; await route();
      } catch (error) { password.value = ''; message(d.status, error.message, true); }
      finally { submit.disabled = false; }
    });
    d.node.addEventListener('close', () => { password.value = ''; loginDialog = null; });
    username.focus(); return d;
  }
  account.addEventListener('click', async () => {
    if (!session) { signIn(); return; }
    try {
      await api('/api/owner/logout', { method: 'POST', body: {} });
      session = null; csrf = '';
      account.textContent = 'Owner sign in'; forgetSession();
      window.dispatchEvent(new CustomEvent('ts-owner-session', { detail: false }));
      for (const browser of browsers) browser.clear();
      for (const open of document.querySelectorAll('.product-dialog')) open.close();
    } catch (error) { const d = dialog('Sign out'); message(d.status, error.message, true); }
  });
  const join = (path, name) => (path === '/' ? '' : path.replace(/\/$/, '')) + '/' + name;
  const fsUrl = (endpoint, area, path) => '/api/fs/' + endpoint + '?' + new URLSearchParams({ area, path });
  const dateMs = value => typeof value === 'number' ? value * 1000 : Date.parse(value);
  const displayDate = value => Number.isFinite(dateMs(value)) ? new Date(dateMs(value)).toLocaleString() : 'Unavailable';
  const units = (bytes) => Number.isFinite(Number(bytes)) ? (Number(bytes) / 1073741824).toFixed(2) + ' GiB' : 'Unavailable';
  const fileSize = (bytes) => bytes == null ? '—' : bytes < 1024 ? bytes + ' B' : bytes < 1048576 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1048576).toFixed(1) + ' MiB';
  async function fileTicket(kind, area, path, signal) {
    const data = await api('/api/fs/ticket', { method: 'POST', body: { area, path, kind }, signal });
    const url = new URL(data.url, location.origin);
    if (url.origin !== location.origin || url.pathname !== '/api/fs/' + kind || url.searchParams.get('area') !== area || url.searchParams.get('path') !== path || !url.searchParams.get('ticket')) {
      throw new Error('File access link is unavailable. Retry after signing in.');
    }
    return url.href;
  }
  async function download(area, path) {
    const url = await fileTicket('download', area, path);
    const link = el('a'); link.href = url; link.download = ''; document.body.append(link); link.click(); link.remove();
  }
  async function preview(area, entry) {
    const d = dialog(entry.name), controller = new AbortController();
    d.node.addEventListener('close', () => controller.abort());
    const link = el('a', 'Download file'); link.download = ''; d.add(link);
    const extension = entry.name.split('.').at(-1).toLowerCase();
    message(d.status, 'Preparing private file access…');
    try {
      link.href = await fileTicket('download', area, entry.path, controller.signal);
      if (!d.node.isConnected) return;
      if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp'].includes(extension)) {
        const url = await fileTicket('preview', area, entry.path, controller.signal);
        if (!d.node.isConnected) return;
        const image = el('img'); image.alt = entry.name; image.loading = 'lazy'; image.src = url;
        image.addEventListener('error', () => message(d.status, 'Image preview unavailable. Download the file to inspect it.', true)); d.add(image);
        message(d.status, 'Image preview · the private access link expires after 15 minutes. Reopen to refresh.');
      } else if (['mp4', 'webm', 'ogg', 'mov', 'm4v'].includes(extension)) {
        const url = await fileTicket('preview', area, entry.path, controller.signal);
        if (!d.node.isConnected) return;
        const video = el('video'); video.controls = true; video.preload = 'metadata'; video.src = url;
        video.addEventListener('error', () => message(d.status, 'This browser cannot play this video. Download the original file.', true));
        d.add(video); d.node.addEventListener('close', () => { video.pause(); video.removeAttribute('src'); video.load(); });
        message(d.status, 'Video preview · reopen after 15 minutes to refresh private access.');
      } else if (['txt','md','json','csv','log','toml','yaml','yml','rs','py','js','css','sh','conf','ini'].includes(extension)) {
        message(d.status, 'Loading bounded text preview…');
        const response = await ownerFetch(fsUrl('preview', area, entry.path), { signal: controller.signal });
        if (!response.ok) throw new Error('Preview unavailable (' + response.status + ').');
        const reader = response.body.getReader(); const decoder = new TextDecoder(); let text = '', bytes = 0, truncated = false;
        while (true) {
          const part = await reader.read(); if (part.done) break;
          const remaining = 262144 - bytes; text += decoder.decode(part.value.subarray(0, remaining), { stream: true }); bytes += part.value.length;
          if (bytes >= 262144) { truncated = true; await reader.cancel(); break; }
        }
        text += decoder.decode(); if (!d.node.isConnected) return; d.add(el('pre', text));
        message(d.status, truncated ? 'Preview limited to 256 KiB. Download for the complete file.' : 'Text preview · content is displayed as text.');
      } else message(d.status, 'Preview unavailable for this format. HTML, SVG, and active documents are download only.');
    } catch (error) { if (error.name !== 'AbortError' && d.node.isConnected) message(d.status, error.message, true); }
  }
  // Shared file manager used by Files (icon grid) and Storage (full manager).
  //
  // `mode: 'icons'` is the Finder-like NAS surface: large tiles, a small caption,
  // and only the actions a private file drop needs. `mode: 'manager'` is the
  // complete host file manager: sortable columns, multi-select toolbar, search,
  // upload/download and a capacity readout.
  function fileBrowser(root, area, mode = 'manager') {
    root.classList.add('product', mode === 'icons' ? 'product-icons' : 'product-manager');
    const icons = mode === 'icons';
    const panel = el('section', undefined, 'panel');
    const heading = el('div', undefined, 'panel-heading');
    const privacy = el('span', area === 'nas' ? 'Private · confirmation pending' : 'Owner OS rights', 'badge');
    heading.append(el('h2', area === 'nas' ? 'Private NAS' : 'Host files'), privacy);
    const status = el('p', 'Sign in to browse files.', 'product-status'); status.setAttribute('role', 'status');
    const capacity = el('div'), crumbs = el('nav', undefined, 'product-breadcrumbs'); crumbs.setAttribute('aria-label', area === 'nas' ? 'NAS folders' : 'Host folders');

    // The icon grid is the primary surface for both areas — icons first, text
    // short. Storage additionally keeps a sortable table, because column work
    // (size order, modification dates) is still faster there.
    const gridBody = el('div', undefined, 'file-grid'); gridBody.setAttribute('role', 'list');
    const listBody = el('div', undefined, 'product-list-wrap');
    const table = el('table', undefined, 'product-list');
    const thead = el('thead'), header = el('tr'), tbody = el('tbody');
    const all = input('select-all', '', 'checkbox'); all.setAttribute('aria-label', 'Select all visible files');
    const sort = select([['name','Name'],['size','Size'],['modified','Modified']], 'name'); sort.setAttribute('aria-label', 'Sort files');
    const sortLabel = label('Sort files', sort); sortLabel.className = 'file-sort';
    header.append(el('th', 'Name'), el('th', 'Size'), el('th', 'Modified'));
    thead.append(header); table.append(thead, tbody); listBody.append(table);
    const viewToggle = mode === 'manager' ? el('div', undefined, 'view-toggle') : null;
    let view = mode === 'manager' ? (localStorage.getItem('storageView') === 'list' ? 'list' : 'grid') : 'grid';

    const selectionInfo = el('aside', undefined, 'product-side');
    const toolbar = el('div', undefined, 'product-toolbar');
    const footer = el('div', undefined, 'product-toolbar'), count = el('span', '0 selected', 'product-status');
    const previous = button('Previous page', () => load(path, Math.max(0, offset - pageSize)));
    const next = button('Next page', () => load(path, offset + entries.length));
    // Status and paging share one line: both are about the list, and two thin
    // rows cost as much as one item row.
    footer.append(status, count, previous, next);
    // Storage must not open on `/` where the owner's account only has search
    // permission; the first readable place from the server becomes the start.
    let path = '/', startPath = null, parent = null, offset = 0, pageSize = 100, entries = [], selected = new Set(), clipboard = null, busy = false, total = 0, searching = false, searchController = null, requestEpoch = 0, dragging = false;

    const placesBar = el('div', undefined, 'product-places');
    // The address bar is not a permanent row: breadcrumbs are the way around,
    // and typing a path is the rare case. It lives in `Tools`, so the contract
    // "type a path and press Go" survives without charging every visit for it.
    const pathbar = el('div', undefined, 'product-path'), pathForm = el('form'), pathInput = input('path', '/');
    pathInput.setAttribute('aria-label', area === 'nas' ? 'NAS path' : 'Host path');
    const go = el('button', 'Go'); go.type = 'submit'; pathForm.append(pathInput, go);
    const up = button('Up', () => load(parent || '/'));
    const copyPath = button('Copy path', async () => {
      try { await navigator.clipboard.writeText(path); message(status, 'Path copied.'); }
      catch { pathInput.select(); message(status, 'Clipboard unavailable. Copy the selected path.'); }
    });
    // The address form lives in `Tools`, which is the one place a typed path is
    // asked for; it is a normal input there, not a nested disclosure.
    pathbar.append(pathForm, copyPath);

    const searchToggle = button('Find', () => setSearchOpen(searchRow.hidden), 'search-toggle');
    searchToggle.setAttribute('aria-label', area === 'nas' ? 'Search NAS filenames' : 'Search Storage filenames');
    searchToggle.setAttribute('aria-expanded', 'false');
    searchToggle.setAttribute('aria-controls', 'file-search-' + area);
    function setSearchOpen(open) {
      searchForm.hidden = !open;
      searchRow.hidden = !open;
      searchToggle.setAttribute('aria-expanded', String(open));
      if (open) searchInput.focus();
      else if (!searching && !searchInput.value) message(status, status.dataset.base || '');
    }
    const searchForm = el('form', undefined, 'product-path'), searchInput = input('query'), recursiveSearch = input('recursive', '', 'checkbox');
    searchForm.id = 'file-search-' + area;
    searchForm.hidden = true;
    const searchRow = el('div', undefined, 'browser-search');
    searchRow.hidden = true;
    searchInput.type = 'search'; searchInput.placeholder = 'Find a name…'; searchInput.maxLength = 512; searchInput.required = true;
    searchInput.setAttribute('aria-label', area === 'nas' ? 'Search NAS filenames' : 'Search Storage filenames'); recursiveSearch.checked = true;
    const searchSubmit = el('button', 'Search'); searchSubmit.type = 'submit';
    const cancelSearch = button('Cancel search', () => { searchController?.abort(); requestEpoch++; busy = false; cancelSearch.hidden = true; searchSubmit.disabled = false; update(); message(status, 'Search canceled. No files changed.'); }); cancelSearch.hidden = true;
    searchForm.append(searchInput, label('Include subfolders', recursiveSearch), searchSubmit, cancelSearch, button('Clear search', () => { searchInput.value = ''; load(path); }));
    searchForm.addEventListener('submit', async event => {
      event.preventDefault(); searchController?.abort(); const controller = new AbortController(); searchController = controller;
      const epoch = ++requestEpoch; busy = true; update(); cancelSearch.hidden = false; searchSubmit.disabled = true; message(status, 'Searching filenames in this folder…');
      try {
        const data = await api('/api/fs/search', { method: 'POST', body: { area, path, query: searchInput.value, recursive: recursiveSearch.checked }, signal: controller.signal });
        if (epoch !== requestEpoch || !session) return;
        searching = true; entries = data.entries || []; total = data.total ?? entries.length; selected.clear(); offset = 0; render();
        message(status, `${total} matches · ${data.visited} names checked. ` + (data.partial ? 'Partial results: some folders were skipped or a search limit was reached. Narrow the folder or filename. ' : '') + 'Filenames only; file contents were not read.');
      } catch (error) { if (epoch === requestEpoch) message(status, error.name === 'AbortError' ? 'Search canceled.' : error.message, error.name !== 'AbortError'); }
      finally { if (epoch === requestEpoch) { busy = false; update(); cancelSearch.hidden = true; searchSubmit.disabled = false; } }
    });

    const selectedEntries = () => entries.filter(entry => selected.has(entry.path));
    const actions = {};
    const action = (name, callback, className) => { const b = button(name, callback, className); toolbar.append(b); actions[name] = b; return b; };

    const setView = next => {
      view = next;
      if (mode === 'manager') localStorage.setItem('storageView', next);
      for (const button of viewToggle?.querySelectorAll('[data-view-mode]') || []) button.setAttribute('aria-pressed', String(button.dataset.viewMode === next));
      render();
    };
    if (viewToggle) {
      for (const [next, label, hint] of [['grid', 'Icons', 'Show files as icons'], ['list', 'List', 'Show files as a table']]) {
        const b = button(label, () => setView(next), 'view-button');
        b.dataset.viewMode = next; b.setAttribute('aria-pressed', String(view === next)); b.title = hint;
        viewToggle.append(b);
      }
      viewToggle.setAttribute('role', 'group'); viewToggle.setAttribute('aria-label', 'File view');
    }

    const update = () => {
      count.textContent = selected.size + ' selected · ' + total + (total === 1 ? ' item' : ' items') + (clipboard ? ' · ' + clipboard.entries.length + ' to ' + clipboard.action : '');
      for (const name of ['Open','Download','Rename','Cut','Copy','Delete','Preview']) { if (actions[name]) actions[name].disabled = busy || !selected.size || (['Open','Rename','Preview'].includes(name) && selected.size !== 1); }
      if (actions.Paste) actions.Paste.disabled = busy || !clipboard;
      up.disabled = busy || path === '/';
      previous.disabled = busy || searching || offset === 0;
      next.disabled = busy || searching || offset + entries.length >= total;
      all.checked = entries.length > 0 && selected.size === entries.length;
      all.indeterminate = selected.size > 0 && selected.size < entries.length;
      for (const node of panel.querySelectorAll('[data-path]')) node.dataset.selected = String(selected.has(node.dataset.path));
      for (const node of panel.querySelectorAll('[data-file-empty]')) node.hidden = entries.length > 0;
      if (selectionInfo) {
        const picked = selectedEntries();
        selectionInfo.replaceChildren();
        const heading = el('h3', picked.length > 1 ? picked.length + ' selected' : 'Selection');
        selectionInfo.append(heading);
        if (!picked.length) selectionInfo.append(el('p', 'Select a file or folder to see its details here.', 'panel-note'));
        else if (picked.length === 1) {
          const entry = picked[0];
          selectionInfo.append(el('strong', entry.name, 'product-side-name'));
          for (const [key, value] of [['Kind', entry.kind === 'directory' ? 'Folder' : entry.kind === 'symlink' ? 'Link' : 'File'], ['Size', entry.kind === 'directory' ? '—' : fileSize(entry.size)], ['Modified', entry.modified ? displayDate(entry.modified) : '—'], ['Path', entry.path]]) {
            const row = el('div', undefined, 'product-side-row');
            row.append(el('span', key), el('strong', String(value)));
            selectionInfo.append(row);
          }
        } else {
          selectionInfo.append(el('p', picked.slice(0, 12).map(entry => entry.name).join(', '), 'panel-note'));
        }
      }
    };

    const GLYPHS = {
      folder: 'M2 5.5A1.5 1.5 0 0 1 3.5 4h4l1.6 2h5.4A1.5 1.5 0 0 1 16 7.5v7A1.5 1.5 0 0 1 14.5 16h-11A1.5 1.5 0 0 1 2 14.5z',
      file: 'M4 2h6l4 4v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm6 1v3h3z',
      image: 'M3 3h12v12H3zm2 9 2.5-3 2 2.4L12 8l3 4z',
      video: 'M3 4h9v10H3zm10 3 3-2v8l-3-2z',
      audio: 'M5 6h2v8H5zm4-2h2v10H9zm4 4h2v6h-2z',
      text: 'M4 3h10v2H4zm0 4h10v2H4zm0 4h7v2H4z',
      archive: 'M4 3h10v3H4zm0 4h10v9H4zm4 2h2v5h-2z',
      code: 'M7 5 3 10l4 5-1.4 1L1 10l4.6-6zm4 0 4.6 6L11 16l-1.4-1 4-5-4-5z',
      package: 'M3 5h12l-1 10H4zM6 2h6v2H6z',
      link: 'M8 5a3 3 0 0 1 4.3 0l.7.7-1.4 1.4-.7-.7a1 1 0 0 0-1.4 0L7.1 9.8a1 1 0 0 0 0 1.4l.7.7-1.4 1.4-.7-.7A3 3 0 0 1 8 5zm4.9 4.8 1.4-1.4.7.7A3 3 0 0 1 12 15l-2.3 2.3a3 3 0 0 1-4.3 0l-.7-.7 1.4-1.4.7.7a1 1 0 0 0 1.4 0L10.9 13a1 1 0 0 0 0-1.4z',
      pdf: 'M4 2h6l4 4v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm2 9v3h1v-1h.6a1 1 0 0 0 0-2zm4 0v3h1.2a1 1 0 0 0 1-1v-1a1 1 0 0 0-1-1z',
    };
    const glyph = kind => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 18 18'); svg.setAttribute('aria-hidden', 'true');
      svg.classList.add('file-glyph', 'file-glyph-' + kind);
      const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      shape.setAttribute('d', GLYPHS[kind] || GLYPHS.file);
      shape.setAttribute('fill', 'currentColor');
      svg.append(shape);
      return svg;
    };

    const iconFor = entry => {
      if (entry.kind === 'directory') return 'folder';
      if (entry.kind === 'symlink') return 'link';
      const name = entry.name.toLowerCase();
      if (/\.(png|jpe?g|gif|webp|avif|svg|bmp)$/.test(name)) return 'image';
      if (/\.(mp4|webm|mkv|mov|m4v|ogv)$/.test(name)) return 'video';
      if (/\.(mp3|flac|wav|ogg|m4a|opus)$/.test(name)) return 'audio';
      if (/\.(txt|md|markdown|log|json|ya?ml|toml|ini|conf|cfg|env)$/.test(name)) return 'text';
      if (/\.(zip|tar|gz|tgz|xz|zst|bz2|7z|rar)$/.test(name)) return 'archive';
      if (/\.(pdf)$/.test(name)) return 'pdf';
      if (/\.(sh|bash|zsh|py|rs|js|ts|jsx|tsx|go|c|h|cpp|java|rb|php|lua|sql)$/.test(name)) return 'code';
      if (/\.(deb|rpm|appimage|iso|img)$/.test(name)) return 'package';
      return 'file';
    };
    function render() {
      const target = view === 'list' ? tbody : gridBody;
      target.replaceChildren();
      gridBody.hidden = view !== 'grid';
      listBody.hidden = view !== 'list';
      main.dataset.fileView = view;
      if (selectionInfo) selectionInfo.hidden = view !== 'list';
      const direction = sort.dataset.direction === 'desc' ? -1 : 1;
      const key = sort.value;
      const visible = [...entries].sort((a, b) => {
        if (key === 'size') return ((a.size || 0) - (b.size || 0)) * direction;
        if (key === 'modified') return ((a.modified || 0) - (b.modified || 0)) * direction;
        return String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' }) * direction;
      });
      if (view === 'grid') {
        for (const entry of visible) {
          const kind = iconFor(entry);
          const tile = el('div', undefined, 'file-tile'); tile.dataset.path = entry.path; tile.dataset.kind = kind; tile.setAttribute('role', 'listitem');
          // The accessible name stays the file name so a tile is addressed the
          // same way a table row is; the kind is a description, not the name.
          const open = button('', () => entry.kind === 'directory' ? load(entry.path) : preview(area, entry), 'file-open');
          open.setAttribute('aria-label', entry.name);
          const kindNote = el('span', entry.kind === 'directory' ? 'Folder' : entry.kind === 'symlink' ? 'Link' : 'File', 'visually-hidden');
          kindNote.id = 'tile-kind-' + entry.path.replace(/[^a-zA-Z0-9_-]/g, '_');
          open.setAttribute('aria-describedby', kindNote.id);
          const mark = el('span', undefined, 'file-tile-mark'); mark.append(glyph(kind));
          const name = el('span', entry.name, 'file-tile-name'); name.title = entry.name;
          open.append(mark, name);
          if (entry.temporary) open.append(el('span', 'Incomplete', 'file-tile-warn'));
          const check = input('select-file', '', 'checkbox'); check.className = 'file-tile-check'; check.checked = selected.has(entry.path);
          check.setAttribute('aria-label', 'Select ' + entry.name);
          check.addEventListener('change', () => { if (check.checked) selected.add(entry.path); else selected.delete(entry.path); update(); });
          open.addEventListener('contextmenu', event => { event.preventDefault(); selected = new Set([entry.path]); render(); actions.Rename.focus(); });
          tile.append(open, kindNote, check);
          if (searching) tile.append(el('small', entry.path, 'file-tile-path'), button('Open folder', () => load(entry.path.slice(0, entry.path.lastIndexOf('/')) || '/'), 'file-open file-tile-folder'));
          gridBody.append(tile);
        }
        const empty = el('p', searching ? 'No matching filenames in the searched scope.' : 'This folder is empty. Drop files here, create a folder, or upload.', 'panel-note file-empty');
        empty.dataset.fileEmpty = '';
        if (entries.length) empty.hidden = true;
        gridBody.append(empty);
      } else {
        for (const entry of visible) {
          const row = el('tr'); row.dataset.path = entry.path;
          const checkbox = input('selected-file', '', 'checkbox'); checkbox.checked = selected.has(entry.path); checkbox.setAttribute('aria-label', 'Select ' + entry.name);
          checkbox.addEventListener('change', () => { if (checkbox.checked) selected.add(entry.path); else selected.delete(entry.path); update(); });
          const cell = el('td', undefined, 'select-cell');
          const cellLabel = el('label', undefined, 'row-select'); cellLabel.append(checkbox); cell.append(cellLabel);
          const nameCell = el('td');
          const open = button(entry.name, () => entry.kind === 'directory' ? load(entry.path) : preview(area, entry), 'file-open');
          open.prepend(glyph(iconFor(entry)));
          nameCell.append(open);
          if (searching) { nameCell.append(el('small', entry.path)); nameCell.append(button('Open folder', () => load(entry.path.slice(0, entry.path.lastIndexOf('/')) || '/'), 'file-open')); }
          if (entry.temporary) nameCell.append(el('span', 'Incomplete upload · inspect or delete', 'product-warning'));
          row.append(cell, nameCell, el('td', entry.kind === 'directory' ? 'Folder' : fileSize(entry.size)), el('td', entry.modified ? displayDate(entry.modified) : '—'));
          row.addEventListener('contextmenu', event => { event.preventDefault(); selected = new Set([entry.path]); render(); actions.Rename.focus(); });
          row.addEventListener('keydown', event => { if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) { event.preventDefault(); selected = new Set([entry.path]); render(); actions.Rename.focus(); } });
          tbody.append(row);
        }
        const row = el('tr', undefined, 'empty-row'); row.dataset.fileEmpty = '';
        const cell = el('td', searching ? 'No matching filenames in the searched scope.' : 'This folder is empty. Create a folder or upload a file.'); cell.colSpan = 4; row.append(cell);
        if (entries.length) row.hidden = true;
        tbody.append(row);
      }
      update();
      fitScroller();
    }

    // The item area is as tall as the viewport leaves, so a folder with hundreds
    // of entries scrolls inside its own box instead of stretching the page and
    // pushing the toolbar and status out of reach.
    let fitFrame = 0;
    function fitScroller() {
      cancelAnimationFrame(fitFrame);
      fitFrame = requestAnimationFrame(() => {
        if (!scroller.isConnected || scroller.hidden) return;
        const box = scroller.getBoundingClientRect();
        if (!box.height && !scroller.dataset.fitted) {
          // Nothing rendered yet (hidden page): let CSS pick the default.
          scroller.dataset.fitted = '1';
        }
        const panelBox = panel.getBoundingClientRect();
        // Height of everything below the items: footer, toolbars, padding. It is
        // independent of the scroller's own height, so this stays stable.
        const below = Math.max(0, panelBox.bottom - box.bottom);
        // The page footer sits under the panel, so a scroller fitted to the
        // viewport alone would still push the document one footer taller than
        // the screen.
        const siteFooter = document.querySelector('main footer, footer');
        const footerSpace = siteFooter
          ? Math.round(siteFooter.getBoundingClientRect().height + 12)
          : 0;
        const available = Math.floor(window.innerHeight - box.top - below - footerSpace - 12);
        const height = Math.max(180, Math.min(available, 900));
        scroller.style.maxHeight = height + 'px';
        scroller.classList.toggle('is-scrollable', scroller.scrollHeight > height + 2);
      });
    }
    window.addEventListener('resize', fitScroller);
    if (window.ResizeObserver) new ResizeObserver(fitScroller).observe(panel);
    window.addEventListener('ts-route', event => { if (event.detail === (area === 'nas' ? 'files' : 'storage')) requestAnimationFrame(fitScroller); });

    // Readable places are offered as one-click targets. On a host where the
    // account may traverse `/` but not list it, the browser would otherwise open
    // on a directory it can never show.
    let places = [], placesLoaded = false;
    async function loadPlaces() {
      if (placesLoaded) return;
      placesLoaded = true;
      try {
        const data = await api('/api/fs/places?area=' + encodeURIComponent(area));
        places = (data.places || []).filter(place => typeof place?.path === 'string' && place.path.startsWith('/'));
        // The NAS has a single private root, so it always starts there; Storage
        // starts wherever the account can actually read.
        if (!startPath && places.length) startPath = places[0].path;
      } catch { places = []; }
      renderPlaces();
    }
    function renderPlaces() {
      if (!placesBar || icons) return;
      placesBar.replaceChildren();
      for (const place of places) {
        const target = place.path, chip = button(place.label, () => load(target), 'place-chip');
        chip.setAttribute('aria-label', 'Open ' + place.label + ' at ' + target);
        chip.title = target;
        if (target === path) chip.setAttribute('aria-current', 'true');
        placesBar.append(chip);
      }
      placesBar.hidden = places.length === 0;
    }

    async function load(nextPath = path, nextOffset = 0) {
      if (!session) { message(status, 'Owner sign in required.'); signIn(); return; }
      searchController?.abort(); const epoch = ++requestEpoch; searching = false; cancelSearch.hidden = true; searchSubmit.disabled = false;
      busy = true; update(); message(status, 'Loading files…');
      // The first navigation has to know the readable places before it can pick
      // a start folder, so it waits; later ones refresh them in the background.
      if (!placesLoaded) await loadPlaces();
      if (startPath && nextPath === '/') nextPath = startPath;
      try {
        const data = await api(fsUrl('list', area, nextPath) + '&offset=' + nextOffset);
        if (!session || epoch !== requestEpoch) return;
        path = data.path; parent = data.parent; pathInput.value = path; offset = nextOffset; entries = data.entries || []; if (nextOffset === 0 && entries.length) pageSize = entries.length; total = data.total ?? entries.length; selected.clear();
        crumbs.replaceChildren(button('/', () => load('/')));
        let current = ''; for (const part of path.split('/').filter(Boolean)) { current += '/' + part; const target = current; crumbs.append(el('span','/'), button(part, () => load(target))); }
        capacity.replaceChildren();
        if (!icons && data.capacity) {
          // One compact line instead of four tall cells: the readout is context,
          // not the point of the page, and every saved row goes to the items.
          const c = data.capacity;
          capacity.append(el('p', `Capacity ${units(c.total)} · ${units(c.used)} used · ${units(c.free)} free · ${units(c.available)} available to you. Free includes reserved blocks; 1 GiB = 1,073,741,824 bytes.`, 'product-capacity-line'));
        }
        if (area === 'nas') privacy.textContent = data.private === true ? 'Private · server confirmed' : 'Isolation unconfirmed';
        renderPlaces();
        render();
        message(status, icons
          ? `${total} item${total === 1 ? '' : 's'} in ${path}`
          : (area === 'nas' ? (data.private === true ? 'Private owner NAS confirmed by the service.' : 'The server has not confirmed NAS privacy. Refresh status before uploading private data.') : 'Listed with owner OS rights. Some host paths may be inaccessible.'));
        if (entries.some(entry => entry.temporary)) status.textContent += ' Incomplete uploads were retained after interruption. Inspect or explicitly delete them; no automatic deletion occurs.';
      } catch (error) {
        if (epoch === requestEpoch) {
          // A root the account may not list is an expected state on a hardened
          // host, not a broken page: explain it and point at readable places.
          const denied = /permission denied/i.test(error.message || '');
          message(status, denied
            ? `This folder cannot be listed by your account (${nextPath}). Choose a place below instead.`
            : error.message, true, denied ? 'notice' : 'error');
        }
      }
      finally { if (epoch === requestEpoch) { busy = false; update(); } }
    }

    function nameDialog(title, initial, callback) {
      const d = dialog(title), form = el('form'), field = input('name', initial);
      field.required = true; const submit = el('button', title, 'primary'); submit.type = 'submit';
      form.append(label('Name (no overwrite)', field), submit); d.add(form);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (field.value === '.' || field.value === '..' || /[\\/]/.test(field.value)) { message(d.status,'Choose an ordinary file or folder name.',true); return; }
        submit.disabled = true;
        try { await callback(field.value); d.close(); await load(); }
        catch (error) { message(d.status, error.message, true); }
        finally { submit.disabled = false; }
      });
      field.focus(); field.select();
    }
    const mutate = (actionName, entryPath, destination) => api('/api/fs/mutate', { method:'POST', body:{ area, action:actionName, path:entryPath, ...(actionName === 'delete' ? { confirmed:true } : {}), ...(destination ? { destination } : {}) } });

    action('New folder', () => nameDialog('New folder', '', name => mutate('mkdir', join(path, name))), 'primary');
    action('New file', () => nameDialog('New empty file', '', name => mutate('create', join(path, name))));
    const uploadInput = input('upload', '', 'file'); uploadInput.multiple = true; uploadInput.hidden = true;
    action('Upload', () => uploadInput.click());
    uploadInput.addEventListener('change', async () => { const files = [...uploadInput.files]; uploadInput.value = ''; if (files.length) upload(files); });
    async function upload(files) {
      const d = dialog('Upload to ' + path), progress = el('progress'); progress.max = 100; progress.value = 0;
      d.add(el('p','Existing files are never overwritten. A canceled transfer may already have completed; refresh to check.'), progress);
      let canceled = false, xhr = null;
      d.node.addEventListener('cancel', () => { canceled = true; xhr?.abort(); });
      d.node.addEventListener('close', () => { canceled = true; xhr?.abort(); });
      const results = [];
      for (const file of files) {
        if (canceled) break;
        message(d.status, 'Uploading ' + file.name + '…'); progress.value = 0;
        try {
          await new Promise((resolve, reject) => {
            xhr = new XMLHttpRequest(); xhr.open('PUT', fsUrl('upload', area, join(path, file.name)));
            xhr.setRequestHeader('X-TS-CSRF', csrf); xhr.withCredentials = true;
            xhr.upload.addEventListener('progress', event => { if (event.lengthComputable) progress.value = event.loaded / event.total * 100; });
            xhr.onload = () => { if (xhr.status >= 200 && xhr.status < 300) resolve(); else { if (xhr.status === 401) signIn(); let detail = 'HTTP ' + xhr.status; try { detail = JSON.parse(xhr.responseText).error || detail; } catch {} reject(new Error(String(detail))); } };
            xhr.onerror = () => reject(new Error('Network error; retry after refreshing.')); xhr.onabort = () => reject(new Error('Canceled. Refresh to check whether finalization completed.'));
            xhr.send(file);
          }); results.push(file.name + ': uploaded');
        } catch (error) { results.push(file.name + ': ' + error.message); }
      }
      if (d.node.isConnected) { progress.value = 100; message(d.status, results.join('\n')); d.actions.firstChild.textContent = 'Close'; }
      await load();
    }
    action('Open', () => { const entry = selectedEntries()[0]; if (!entry) return; if (entry.kind === 'directory') load(entry.path); else preview(area, entry); });
    action('Download', async () => { for (const entry of selectedEntries()) { if (entry.kind === 'directory') { message(status,'Download individual files; folder archives are not supported.'); continue; } try { await download(area, entry.path); } catch (error) { message(status, error.message, true); break; } } });
    action('Preview', () => preview(area, selectedEntries()[0]));
    action('Rename', () => { const entry = selectedEntries()[0]; nameDialog('Rename', entry.name, name => mutate('rename', entry.path, join(path, name))); });
    for (const name of ['Cut','Copy']) action(name, () => { clipboard = { action: name === 'Cut' ? 'move' : 'copy', entries: selectedEntries() }; update(); });
    action('Paste', () => {
      const d = dialog('Confirm ' + clipboard.action), pending = clipboard, destination = input('destination', path);
      let stopped = false; d.node.addEventListener('close', () => { stopped = true; });
      d.add(label('Destination folder', destination), el('p', pending.entries.map(entry => entry.name).join(', ')), el('p','Conflicts are skipped; existing files are never overwritten. Moves remove a source only after the server completes its durable destination. Stop remaining leaves any operation already in progress to finish.','product-warning'));
      const run = button('Paste here', async () => {
        run.disabled = true; d.actions.firstChild.textContent = 'Stop remaining'; const failures = [], results = [];
        for (const entry of pending.entries) {
          if (stopped) { failures.push(entry); results.push(entry.name + ': not started'); continue; }
          message(d.status, 'Processing ' + entry.name + '…');
          try { const result = await mutate(pending.action, entry.path, join(destination.value, entry.name)); if (result.ok === false || result.results?.some(item => item.ok === false || item.error)) throw new Error(JSON.stringify(result.results || result)); results.push(entry.name + ': complete'); }
          catch (error) { failures.push(entry); results.push(entry.name + ': ' + error.message); }
        }
        clipboard = failures.length ? { ...pending, entries: failures } : null;
        message(d.status, results.join('\n'), !!failures.length); run.remove(); d.actions.firstChild.textContent = 'Close'; await load();
      }, 'primary'); d.actions.append(run);
    });
    action('Delete', () => {
      const targets = selectedEntries(), d = dialog('Permanently delete ' + targets.length + ' item(s)?');
      let stopped = false; d.node.addEventListener('close', () => { stopped = true; });
      d.add(el('p', targets.map(entry => entry.name).join(', ')), el('p','This cannot be undone. Folder contents are also permanently removed.','product-warning'));
      const remove = button('Permanently delete', async () => {
        remove.disabled = true; d.actions.firstChild.textContent = 'Stop remaining'; const results = [];
        for (const entry of targets) { if (stopped) break; try { await mutate('delete', entry.path); results.push(entry.name + ': deleted'); } catch (error) { results.push(entry.name + ': ' + error.message); } }
        message(d.status, results.join('\n')); remove.remove(); d.actions.firstChild.textContent = 'Close'; await load();
      }, 'danger'); d.actions.append(remove);
    }, 'danger');
    action('Refresh', () => load());
    // One row of view controls for both surfaces: select all, sort direction and
    // the grid/table switch. Duplicating them per surface would mean two live
    // copies of the same state.
    const bulk = el('div', undefined, 'file-bulk');
    const allLabel = label('Select all visible files', all);
    all.classList.add('file-bulk-check');
    const sortLabelText = label('Sort by', sort);
    sortLabelText.classList.add('file-sort');
    const order = button('Ascending', () => {
      const descending = sort.dataset.direction !== 'desc';
      sort.dataset.direction = descending ? 'desc' : 'asc';
      order.textContent = descending ? 'Descending' : 'Ascending';
      order.setAttribute('aria-label', descending ? 'Sorted descending, switch to ascending' : 'Sorted ascending, switch to descending');
      render();
    }, 'view-button');
    order.setAttribute('aria-label', 'Sorted ascending, switch to descending');
    bulk.append(allLabel, sortLabelText, order);
    if (viewToggle) bulk.append(viewToggle);
    toolbar.append(bulk);
    all.addEventListener('change', () => { selected = new Set(all.checked ? entries.map(entry => entry.path) : []); render(); });
    sort.addEventListener('change', render);
    pathForm.addEventListener('submit', event => { event.preventDefault(); load(pathInput.value); });

    // Drag-and-drop upload, with a visible target so a drop is never a surprise.
    let dragDepth = 0;
    panel.addEventListener('dragenter', event => { event.preventDefault(); if (!event.dataTransfer?.types.includes('Files')) return; dragDepth++; panel.classList.add('dropping'); });
    panel.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) panel.classList.remove('dropping'); });
    panel.addEventListener('dragover', event => { event.preventDefault(); });
    panel.addEventListener('drop', event => { event.preventDefault(); dragDepth = 0; panel.classList.remove('dropping'); if (session && event.dataTransfer.files.length) upload([...event.dataTransfer.files]); });

    if (!icons) {
      panel.addEventListener('keydown', event => {
        if (event.target.matches('input,select,textarea')) return;
        if ((event.ctrlKey || event.metaKey) && ['c','x','v'].includes(event.key.toLowerCase())) { event.preventDefault(); actions[{c:'Copy',x:'Cut',v:'Paste'}[event.key.toLowerCase()]].click(); }
        if (event.key === 'Delete') actions.Delete.click();
        if (event.key === 'F2') actions.Rename.click();
      });
    }

    // Icons come first in both areas: the grid is the default surface and the
    // table is a secondary view the owner can switch to for column work.
    // The item area scrolls on its own: a folder with hundreds of entries must
    // not stretch the page, and the toolbar/path/status must stay reachable.
    const scroller = el('div', undefined, 'file-scroll'); scroller.tabIndex = 0;
    scroller.setAttribute('role', 'region');
    scroller.setAttribute('aria-label', icons ? 'NAS items' : 'Host file items');
    scroller.append(gridBody, listBody);
    const main = el('div', undefined, 'product-main');
    main.append(scroller, selectionInfo);
    const surfaces = gridBody.parentElement === main ? main : null;
    // Controls sit above the items and paging below them: with the toolbar at
    // the bottom the whole page grew by another row of buttons on a phone.
    // One chrome row: Up, breadcrumbs, search disclosure, file tools. The
    // address form and the search form live inside that row and only appear
    // when asked for, so the items get the height instead of the controls.
    const browserBar = el('div', undefined, 'browser-bar');
    browserBar.append(up, crumbs, searchToggle);
    if (viewToggle) browserBar.append(viewToggle);
    const tools = el('details', undefined, 'browser-tools');
    tools.append(el('summary', 'Tools', 'browser-tools-summary'));
    const toolsBody = el('div', undefined, 'browser-tools-body');
    toolsBody.append(pathbar);
    tools.append(toolsBody);
    browserBar.append(tools);
    // The search form is its own collapsed row rather than a child of `Tools`:
    // a control inside a closed `<details>` cannot be focused, and search is a
    // first-class action that must open on one tap.
    searchRow.append(searchForm);
    panel.append(heading, capacity, ...(placesBar ? [placesBar] : []), browserBar, searchRow, uploadInput, toolbar, main, footer);
    if (icons) { toolbar.classList.add('file-toolbar'); footer.classList.add('file-footer'); }
    root.append(panel); update();

    const browser = { load, clear: () => { requestEpoch++; searchController?.abort(); busy = false; searching = false; searchInput.value = ''; searchSubmit.disabled = false; cancelSearch.hidden = true; entries = []; selected.clear(); clipboard = null; total = 0; panel.querySelectorAll('[data-path], [data-file-empty]').forEach(node => node.remove()); capacity.replaceChildren(); crumbs.replaceChildren(); path = '/'; pathInput.value = '/'; message(status,'Owner sign in required.'); update(); } };
    browsers.push(browser); return browser;
  }
  const nas = fileBrowser($('nas-browser'), 'nas', 'icons'), storage = fileBrowser($('host-browser'), 'storage', 'manager');
  $('apps-discover').addEventListener('click', async () => {
    const d=dialog('Detect web services'), results=el('div'), controller=new AbortController();
    d.add(el('p','Check web services listening on this server only. Detection reads no passwords and keeps each app’s authentication unchanged. Nothing is added automatically.','panel-note'),results);
    d.node.addEventListener('close',()=>controller.abort());
    message(d.status,'Checking host listeners…');
    try {
      const data=await api('/api/apps/discover',{method:'POST',body:{},signal:controller.signal});
      if(!d.node.isConnected)return;
      if(!data.available)throw new Error(data.reason || 'Discovery unavailable. Enter an application URL manually.');
      for(const candidate of data.apps || []) {
        const row=el('div',undefined,'product-scan-row');
        row.append(el('strong',candidate.url),el('p',candidate.scope+' · HTTP '+candidate.http_status+' · Login unchanged','panel-note'));
        if(candidate.localhost_url??candidate.loopback_only)row.append(el('p','This localhost link opens on the device using the browser. Configure its VPN relay before using it remotely.','product-warning'));
        row.append(button('Use this service',()=>{
          // Reuse the registry's existing validation/review form; never auto-save discovery.
          $('app-cancel').click();
          const form=$('app-form');
          form.elements.name.value=candidate.name;
          form.elements.url.value=candidate.url;
          form.elements.description.value='Detected web service on this server';
          $('app-form-status').textContent='Review the name and reachable URL, then choose Add application. Login remains unchanged.';
          d.close();form.elements.name.focus();form.scrollIntoView({block:'center'});
        }),button('Set up VPN access',()=>setupAppVpn(candidate)));results.append(row);
      }
      message(d.status,((data.apps || []).length+' web services detected. ')+(data.partial?'Partial result: listener limit reached. ':'')+(data.note || ''));
    }catch(error){if(error.name!=='AbortError'&&d.node.isConnected)message(d.status,error.message,true);}
  });
  function setupAppVpn(candidate) {
    const d=dialog('Set up app VPN access'), name=input('vpn-name',candidate.name), port=input('vpn-port',candidate.port,'number');
    port.min='1024';port.max='65535';name.maxLength=60;
    d.add(label('App name',name),label('VPN port',port),el('p','Forward '+candidate.url+' through WireGuard at 10.8.0.1. Only devices authorized by your VPN can reach this relay. Each app keeps its existing login behavior; apps without passwords stay without passwords.','panel-note'),el('p','Choose a different VPN port if this port is already in use. This does not configure your router or create a WireGuard tunnel.','product-warning'));
    const apply=button('Create VPN relay',async()=>{
      if(!name.value.trim()||!port.checkValidity()) {message(d.status,'Enter an app name and a valid VPN port.',true);return;}
      apply.disabled=true;message(d.status,'Creating the selected relay…');
      try {
        const target=new URL(candidate.url), backend=target.hostname.includes(':')?target.hostname.replace(/^\[|\]$/g,''):target.hostname;
        const address=(backend.includes(':')?'['+backend+']':backend)+':'+(target.port||(target.protocol==='https:'?'443':'80'));
        await api('/api/setup/vpn/apps/add',{method:'POST',body:{config:{name:name.value.trim(),target:address,port:Number(port.value)}}});
        target.hostname='10.8.0.1';target.port=port.value;
        $('app-cancel').click();const form=$('app-form');form.elements.name.value=name.value.trim();form.elements.url.value=target.href;
        $('app-form-status').textContent='VPN relay created. Choose Add application to save this shortcut. App login is unchanged.';
        message(d.status,'Relay configured at '+target.href+'. Add its shortcut in the application form.');apply.remove();d.actions.firstChild.textContent='Close';
      }catch(error){message(d.status,error.message,true);apply.disabled=false;}
    },'primary');d.actions.append(apply);
  }
  $('apps-vpn').addEventListener('click',async()=>{
    const d=dialog('App VPN relays'),list=el('div');d.add(list);message(d.status,'Loading VPN configuration…');
    const load=async()=>{
      const data=await api('/api/setup/vpn/apps');if(!d.node.isConnected)return;
      list.replaceChildren(el('p',data.wireguard_present?'WireGuard interface wg0 is present.':'WireGuard wg0 is unavailable. Open your existing WireGuard administration app to finish tunnel setup.','panel-note'));
      for(const relay of data.relays||[]) {
        const row=el('div',undefined,'product-scan-row');row.append(el('strong',relay.name),el('p',relay.target+' → '+relay.host+':'+relay.port+' · '+(relay.listening?'Listening':'Unavailable — remove and detect again')));
        row.append(button('Remove relay',()=>{
          const confirm=dialog('Remove VPN relay');confirm.add(el('p','Close '+relay.host+':'+relay.port+' and disconnect its active relay connections. The app and its saved shortcut remain.'));
          const remove=button('Confirm removal',async()=>{remove.disabled=true;try{await api('/api/setup/vpn/apps/remove',{method:'POST',body:{port:relay.port}});confirm.close();await load();}catch(error){message(confirm.status,error.message,true);remove.disabled=false;}},'danger');confirm.actions.append(remove);
        }));list.append(row);
      }
      message(d.status,(data.relays||[]).length+' additional app relays. Built-in relays are managed by the installed package. App authentication is unchanged.');
    };
    try{await load();}catch(error){if(d.node.isConnected)message(d.status,error.message,true);}
  });
  $('apps-logins').addEventListener('click',async()=>{
    const d=dialog('Selected app login passwords'),content=el('div'),controller=new AbortController(),manual=[];
    d.add(el('p','Save selected existing app logins to apps-login-password.md in private NAS. Apps without passwords need no entry. This does not add or change app authentication.','panel-note'),content);
    d.node.addEventListener('close',()=>{controller.abort();for(const row of manual)row.password.value='';});
    message(d.status,'Checking supported login sources and file status…');
    try {
      const data=await api('/api/setup/logins',{signal:controller.signal});if(!d.node.isConnected)return;
      const selected=[];
      for(const source of data.sources||[]) {
        const check=input('login-source','','checkbox');check.disabled=!source.available;
        content.append(label(source.name+(source.available?'':' · No supported existing login'),check),el('p',source.description,'panel-note'));
        if(source.can_change)content.append(button('Change existing '+source.name+' password',()=>{
          const change=dialog('Change existing app password'),password=input('new-app-password','','password'),confirm=input('confirm-app-password','','password');
          password.autocomplete=confirm.autocomplete='new-password';password.maxLength=confirm.maxLength=256;
          change.add(el('p','Change the existing public OpenCode web and DSH LAN bridge login. Active bridge connections will close. Native harness and provider credentials stay unchanged. A saved NAS login file must be exported again explicitly.','product-warning'),label('New password',password),label('Confirm new password',confirm));
          change.node.addEventListener('close',()=>{password.value=confirm.value='';});
          const apply=button('Change password',async()=>{
            if(password.value!==confirm.value||new TextEncoder().encode(password.value).length<12){message(change.status,'Use at least 12 bytes and enter the same password twice.',true);return;}
            apply.disabled=true;
            try {await api('/api/setup/logins/change',{method:'POST',body:{source:source.id,password:password.value}});password.value=confirm.value='';if(change.node.isConnected){message(change.status,'Existing web password changed. Sign in to the app again and refresh any saved login export.');apply.remove();change.actions.firstChild.textContent='Close';}}
            catch(error){password.value=confirm.value='';if(change.node.isConnected){message(change.status,error.message,true);apply.disabled=false;}}
          },'primary');change.actions.append(apply);
        }));
        selected.push({source,check});
      }
      content.append(el('p',data.note,'panel-note'));
      const rows=el('div');content.append(rows,button('Add an existing login manually',()=>{
        if(manual.length>=20)return;
        const row=el('fieldset'),name=input('login-app'),username=input('login-username'),password=input('login-password','','password');
        name.maxLength=60;username.maxLength=256;password.maxLength=4096;password.autocomplete='off';
        const record={name,username,password};manual.push(record);
        row.append(label('App with an existing password',name),label('Existing username (if any)',username),label('Existing password',password),button('Remove entry',()=>{password.value='';manual.splice(manual.indexOf(record),1);row.remove();}));rows.append(row);name.focus();
      }));
      const replace=input('replace-login-file','','checkbox');
      const canMerge=data.file.exists&&data.file.merge_supported===true;
      if(data.file.exists)content.append(label('Replace the entire existing file. Entries not selected here will be removed from that file.',replace));
      content.append(button('Open private NAS',()=>{d.close();location.hash='/files';}));
      const save=button('Save selected logins to NAS',async()=>{
        if(data.file.exists&&!canMerge&&!replace.checked){message(d.status,'Confirm replacement of the existing file, or keep it unchanged.',true);return;}
        if(!manual.length&&!selected.some(item=>item.check.checked)){message(d.status,'Choose an existing supported login or add an existing login manually.',true);return;}
        save.disabled=true;d.actions.firstChild.textContent='Close (save may continue)';
        try {
          await api('/api/setup/logins',{method:'POST',body:{selected:selected.filter(item=>item.check.checked).map(item=>item.source.id),entries:manual.map(row=>({name:row.name.value,username:row.username.value,password:row.password.value})),expected_version:data.file.version,replace:replace.checked,mode:canMerge&&!replace.checked?'merge':'replace'},signal:controller.signal});
          for(const row of manual)row.password.value='';
          if(d.node.isConnected){message(d.status,'Saved privately as apps-login-password.md. You can view, download or delete it in NAS. App authentication is unchanged.');save.remove();d.actions.firstChild.textContent='Close';}
        }catch(error){if(d.node.isConnected){message(d.status,error.message,true);save.disabled=false;}}
      },'primary');d.actions.append(save);
      message(d.status,canMerge?'Selected entries will be updated; other saved app logins will be kept.':data.file.exists?'The file already exists. Replacement needs explicit confirmation.':'Nothing has been read into or saved to the login file yet. Select only the sources you want.');
    }catch(error){if(error.name!=='AbortError'&&d.node.isConnected)message(d.status,error.message,true);}
  });
  async function route() {
    await window.tsSessionReady;
    const current=location.hash.slice(2);
    if(!['files','storage'].includes(current)) return;
    if(!session) { signIn(); return; }
    if(current==='files') await nas.load();
    if(current==='storage') await storage.load();
  }
  window.addEventListener('ts-route',()=>{route().catch(error=>{account.title=error.message;signIn();});});
  window.tsSessionReady = loadSession(false);
  window.tsSessionReady.then(() => { if(!session) signIn(); }).catch(error=>{
    account.title=error.message;
    if(['files','storage'].includes(location.hash.slice(2))) signIn();
  });
})();
