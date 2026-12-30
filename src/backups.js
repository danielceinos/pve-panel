// Backups for customers, stored on a Proxmox Backup Server (or any backup
// storage) through the Proxmox VE API — the panel never talks to PBS directly
// and never holds PBS credentials.
//
//   back up now ─┐                       ┌─ restore (optionally back up first,
//   schedule ────┴─ queue ─ vzdump ─ PBS ─┤   stop, restore, re-isolate, start)
//                                         └─ browse files ─ download a file/folder
//
// Privacy: only a volume tied to this assignment and verified against the
// panel's own Proxmox task is exposed. Unattributed backups remain provider-only.

import { randomBytes } from 'node:crypto';
import { db, audit } from './db.js';
import { config } from './config.js';
import { pve, clusterGuests, guestPath, waitTask, invalidateGuestCache, PveError, verifyGuestIdentity } from './pve.js';
import { networkOf, ensureIsolation, checkGuestNetwork, requireNetworkMode } from './network.js';
import { limitsOf, usageOf, diskTotalGb } from './provision.js';
import { activeRun as activeWindowsUpdate } from './winupdate.js';

const KEY = 'backups';
export const DEFAULT_SETTINGS = {
  enabled: false,
  storage: '',             // Proxmox storage ID, e.g. "pbs"
  maxPerServer: 5,         // backups made through the panel, per server
  schedules: true,         // customers may set up automatic backups
  keepAfterDelete: false,  // keep panel-made backups when their server is deleted
};
const PARALLEL = Math.max(1, Number(process.env.BACKUP_PARALLEL) || 2);
const TASK_TIMEOUT = 12 * 3600_000;
const ROOT = Buffer.from('/').toString('base64');

export class BackupError extends Error {
  constructor(status, message) {
    super(message);
    this.statusCode = status;
    this.expose = true;
  }
}

// ---- Settings -----------------------------------------------------------------------

export function backupSettings() {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY);
  return { ...DEFAULT_SETTINGS, ...(row ? JSON.parse(row.value) : {}) };
}

export function saveBackupSettings(input) {
  const next = backupSettings();
  for (const k of ['enabled', 'schedules', 'keepAfterDelete']) if (typeof input[k] === 'boolean') next[k] = input[k];
  if (typeof input.storage === 'string') next.storage = input.storage.trim();
  if (Number.isInteger(input.maxPerServer)) next.maxPerServer = input.maxPerServer;
  if (next.enabled && !next.storage) throw new BackupError(400, 'Choose the storage for backups');
  db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(KEY, JSON.stringify(next));
  storageCache.clear();
  return next;
}

/** Panel-made backups allowed per server for this customer (0 = none). */
export function maxBackupsFor(userId) {
  const s = backupSettings();
  const own = db.prepare('SELECT max_backups FROM users WHERE id = ?').get(userId)?.max_backups;
  return own ?? s.maxPerServer;
}

export function backupsAvailableFor(userId) {
  const s = backupSettings();
  return s.enabled && !!s.storage && maxBackupsFor(userId) > 0;
}

