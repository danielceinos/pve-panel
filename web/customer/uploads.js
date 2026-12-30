// Files tab of a server: files dropped on the page (or chosen) go into a folder inside the
// server. The panel passes them on in blocks; see src/uploads.js.

import { $, esc, api, toast, bytes } from '/shared/ui.js';
import { icon } from '/shared/icons.js';

// Browsers open six connections to a site at most: two stay free for the rest of the panel
const AT_ONCE = 4;
const PATIENCE_MS = 2 * 60_000; // how long a request is repeated while the connection or the server is busy
const RECHECK_MS = 5000;        // while uploads can't work, e.g. because the server is still starting

let items = [];                 // the files of all servers, newest drop first
const queue = [];               // those waiting for their turn, oldest first
const folders = new Map();      // vmid -> folder typed by the customer
let sending = 0;
let lastId = 0;
let tab = null;                 // the Files tab on the screen: { root, vm, info (promise) }

const isOpen = (item) => item.state === 'waiting' || item.state === 'sending';
const count = (n) => `${n} file${n === 1 ? '' : 's'}`;
const reason = (err) => (err instanceof TypeError ? 'No connection to the panel. Check your network, then try again.' : err.message);

/** Files are waiting or on their way. */
export const uploading = () => items.some(isOpen);

// ---------- sending ----------------------------------------------------------

const newItem = (vm, file) => ({ id: lastId += 1, vm, file, name: file.name.normalize('NFC') });

/** Queues files as one upload: `drop` is what the customer dropped together. */
function enqueue(drop, { folder, blockSize }, files) {
  const upload = { drop, folder, blockSize, files, url: null, opened: null };
  files.forEach((item, n) => Object.assign(item, { upload, n, sent: 0, state: 'waiting', stop: new AbortController() }));
  queue.push(...files);
}

function add(vm, folder, { blockSize, maxFiles }, files) {
  const drop = { vm, files: files.map((f) => newItem(vm, f)), replace: null, told: false };
  for (let i = 0; i < files.length; i += maxFiles) enqueue(drop, { folder, blockSize }, drop.files.slice(i, i + maxFiles));
  items = [...drop.files, ...items];
  renderList();
  next();
}

function next() {
  while (sending < AT_ONCE && queue.length) {
    const item = queue.shift();
    if (item.state !== 'waiting') continue;
    sending += 1;
    send(item).finally(() => { sending -= 1; next(); });
  }
}

async function send(item) {
  const { upload, file, stop: { signal } } = item;
  try {
    await (upload.opened ??= open(upload));
    if (item.state !== 'waiting') return; // not taken, skipped or cancelled
    update(item, { state: 'sending' });
    const url = `${upload.url}/${item.n}`;
    while (item.sent < file.size) {
      const block = await file.slice(item.sent, item.sent + upload.blockSize).arrayBuffer()
        .catch(() => { throw new Error("This file can't be read any more: it was changed or moved. Add it again."); });
      await patiently(() => api(`${url}?offset=${item.sent}`, { method: 'PUT', body: block, signal }), signal);
      update(item, { sent: item.sent + block.byteLength });
    }
    await patiently(() => api(url, { method: 'POST', body: { replace: !!item.replace }, signal }), signal);
    update(item, { state: 'done' });
  } catch (err) {
    // 423: a program has the old file open. The new one is complete in the server; only the last step is missing.
    if (isOpen(item)) update(item, { state: 'failed', error: reason(err), lastStep: err.status === 423 });
  } finally {
    ended(item);
  }
}

/** Tells the server which files are coming, and settles what happens to names that exist. */
async function open(upload) {
  const { drop, files } = upload;
  let answer;
  try {
    answer = await patiently(() => api(`/api/vms/${drop.vm.vmid}/uploads`, {
      method: 'POST',
      body: { folder: upload.folder, files: files.map((i) => ({ name: i.name, size: i.file.size })) },
    }));
  } catch (err) {
    // e.g. the folder doesn't exist: said once, next to the folder, instead of for every file
    const waiting = files.filter(isOpen);
    if (waiting.length) complain(drop.vm, reason(err));
    cancel(waiting);
    return;
  }
  upload.folder = answer.folder;
  if (answer.id) upload.url = `/api/vms/${drop.vm.vmid}/uploads/${answer.id}`;
  files.forEach((item, n) => {
    if (isOpen(item) && answer.files[n].state === 'refused') update(item, { state: 'failed', error: answer.files[n].reason, refused: true });
  });
  const existing = files.filter((item, n) => isOpen(item) && answer.files[n].state === 'exists');
  if (!existing.length) return;
  const replace = await (drop.replace ??= askReplace(upload, existing));
  for (const item of existing.filter(isOpen)) {
    if (replace) item.replace = true; else update(item, { state: 'skipped' });
  }
}

/** Repeats a request while the connection is down, or the panel or the server is busy. */
async function patiently(request, signal) {
  const end = Date.now() + PATIENCE_MS;
  for (let wait = 1000; ; wait = Math.min(wait * 2, 10_000)) {
    try {
      return await request();
    } catch (err) {
      const passing = err instanceof TypeError || [429, 502, 503, 504].includes(err.status);
      if (!passing || signal?.aborted || Date.now() + wait > end) throw err;
      await new Promise((resolve) => {
        setTimeout(resolve, wait);
        signal?.addEventListener('abort', resolve, { once: true });
      });
    }
  }
}

