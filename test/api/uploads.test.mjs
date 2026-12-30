// Files dropped on a server's page end up inside the server, complete and in the right
// folder. For Linux the commands really run (mock-guest.mjs), so these need Linux tools.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startStack, waitFor } from '../support/stack.mjs';

const BLOCK = 880 * 1024;
const skip = process.platform !== 'linux' && 'runs the Linux commands for real';

let stack;
let lena;
let linux;   // the disk of VM 101
let windows; // the disk of VM 201
before(async () => {
  stack = await startStack({ env: { UPLOAD_MAX_MB: '30' } });
  lena = await stack.customerWith('lena@example.com');
  const vm = (vmid, type, cfg) => stack.mock.vms.set(vmid, { ...stack.mock.identity(), vmid, node: 'pve1', type, name: `vm${vmid}`, pool: 'customers', status: 'running',
    maxcpu: 2, maxmem: 2 ** 31, maxdisk: 2 ** 35, cfg: { cores: 2, memory: 2048, ...cfg } });
  vm(201, 'qemu', { ostype: 'win11' });
  vm(202, 'lxc', { ostype: 'debian' });
  const a = await stack.adminSession();
  for (const vmid of [101, 201, 202]) assert.equal((await a.put(`/api/admin/vms/${vmid}`, { userId: lena.userId })).status, 200);
  linux = stack.mock.guest(101);
  windows = stack.mock.guest(201);
});
after(async () => { await stack?.stop(); });

const start = (vmid, folder, files) => lena.post(`/api/vms/${vmid}/uploads`, {
  folder, files: files.map((f) => ({ name: f.name, size: f.data?.length ?? f.size ?? 0 })),
});

/** Sends one file like the browser does; returns the answer to its last request. */
async function send(vmid, id, n, data, { replace = false, twice = false } = {}) {
  const url = `/api/vms/${vmid}/uploads/${id}/${n}`;
  for (let offset = 0; offset < data.length; offset += BLOCK) {
    for (let i = twice ? 2 : 1; i > 0; i -= 1) {
      const r = await lena.put(`${url}?offset=${offset}`, data.subarray(offset, offset + BLOCK));
      if (r.status !== 204) return r;
    }
  }
  if (twice) assert.equal((await lena.post(url, { replace })).status, 204);
  return lena.post(url, { replace });
}

/** Everything the panel put into the VM besides the finished files. */
const leftovers = () => [
  ...fs.readdirSync(path.join(linux.root, 'var/lib')),
  ...fs.readdirSync(linux.home, { recursive: true }).filter((f) => path.basename(f).startsWith('.pve-panel')),
];
const cleaned = () => waitFor(() => leftovers().length === 0, { timeout: 5000, interval: 50, what: 'the server to be cleaned up' });

test('a stopped server says what to do instead', async () => {
  const r = await lena.get('/api/vms/101/uploads');
  assert.equal(r.status, 409);
  assert.match(r.json.error, /Start the server/);
  await lena.post('/api/vms/101/power/start');
  await waitFor(async () => (await lena.get('/api/vms/101')).json?.status === 'running', { what: 'server running' });
});

test('suggests the home folder and tells the limits', { skip }, async () => {
  assert.equal((await lena.get('/api/account')).json.uploads, true);
  const r = await lena.get('/api/vms/101/uploads');
  assert.deepEqual(r.json, { folder: linux.home, maxBytes: 30 * 2 ** 20, blockSize: BLOCK, maxFiles: 50 });
});

