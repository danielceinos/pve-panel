// Files dropped on a server's page go from the browser straight into the VM, through the
// QEMU guest agent. The server needs no network connection to the panel for this.
//
//   browser ── blocks of 880 KB ──► panel ── pieces of 42 KB ──► private folder in the VM
//                                                                 │ joined every few blocks
//                                                                 ▼
//                               unfinished file next to the target ──► renamed when complete
//
// The panel holds a block in memory until it is written and stores nothing on disk.
// Blocks travel compressed, so gzip's checksum finds damaged data inside the server.
// What runs there is in uploadscripts.js.

import crypto from 'node:crypto';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { audit } from './db.js';
import { config } from './config.js';
import { pve, guestPath, verifyGuestIdentity } from './pve.js';
import { checkGuestNetwork } from './network.js';
import { agentExec, agentWrite, retryWhileBusy, WRITE_MAX } from './agent.js';
import { uploadCommand } from './uploadscripts.js';

const gzip = promisify(zlib.gzip);

// Fits nginx's default limit of 1 MB per request, and is exactly 21 pieces when the data
// can't be compressed any further.
export const BLOCK_SIZE = 880 * 1024;
export const MAX_FILES = 50;          // per upload: their names have to fit into one command
const JOIN_BLOCKS = 8;                // blocks (7 MB) joined by one command
const MAX_WAITING = 8;                // blocks in memory per customer
const MAX_UPLOADS = 10;               // open uploads per customer
const SPARE_KB = 64 * 1024;           // disk space for pieces that aren't joined yet
const IDLE_MS = 15 * 60_000;          // an upload nobody continues is ended

export class UploadError extends Error {
  constructor(status, message) {
    super(message);
    this.statusCode = status;
  }
}

export const uploadsEnabled = () => config.uploads.maxMb > 0;

const b64 = (s) => Buffer.from(s).toString('base64');
const unb64 = (s) => Buffer.from(s, 'base64').toString('utf8');
const sizeText = (kb) => (kb >= 2 ** 20 ? `${(kb / 2 ** 20).toFixed(1)} GB` : `${Math.ceil(kb / 1024)} MB`);

const REASONS = [
  [/VM \d+ (is )?not running/i, 'The server is not running. Start it, then try again.'],
  [/No QEMU guest agent configured/i, 'The QEMU guest agent is switched off for this server. Ask your provider to switch it on.'],
  [/guest agent is not running/i, "The QEMU guest agent in this server doesn't answer. If the server was just started, wait a moment. "
    + 'Otherwise install and start the agent (package qemu-guest-agent).'],
  [/frozen state/i, 'A backup or snapshot of this server is being taken right now. Try again in a moment.'],
  [/has been disabled/i, 'The guest agent in this server blocks uploads. On Red Hat, AlmaLinux and similar systems, allow guest-exec '
    + 'and the guest-file commands in /etc/sysconfig/qemu-ga and restart the agent.'],
  [/No space left/i, 'The disk of the server is full'],
  [/got timeout|timed? ?out/i, "The server didn't answer in time. Check that it isn't overloaded, then try again."],
];

/** Why something didn't work, in words the customer can do something with. */
function explain(err) {
  if (err instanceof UploadError) return err;
  if (err.statusCode === 403) {
    return new UploadError(409, "The panel isn't allowed to put files into this server yet. Ask your provider: the setup check shows them what is missing.");
  }
  const known = REASONS.find(([pattern]) => pattern.test(err.message));
  return new UploadError(409, known?.[1] ?? `The server didn't take the files: ${err.message}`);
}

// ---- Commands inside the server -----------------------------------------------------