/** Storages that can hold backups, per node (for the admin settings). */
export async function backupStorages() {
  const nodes = [...new Set([...(await clusterGuests(true)).values()].map((g) => g.node))];
  const found = new Map();
  for (const node of nodes) {
    try {
      for (const st of await pve.get(`/nodes/${encodeURIComponent(node)}/storage`, { content: 'backup', enabled: 1 })) {
        if (!found.has(st.storage)) found.set(st.storage, { id: st.storage, type: st.type ?? null, nodes: [] });
        found.get(st.storage).nodes.push(node);
      }
    } catch { /* node offline or no rights: the setup check reports it */ }
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// Storage type per node (PBS = file restore possible), cached for 5 minutes
const storageCache = new Map();
async function storageType(node, storage) {
  const key = `${node}/${storage}`;
  const hit = storageCache.get(key);
  if (hit && Date.now() - hit.at < 300_000) return hit.type;
  let type = null;
  try {
    const list = await pve.get(`/nodes/${encodeURIComponent(node)}/storage`, { content: 'backup' });
    type = list.find((s) => s.storage === storage)?.type ?? null;
  } catch { /* unknown */ }
  storageCache.set(key, { at: Date.now(), type });
  return type;
}

// ---- Listing (with the ownership filter) ------------------------------------------------

const madeByPanel = db.prepare(`SELECT * FROM backups
  WHERE vmid = ? AND user_id = ? AND storage = ? AND assignment_id = ? AND provenance = 'panel-job-v1'`);
const contentPath = (node, storage) => `/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/content`;
const markerNote = (marker) => `PVE Panel backup ${marker}`;

// A stale request or an assignment changed while the storage was being read is
// never sufficient to authorize a volume. The generation changes even if the
// same account gets the same VMID back.
function currentAssignment(row) {
  return !!row.assignment_id && !!db.prepare('SELECT 1 FROM vms WHERE vmid = ? AND user_id = ? AND assignment_id = ?')
    .get(row.vmid, row.user_id, row.assignment_id);
}

function matchesVolume(record, item) {
  return record.provenance === 'panel-job-v1' && /^[a-f0-9]{64}$/.test(record.marker ?? '')
    && item.volid === record.volid && Number(item.vmid) === record.vmid
    && item.notes === markerNote(record.marker)
    && item.ctime != null && Number.isFinite(Number(item.ctime)) && Number(item.ctime) === record.ctime
    && item.size != null && Number.isFinite(Number(item.size)) && Number(item.size) === record.size;
}

/** Only explicitly attributed volumes from the current assignment are visible. */
export async function visibleBackups(row, guest) {
  const s = backupSettings();
  if (!backupsAvailableFor(row.user_id) || !currentAssignment(row)) return [];
  const items = await pve.get(contentPath(guest.node, s.storage), { content: 'backup', vmid: row.vmid });
  await verifyGuestIdentity(row);
  if (!currentAssignment(row) || !backupsAvailableFor(row.user_id) || backupSettings().storage !== s.storage) return [];
  const own = new Map(madeByPanel.all(row.vmid, row.user_id, s.storage, row.assignment_id).map((b) => [b.volid, b]));
  return items.filter((i) => {
    const record = own.get(i.volid);
    // Duplicate markers or duplicate volume IDs are ambiguous, including copies
    // made outside the panel. Never choose between them.
    return record && matchesVolume(record, i)
      && items.filter((x) => x.volid === i.volid || x.notes === markerNote(record.marker)).length === 1;
  }).map((i) => {
    const mine = own.get(i.volid);
    return {
      id: i.volid,
      time: new Date(Number(i.ctime) * 1000).toISOString(),
      size: Number(i.size) || null,
      kind: mine.kind,
      deletable: !i.protected,
      protected: !!i.protected,
      verified: i.verification?.state ?? null,
      encrypted: !!i.encrypted,
    };
  }).sort((a, b) => b.time.localeCompare(a.time));
}

async function requireVisible(row, guest, volid) {
  if (!backupsAvailableFor(row.user_id)) throw new BackupError(403, 'Backups are not available for your account');
  const list = await visibleBackups(row, guest);
  const b = list.find((x) => x.id === volid);
  if (!b) throw new BackupError(404, 'Backup not found');
  return b;
}

// ---- What the customer's Backups tab shows ----------------------------------------------

const lastJob = db.prepare('SELECT * FROM backup_jobs WHERE vmid = ? AND user_id = ? AND assignment_id = ? ORDER BY id DESC LIMIT 1');
const activeJobFor = db.prepare("SELECT * FROM backup_jobs WHERE vmid = ? AND state IN ('queued', 'running') ORDER BY id LIMIT 1");

function presentJob(j) {
  if (!j) return null;
  return {
    id: j.id, action: j.action, kind: j.kind, state: j.state, step: j.step, error: j.error,
    volid: j.volid, startedAt: j.started_at, finishedAt: j.finished_at,
  };
}

function presentSchedule(s) {
  if (!s) return null;
  return {
    frequency: s.frequency, weekday: s.weekday, hour: s.hour, minute: s.minute, keep: s.keep,
    nextRunAt: s.next_run_at, lastRunAt: s.last_run_at, lastError: s.last_error,
  };
}

export async function backupInfo(row, guest) {
  const s = backupSettings();
  const max = maxBackupsFor(row.user_id);
  if (!backupsAvailableFor(row.user_id)) return { available: false, enabled: s.enabled };
  const type = await storageType(guest.node, s.storage);
  let backups = [];
  let error = null;
  try {
    backups = await visibleBackups(row, guest);
  } catch (err) {
    error = err instanceof PveError ? `The backup storage can't be read right now (${err.message}).` : err.message;
  }
  const schedule = db.prepare('SELECT * FROM backup_schedules WHERE vmid = ? AND user_id = ?').get(row.vmid, row.user_id);
  return {
    available: true,
    max,
    used: backups.filter((b) => b.kind !== 'provider').length,
    fileRestore: type === 'pbs',
    restore: ['qemu', 'lxc'].includes(guest.type),
    schedulesAllowed: s.schedules,
    schedule: s.schedules ? presentSchedule(schedule) : null,
    job: presentJob(lastJob.get(row.vmid, row.user_id, row.assignment_id)),
    backups,
    error,
  };
}

// ---- Starting backups and restores ----------------------------------------------------

function busyCheck(vmid) {
  if (activeJobFor.get(vmid)) throw new BackupError(409, 'A backup or restore of this server is already running. Wait until it has finished.');
}

function insertJob(row, action, kind, options = null) {
  busyCheck(row.vmid); // again, right before queuing: no await between this check and the insert
  const r = db.prepare(`
    INSERT INTO backup_jobs (vmid, user_id, action, kind, options, guest_uid, guest_rtime, assignment_token, assignment_id, state, step)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'Waiting for other backups to finish')
  `).run(row.vmid, row.user_id, action, kind, options ? JSON.stringify(options) : null,
    row.guest_uid, row.guest_rtime, row.assignment_token, row.assignment_id);
  const id = Number(r.lastInsertRowid);
  enqueue(id);
  return presentJob(db.prepare('SELECT * FROM backup_jobs WHERE id = ?').get(id));
}

export async function startBackup(req, row, guest) {
  if (!backupsAvailableFor(row.user_id)) throw new BackupError(403, 'Backups are not available for your account');
  busyCheck(row.vmid);
  const list = await visibleBackups(row, guest);
  const max = maxBackupsFor(row.user_id);
  const used = list.filter((b) => b.kind !== 'provider').length;
  if (used >= max) {
    throw new BackupError(409, `You have ${used} of ${max} backups for this server. Delete one to make a new backup.`);
  }
  audit(req, row.vmid, 'backup_create');
  return insertJob(row, 'backup', 'manual');
}

/** Parses "key: value" lines of a backed-up VM config (stops at the snapshot sections). */
function parseConfig(text) {
  const cfg = {};
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('[')) break;
    const m = /^([a-z0-9_-]+):\s*(.*)$/i.exec(line.trim());
    if (m) cfg[m[1]] = m[2];
  }
  return cfg;
}

