#!/usr/bin/env node
// oplus-check — compara os apps de sistema instalados num OPPO/OnePlus/realme
// (ColorOS/OxygenOS) com as versões publicadas em canais de referência.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ensureDevice,
  listDevices,
  connect,
  pair,
  deviceInfo,
  dumpPackageText,
  parsePackageDump,
  filterRecords,
} from './device.js';
import { compareVersions, pickBest, statusFrom } from './version.js';
import { renderTable, renderCsv, renderMarkdown, renderJson, displayWidth } from './report.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE_DIR = join(ROOT, '.cache');
const CONFIG_FILE = join(CACHE_DIR, 'config.json');

const SELF = [
  'com.android.incallui',
  'com.android.launcher',
  'com.android.mms',
  'com.android.contacts',
  'com.android.dialer',
  'com.android.settings',
  'com.android.camera',
  'com.android.documentsui',
  'com.android.systemui',
];

const HELP = `
oplus-check — apps de sistema OPPO/ColorOS: instalado x publicado

USO
  oplus-check [opções]

CONEXÃO
  --device <ip:porta>        endereço da depuração sem fio (ex.: 192.168.31.239:35313)
  --serial <serial>          escolhe um aparelho já conectado
  --pair <ip:porta>          pareia com o aparelho (porta de PAREAMENTO, não a de conexão)
  --code <6 dígitos>         código de pareamento (usar junto com --pair)
  --from-file <arquivo>      roda offline a partir de um dumpsys package salvo
  --save-dump <arquivo>      salva o dumpsys bruto lido do aparelho

FILTRO
  --filter <regex>           regex de pacotes (padrão: com.oplus/coloros/heytap/oneplus/realme + core)
  --all                      todos os pacotes com versão (inclusive com.android.*)

FONTES
  --source both|telegram|apkmirror|none   (padrão: both)
  --pages <n>                profundidade do histórico do Telegram (padrão: 20)
  --region <tag>             força a região usada no cruzamento (GLO, EEA, IN, CN…)
  --apk-max <n>              máx. de consultas ao APKMirror por execução (padrão: 25)
  --reader on|off            fallback de leitura via r.jina.ai quando o APKMirror bloqueia (padrão: on)
  --refresh                  ignora cache (6h)

SAÍDA
  --json [arquivo] | --csv [arquivo] | --md [arquivo]
  --only-outdated            mostra só o que está defasado
  --wide                     não trunca nomes
  --no-color
  --fail-on-outdated         exit 2 se houver app defasado
  -h, --help

EXEMPLOS
  oplus-check pair 192.168.31.239:41234 --code 123456 --device 192.168.31.239:35313
  oplus-check --device 192.168.31.239:35313
  oplus-check --md relatorio.md --only-outdated
`;

function parseArgs(argv) {
  const opts = { pages: 20, apkMax: 25, source: 'both', color: true, onlyOutdated: false, wide: false };
  const args = [...argv];
  // Subcomando: `oplus-check pair <ip:porta> --code 123456`
  if (args[0] === 'pair') {
    if (!args[1]) throw new Error('uso: oplus-check pair <ip:porta> --code <6 dígitos>');
    opts.pair = args[1];
    args.splice(0, 2);
  }
  const takesValue = new Set([
    'device', 'serial', 'pair', 'code', 'from-file', 'save-dump', 'filter',
    'source', 'pages', 'apk-max', 'reader', 'region',
  ]);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('-')) continue;
    const name = arg.replace(/^--?/, '');
    if (name === 'h' || name === 'help') { opts.help = true; continue; }
    if (name === 'json' || name === 'csv' || name === 'md') {
      const next = args[i + 1];
      opts[name] = next && !next.startsWith('-') ? (i++, next) : true;
      continue;
    }
    if (!takesValue.has(name)) { opts[name] = true; continue; }
    const value = args[i + 1];
    if (value == null) throw new Error(`--${name} precisa de um valor`);
    opts[name] = value;
    i += 1;
  }
  if (opts['no-color']) opts.color = false;
  if (opts.pages) opts.pages = Number(opts.pages) || 20;
  if (opts['apk-max']) opts.apkMax = Number(opts['apk-max']) || 25;
  return opts;
}

const log = (msg) => process.stderr.write(`· ${msg}\n`);

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, file);
}

function ensureCacheDir() {
  mkdirSync(CACHE_DIR, { recursive: true });
}

function defaultFilter() {
  return (pkg) =>
    /^com\.(oplus|coloros|heytap|oneplus|realme)\./.test(pkg) || SELF.includes(pkg);
}

