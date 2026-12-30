// Files tab: real drag events with real files. The "disk" of VM 101 is a folder on this
// computer (test/support/mock-guest.mjs), so the tests can look at what arrived.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';

const C = () => process.env.E2E_CUSTOMER_URL;
let mine;   // folder with the customer's own files
let home;   // home folder inside the server

test.beforeAll(async () => {
  mine = fs.mkdtempSync(path.join(os.tmpdir(), 'pve-e2e-files-'));
  const r = await fetch(`${process.env.E2E_MOCK_URL}/api2/json/__guest/101`, { headers: { authorization: 'PVEAPIToken=panel@pve!panel=x' } });
  home = (await r.json()).data.home;
});
test.afterAll(() => fs.rmSync(mine, { recursive: true, force: true }));

test.beforeEach(async ({ page }) => {
  await page.request.post(`${C()}/api/auth/login`, { data: { email: 'lena@example.com', password: 'another-long-password' } });
  await power(page, 'start', 'running');
  await page.goto(`${C()}#101`);
  await expect(page.locator('.specs')).toBeVisible();
});

async function power(page, action, wanted) {
  await page.request.post(`${C()}/api/vms/101/power/${action}`);
  await expect.poll(async () => (await (await page.request.get(`${C()}/api/vms/101`)).json()).status, { timeout: 20_000 }).toBe(wanted);
}

function file(name, content) {
  const f = path.join(mine, name);
  fs.writeFileSync(f, content);
  return f;
}
const arrived = (name) => fs.readFileSync(path.join(home, name));
const unfinished = () => fs.readdirSync(home).filter((f) => f.startsWith('.pve-panel'));
const line = (page, name) => page.locator('.upload-list li', { hasText: name });

/** Drags files or folders from the desktop onto the page. `held`: checks while they are over it. */
async function drop(page, paths, held) {
  const cdp = await page.context().newCDPSession(page);
  const drag = (type) => cdp.send('Input.dispatchDragEvent', { type, x: 700, y: 400, data: { items: [], files: paths, dragOperationsMask: 1 } });
  await drag('dragEnter');
  await drag('dragOver');
  await held?.();
  await drag('drop');
}

async function choose(page, paths) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose files' }).click()]);
  await chooser.setFiles(paths);
}

/** Holds every block back for a moment, so a test can act while files are on their way. */
const slowly = (page) => page.route('**/uploads/*/*?offset=*', async (route) => {
  await new Promise((resolve) => { setTimeout(resolve, 200); });
  await route.continue();
});

test('files dropped anywhere on the server page land in the server', async ({ page }) => {
  const photo = file('photo.jpg', crypto.randomBytes(3_000_000));
  const notes = file('notes (1) ñ.txt', 'hello');
  const folder = path.join(mine, 'my folder');
  fs.mkdirSync(folder);
  const hint = () => page.locator('#detail').evaluate((el) => getComputedStyle(el, '::after').content);

  await drop(page, [photo, notes, folder], async () => expect(await hint()).toBe('"Drop to upload to Lena web"'));
  expect(await hint()).toBe('none');
  await expect(page.locator('[data-tab=files]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.toast.warn')).toContainText('my folder');
  await expect(page.locator('.toast', { hasText: '2 files uploaded to Lena web' })).toBeVisible();
  await expect(page.locator('.upload-list li')).toHaveCount(2);
  await expect(line(page, 'photo.jpg')).toContainText(`2.9 MB, in ${home}`);
  expect(arrived('photo.jpg').equals(fs.readFileSync(photo))).toBe(true);
  expect(arrived('notes (1) ñ.txt').toString()).toBe('hello');
  await expect.poll(unfinished).toEqual([]);
});