export async function startRestore(req, row, guest, { volid, backupFirst = true, start = null }) {
  if (!backupsAvailableFor(row.user_id)) throw new BackupError(403, 'Backups are not available for your account');
  busyCheck(row.vmid);
  if (activeWindowsUpdate(row.vmid)) throw new BackupError(409, 'Windows updates are being installed. Restore after they have finished.');
  await requireVisible(row, guest, volid);

  // Within the plan: the restored size replaces the current one
  if (row.created_by_customer) {
    const [backupCfg, currentCfg] = await Promise.all([
      pve.get(`/nodes/${encodeURIComponent(guest.node)}/vzdump/extractconfig`, { volume: volid }).then(parseConfig),
      pve.get(`${guestPath(guest)}/config`),
    ]);
    const size = (c) => ({
      cores: (Number(c.cores) || 1) * (Number(c.sockets) || 1), memoryMb: Number(c.memory) || 512, diskGb: diskTotalGb(c),
    });
    const account = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
    if (account?.can_create) {
      const limits = limitsOf(account);
      const usage = await usageOf(row.user_id);
      const [b, cur] = [size(backupCfg), size(currentCfg)];
      const over = [];
      if (usage.cores - cur.cores + b.cores > limits.cores) over.push('CPU cores');
      if (usage.memoryMb - cur.memoryMb + b.memoryMb > limits.memoryMb) over.push('memory');
      if (usage.diskGb - cur.diskGb + b.diskGb > limits.diskGb) over.push('disk');
      if (over.length) {
        throw new BackupError(409, `This backup is from a larger server (${b.cores} cores, ${b.memoryMb / 1024} GB memory, `
          + `${b.diskGb} GB disk) and doesn't fit your plan (${over.join(', ')}).`);
      }
    }
  }

  if (backupFirst) {
    const used = (await visibleBackups(row, guest)).filter((b) => b.kind !== 'provider').length;
    if (used >= maxBackupsFor(row.user_id)) {
      throw new BackupError(409, 'No room for a backup of the current state: delete a backup first, or restore without one.');
    }
  }
  const wasRunning = guest.status === 'running';
  audit(req, row.vmid, 'backup_restore_started', { backup: volid, backupFirst });
  return insertJob(row, 'restore', null, { volid, backupFirst: !!backupFirst, start: start ?? wasRunning });
}