/** Once nothing is left to do: ends the upload in the server, and tells the customer. */
function ended({ upload }) {
  const { drop } = upload;
  if (upload.url && !upload.files.some((i) => isOpen(i) || i.lastStep)) {
    fetch(upload.url, { method: 'DELETE', keepalive: true }).catch(() => {});
    upload.url = null;
  }
  if (drop.told || drop.files.some(isOpen)) return;
  drop.told = true;
  const done = drop.files.filter((i) => i.state === 'done');
  const failed = drop.files.filter((i) => i.state === 'failed');
  if (failed.length) toast(`${count(failed.length)} couldn't be uploaded to ${drop.vm.name}`, 'error');
  else if (done.length) toast(`${done.length === 1 ? done[0].name : count(done.length)} uploaded to ${drop.vm.name}`);
}

/** Takes files off the list, whatever their state. */
function cancel(files) {
  for (const item of files) {
    Object.assign(item, { state: 'cancelled', lastStep: false });
    item.stop.abort();
  }
  items = items.filter((i) => i.state !== 'cancelled');
  renderList();
  files.forEach(ended);
}

function again(item) {
  if (item.lastStep) {
    Object.assign(item, { state: 'waiting', lastStep: false });
    queue.push(item);
  } else {
    const fresh = newItem(item.vm, item.file);
    items[items.indexOf(item)] = fresh;
    enqueue({ vm: item.vm, files: [fresh] }, item.upload, [fresh]);
  }
  renderList();
  next();
}

/** For the next customer who signs in: nothing of this one is left. */
export function clearUploads() {
  tab = null;
  folders.clear();
  cancel(items);
  $('#replace-dialog').close();
}

window.addEventListener('beforeunload', (e) => { if (uploading()) e.preventDefault(); });
window.addEventListener('pagehide', () => cancel(items));

let question = Promise.resolve();
/** Replace files that exist, or leave them out? One question at a time, and one per drop. */
function askReplace({ drop, files, folder }, existing) {
  const show = () => new Promise((resolve) => {
    const dialog = $('#replace-dialog');
    const names = existing.slice(0, 5).map((i) => i.name).join(', ');
    $('#rp-title').textContent = existing.length === 1 ? 'Replace the existing file?' : `Replace ${count(existing.length)}?`;
    $('#rp-text').textContent = `Already in ${folder}: ${names}${existing.length > 5 ? ` and ${existing.length - 5} more` : ''}.`
      + (drop.files.length > files.length ? ' Your answer counts for all files you dropped.' : '');
    dialog.returnValue = '';
    dialog.showModal();
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'replace'), { once: true });
  });
  question = question.then(show);
  return question;
}

// ---------- the tab ----------------------------------------------------------

/** Changes a file, and its line in the list without touching the others. */
function update(item, changes) {
  Object.assign(item, changes);
  const line = tab?.root.querySelector(`[data-upload="${item.id}"]`);
  if (!line) return;
  if (changes.state) {
    line.outerHTML = renderLine(item);
    renderHead();
  } else {
    line.querySelector('.upload-text').textContent = lineText(item);
    const bar = line.querySelector('.update-bar');
    bar.setAttribute('aria-valuenow', percent(item));
    bar.firstElementChild.style.width = `${percent(item)}%`;
  }
}

const percent = ({ sent, file }) => (file.size ? Math.floor((sent / file.size) * 100) : 0);
const lineText = ({ state, sent, file, upload, error }) => ({
  waiting: 'Waiting…',
  sending: sent < file.size ? `${bytes(sent)} of ${bytes(file.size)}` : 'Finishing…',
  done: `${bytes(file.size)}, in ${upload.folder}`,
  skipped: `Skipped: already in ${upload.folder}`,
  failed: error,
}[state]);

function renderLine(item) {
  return `
    <li data-upload="${item.id}">
      <span class="file-icon">${icon(item.state === 'done' ? 'check' : 'file')}</span>
      <div class="grow">
        <div class="file-name">${esc(item.name)}</div>
        <div class="upload-text small ${item.state === 'failed' ? 'warn-text' : 'muted'}">${esc(lineText(item))}</div>
        ${item.state === 'sending' ? `<div class="bar update-bar" role="progressbar" aria-label="${esc(item.name)}"
          aria-valuenow="${percent(item)}" aria-valuemin="0" aria-valuemax="100"><span style="width:${percent(item)}%"></span></div>` : ''}
      </div>
      ${item.state === 'failed' && !item.refused ? '<button class="btn" data-upload-again>Try again</button>' : ''}
      ${isOpen(item) ? '<button class="btn" data-upload-cancel>Cancel</button>' : ''}
    </li>`;
}

const listed = () => items.filter((i) => i.vm.vmid === tab.vm.vmid);

