// Guest agent helper against the simulated Proxmox: stalls, lost results, writing files.
import '../support/unit-env.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startMockPve } from '../support/mock-pve.mjs';

let mock;
let agentExec;
let agentWrite;
let WRITE_MAX;
let AgentResultLost;
const VM = '/nodes/pve1/qemu/102';           // a running VM in the mock
const STATUS = ['/bin/bash', '-c', 'tailscale status --json'];

before(async () => {
  mock = await startMockPve();
  process.env.PVE_URL = mock.url;              // read when config.js loads
  ({ agentExec, agentWrite, WRITE_MAX, AgentResultLost } = await import('../../src/agent.js'));
});
after(() => mock.close());

test('returns output and exit code', async () => {
  const r = await agentExec(VM, STATUS, 20_000);
  assert.equal(r.code, 0);
  assert.match(r.out, /BackendState/);
});

test('waits out short guest agent stalls ("got timeout")', async () => {
  await mock.control('/__flaky/102/3');
  const r = await agentExec(VM, STATUS, 30_000);
  assert.equal(r.code, 0);
});

test('reruns a safe command once when the agent lost its result ("PID lld does not exist")', async () => {
  await mock.control('/__lose/102/1');
  const r = await agentExec(VM, STATUS, 30_000);
  assert.equal(r.code, 0);
});

test('one-shot commands report the lost result instead of running twice', async () => {
  await mock.control('/__lose/102/1');
  await assert.rejects(agentExec(VM, STATUS, 30_000, undefined, { retryIfLost: false }), AgentResultLost);
});

test('writes files, at most two at a time per node', async () => {
  const { home } = mock.guest(102);
  const data = crypto.randomBytes(WRITE_MAX); // looks like compressed data
  await Promise.all(Array.from({ length: 12 }, (_, i) => agentWrite(VM, path.join(home, `f${i}`), data)));
  for (let i = 0; i < 12; i += 1) assert.ok(fs.readFileSync(path.join(home, `f${i}`)).equals(data));
  assert.equal(mock.writes.most, 2);
});

test('a write waits while a backup has frozen the disks; other problems are reported at once', async () => {
  const { home } = mock.guest(102);
  const vm = mock.vms.get(102);
  vm.agentError = [500, 'Agent error: the agent is in frozen state'];
  setTimeout(() => { delete vm.agentError; }, 300);
  await agentWrite(VM, path.join(home, 'after-backup'), Buffer.from('x'));
  assert.equal(fs.readFileSync(path.join(home, 'after-backup'), 'utf8'), 'x');
  const started = Date.now();
  await assert.rejects(agentWrite(VM, path.join(home, 'no/such/folder'), Buffer.from('x')), /No such file/);
  assert.ok(Date.now() - started < 400);
});

test('a cancelled write is not sent, and no longer waits for a busy agent', async () => {
  const { home } = mock.guest(102);
  const vm = mock.vms.get(102);
  const stop = new AbortController();
  vm.agentError = [500, 'VM 102 qga command \'guest-file-open\' failed - got timeout'];
  const write = agentWrite(VM, path.join(home, 'cancelled'), Buffer.from('x'), { signal: stop.signal });
  stop.abort(new Error('the server is not running')); // sounds like a busy agent, but isn't one
  await assert.rejects(write, /the server is not running/);
  delete vm.agentError;
  assert.equal(fs.existsSync(path.join(home, 'cancelled')), false);
});