export async function deleteBackup(req, row, guest, volid) {
  const b = await requireVisible(row, guest, volid);
  if (!b.deletable) {
    throw new BackupError(403, b.protected ? 'This backup is protected.' : 'This backup was made by your provider and can\'t be deleted here.');
  }
  busyCheck(row.vmid);
  await removeVolume(guest.node, backupSettings().storage, volid);
  audit(req, row.vmid, 'backup_delete', { backup: volid });
}

async function removeVolume(node, storage, volid) {
  const upid = await pve.del(`${contentPath(node, storage)}/${encodeURIComponent(volid)}`);
  await waitTask(node, upid, 600_000);
  db.prepare('DELETE FROM backups WHERE volid = ?').run(volid);
}

// ---- Schedules -------------------------------------------------------------------------

/** Next run (UTC) after `from` for a daily/weekly schedule. */
export function nextRun(s, from = Date.now()) {
  const d = new Date(from);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), s.hour, s.minute);
  if (s.frequency === 'weekly') {
    while (new Date(t).getUTCDay() !== s.weekday || t <= from) t += 86_400_000;
  } else if (t <= from) {
    t += 86_400_000;
  }
  return new Date(t).toISOString();
}

export function setSchedule(req, row, input) {
  const s = backupSettings();
  if (!backupsAvailableFor(row.user_id) || !s.schedules) throw new BackupError(403, 'Automatic backups are not available for your account');
  if (input.frequency === 'off') {
    db.prepare('DELETE FROM backup_schedules WHERE vmid = ?').run(row.vmid);
    audit(req, row.vmid, 'backup_schedule', { frequency: 'off' });
    return null;
  }
  const max = maxBackupsFor(row.user_id);
  if (input.keep > max) throw new BackupError(400, `Keep at most ${max} backups`);
  if (input.frequency === 'weekly' && !Number.isInteger(input.weekday)) throw new BackupError(400, 'Choose the day of the week');
  const sched = {
    frequency: input.frequency, weekday: input.frequency === 'weekly' ? input.weekday : null,
    hour: input.hour, minute: input.minute, keep: input.keep,
  };
  db.prepare(`
    INSERT INTO backup_schedules (vmid, user_id, frequency, weekday, hour, minute, keep, next_run_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(vmid) DO UPDATE SET user_id = excluded.user_id, frequency = excluded.frequency, weekday = excluded.weekday,
      hour = excluded.hour, minute = excluded.minute, keep = excluded.keep, next_run_at = excluded.next_run_at, last_error = NULL
  `).run(row.vmid, row.user_id, sched.frequency, sched.weekday, sched.hour, sched.minute, sched.keep, nextRun(sched));
  audit(req, row.vmid, 'backup_schedule', sched);
  return presentSchedule(db.prepare('SELECT * FROM backup_schedules WHERE vmid = ?').get(row.vmid));
}

