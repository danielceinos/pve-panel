// What file uploads (src/uploads.js) need from a simulated VM: a disk, and an agent that
// runs the panel's upload commands.
//   Linux:   the disk is a temp folder, and the commands really run in it. Paths inside
//            the VM are therefore real paths that start with `root`.
//   Windows: the disk is a list of files, and the commands are imitated.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const b64 = (s) => Buffer.from(s).toString('base64');
const unb64 = (s) => Buffer.from(s, 'base64').toString('utf8');

/** 'info' | 'start' | 'work' | 'clean', or undefined for other commands. */
export const uploadStep = (script) => /^# pve-panel upload: (\w+)/.exec(script ?? '')?.[1];

export function linuxGuest({ shell = '/bin/sh' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pve-mock-vm-'));
  const home = path.join(root, 'home', 'debian');
  for (const dir of [home, path.join(root, 'var', 'lib'), path.join(root, 'etc')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'etc', 'passwd'), `root:x:0:0:root:/root:/bin/sh\ndebian:x:1000:1000::${home}:/bin/sh\n`);
  const inside = (p) => p === root || p.startsWith(`${root}/`);
  return {
    root,
    home,
    run(script, stdin) {
      // A test must never write to the disk of the computer it runs on
      if (uploadStep(script) === 'start' && !inside(unb64(stdin.split('\n')[1]))) return { out: 'error=missing\n', code: 0, err: '' };
      const own = ['/var/lib', '/etc/passwd', '/proc/self/attr'].reduce((s, p) => s.replaceAll(p, root + p), script);
      return new Promise((resolve) => {
        const child = execFile(shell, ['-c', own], (err, out, stderr) => resolve({ out, code: err?.code ?? 0, err: stderr }));
        child.stdin.end(stdin);
      });
    },
    write(file, data) {
      if (!inside(file) || !fs.existsSync(path.dirname(file))) throw new Error('No such file or directory');
      fs.writeFileSync(file, data);
    },
    remove: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

export function windowsGuest() {
  const home = 'C:\\Users\\Administrator\\Downloads';
  const folders = new Set(['C:\\', home]);
  const files = new Map();   // path -> content
  const inUse = new Set();   // files a program has open
  const finished = new Set();
  const start = (id, folder, names) => {
    if (!folders.has(folder)) return ['error=missing'];
    const temp = `C:\\Windows\\system32\\config\\systemprofile\\AppData\\Local\\pve-panel-upload-${id}`;
    folders.add(temp);
    return [`temp=${b64(temp)}`, ...names.flatMap((name, n) => (files.has(path.win32.join(folder, unb64(name))) ? [`${n}=file`] : []))];
  };
  const work = (id, folder, line) => {
    const [n, from, to, first, last, , name, replace] = line.split(' ');
    const part = path.win32.join(folder, `.pve-panel-upload-${id}-${n}`);
    if (finished.has(part)) return `${n}=ok`;
    if ((files.get(part)?.length ?? 0) !== Number(to) || !files.has(part)) {
      const temp = [...folders].find((f) => f.endsWith(id));
      const pieces = [];
      for (let i = Number(first); i <= Number(last); i += 1) pieces.push(files.get(`${temp}\\${n}-${i}`));
      const whole = Buffer.concat([(files.get(part) ?? Buffer.alloc(0)).subarray(0, Number(from)), pieces.length ? zlib.gunzipSync(Buffer.concat(pieces)) : Buffer.alloc(0)]);
      if (whole.length !== Number(to)) return `${n}=failed ${b64('The size is not right')}`;
      files.set(part, whole);
    }
    if (name === '-') return `${n}=ok`;
    const target = path.win32.join(folder, unb64(name));
    if (inUse.has(target)) return `${n}=busy`;
    if (files.has(target) && replace !== '1') return `${n}=exists`;
    files.set(target, files.get(part));
    files.delete(part);
    finished.add(part);
    return `${n}=ok`;
  };
  return {
    home,
    files,
    inUse,
    run(script, stdin) {
      const [head, folder, ...rest] = stdin.trimEnd().split('\n');
      const [id] = head.split(' ');
      const out = {
        info: () => [`folder=${b64(home)}`],
        start: () => start(id, unb64(folder), rest),
        work: () => rest.map((line) => work(id, unb64(folder), line)),
        clean: () => { for (const f of files.keys()) if (f.includes(`pve-panel-upload-${id}`)) files.delete(f); return []; },
      }[uploadStep(script)]();
      return { out: out.map((l) => `${l}\r\n`).join(''), code: 0, err: '' };
    },
    write(file, data) {
      if (!folders.has(path.win32.dirname(file))) throw new Error('No such file or directory');
      files.set(file, data);
    },
    remove() {},
  };
}