/** Runs one of the upload commands; returns its answers as [{ key, code, detail }]. */
async function run({ row, windows }, what, lines, patienceMs = 45_000) {
  let r;
  try {
    r = await retryWhileBusy(async () => {
      // Commands also run after the request that caused them: the server may be another one by then
      const path = guestPath(await verifyGuestIdentity(row));
      return agentExec(path, uploadCommand(what, windows), 120_000, `${lines.join('\n')}\n`, { firstCheckMs: windows ? 500 : 150 });
    }, patienceMs);
  } catch (err) { throw explain(err); }
  const answers = r.out.split(/\r?\n/).filter((l) => l.includes('=')).map((l) => {
    const at = l.indexOf('=');
    const [code, ...detail] = l.slice(at + 1).split(' ');
    return { key: l.slice(0, at), code, detail: detail.join(' ') };
  });
  const error = answerTo(answers, 'error');
  if (error?.code === 'tools') {
    throw new UploadError(409, `Uploads need these programs in the server: ${error.detail.replaceAll(' ', ', ')}. Install them, then try again.`);
  }
  if (error?.code === 'selinux') {
    throw new UploadError(409, "SELinux in this server doesn't let the guest agent write files. To allow it, run in the server: "
      + 'semanage permissive -a virt_qemu_ga_t');
  }
  if (error?.code === 'failed') throw new UploadError(409, `The server refused: ${unb64(error.detail)}`);
  if (!answers.length && r.code !== 0) {
    throw new UploadError(409, `The server refused: ${r.err.trim().split('\n').pop() || `exit code ${r.code}`}`);
  }
  return answers;
}

const answerTo = (answers, key) => answers.find((a) => a.key === String(key));

/** Checks that files can go into this VM now; returns what the commands need to know. */
async function serverFor({ row, guest, path }) {
  if (!uploadsEnabled()) throw new UploadError(404, 'Uploading files is switched off by your provider');
  if (guest.type !== 'qemu') throw new UploadError(400, 'Files can only be uploaded to virtual machines, not to containers');
  const [status, cfg] = await Promise.all([pve.get(`${path}/status/current`), pve.get(`${path}/config`)]);
  if (status.status !== 'running') throw new UploadError(409, 'Start the server to upload files.');
  await checkGuestNetwork(path, row); // as for the console: who can write files controls the server
  return { row, windows: /^w/.test(cfg.ostype ?? ''), user: cfg.ciuser ?? '' };
}

/** For the Files tab: the suggested folder and the limits. Throws when uploads can't work now. */
export async function uploadInfo(owned) {
  const server = await serverFor(owned);
  const found = await run(server, 'info', [b64(server.user)], 0);
  return {
    folder: unb64(answerTo(found, 'folder')?.code ?? ''),
    maxBytes: config.uploads.maxMb * 2 ** 20,
    blockSize: BLOCK_SIZE,
    maxFiles: MAX_FILES,
  };
}

// ---- Folder and file names --------------------------------------------------------------

