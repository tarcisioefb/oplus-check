// Thin wrapper around the adb CLI: connect, pair, dump installed packages.
import { execFile } from 'node:child_process';

const ADB = process.env.ADB || 'adb';

function run(args, { timeout = 60000, maxBuffer = 96 * 1024 * 1024, serial } = {}) {
  const full = serial ? ['-s', serial, ...args] : args;
  return new Promise((resolve) => {
    execFile(ADB, full, { timeout, maxBuffer, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err?.code ?? 0,
        stdout: stdout || '',
        stderr: stderr || (err && !stderr ? String(err.message) : ''),
      });
    });
  });
}

/** Kill and restart the adb server (fixes most stale-daemon weirdness). */
export async function restartServer() {
  await run(['kill-server'], { timeout: 15000 });
  return run(['start-server'], { timeout: 30000 });
}

/** @returns {Promise<Array<{serial:string, state:string, model:string}>>} */
export async function listDevices() {
  const { stdout } = await run(['devices', '-l']);
  return stdout
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('*'))
    .map((line) => {
      const [serial, state] = line.split(/\s+/);
      const model = (line.match(/model:(\S+)/) || [])[1] || '';
      return { serial, state, model };
    });
}

export async function connect(addr) {
  const { stdout, stderr } = await run(['connect', addr], { timeout: 20000 });
  const text = `${stdout}${stderr}`.trim();
  return { ok: /connected/i.test(text) && !/failed|cannot|unable/i.test(text), text };
}

export async function pair(addr, code) {
  const { stdout, stderr } = await run(['pair', addr, String(code)], { timeout: 60000 });
  const text = `${stdout}${stderr}`.trim();
  return { ok: /successfully paired/i.test(text), text };
}

export async function getProp(serial, prop) {
  const { stdout } = await run(['shell', 'getprop', prop], { serial, timeout: 15000 });
  return stdout.trim();
}

/**
 * Make sure one device is in "device" state.
 * Tries, in order: already-connected device, cached address, given address.
 */
export async function ensureDevice({ addr, serial, log = () => {} } = {}) {
  let devices = await listDevices();
  let ready = devices.filter((d) => d.state === 'device');

  if (!ready.length && addr) {
    log(`conectando em ${addr}…`);
    const res = await connect(addr);
    log(res.text);
    devices = await listDevices();
    ready = devices.filter((d) => d.state === 'device');
  }

  if (ready.length) {
    const chosen = serial ? ready.find((d) => d.serial === serial) : ready[0];
    if (!chosen) throw new Error(`dispositivo ${serial} não está pronto`);
    return chosen.serial;
  }

  const unauthorized = devices.find((d) => d.state === 'unauthorized');
  if (unauthorized) {
    throw new Error(
      'O aparelho está conectado mas não autorizado. Desbloqueie a tela e aceite o diálogo "Permitir depuração USB" (marque "sempre permitir").',
    );
  }
  const offline = devices.find((d) => d.state === 'offline');
  if (offline) {
    log('dispositivo offline, reiniciando servidor adb…');
    await restartServer();
    if (addr) await connect(addr);
    const again = (await listDevices()).filter((d) => d.state === 'device');
    if (again.length) return again[0].serial;
  }

  throw new Error(
    'Nenhum aparelho pronto.\n' +
      '  1) No celular: Configurações > Sistema > Opções do desenvolvedor > Depuração sem fio (ligada)\n' +
      '  2) Rode: oplus-check pair <IP:PORTA_DE_PAREAMENTO> --code <6 dígitos>\n' +
      '     (a porta de pareamento é diferente da porta de conexão)\n' +
      '  3) Depois: oplus-check --device <IP:PORTA>',
  );
}

/** Device identity + region, best effort (props vary by ColorOS version). */
export async function deviceInfo(serial) {
  const props = [
    'ro.product.model',
    'ro.product.marketname',
    'ro.vendor.oplus.market.name',
    'ro.product.device',
    'ro.build.display.id',
    'ro.build.version.release',
    'ro.build.version.oplusrom',
    'ro.build.version.oplusrom.display',
    'ro.build.version.ota',
    'ro.oplus.region',
    'ro.vendor.oplus.region',
    'ro.build.region',
    'persist.sys.oplus.region',
    'ro.oppo.regionmark',
    'persist.sys.remove.region.apk',
    'persist.sys.locale',
  ];
  const out = {};
  for (const prop of props) {
    // eslint-disable-next-line no-await-in-loop
    out[prop] = await getProp(serial, prop);
  }
  const rawRegion =
    out['ro.oplus.region'] ||
    out['ro.vendor.oplus.region'] ||
    out['ro.build.region'] ||
    out['persist.sys.oplus.region'] ||
    out['ro.oppo.regionmark'] ||
    '';
  const displayId = out['ro.build.display.id'] || '';
  const country = (out['persist.sys.remove.region.apk'] || '').trim().toUpperCase() || null;
  const romRegion = regionFromBuild(displayId, out['ro.build.version.ota'] || '', country);
  return {
    model: out['ro.product.marketname'] || out['ro.vendor.oplus.market.name'] || out['ro.product.model'],
    code: out['ro.product.model'],
    device: out['ro.product.device'],
    android: out['ro.build.version.release'],
    coloros:
      out['ro.build.version.oplusrom.display'] || out['ro.build.version.oplusrom'] || out['ro.build.version.ota'],
    // Região da ROM manda: `persist.sys.oplus.region` é só a região configurada
    // (usada pra idioma/loja) e não indica de onde o build veio.
    region: romRegion || normalizeRegion(rawRegion),
    romRegion,
    configuredRegion: normalizeRegion(rawRegion),
    country,
    locale: out['persist.sys.locale'] || null,
    displayId,
    rawRegion,
    props: out,
  };
}