async function schedulerTick(log) {
  const s = backupSettings();
  const due = db.prepare(`
    SELECT b.*, v.state AS vm_state, v.user_id AS owner FROM backup_schedules b JOIN vms v ON v.vmid = b.vmid
    WHERE b.next_run_at <= ?`).all(new Date().toISOString());
  for (const sch of due) {
    const advance = (error = null) => db.prepare('UPDATE backup_schedules SET next_run_at = ?, last_run_at = ?, last_error = COALESCE(?, last_error) WHERE vmid = ?')
      .run(nextRun(sch), new Date().toISOString(), error, sch.vmid);
    if (sch.owner !== sch.user_id) { db.prepare('DELETE FROM backup_schedules WHERE vmid = ?').run(sch.vmid); continue; }
    if (!s.schedules || !backupsAvailableFor(sch.user_id) || sch.vm_state !== 'ready') { advance(); continue; }
    if (activeJobFor.get(sch.vmid)) { advance('Skipped: another backup or restore was running'); continue; }
    advance();
    const row = db.prepare('SELECT * FROM vms WHERE vmid = ?').get(sch.vmid);
    insertJob(row, 'backup', 'scheduled');
    log?.info(`Scheduled backup of ${sch.vmid} queued`);
  }
}

// ---- The job runner ---------------------------------------------------------------------

const queue = [];
let active = 0;
let logger = null;

function enqueue(id) {
  queue.push(id);
  pump();
}
function pump() {
  while (active < PARALLEL && queue.length) {
    const id = queue.shift();
    active += 1;
    runJob(id).catch((err) => logger?.warn(`Backup job ${id}: ${err.message}`)).finally(() => { active -= 1; pump(); });
  }
}

const setJob = (id, fields) => {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE backup_jobs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
};

async function locateJobGuest(job) {
  const row = db.prepare('SELECT * FROM vms WHERE vmid = ? AND user_id = ?').get(job.vmid, job.user_id);
  if (!row || !job.guest_uid || !job.assignment_token || row.assignment_token !== job.assignment_token
      || row.guest_uid !== job.guest_uid || row.guest_rtime !== job.guest_rtime) {
    throw new Error('The server assignment changed');
  }
  return verifyGuestIdentity(row);
}

// The task log is authoritative about the output volume. A notes marker by
// itself is not enough: notes can be copied to another backup. Refuse missing,
// truncated, multiple or unrecognised archive lines rather than guessing.
async function taskArchive(node, upid, storage) {
  const lines = [];
  for (let start = 0; start < 100_000; start += 500) {
    const page = await pve.get(`/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/log`, { start, limit: 500 });
    if (!Array.isArray(page)) throw new Error('The backup task log is unavailable');
    lines.push(...page);
    if (page.length < 500) break;
    if (start + 500 >= 100_000) throw new Error('The backup task log is too long to verify');
  }
  const targets = lines.map((line) => /creating (?:vzdump|Proxmox Backup Server) archive '([^']+)'/.exec(line.t ?? '')?.[1]).filter(Boolean);
  if (targets.length !== 1) throw new Error('The backup task output is ambiguous');
  const target = targets[0];
  const name = target.startsWith('/') ? target.split('/').pop() : target;
  if (!/^(?:vzdump-[\w.:-]+|(?:vm|ct)\/\d+\/[\w.:-]+)$/.test(name)) throw new Error('The backup task output is not recognised');
  return `${storage}:backup/${name}`;
}