function checkedFolder(text, windows) {
  const folder = windows ? text.trim().replaceAll('/', '\\') : text.trim();
  const absolute = windows ? /^[A-Za-z]:\\[^:*?"<>|]*$/ : /^\//;
  if (!absolute.test(folder) || /\p{Cc}/u.test(folder)) {
    throw new UploadError(400, `Enter the full path of a folder, for example ${windows ? 'C:\\Users\\Public\\Downloads' : '/root'}`);
  }
  // Without the separator at the end, except for "C:\" and "/" themselves
  return windows ? folder.replace(/(?<=.{3})\\+$/, '') : folder.replace(/(?<=.)\/+$/, '');
}

/** Why a file can't be uploaded under this name or at this size, or null. */
function problemWith({ name, size }, windows, taken) {
  if (size > config.uploads.maxMb * 2 ** 20) return `Larger than the ${sizeText(config.uploads.maxMb * 1024)} allowed per file`;
  const bad = windows
    ? /[<>:"/\\|?*]|[ .]$|^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i.test(name)
    : name.includes('/') || name === '.' || name === '..' || Buffer.byteLength(name) > 255;
  if (bad || /\p{Cc}/u.test(name)) return "The server can't use this file name. Rename the file, then add it again.";
  const key = windows ? name.toLowerCase() : name;
  if (taken.has(key)) return 'Another file in this upload has the same name';
  taken.add(key);
  return null;
}

// ---- Uploads ---------------------------------------------------------------------------

const uploads = new Map(); // id -> upload
const openFor = (userId) => [...uploads.values()].filter((u) => u.row.user_id === userId);

/** Starts an upload of one or more files into a folder; says for each whether its name is free. */
export async function startUpload(owned, { folder: wanted, files }) {
  const server = await serverFor(owned);
  const folder = checkedFolder(wanted, server.windows);
  if (openFor(server.row.user_id).length >= MAX_UPLOADS) {
    throw new UploadError(429, 'Too many uploads are open. Wait until one of them has finished.');
  }
  const taken = new Set();
  const states = files.map((f) => {
    const reason = problemWith(f, server.windows, taken);
    return reason ? { state: 'refused', reason } : { state: 'new' };
  });
  const good = files.map((_, n) => n).filter((n) => states[n].state === 'new');
  if (!good.length) return { id: null, folder, files: states };

  const id = crypto.randomBytes(8).toString('hex');
  const kb = Math.ceil(good.reduce((sum, n) => sum + files[n].size, 0) / 1024);
  const needKb = kb + Math.min(kb, SPARE_KB);
  const found = await run(server, 'start', [`${id} ${needKb}`, b64(folder), ...good.map((n) => b64(files[n].name))], 10_000);
  const error = answerTo(found, 'error');
  if (error) {
    throw new UploadError(409, {
      missing: `The folder ${folder} doesn't exist on the server`,
      notfolder: `${folder} is a file, not a folder`,
      readonly: `Nothing can be written to ${folder}`,
      full: `Not enough space on the disk of the server: this upload needs ${sizeText(needKb)}, and ${sizeText(Number(error.detail))} are free`,
    }[error.code]);
  }
  good.forEach((n, line) => {
    const there = answerTo(found, line)?.code;
    if (there === 'file') states[n] = { state: 'exists' };
    if (there === 'other') states[n] = { state: 'refused', reason: 'There is already a folder with this name' };
  });

  const u = {
    id, folder, ...server,
    slash: server.windows ? '\\' : '/', temp: unb64(answerTo(found, 'temp').code),
    waiting: 0, jobs: [], working: false, idle: Promise.resolve(),
    files: files.map((f, n) => ({
      n, name: f.name, size: f.size, refused: states[n].state === 'refused',
      received: 0, pieces: 0, joined: 0, unjoined: [],
      before: Promise.resolve(), last: Promise.resolve(), joining: Promise.resolve(), finished: null,
      stop: new AbortController(), // the first problem of a file ends everything that still runs for it
    })),
  };
  u.timer = setTimeout(() => endUpload(u), IDLE_MS).unref();
  uploads.set(id, u);
  return { id, folder, files: states };
}

/**
 * An open upload to this server, or 404. It ends when the server is assigned or installed
 * again: that changes the token. `path` is where the server runs now (it may have moved).
 */
export function openUpload(id, { row, path }) {
  const u = uploads.get(id);
  if (u?.row.assignment_token !== row.assignment_token) {
    throw new UploadError(404, 'This upload has ended. Add the files again.');
  }
  u.path = path;
  u.timer.refresh();
  return u;
}

function openFile(u, n) {
  const f = u.files[n];
  if (!f || f.refused) throw new UploadError(404, 'This file is not part of the upload');
  return f;
}

/**
 * Takes the next block of a file. Answers as soon as the block BEFORE it is inside the
 * server: the browser sends one block while the panel writes the other. A block that is
 * sent again (the answer got lost) is only confirmed.
 */
export async function takeBlock(u, n, offset, data) {
  const f = openFile(u, n);
  if (offset % BLOCK_SIZE || data.length !== Math.min(BLOCK_SIZE, f.size - offset)) {
    throw new UploadError(400, 'This block does not fit into the file');
  }
  if (offset > f.received) throw new UploadError(409, 'A block of this file is missing. Add the file again.');
  if (offset === f.received) {
    const waiting = openFor(u.row.user_id).reduce((sum, x) => sum + x.waiting, 0);
    if (waiting >= MAX_WAITING) throw new UploadError(429, 'The server is still busy with the last blocks. Try again in a moment.');
    f.received += data.length;
    u.waiting += 1;
    f.before = f.last;
    f.last = f.before.then(() => store(u, f, data)).finally(() => { u.waiting -= 1; });
    f.last.catch(() => {}); // the next request for this file reports it
  }
  await f.before;
}

/** Writes a block into the server, in pieces, and has the pieces joined every few blocks. */
async function store(u, f, data) {
  const { signal } = f.stop;
  const packed = await gzip(data, { level: 3 });
  const first = f.pieces;
  const count = Math.ceil(packed.length / WRITE_MAX);
  f.pieces += count;
  await Promise.all(Array.from({ length: count }, (_, i) => agentWrite(
    u.path, `${u.temp}${u.slash}${f.n}-${first + i}`, packed.subarray(i * WRITE_MAX, (i + 1) * WRITE_MAX), { signal },
  ).catch((err) => f.stop.abort(explain(err)))));
  signal.throwIfAborted();
  f.unjoined.push({ bytes: data.length, pieces: count });
  if (f.unjoined.length < JOIN_BLOCKS) return;
  await f.joining; // never more than two rounds of pieces on the server's disk
  f.joining = join(u, f);
  f.joining.catch(() => {}); // the next round, or finishing the file, reports it
}

/** Has the server join the written pieces of a file; with `finish`, it also gets its name. */
async function join(u, f, finish = null) {
  f.stop.signal.throwIfAborted();
  const blocks = f.unjoined.splice(0);
  const from = f.joined;
  const pieces = blocks.reduce((sum, b) => sum + b.pieces, 0);
  f.joined += blocks.reduce((sum, b) => sum + b.bytes, 0);
  const line = [f.n, from, f.joined, f.pieces - pieces, f.pieces - 1, blocks.map((b) => b.pieces).join(',') || '-',
    finish ? b64(f.name) : '-', finish?.replace ? 1 : 0].join(' ');
  await new Promise((resolve, reject) => {
    u.jobs.push({ n: f.n, line, resolve, reject });
    if (!u.working) u.idle = work(u);
  });
}

/** Works off the jobs of an upload: one command at a time, each takes all jobs waiting by then. */
async function work(u) {
  u.working = true;
  while (u.jobs.length) {
    const jobs = u.jobs.splice(0);
    try {
      const results = await run(u, 'work', [u.id, b64(u.folder), ...jobs.map((j) => j.line)]);
      for (const j of jobs) {
        const result = answerTo(results, j.n);
        if (result?.code === 'ok') j.resolve(); else j.reject(refusal(result));
      }
    } catch (err) {
      for (const j of jobs) j.reject(err);
    }
  }
  u.working = false;
}

function refusal(result) {
  // 423 (locked): the file is complete in the server, only its last step can be repeated
  if (result?.code === 'busy') return new UploadError(423, 'The file is open in a program on the server. Close it there, then try again.');
  return new UploadError(409, {
    exists: 'A file with this name already exists in this folder',
    other: 'There is already a folder with this name',
    full: 'The disk of the server is full',
  }[result?.code] ?? `The server couldn't save the file${result?.detail ? `: ${unb64(result.detail)}` : ''}`);
}

/** All blocks were sent: joins the rest and gives the file its name. May be asked again. */
export async function finishFile(req, u, n, replace) {
  const f = openFile(u, n);
  if (f.received < f.size) throw new UploadError(409, 'The file is not complete yet');
  f.finished ??= (async () => {
    await f.last;
    await f.joining;
    await join(u, f, { replace });
    audit(req, u.row.vmid, 'file_upload', { file: `${u.folder.replace(/[\\/]$/, '')}${u.slash}${f.name}`, size: f.size });
  })().catch((err) => {
    f.finished = null;
    throw err;
  });
  await f.finished;
}

/** Ends an upload: whatever isn't finished is dropped, and the server is cleaned up. */
export async function endUpload(u) {
  uploads.delete(u.id);
  clearTimeout(u.timer);
  for (const f of u.files) f.stop.abort(new UploadError(409, 'This upload was cancelled'));
  await Promise.allSettled(u.files.map((f) => f.last)); // or a late piece would come back
  await u.idle;
  // If this doesn't work (e.g. the server was stopped), a later upload cleans up
  await run(u, 'clean', [u.id]).catch(() => {});
}