test('a missed drop does not leave the panel', async ({ page }) => {
  await page.locator('[data-open=overview]').click();
  await expect(page.locator('.server-row').first()).toBeVisible();
  // A browser opens the file in place of the panel, unless the page takes care of both events
  const takenCareOf = await page.locator('.server-row').first().evaluate((row) => ['dragover', 'drop'].map((type) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['x'], 'missed.txt'));
    const e = new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true });
    row.dispatchEvent(e);
    return e.defaultPrevented;
  }));
  expect(takenCareOf).toEqual([true, true]);
  await drop(page, [file('missed.txt', 'x')]);
  await page.waitForTimeout(500);
  await expect(page.locator('.server-row').first()).toBeVisible();
  expect(fs.existsSync(path.join(home, 'missed.txt'))).toBe(false);
});

test('asks before replacing files, once per drop', async ({ page }) => {
  fs.writeFileSync(path.join(home, 'config.txt'), 'old');
  fs.writeFileSync(path.join(home, 'data.txt'), 'old');
  const files = [file('config.txt', 'new'), file('data.txt', 'new'), file('fresh.txt', 'new')];
  const dialog = page.locator('#replace-dialog');
  await page.locator('[data-tab=files]').click();

  await choose(page, files);
  await expect(dialog).toContainText('Replace 2 files?');
  await expect(dialog).toContainText(`Already in ${home}: config.txt, data.txt.`);
  await page.keyboard.press('Escape'); // the same as "Skip"
  await expect(line(page, 'config.txt')).toContainText('Skipped');
  await expect(line(page, 'fresh.txt')).toContainText('3 B, in');
  expect(arrived('config.txt').toString()).toBe('old');
  expect(arrived('fresh.txt').toString()).toBe('new');

  await page.getByRole('button', { name: 'Clear list' }).click();
  await expect(page.locator('.upload-list')).toBeHidden();
  await choose(page, files.slice(0, 1));
  await expect(dialog).toContainText('Replace the existing file?');
  await dialog.getByRole('button', { name: 'Replace' }).click();
  await expect(line(page, 'config.txt')).toContainText('3 B, in');
  expect(arrived('config.txt').toString()).toBe('new');
  expect(arrived('data.txt').toString()).toBe('old');
});

test('a wrong folder is reported next to it; the folder is remembered', async ({ page }) => {
  await page.locator('[data-tab=files]').click();
  await expect(page.locator('#files-folder')).toHaveValue(home);
  await page.locator('#files-folder').fill(`${home}/nothing`);
  await choose(page, [file('lost.txt', 'x')]);
  await expect(page.locator('#files-error')).toContainText(`${home}/nothing doesn't exist`);
  await expect(page.locator('.upload-list')).toBeHidden();

  fs.mkdirSync(path.join(home, 'nothing'));
  await page.locator('[data-tab=overview]').click();
  await drop(page, [file('found.txt', 'x')]);
  await expect(line(page, 'found.txt')).toContainText(`1 B, in ${home}/nothing`);
  await expect(page.locator('#files-error')).toBeEmpty();
  expect(arrived('nothing/found.txt').toString()).toBe('x');
});

test('shows the progress and can be cancelled', async ({ page }) => {
  await slowly(page);
  await page.locator('[data-tab=files]').click();
  await choose(page, [file('large.bin', crypto.randomBytes(20_000_000)), file('large2.bin', crypto.randomBytes(20_000_000))]);
  await expect(page.locator('.uploads-head')).toContainText('Uploading 2 files');
  await expect.poll(async () => Number(await line(page, 'large.bin').getByRole('progressbar').getAttribute('aria-valuenow'))).toBeGreaterThan(20);

  // it goes on while the customer is elsewhere in the panel
  await page.locator('[data-open=overview]').click();
  await page.waitForTimeout(300);
  await page.locator('.server-row[data-vmid="101"]').click();
  await page.locator('[data-tab=files]').click();
  await line(page, 'large2.bin').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('.upload-list li')).toHaveCount(1);
  await expect(line(page, 'large.bin')).toContainText('19 MB, in', { timeout: 30_000 });
  await expect(page.locator('.toast', { hasText: 'large.bin uploaded to Lena web' })).toBeVisible();
  await expect.poll(unfinished).toEqual([]);
  expect(fs.existsSync(path.join(home, 'large2.bin'))).toBe(false);
});