/** ISO-2 de países europeus (UE + EFTA + UK): builds `EX` nesses casos são EEA. */
export const EU_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE',
  'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
  'IS', 'LI', 'NO', 'CH', 'GB',
]);

/**
 * Deduz a variante do build a partir do display id / OTA / país de venda.
 * EX01 -> global (EEA se o país for europeu), CN01 -> China, IN -> Índia.
 */
export function regionFromBuild(displayId = '', ota = '', country = null) {
  const text = `${displayId} ${ota}`.toUpperCase();
  if (/\(CN\d+\)|\bCN01\b|_CN_|CHINA/.test(text)) return 'CN';
  if (/EEA|EUEX|\(EU\d+\)/.test(text)) return 'EEA';
  if (/\(IN\d+\)|\bIN01\b|INDIA/.test(text)) return 'IN';
  if (/\(EX\d+\)|\bEX01\b|GLOBAL|GLB/.test(text)) {
    return country && EU_COUNTRIES.has(country) ? 'EEA' : 'GLO';
  }
  // Sem marcador no build: se o país de venda é europeu, assume EEA.
  if (country && EU_COUNTRIES.has(country)) return 'EEA';
  return null;
}

function normalizeRegion(value) {
  const v = String(value || '').trim().toUpperCase();
  if (!v) return null;
  if (v.startsWith('CN') || v.includes('CHINA')) return 'CN';
  if (v.startsWith('IN') || v.includes('INDIA')) return 'IN';
  if (v.startsWith('EU') || v.includes('EEA') || v.includes('EUEX')) return 'EEA';
  if (v.startsWith('GL') || v.includes('GLO')) return 'GLO';
  return v.slice(0, 6);
}

/** Pacotes que têm entrada de launcher (app "de verdade", não serviço interno). */
export async function launcherPackages(serial) {
  const { ok, stdout } = await run(
    ['shell', 'cmd', 'package', 'query-activities', '--brief', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER'],
    { serial, timeout: 30000 },
  );
  if (!ok) return null;
  const set = new Set();
  for (const line of stdout.split('\n')) {
    const entry = line.trim();
    const m = entry.match(/^([A-Za-z][\w.]*)\/[^\s]+$/);
    if (m) set.add(m[1]);
  }
  return set.size ? set : null;
}

/** Raw `dumpsys package` text. */export async function dumpPackageText(serial) {
  const { ok, stdout, stderr } = await run(['shell', 'dumpsys', 'package'], { serial, timeout: 120000 });
  if (!ok || stdout.length < 1000) {
    throw new Error(`falha ao ler dumpsys package: ${stderr || 'saída vazia'}`);
  }
  return stdout;
}

/**
 * Parse `dumpsys package` into package records.
 * The output repeats package blocks across sections, so dedupe by name,
 * keeping the richest record.
 */
export function parsePackageDump(text) {
  const records = new Map();
  const startRe = /^\s{2}Package \[([^\]]+)\]/;
  let cur = null;

  const flush = () => {
    if (!cur) return;
    const prev = records.get(cur.pkg);
    if (!prev || (!prev.versionName && cur.versionName)) records.set(cur.pkg, cur);
    else if (prev && cur.versionName && !prev.versionName) records.set(cur.pkg, cur);
    cur = null;
  };

  for (const line of text.split('\n')) {
    const start = startRe.exec(line);
    if (start) {
      flush();
      cur = { pkg: start[1], versionName: null, versionCode: null, codePath: null, uid: null };
      continue;
    }
    if (!cur) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith('versionName=')) {
      cur.versionName = trimmed.slice('versionName='.length).trim() || null;
    } else if (trimmed.startsWith('versionCode=')) {
      cur.versionCode = trimmed.slice('versionCode='.length).split(/\s+/)[0] || null;
    } else if (trimmed.startsWith('codePath=')) {
      cur.codePath = trimmed.slice('codePath='.length).trim();
    } else if (trimmed.startsWith('userId=')) {
      cur.uid = trimmed.slice('userId='.length).trim();
    }
  }
  flush();
  return [...records.values()];
}

/**
 * @param {Array} records
 * @param {RegExp|Function|null} filter
 */
export function filterRecords(records, filter) {
  if (!filter) return records;
  const test = typeof filter === 'function' ? filter : (pkg) => filter.test(pkg);
  return records.filter((r) => test(r.pkg));
}