/** Runs vzdump and records only the volume named by its own task. */
async function backupNow(job, guest, kind, resumeUpid = null) {
  guest = await locateJobGuest(job);
  let upid = resumeUpid;
  let marker = job.marker;
  let storage = job.backup_storage;
  if (!upid) {
    storage = backupSettings().storage;
    marker = randomBytes(32).toString('hex');
    setJob(job.id, { state: 'running', step: kind === 'before-restore' ? 'Backing up the current state' : 'Backing up', node: guest.node, marker, backup_storage: storage });
    upid = await pve.post(`/nodes/${encodeURIComponent(guest.node)}/vzdump`, {
      vmid: guest.vmid, storage, mode: 'snapshot', remove: 0,
      'notes-template': markerNote(marker),
    });
    if (typeof upid !== 'string' || !upid.startsWith('UPID:')) throw new Error('The backup task ID is unavailable');
    setJob(job.id, { upid });
  }
  if (!storage || !/^[a-f0-9]{64}$/.test(marker ?? '') || !upid?.startsWith('UPID:')) throw new Error('The resumed backup cannot be verified');
  const taskNode = resumeUpid ? job.node : guest.node;
  if (!taskNode) throw new Error('The backup task node is unavailable');
  await waitTask(taskNode, upid, TASK_TIMEOUT);
  const volid = await taskArchive(taskNode, upid, storage);
  const current = await locateJobGuest(job);
  const items = await pve.get(contentPath(current.node, storage), { content: 'backup', vmid: current.vmid });
  await locateJobGuest(job);
  if (!currentAssignment(job)) throw new Error('The server assignment changed');
  const matches = items.filter((i) => i.volid === volid || i.notes === markerNote(marker));
  const fresh = matches.length === 1 ? matches[0] : null;
  if (!fresh || fresh.volid !== volid || Number(fresh.vmid) !== job.vmid || fresh.notes !== markerNote(marker)
      || fresh.ctime == null || fresh.size == null || !Number.isFinite(Number(fresh.ctime)) || !Number.isFinite(Number(fresh.size))) {
    throw new Error('The backup volume cannot be verified');
  }
  db.prepare(`INSERT INTO backups (volid, vmid, user_id, storage, kind, assignment_id, provenance, marker, ctime, size)
    VALUES (?, ?, ?, ?, ?, ?, 'panel-job-v1', ?, ?, ?)`)
    .run(volid, job.vmid, job.user_id, storage, kind, job.assignment_id, marker, Number(fresh.ctime), Number(fresh.size));
  return volid;
}

/** Scheduled backups: rotate only volumes verified for this assignment. */
async function rotate(job, guest) {
  const sch = db.prepare('SELECT keep FROM backup_schedules WHERE vmid = ? AND user_id = ?').get(job.vmid, job.user_id);
  const row = db.prepare('SELECT * FROM vms WHERE vmid = ?').get(job.vmid);
  if (!sch || !row || row.assignment_id !== job.assignment_id || !currentAssignment(job)) return;
  const auto = (await visibleBackups(row, guest)).filter((b) => b.kind === 'scheduled');
  for (const old of auto.slice(sch.keep)) {
    try {
      // Re-read storage immediately before a destructive operation.
      const current = await locateJobGuest(job);
      const verified = await requireVisible(row, current, old.id);
      if (verified.deletable && currentAssignment(job)) await removeVolume(current.node, backupSettings().storage, old.id);
    } catch (err) { logger?.warn(`Rotating ${old.id}: ${err.message}`); }
  }
}