test('files arrive unchanged, whatever their size, content and name', { skip }, async () => {
  const files = [
    { name: 'photo.jpg', data: crypto.randomBytes(20 * BLOCK + 12_345) },      // several rounds of joining
    { name: 'dump.sql', data: Buffer.from('INSERT INTO t VALUES (1);\n'.repeat(400_000)) },
    { name: `ñandú 日本 'q" $(id) \`x\` *.txt`, data: Buffer.from('hello') },
    { name: '-rf', data: crypto.randomBytes(BLOCK) },                           // exactly one block
    { name: 'empty', data: Buffer.alloc(0) },
  ];
  const s = await start(101, `${linux.home}/`, files);
  assert.equal(s.status, 201, s.text);
  assert.equal(s.json.folder, linux.home);
  assert.deepEqual(s.json.files.map((f) => f.state), files.map(() => 'new'));
  stack.mock.writes.most = 0;
  const done = await Promise.all(files.map((f, n) => send(101, s.json.id, n, f.data)));
  assert.deepEqual(done.map((r) => [r.status, r.text]), files.map(() => [204, '']));
  for (const f of files) {
    assert.ok(fs.readFileSync(path.join(linux.home, f.name)).equals(f.data), f.name);
    assert.equal(fs.statSync(path.join(linux.home, f.name)).mode & 0o777, 0o644);
  }
  assert.equal(stack.mock.writes.most, 2, 'leaves a Proxmox worker free');

  assert.equal((await lena.del(`/api/vms/101/uploads/${s.json.id}`)).status, 204);
  await cleaned();
  const log = (await (await stack.adminSession()).get('/api/admin/audit?limit=50')).json.filter((a) => a.action === 'file_upload');
  assert.equal(log.length, files.length);
  assert.ok(log.some((a) => a.vmid === 101 && a.email === 'lena@example.com' && JSON.parse(a.detail).file === `${linux.home}/photo.jpg`));
});

test('an existing file is only replaced when asked to, and keeps its permissions', { skip }, async () => {
  const file = path.join(linux.home, 'config.php');
  fs.writeFileSync(file, 'old');
  fs.chmodSync(file, 0o600);
  fs.mkdirSync(path.join(linux.home, 'uploads'));
  const s = await start(101, linux.home, [{ name: 'config.php', size: 3 }, { name: 'uploads', size: 3 }]);
  assert.deepEqual(s.json.files, [{ state: 'exists' }, { state: 'refused', reason: 'There is already a folder with this name' }]);
  const refused = await send(101, s.json.id, 0, Buffer.from('new'));
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /already exists/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'old');
  assert.equal((await lena.post(`/api/vms/101/uploads/${s.json.id}/0`, { replace: true })).status, 204);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal((await send(101, s.json.id, 1, Buffer.from('new'))).status, 404, 'a refused file is not taken');
  await lena.del(`/api/vms/101/uploads/${s.json.id}`);
  await cleaned();
});

test('requests and commands may be repeated when an answer got lost', { skip }, async () => {
  const data = crypto.randomBytes(9 * BLOCK + 1);
  const s = await start(101, linux.home, [{ name: 'twice.bin', data }]);
  await stack.mock.control('/__lose/101/1/upload: work');
  assert.equal((await send(101, s.json.id, 0, data, { twice: true })).status, 204);
  assert.ok(fs.readFileSync(path.join(linux.home, 'twice.bin')).equals(data));
  await lena.del(`/api/vms/101/uploads/${s.json.id}`);
  await cleaned();
});

test('a cancelled upload leaves nothing behind', { skip }, async () => {
  const data = crypto.randomBytes(12 * BLOCK);
  const s = await start(101, linux.home, [{ name: 'cancelled.bin', data }]);
  for (let i = 0; i < 10; i += 1) assert.equal((await lena.put(`/api/vms/101/uploads/${s.json.id}/0?offset=${i * BLOCK}`, data.subarray(i * BLOCK, (i + 1) * BLOCK))).status, 204);
  assert.ok(leftovers().length > 0);
  assert.equal((await lena.del(`/api/vms/101/uploads/${s.json.id}`)).status, 204);
  await cleaned();
  assert.equal(fs.existsSync(path.join(linux.home, 'cancelled.bin')), false);
  const late = await lena.put(`/api/vms/101/uploads/${s.json.id}/0?offset=${10 * BLOCK}`, data.subarray(10 * BLOCK, 11 * BLOCK));
  assert.equal(late.status, 404);
});