test('continues after the connection was lost', async ({ page }) => {
  let broken = 3;
  await page.route('**/uploads/*/*?offset=*', (route) => ((broken -= 1) >= 0 ? route.abort('connectionreset') : route.continue()));
  await page.locator('[data-tab=files]').click();
  const data = crypto.randomBytes(2_000_000);
  await choose(page, [file('wifi.bin', data)]);
  await expect(line(page, 'wifi.bin')).toContainText('1.9 MB, in', { timeout: 30_000 });
  expect(arrived('wifi.bin').equals(data)).toBe(true);
});

test('a file in use on the server only needs its last step again', async ({ page }) => {
  const sent = { PUT: 0, POST: 0 };
  await page.route('**/uploads/*/0*', (route) => {
    sent[route.request().method()] += 1;
    if (route.request().method() === 'POST' && sent.POST === 1) return route.fulfill({ status: 423, json: { error: 'The file is open in a program.' } });
    return route.continue();
  });
  await page.locator('[data-tab=files]').click();
  await choose(page, [file('locked.bin', 'x')]);
  await expect(line(page, 'locked.bin')).toContainText('The file is open in a program.');
  await line(page, 'locked.bin').getByRole('button', { name: 'Try again' }).click();
  await expect(line(page, 'locked.bin')).toContainText('1 B, in');
  expect(sent).toEqual({ PUT: 1, POST: 2 });
  expect(arrived('locked.bin').toString()).toBe('x');
});

test('a failed file can be started over; one that can never work says why', async ({ page }) => {
  let fail = true;
  await page.route('**/uploads/*/0*', (route) => {
    if (!fail || route.request().method() !== 'PUT') return route.continue();
    fail = false;
    return route.fulfill({ status: 409, json: { error: 'The disk of the server is full' } });
  });
  await page.locator('[data-tab=files]').click();
  fs.mkdirSync(path.join(home, 'taken'), { recursive: true });
  await choose(page, [file('full.bin', 'x'), file('taken', 'x')]);
  await expect(page.locator('.toast.error')).toContainText("2 files couldn't be uploaded");
  await expect(line(page, 'taken')).toContainText('There is already a folder with this name');
  await expect(line(page, 'taken').getByRole('button')).toHaveCount(0);
  await expect(line(page, 'full.bin')).toContainText('The disk of the server is full');
  await line(page, 'full.bin').getByRole('button', { name: 'Try again' }).click();
  await expect(line(page, 'full.bin')).toContainText('1 B, in');
});

test('signing out asks first, then cancels what is not finished', async ({ page }) => {
  await slowly(page);
  await page.locator('[data-tab=files]').click();
  await choose(page, [file('unfinished.bin', crypto.randomBytes(30_000_000))]);
  await expect(line(page, 'unfinished.bin').getByRole('progressbar')).toBeVisible();
  await page.locator('#logout').click();
  await page.locator('#confirm').getByRole('button', { name: 'Cancel' }).click();
  await expect(line(page, 'unfinished.bin').getByRole('progressbar')).toBeVisible();
  await page.locator('#logout').click();
  await page.locator('#confirm-ok').click();
  await expect(page.locator('#login-view')).toBeVisible();
  await expect.poll(unfinished).toEqual([]);
  expect(fs.existsSync(path.join(home, 'unfinished.bin'))).toBe(false);
});

test('a stopped server: says so, and is ready as soon as the server runs', async ({ page }) => {
  await power(page, 'stop', 'stopped');
  await page.locator('[data-tab=files]').click();
  await expect(page.locator('.files-form')).toHaveText('Start the server to upload files.');
  await drop(page, [file('early.txt', 'x')]);
  await power(page, 'start', 'running');
  await expect(page.getByText('Drop files anywhere on this page')).toBeVisible({ timeout: 20_000 });
  expect(fs.existsSync(path.join(home, 'early.txt'))).toBe(false);
});