async function runJob(id, { resume = false } = {}) {
  let job = db.prepare('SELECT * FROM backup_jobs WHERE id = ?').get(id);
  if (!job || !['queued', 'running'].includes(job.state)) return;
  const actor = { account: { id: job.user_id }, ip: 'backup' };
  try {
    const guest = await locateJobGuest(job);
    if (job.action === 'backup') {
      const volid = await backupNow(job, guest, job.kind, resume ? job.upid : null);
      if (job.kind === 'scheduled') {
        await locateJobGuest(job);
        await rotate(job, guest);
        db.prepare(`UPDATE backup_schedules SET last_error = NULL WHERE vmid = ? AND user_id = ?
          AND EXISTS (SELECT 1 FROM vms WHERE vms.vmid = backup_schedules.vmid AND vms.assignment_token = ?)`)
          .run(job.vmid, job.user_id, job.assignment_token);
      }
      setJob(id, { state: 'done', step: null, volid, finished_at: new Date().toISOString() });
      audit(actor, job.vmid, 'backup_created', { backup: volid, kind: job.kind });
      return;
    }

    // restore
    const opt = JSON.parse(job.options);
    const path = guestPath(guest);
    if (!(resume && job.step === 'Restoring' && job.upid)) {
      if (opt.backupFirst) {
        await backupNow(job, guest, 'before-restore');
        job = db.prepare('SELECT * FROM backup_jobs WHERE id = ?').get(id);
      }
      await locateJobGuest(job);
      const live = await pve.get(`${path}/status/current`);
      if (live.status !== 'stopped') {
        setJob(id, { state: 'running', step: 'Stopping the server' });
        await waitTask(guest.node, await pve.post(`${path}/status/stop`), 600_000);
      }
      await locateJobGuest(job);
      setJob(id, { state: 'running', step: 'Restoring', node: guest.node });
      // force=1 replaces the existing server (disks included); its pool membership,
      // permissions and VM ID stay. unique is off, so the MAC address stays too.
      let upid;
      if (guest.type === 'lxc') {
        // A container's disk goes back to the storage it is on now
        const storage = String((await pve.get(`${path}/config`)).rootfs ?? '').split(':')[0] || undefined;
        upid = await pve.post(`/nodes/${encodeURIComponent(guest.node)}/lxc`, {
          vmid: job.vmid, ostemplate: opt.volid, restore: 1, force: 1, storage,
        });
      } else {
        upid = await pve.post(`/nodes/${encodeURIComponent(guest.node)}/qemu`, { vmid: job.vmid, archive: opt.volid, force: 1 });
      }
      setJob(id, { upid });
      job.upid = upid;
    }
    await waitTask(guest.node, job.upid, TASK_TIMEOUT);
    invalidateGuestCache();
    await locateJobGuest(job);

    // A restore may replace every NIC and firewall rule. Never silently move a
    // guest to another network; leave it stopped if its saved network is unsafe.
    const row = db.prepare('SELECT * FROM vms WHERE vmid = ? AND user_id = ?').get(job.vmid, job.user_id);
    if (!row) throw new Error('Server assignment changed during restore');
    if (requireNetworkMode(row)) {
      const net = networkOf(row.user_id);
      if (!net) throw new Error('The customer has no private network');
      setJob(id, { step: 'Securing the network' });
      await ensureIsolation(path, net);
    }
    if (opt.start) await checkGuestNetwork(path, row);
    if (opt.start) {
      await locateJobGuest(job);
      setJob(id, { step: 'Starting the server' });
      await waitTask(guest.node, await pve.post(`${path}/status/start`), 600_000);
    }
    setJob(id, { state: 'done', step: null, finished_at: new Date().toISOString() });
    audit(actor, job.vmid, 'backup_restored', { backup: opt.volid });
  } catch (err) {
    const message = String(err.message || err).slice(0, 500);
    setJob(id, { state: 'failed', step: null, error: message, finished_at: new Date().toISOString() });
    if (job.kind === 'scheduled') db.prepare(`UPDATE backup_schedules SET last_error = ? WHERE vmid = ? AND user_id = ?
      AND EXISTS (SELECT 1 FROM vms WHERE vms.vmid = backup_schedules.vmid AND vms.assignment_token = ?)`)
      .run(message, job.vmid, job.user_id, job.assignment_token);
    audit(actor, job.vmid, job.action === 'restore' ? 'backup_restore_failed' : 'backup_failed', { error: message });
  }
}

