// Running programs and writing files inside VMs through the QEMU guest agent.

import { pve, sleep } from './pve.js';

// Answers that mean "the agent is busy or briefly unreachable", not "the command
// failed", e.g. "VM 102 qga command 'guest-exec-status' failed - got timeout".
// The agent stalls for a moment while the guest is busy (installers adding
// network adapters, heavy disk I/O, Windows setup) and refuses everything while a
// backup or snapshot has frozen the disks; the command keeps running.
const TRANSIENT = /got timeout|timed? ?out|guest agent is not running|not running|frozen state/i;

// The agent reports a finished process only ONCE and then forgets it. If that one
// answer arrived too late at Proxmox (reported as a timeout above), the next
// question gets "PID … does not exist" (Windows agents print a literal "PID lld").
// The command did run; only its result is lost.
const LOST = /PID\s+\S+\s+does not exist/i;

// How long the agent may stay silent before a command is given up.
const graceMs = () => Number(process.env.AGENT_UNRESPONSIVE_SECONDS || 180) * 1000;

/** The command ran, but its exit code and output are unknown. */
export class AgentResultLost extends Error {
  constructor() {
    super('The command inside the server finished, but the QEMU guest agent lost its result');
    this.name = 'AgentResultLost';
  }
}

async function runOnce(path, command, timeoutMs, input, firstCheckMs) {
  const { pid } = await pve.post(`${path}/agent/exec`, { command, 'input-data': input });

  // A silent agent doesn't eat into the command's own time budget.
  let end = Date.now() + timeoutMs;
  let silentSince = null;
  let lastError = null;
  let delay = firstCheckMs;

  for (;;) {
    await sleep(delay);
    let status;
    try {
      status = await pve.get(`${path}/agent/exec-status`, { pid });
    } catch (err) {
      if (LOST.test(err.message)) throw new AgentResultLost();
      if (!TRANSIENT.test(err.message)) throw err;
      lastError = err;
      silentSince ??= Date.now();
      if (Date.now() - silentSince > graceMs()) {
        throw new Error('The QEMU guest agent in the server stopped responding '
          + `(${lastError.message}). Check that the server isn't overloaded or hung, then try again.`);
      }
      delay = Math.min(delay * 1.5, 10_000); // back off while it's busy
      continue;
    }
    if (silentSince) {
      end += Date.now() - silentSince;
      silentSince = null;
      delay = 1500;
    }
    if (status.exited) {
      return { code: status.exitcode ?? 0, out: status['out-data'] ?? '', err: status['err-data'] ?? '' };
    }
    if (Date.now() > end) throw new Error('A command inside the VM did not finish in time');
    delay = Math.min(delay * 1.5, 1500);
  }
}

/**
 * Runs a program inside the guest and waits for it to exit.
 *
 * retryIfLost (default true): if the agent lost the result, run the command once
 * more and use that result. Only for commands that are safe to repeat (checks,
 * idempotent installs, writing a file). Pass false for one-shot commands (e.g.
 * using up a one-time key); they get AgentResultLost and must check the state
 * themselves.
 *
 * firstCheckMs: when to ask for the result the first time. Lower it for commands
 * that finish quickly while someone is waiting.
 */
export async function agentExec(path, command, timeoutMs = 120_000, input = undefined, { retryIfLost = true, firstCheckMs = 1500 } = {}) {
  try {
    return await runOnce(path, command, timeoutMs, input, firstCheckMs);
  } catch (err) {
    if (!(err instanceof AgentResultLost) || !retryIfLost) throw err;
    return runOnce(path, command, timeoutMs, input, firstCheckMs); // a second loss propagates
  }
}

/**
 * Repeats a call for up to `ms` while the agent (or Proxmox) is only busy or briefly
 * unreachable. For calls that may run twice. `signal` ends the attempts.
 */
export async function retryWhileBusy(fn, ms, signal) {
  const end = Date.now() + ms;
  for (let delay = 500; ; delay = Math.min(delay * 2, 5000)) {
    try {
      return await fn();
    } catch (err) {
      signal?.throwIfAborted();
      const busy = err.statusCode === 503 || TRANSIENT.test(err.message);
      if (!busy || Date.now() + delay > end) throw err;
      await sleep(delay);
    }
  }
}

// ---- Writing files ----------------------------------------------------------------

// Proxmox takes 60 KB of base64 per write. Before libpve-http-server-perl 5.2.1 it also
// refused requests over 64 KB, and form encoding turns every "+" and "/" of the base64
// into three characters: 42 KB of compressed data stays below both limits.
export const WRITE_MAX = 42 * 1024;

// Proxmox answers agent calls from three worker processes per node by default. Writes
// never use more than two of them, so an upload can't block everything else on the node.
const WRITES_PER_NODE = 2;
const lanes = new Map(); // node -> { busy, waiting: [] }

async function inLane(node, fn) {
  if (!lanes.has(node)) lanes.set(node, { busy: 0, waiting: [] });
  const lane = lanes.get(node);
  if (lane.busy < WRITES_PER_NODE) lane.busy += 1;
  else await new Promise((resolve) => lane.waiting.push(resolve));
  try {
    return await fn();
  } finally {
    const next = lane.waiting.shift();
    if (next) next(); else lane.busy -= 1; // hand the place on, or give it back
  }
}

/**
 * Writes a file of at most WRITE_MAX bytes inside the guest, replacing an existing one.
 * Pass compressed data (see WRITE_MAX). `signal` stops a write that hasn't started yet.
 */
export async function agentWrite(path, file, data, { signal, patienceMs = 45_000 } = {}) {
  const node = path.split('/')[2]; // "/nodes/<node>/qemu/<vmid>"
  const params = { file, content: data.toString('base64'), encode: 0 };
  await retryWhileBusy(() => inLane(node, () => {
    signal?.throwIfAborted();
    return pve.post(`${path}/agent/file-write`, params);
  }), patienceMs, signal);
}
