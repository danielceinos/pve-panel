// Whoever follows the instructions must get this version of the panel. The original
// project has the same name and the same steps, but no file uploads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const pages = ['README.md', ...fs.readdirSync(path.join(root, 'website/docs'), { recursive: true })
  .filter((file) => file.endsWith('.md')).map((file) => path.join('website/docs', file))];

test('nothing sends people to the original project for the code, an image, the documentation or updates', () => {
  const theirs = /sebastianflint\.github\.io|(git clone |origin |git\+|ghcr\.io\/|githubusercontent\.com\/)\S*sebastianflint/;
  const files = [...pages, 'package.json', 'example.env', 'docker-compose.yml', 'deploy/docker-compose.yml', 'deploy/docker-compose.portainer.yml'];
  const wrong = files.flatMap((file) => read(file).split('\n').filter((line) => theirs.test(line)).map((line) => `${file}: ${line.trim()}`));
  assert.deepEqual(wrong, []);
});

test('links to other pages and pictures work where the files are read, on GitHub', () => {
  const broken = pages.flatMap((page) => [...read(page).replace(/```[\s\S]*?```/g, '').matchAll(/\]\(([^)\s#]+)[^)]*\)/g)]
    .filter(([, target]) => !/^(https?|mailto):/.test(target) && !fs.existsSync(path.join(root, path.dirname(page), target)))
    .map(([, target]) => [page, target]));
  assert.deepEqual(broken, []);
});