/** After a restart: queued jobs run again, running ones are followed until their Proxmox task ends. */
function resumeJobs(log) {
  const open = db.prepare("SELECT * FROM backup_jobs WHERE state IN ('queued', 'running') ORDER BY id").all();
  for (const j of open) {
    if (j.state === 'queued') { enqueue(j.id); continue; }
    if (j.upid && (j.action === 'backup' || j.step === 'Restoring')) {
      active += 1;
      runJob(j.id, { resume: true }).finally(() => { active -= 1; pump(); });
    } else {
      setJob(j.id, { state: 'failed', step: null, error: 'Interrupted because the panel restarted. Check the server and try again.', finished_at: new Date().toISOString() });
    }
  }
  if (open.length) log.info(`Backups: ${open.length} job(s) resumed after the restart`);
}

export function startBackupScheduler(log) {
  logger = log;
  resumeJobs(log);
  const every = Math.max(1, Number(process.env.BACKUP_TICK_SECONDS) || 60) * 1000;
  setInterval(() => schedulerTick(log).catch((err) => log.warn(`Backup schedule: ${err.message}`)), every).unref();
}

// ---- File restore (PBS only) --------------------------------------------------------------

const TYPES = { d: 'folder', v: 'folder', f: 'file', l: 'link', h: 'file' };

/** Entries of a folder inside a backup. `path` is the opaque value from a previous listing. */
export async function listFiles(row, guest, volid, path) {
  if (!backupsAvailableFor(row.user_id)) throw new BackupError(403, 'Backups are not available for your account');
  const s = backupSettings();
  if (await storageType(guest.node, s.storage) !== 'pbs') throw new BackupError(400, 'Browsing files needs a Proxmox Backup Server');
  await requireVisible(row, guest, volid);
  const entries = await pve.get(`/nodes/${encodeURIComponent(guest.node)}/storage/${encodeURIComponent(s.storage)}/file-restore/list`, {
    volume: volid, filepath: path || ROOT,
  });
  return (entries ?? []).map((e) => ({
    name: String(e.text ?? ''),
    path: e.filepath,
    type: TYPES[e.type] ?? 'other',
    size: e.size ?? null,
    mtime: e.mtime ?? null,
  })).sort((a, b) => (a.type === 'folder' ? 0 : 1) - (b.type === 'folder' ? 0 : 1) || a.name.localeCompare(b.name));
}

/** Streams one file (or a folder as .zip) out of a backup. */
export async function downloadFile(row, guest, volid, path, isFolder) {
  if (!backupsAvailableFor(row.user_id)) throw new BackupError(403, 'Backups are not available for your account');
  const s = backupSettings();
  if (await storageType(guest.node, s.storage) !== 'pbs') throw new BackupError(400, 'Browsing files needs a Proxmox Backup Server');
  await requireVisible(row, guest, volid);
  const res = await pve.stream(`/nodes/${encodeURIComponent(guest.node)}/storage/${encodeURIComponent(s.storage)}/file-restore/download`, {
    volume: volid, filepath: path,
  });
  const raw = Buffer.from(path, 'base64').toString('utf8');
  const base = (raw.split('/').filter(Boolean).pop() || 'backup').replace(/[^\w.\- ]+/g, '_').slice(0, 120);
  return { res, filename: isFolder ? `${base}.zip` : base };
}

// ---- When a server is deleted -----------------------------------------------------------

/**
 * Callers currently delete the assignment before calling this function, so
 * there is no trustworthy generation to authorize deletion. Keep all volumes
 * and records for an administrator rather than deleting another lifecycle's
 * backups. The scheduler row is safe to remove only if no assignment exists.
 */
export async function forgetServerBackups(vmid, node, log) {
  if (!db.prepare('SELECT 1 FROM vms WHERE vmid = ?').get(vmid)) {
    db.prepare('DELETE FROM backup_schedules WHERE vmid = ?').run(vmid);
  }
  log?.warn?.(`Backups of deleted server ${vmid} were retained: assignment provenance is unavailable`);
  return 0;
}