function renderHead() {
  const open = listed().filter(isOpen).length;
  tab.root.querySelector('.uploads-head').innerHTML = !listed().length ? '' : `
    <h3 class="small-head">${open ? `Uploading ${count(open)}` : 'Uploads'}</h3>
    <button class="link-btn" data-uploads-clear>${open ? 'Cancel all' : 'Clear list'}</button>`;
}

function renderList() {
  if (!tab?.root.isConnected) return;
  renderHead();
  const list = tab.root.querySelector('.upload-list');
  list.hidden = !listed().length;
  list.innerHTML = listed().map(renderLine).join('');
}

/** Shows the Files tab of a server. */
export function renderFiles(body, vm) {
  body.innerHTML = `
    <div class="files">
      <h2 class="h2">Files</h2>
      <div class="files-form"><p class="muted">Checking the server…</p></div>
      <div aria-live="off">
        <div class="uploads-head"></div>
        <ul class="snap-list file-list upload-list"></ul>
      </div>
    </div>`;
  const root = body.firstElementChild;
  tab = { root, vm };
  tab.info = check(root, vm);
  renderList();

  root.addEventListener('input', (e) => { if (e.target.id === 'files-folder') folders.set(vm.vmid, e.target.value); });
  root.addEventListener('change', (e) => {
    if (e.target.type !== 'file') return;
    take(vm, [...e.target.files]);
    e.target.value = ''; // so the same file can be chosen again
  });
  root.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    const item = items.find((i) => String(i.id) === t.closest('[data-upload]')?.dataset.upload);
    if (t.hasAttribute('data-files-choose')) root.querySelector('[type=file]').click();
    if (t.hasAttribute('data-upload-cancel') && item) cancel([item]);
    if (t.hasAttribute('data-upload-again') && item) again(item);
    if (t.hasAttribute('data-uploads-clear')) {
      const open = listed().filter(isOpen);
      cancel(open.length ? open : listed());
    }
  });
}

/** Asks where files go by default and whether uploads work now; null when they don't. */
async function check(root, vm) {
  const form = root.querySelector('.files-form');
  try {
    const info = await api(`/api/vms/${vm.vmid}/uploads`);
    form.innerHTML = `
      <label>Folder on the server
        <input id="files-folder" class="mono" value="${esc(folders.get(vm.vmid) ?? info.folder)}" maxlength="4096" spellcheck="false" autocomplete="off" autocapitalize="off">
      </label>
      <p id="files-error" class="form-error" role="alert"></p>
      <div class="drop-area">
        ${icon('upload', { size: 28 })}
        <p class="drop-hint">Drop files anywhere on this page</p>
        <button class="btn" data-files-choose>Choose files</button>
        <input type="file" multiple hidden>
        <p class="muted small">Up to ${bytes(info.maxBytes)} per file. Pack a folder into a .zip file first.</p>
      </div>`;
    return info;
  } catch (err) {
    if (form.textContent !== reason(err)) form.innerHTML = `<div class="notice warn"><p>${esc(reason(err))}</p></div>`;
    setTimeout(() => { if (tab?.root === root && root.isConnected) tab.info = check(root, vm); }, RECHECK_MS);
    return null;
  }
}

async function take(vm, files) {
  const info = await tab.info;
  if (!info) return; // the tab says why it doesn't work now
  if ($('#files-error')) $('#files-error').textContent = '';
  add(vm, folders.get(vm.vmid) ?? info.folder, info, files);
}

/** Says what is wrong with an upload: next to the folder if that is on the screen. */
function complain(vm, text) {
  const place = tab?.vm.vmid === vm.vmid && $('#files-error');
  if (place) place.textContent = text; else toast(text, 'error');
}

// ---------- dropping ---------------------------------------------------------

/**
 * Lets files be dropped anywhere on a server's page. `target()` returns the server on the
 * screen if it takes files, or null; `openTab()` brings up its Files tab.
 */
export function watchDrops({ target, openTab }) {
  const page = $('#detail');
  let hiding;
  const hideHint = (ms) => {
    clearTimeout(hiding);
    hiding = setTimeout(() => { delete page.dataset.drop; }, ms);
  };
  const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
  const server = () => (document.querySelector('dialog[open]') ? null : target());

  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); // or a missed drop would make the browser leave the panel and open the file
    const vm = server();
    e.dataTransfer.dropEffect = vm ? 'copy' : 'none';
    if (vm) page.dataset.drop = `Drop to upload to ${vm.name}`;
    hideHint(1000); // this event repeats for as long as files are held over the page
  });
  // Leaving the window. In Safari it can also be another element of the page: then the next
  // "dragover" follows before the hint is gone.
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) hideHint(100); });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    delete page.dataset.drop;
    const vm = server();
    if (!vm) return;
    const files = [];
    const directories = [];
    for (const item of e.dataTransfer.items) {
      const entry = item.webkitGetAsEntry?.();
      if (entry?.isDirectory) directories.push(entry.name);
      else if (item.kind === 'file') files.push(item.getAsFile());
    }
    if (directories.length) {
      toast(`Folders can't be uploaded: ${directories.join(', ')}. Pack them into a .zip file and drop that.`, 'warn');
    }
    if (!files.length) return;
    openTab();
    take(vm, files);
  });
}