async function resolveDevice(opts) {
  if (opts.pair) {
    if (!opts.code) throw new Error('--pair precisa de --code <6 dígitos>');
    log(`pareando com ${opts.pair}…`);
    const res = await pair(opts.pair, opts.code);
    log(res.text || (res.ok ? 'pareado' : 'falhou'));
    if (!res.ok) throw new Error('pareamento falhou — confira IP:porta e o código (a porta de pareamento expira rápido)');
    const host = opts.pair.split(':')[0];
    const target = opts.device || `${host}:5555`;
    log(`conectando em ${target}…`);
    const conn = await connect(target);
    log(conn.text);
  }

  const config = readJson(CONFIG_FILE, {});
  const addr = opts.device || config.device;
  const serial = await ensureDevice({ addr, serial: opts.serial, log });

  if (opts.device) {
    const [, port] = opts.device.split(':');
    writeJsonAtomic(CONFIG_FILE, { ...config, device: opts.device, port, savedAt: new Date().toISOString() });
  }
  return serial;
}

function buildTelegramIndexSafe(opts) {
  return import('./telegram.js')
    .then(({ buildIndex }) =>
      buildIndex({
        pages: opts.pages,
        cacheFile: join(CACHE_DIR, 'telegram.json'),
        log,
      }),
    )
    .catch((err) => {
      log(`Telegram indisponível: ${err.message}`);
      return null;
    });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  ensureCacheDir();

  let rawDump;
  let device = {};

  if (opts['from-file']) {
    rawDump = readFileSync(opts['from-file'], 'utf8');
    const meta = readJson(join(CACHE_DIR, 'device.json'), {});
    device = meta.device || {};
  } else {
    const serial = await resolveDevice(opts);
    device = await deviceInfo(serial);
    log(`aparelho: ${device.model || serial}${device.coloros ? ` · ColorOS ${device.coloros}` : ''} · região ${device.region || '?'}`);
    rawDump = await dumpPackageText(serial);
    if (opts['save-dump']) {
      writeFileSync(opts['save-dump'], rawDump);
      log(`dumpsys salvo em ${opts['save-dump']}`);
    }
    writeJsonAtomic(join(CACHE_DIR, 'device.json'), { device, savedAt: new Date().toISOString() });
  }

  const records = parsePackageDump(rawDump);
  const filter = opts.filter ? new RegExp(opts.filter) : opts.all ? () => true : defaultFilter();
  const filtered = filterRecords(records, filter);
  log(`${filtered.length} pacotes do sistema no escopo`);

  let index = null;
  if (opts.source === 'both' || opts.source === 'telegram') {
    index = await buildTelegramIndexSafe(opts);
    if (index) log(`índice Telegram: ${Object.keys(index.byPackage || {}).length} pacotes`);
  }

  const rows = [];
  const gaps = [];
  for (const rec of filtered) {
    const entries = index?.byPackage?.[rec.pkg] || [];
    const best = pickBest(entries, opts.region || device.region);
    const overall = pickBest(entries, null);
    if (best) {
      const cmp = rec.versionName ? compareVersions(rec.versionName, best.version) : null;
      const regionNote = best.region && device.region && best.region !== device.region ? `só ${best.region}` : '';
      const newerNote =
        overall &&
        compareVersions(overall.version, best.version) > 0 &&
        (!rec.versionName || compareVersions(overall.version, rec.versionName) > 0)
          ? `${overall.region || 's/região'} ${overall.version}`
          : '';
      rows.push({
        pkg: rec.pkg,
        name: best.appName,
        installed: rec.versionName,
        installedCode: rec.versionCode,
        published: best.version,
        publishedDate: best.date,
        region: best.region,
        source: 'telegram',
        url: best.url,
        cmp,
        status: cmp == null ? 'sem referência' : statusFrom(cmp),
        note: [regionNote, newerNote].filter(Boolean).join(' · '),
      });
    } else {
      gaps.push(rec);
    }
  }

  if ((opts.source === 'both' || opts.source === 'apkmirror') && gaps.length) {
    // APKMirror só é confiável para pacotes da família OPPO/HeyTap: existem
    // apps de outros fabricantes que reusam nomes genéricos (com.android.incallui
    // tem um "Xiaomi Phone" lá), e isso geraria comparação falsa.
    const vendorOk = /^com\.(oplus|coloros|heytap|oneplus|realme)\./;
    const missFile = join(CACHE_DIR, 'apkmirror-misses.json');
    const misses = readJson(missFile, {});
    const missedRecently = (pkg) => {
      const t = misses[pkg];
      return t && Date.now() - Date.parse(t) < 24 * 60 * 60 * 1000;
    };
    const lookable = gaps.filter((r) => vendorOk.test(r.pkg));
    const skipped = gaps.filter((r) => !vendorOk.test(r.pkg));
    const knownMiss = lookable.filter((r) => !opts.refresh && missedRecently(r.pkg));
    const slice = lookable.filter((r) => opts.refresh || !missedRecently(r.pkg)).slice(0, opts.apkMax);
    log(`Telegram não tem ${gaps.length} pacote(s); consultando APKMirror para ${slice.length}${knownMiss.length ? ` (${knownMiss.length} já sabidamente ausentes, em cache)` : ''}…`);
    try {
      const { lookupMany } = await import('./apkmirror.js');
      const results = await lookupMany(slice.map((r) => r.pkg), {
        log,
        cacheFile: join(CACHE_DIR, 'apkmirror.json'),
        refresh: !!opts.refresh,
        reader: opts.reader !== 'off',
      });
      const trusted = /\/apk\/(heytap|oppo|oplus|oneplus|realme|coloros)\//;
      const recordMiss = (pkg) => {
        misses[pkg] = new Date().toISOString();
      };
      for (const rec of slice) {
        const found = results[rec.pkg];
        if (found && trusted.test(found.url || '')) {
          const cmp = rec.versionName ? compareVersions(rec.versionName, found.version) : null;
          rows.push({
            pkg: rec.pkg,
            name: found.name,
            installed: rec.versionName,
            installedCode: rec.versionCode,
            published: found.version,
            publishedDate: found.uploaded,
            region: '',
            source: 'apkmirror',
            url: found.url,
            cmp,
            status: cmp == null ? 'sem referência' : statusFrom(cmp),
            note: found.match === 'fuzzy' ? 'match aproximado' : '',
          });
          continue;
        }
        recordMiss(rec.pkg);
        rows.push({ pkg: rec.pkg, name: '', installed: rec.versionName, installedCode: rec.versionCode, status: 'sem referência', cmp: null });
      }
      writeJsonAtomic(missFile, misses);
      for (const rec of [...knownMiss, ...skipped, ...lookable.filter((r) => !slice.includes(r) && !knownMiss.includes(r))]) {
        rows.push({ pkg: rec.pkg, name: '', installed: rec.versionName, installedCode: rec.versionCode, status: 'sem referência', cmp: null });
      }
    } catch (err) {
      log(`APKMirror indisponível: ${err.message}`);
      for (const rec of gaps) {
        rows.push({ pkg: rec.pkg, name: '', installed: rec.versionName, installedCode: rec.versionCode, status: 'sem referência', cmp: null });
      }
    }
  } else {
    for (const rec of gaps) {
      rows.push({ pkg: rec.pkg, name: '', installed: rec.versionName, installedCode: rec.versionCode, status: 'sem referência', cmp: null });
    }
  }

  const order = { defasado: 0, 'à frente': 1, atualizado: 2, 'sem referência': 3 };
  rows.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.pkg.localeCompare(b.pkg));

  const visible = opts.onlyOutdated ? rows.filter((r) => r.status === 'defasado') : rows;
  const meta = {
    title: 'Apps de sistema OPPO/ColorOS',
    model: device.model,
    coloros: device.coloros,
    android: device.android,
    region: device.region,
    generatedAt: new Date().toISOString(),
    sources: {
      telegram: index ? `${Object.keys(index.byPackage || {}).length} pacotes` : null,
      apkmirror: rows.some((r) => r.source === 'apkmirror') ? 'consultas pontuais' : null,
    },
  };

  if (opts.json) {
    const text = renderJson(rows, meta);
    if (opts.json === true) process.stdout.write(text);
    else writeFileSync(opts.json, text);
  }
  if (opts.csv) {
    const text = renderCsv(rows);
    if (opts.csv === true) process.stdout.write(text);
    else writeFileSync(opts.csv, text);
  }
  if (opts.md) {
    const text = renderMarkdown(visible, meta);
    if (opts.md === true) process.stdout.write(text);
    else writeFileSync(opts.md, text);
  }

  if (!opts.json && !opts.csv && !opts.md) {
    const who = device.model || (opts['from-file'] ? 'dumpsys local' : 'aparelho');
    const lang = device.configuredRegion && device.configuredRegion !== device.region
      ? `, idioma ${device.configuredRegion}`
      : '';
    const header = [
      who,
      device.device && device.device !== who ? device.device : null,
      device.coloros && `ColorOS ${device.coloros}`,
      device.displayId || null,
      device.android && `Android ${device.android}`,
      device.region && `região ${device.region}${lang}`,
    ]
      .filter(Boolean)
      .join(' · ');
    process.stdout.write(`${header}\n\n`);
    process.stdout.write(`${renderTable(visible, { wide: opts.wide, color: opts.color })}\n`);
    const counts = visible.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] || 0) + 1;
      return acc;
    }, {});
    process.stdout.write(
      `\n${Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join('  ·  ')}\n`,
    );
    if (!opts.onlyOutdated && counts['sem referência']) {
      process.stdout.write('(sem referência = não achei versão publicada nas fontes consultadas)\n');
    }
  }

  return opts['fail-on-outdated'] && rows.some((r) => r.status === 'defasado') ? 2 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`erro: ${err.message}\n`);
    process.exit(1);
  });
