import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parsePackageDump, filterRecords } from '../src/device.js';
import { compareVersions, pickBest, statusFrom } from '../src/version.js';
import { renderTable, renderCsv, renderMarkdown, renderJson, displayWidth } from '../src/report.js';

const here = dirname(fileURLToPath(import.meta.url));
let checks = 0;
const t = (name, fn) => {
  fn();
  checks += 1;
  process.stdout.write(`ok ${name}\n`);
};

t('comparação numérica de versões', () => {
  assert.equal(compareVersions('11.0.9', '11.1.3'), -1);
  assert.equal(compareVersions('17.8.15', '17.8.15'), 0);
  assert.equal(compareVersions('17.8', '17.8.0'), 0);
  assert.equal(compareVersions('18', '17.9.9'), 1);
  assert.equal(compareVersions('16.3.12_beta', '16.3.11'), 1);
  assert.equal(compareVersions('16.3.12_20260101', '16.3.12'), 0);
  assert.equal(compareVersions('17.8.14 (17081400)', '17.8.15'), -1);
  assert.equal(compareVersions('17.1.5-6c6e33c', '17.1.5'), 0);
  assert.equal(compareVersions('17.5.19_5e0068b_20261101', '17.5.18'), 1);
  assert.equal(compareVersions(null, '1.0'), -1);
});

t('status', () => {
  assert.equal(statusFrom(-1), 'defasado');
  assert.equal(statusFrom(0), 'atualizado');
  assert.equal(statusFrom(1), 'à frente');
});

t('pickBest respeita região', () => {
  const entries = [
    { version: '17.9.0', region: 'CN', date: '2026-11-02' },
    { version: '17.8.15', region: 'GLO', date: '2026-10-31' },
    { version: '17.8.20', region: null, date: '2026-11-01' },
  ];
  assert.equal(pickBest(entries, 'GLO').version, '17.8.15');
  assert.equal(pickBest(entries, 'CN').version, '17.9.0');
  assert.equal(pickBest(entries, null).version, '17.9.0');
  assert.equal(pickBest([], 'GLO'), null);
});

t('parse dumpsys + dedupe', () => {
  const text = readFileSync(join(here, 'fixtures/dumpsys.txt'), 'utf8');
  const records = parsePackageDump(text);
  assert.equal(records.length, 7);
  const games = records.find((r) => r.pkg === 'com.oplus.games');
  assert.equal(games.versionName, '11.0.9');
  assert.equal(games.versionCode, '11009300');
});

t('filtro padrão deixa de fora apps do Google', () => {
  const text = readFileSync(join(here, 'fixtures/dumpsys.txt'), 'utf8');
  const records = parsePackageDump(text);
  const filtered = filterRecords(records, (pkg) => /^com\.(oplus|coloros|heytap|oneplus|realme)\./.test(pkg));
  assert.equal(filtered.length, 4);
});

t('renderização', () => {
  const rows = [
    { pkg: 'com.oplus.games', name: 'Game Assistant', installed: '11.0.9', published: '11.1.3', region: 'CN', status: 'defasado', source: 'telegram', note: 'só CN', url: 'https://x' },
    { pkg: 'com.oplus.filemanager', name: 'Gerenciador de arquivos', installed: '15.9.0', published: '15.9.0', region: null, status: 'atualizado', source: 'telegram' },
  ];
  const table = renderTable(rows, { color: false });
  assert.match(table, /PACOTE/);
  assert.match(table, /defasado/);
  assert.ok(!table.includes('\u001b['));
  const csv = renderCsv(rows);
  assert.equal(csv.trim().split('\n').length, 3);
  assert.match(renderMarkdown(rows), /\| Pacote \|/);
  assert.equal(JSON.parse(renderJson(rows)).rows.length, 2);
  assert.equal(displayWidth('游戏中心'), 8);
  assert.equal(displayWidth('Phone'), 5);
});

process.stdout.write(`\n${checks} verificações ok\n`);
