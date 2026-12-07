// Version helpers for comparing installed vs published system app versions.
// System app versions on ColorOS are mostly dotted numerics ("17.8.15"),
// occasionally with a build suffix ("16.3.12_beta", "26.10.21.892").

/** Extract numeric segments, e.g. "17.8.15_beta" -> [17, 8, 15]. */
export function parseVersion(value) {
  if (!value) return [];
  const str = String(value).trim();
  const match = str.match(/\d+(?:[._-]\d+)*/);
  if (!match) return [];
  const segments = match[0].split(/[._-]/).map((n) => Number(n) || 0);
  // Build stamps (20260101) come after the real version — cut them off.
  const cut = segments.findIndex((n) => String(n).length > 6);
  return cut === -1 ? segments : segments.slice(0, cut);
}

/** How many numeric segments a version has (used to prefer the spec-like one). */
export function versionDepth(value) {
  return parseVersion(value).length;
}

/**
 * Numeric, segment-wise comparison. Missing segments count as 0,
 * so 17.8 == 17.8.0.
 * @returns {-1|0|1}
 */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left.length && !right.length) return 0;
  if (!left.length) return -1;
  if (!right.length) return 1;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    if (l > r) return 1;
    if (l < r) return -1;
  }
  return 0;
}

/** Status label for compare(installed, published). */
export function statusFrom(cmp) {
  if (cmp < 0) return 'defasado';
  if (cmp === 0) return 'atualizado';
  return 'à frente';
}

/**
 * Pick the best published candidate for a device.
 * Prefers a region match, then the highest version among the rest.
 * @param {Array<{version:string, region?:string|null, date?:string}>} entries
 * @param {string|null} deviceRegion
 */
export function pickBest(entries, deviceRegion) {
  if (!entries || !entries.length) return null;
  const norm = (r) => (r ? String(r).toUpperCase() : null);
  const target = norm(deviceRegion);
  let pool;
  if (!target) {
    // Região do aparelho desconhecida: considera tudo (senão sobra só o que
    // não tem marcador, que costuma ser histórico antigo).
    pool = entries;
  } else {
    const sameRegion = entries.filter((e) => norm(e.region) === target);
    pool = sameRegion.length ? sameRegion : entries.filter((e) => !e.region);
    if (!pool.length) pool = entries;
  }
  return pool.reduce((best, cur) => {
    if (!best) return cur;
    return compareVersions(cur.version, best.version) > 0 ? cur : best;
  }, null);
}