test('says what is wrong with a folder, a name or a size', { skip }, async () => {
  const one = [{ name: 'a.txt', size: 1 }];
  const file = path.join(linux.home, 'a-file');
  fs.writeFileSync(file, 'x');
  for (const [folder, status, message] of [
    ['', 400, /full path/], ['var/www', 400, /full path/], ['/tmp\n/x', 400, /full path/],
    [`${linux.home}/nothing here`, 409, /doesn't exist/], [file, 409, /is a file, not a folder/],
  ]) {
    const r = await start(101, folder, one);
    assert.equal(r.status, status, folder);
    assert.match(r.json.error, message);
  }
  const r = await start(101, linux.home, [
    { name: '../../etc/passwd', size: 1 }, { name: '..', size: 1 }, { name: 'a\nb', size: 1 }, { name: 'ñ'.repeat(200), size: 1 },
    { name: 'huge.iso', size: 30 * 2 ** 20 + 1 }, { name: 'same', size: 1 }, { name: 'same', size: 1 },
  ]);
  assert.deepEqual(r.json.files.map((f) => f.state), ['refused', 'refused', 'refused', 'refused', 'refused', 'new', 'refused']);
  assert.match(r.json.files[4].reason, /30 MB/);
  assert.equal((await start(101, linux.home, Array.from({ length: 51 }, (_, i) => ({ name: `f${i}`, size: 1 })))).status, 400);

  const url = `/api/vms/101/uploads/${r.json.id}`;
  assert.equal((await lena.put(`${url}/5?offset=0`, Buffer.alloc(2))).status, 400, 'more than announced');
  assert.equal((await lena.put(`${url}/5?offset=0`, { not: 'a block' })).status, 415);
  assert.equal((await lena.put(`${url}/length?offset=0`, Buffer.alloc(1))).status, 400);
  assert.equal((await lena.post(`${url}/5`)).status, 409, 'not complete');
  await lena.del(url);
  await cleaned();

  const nothing = await start(101, linux.home, [{ name: 'a/b', size: 1 }]);
  assert.equal(nothing.json.id, null, 'no upload when no file can be taken');
});

test('explains what stops the guest agent', async () => {
  const vm = stack.mock.vms.get(101);
  for (const [error, message] of [
    [[500, 'No QEMU guest agent configured'], /switched off for this server/],
    [[500, 'QEMU guest agent is not running'], /doesn't answer.*qemu-guest-agent/],
    [[403, 'Permission check failed (/vms/101, VM.GuestAgent.Unrestricted)'], /isn't allowed.*Ask your provider/],
    [[500, 'Agent error: The command guest-exec has been disabled: the command is not allowed'], /qemu-ga/],
  ]) {
    vm.agentError = error;
    const r = await lena.get('/api/vms/101/uploads');
    assert.equal(r.status, 409);
    assert.match(r.json.error, message);
  }
  delete vm.agentError;
});

test('Red Hat systems: says how to let the agent through SELinux', { skip }, async () => {
  const lib = path.join(linux.root, 'var/lib');
  fs.mkdirSync(path.join(linux.root, 'proc/self/attr'), { recursive: true });
  fs.writeFileSync(path.join(linux.root, 'proc/self/attr/current'), 'system_u:system_r:virt_qemu_ga_t:s0\0');
  fs.renameSync(lib, `${lib}.away`);
  fs.writeFileSync(lib, ''); // nothing can be created in it
  const r = await lena.get('/api/vms/101/uploads');
  assert.equal(r.status, 409);
  assert.match(r.json.error, /semanage permissive -a virt_qemu_ga_t/);
  fs.rmSync(lib);
  fs.renameSync(`${lib}.away`, lib);
  assert.equal((await lena.get('/api/vms/101/uploads')).json.folder, linux.home, 'works once it is allowed');
  assert.deepEqual(leftovers(), []);
  fs.rmSync(path.join(linux.root, 'proc'), { recursive: true });
});

test('a file that fails stops, and says why', { skip }, async () => {
  const data = crypto.randomBytes(3 * BLOCK);
  const s = await start(101, linux.home, [{ name: 'fails.bin', data }]);
  const vm = stack.mock.vms.get(101);
  vm.agentError = [500, "Agent error: failed to write file: No space left on device"];
  const r = await send(101, s.json.id, 0, data);
  delete vm.agentError;
  assert.equal(r.status, 409);
  assert.match(r.json.error, /disk of the server is full/);
  await lena.del(`/api/vms/101/uploads/${s.json.id}`);
  await cleaned();
});

test('Windows servers: paths, names and files in use', async () => {
  const info = await lena.get('/api/vms/201/uploads');
  assert.equal(info.json.folder, 'C:\\Users\\Administrator\\Downloads');
  const data = crypto.randomBytes(10 * BLOCK + 7);
  const s = await start(201, 'C:/Users/Administrator/Downloads/', [
    { name: 'setup.exe', data }, { name: 'SETUP.EXE', size: 1 }, { name: 'nul.txt', size: 1 }, { name: 'a:b', size: 1 }, { name: 'dot.', size: 1 },
  ]);
  assert.equal(s.json.folder, windows.home);
  assert.deepEqual(s.json.files.map((f) => f.state), ['new', 'refused', 'refused', 'refused', 'refused']);
  const target = `${windows.home}\\setup.exe`;
  windows.inUse.add(target);
  const busy = await send(201, s.json.id, 0, data);
  assert.equal(busy.status, 423, 'only the last step is missing');
  assert.match(busy.json.error, /open in a program/);
  windows.inUse.delete(target);
  assert.equal((await lena.post(`/api/vms/201/uploads/${s.json.id}/0`)).status, 204);
  assert.ok(windows.files.get(target).equals(data));
  await lena.del(`/api/vms/201/uploads/${s.json.id}`);
  await waitFor(() => windows.files.size === 1, { timeout: 5000, interval: 50, what: 'the server to be cleaned up' });

  for (const folder of ['/root', 'Downloads', '\\\\nas\\share', 'C:\\a|b']) assert.equal((await start(201, folder, [{ name: 'a', size: 1 }])).status, 400, folder);
});

test('containers are left out', async () => {
  const r = await lena.get('/api/vms/202/uploads');
  assert.equal(r.status, 400);
  assert.match(r.json.error, /virtual machines/);
});

test('an upload belongs to one customer and one server', { skip }, async () => {
  const s = await start(101, linux.home, [{ name: 'mine', size: 1 }]);
  const tom = await stack.customerWith('tom@example.com');
  await (await stack.adminSession()).put('/api/admin/vms/102', { userId: tom.userId });
  for (const who of [tom, stack.customer()]) {
    const want = who === tom ? 404 : 401;
    for (const vmid of [101, 102]) {
      const url = `/api/vms/${vmid}/uploads/${s.json.id}`;
      assert.equal((await who.put(`${url}/0?offset=0`, Buffer.alloc(1))).status, want);
      assert.equal((await who.post(`${url}/0`)).status, want);
      assert.equal((await who.del(url)).status, want);
    }
  }
  assert.equal((await lena.put(`/api/vms/201/uploads/${s.json.id}/0?offset=0`, Buffer.alloc(1))).status, 404);
  assert.equal((await send(101, s.json.id, 0, Buffer.from('x'))).status, 204, 'still there for its owner');
  await lena.del(`/api/vms/101/uploads/${s.json.id}`);
});

test('an upload ends when its server becomes another one with the same ID', { skip }, async () => {
  const s = await start(101, linux.home, [{ name: 'late', size: 0 }]);
  const url = `/api/vms/101/uploads/${s.json.id}/0`;

  // Created anew in Proxmox while the last command waits for a backup: it must not run there
  const vm = stack.mock.vms.get(101);
  const refused = new Promise((resolve) => {
    Object.defineProperty(vm, 'agentError', { configurable: true, get() { resolve(); return [500, 'VM 101 is in frozen state']; } });
  });
  const last = lena.post(url);
  await refused;
  vm.rtime += 1;
  delete vm.agentError;
  assert.equal((await last).status, 409);
  assert.equal(fs.existsSync(path.join(linux.home, 'late')), false);
  vm.rtime -= 1;

  // Assigned to someone else and back
  const eva = await stack.customerWith('eva@example.com');
  const a = await stack.adminSession();
  for (const who of [eva, lena]) assert.equal((await a.put('/api/admin/vms/101', { userId: who.userId })).status, 200);
  const r = await lena.post(url);
  assert.equal(r.status, 404);
  assert.match(r.json.error, /has ended/);
});

test('UPLOAD_MAX_MB=0 switches uploads off', async () => {
  const off = await startStack({ env: { UPLOAD_MAX_MB: '0' } });
  try {
    const s = await off.customerWith('off@example.com');
    await (await off.adminSession()).put('/api/admin/vms/102', { userId: s.userId });
    assert.equal((await s.get('/api/account')).json.uploads, false);
    assert.equal((await s.get('/api/vms/102/uploads')).status, 404);
    assert.equal((await s.post('/api/vms/102/uploads', { folder: '/root', files: [{ name: 'a', size: 1 }] })).status, 404);
  } finally { await off.stop(); }
});
