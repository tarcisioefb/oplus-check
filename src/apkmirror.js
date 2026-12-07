/**
 * apkmirror.js — zero-dependency APKMirror lookup for Android package names.
 *
 * Node >= 20 (ESM, global fetch). No npm dependencies.
 *
 * Public API:
 *   lookupPackage(pkg, { log, timeoutMs, reader, deep })  -> Promise<Result|null>
 *   lookupMany(pkgs, { log, concurrency, cacheFile, refresh, timeoutMs, reader, deep }) -> Promise<Record<pkg, Result|null>>
 *   closeAll() -> void
 *
 * Result shape:
 *   {
 *     pkg, name, version, uploaded,
 *     url,                                        // https://www.apkmirror.com/apk/<dev>/<app>/
 *     variants: [{ version, uploaded, channel, arch, dpi, android }],  // up to 10 newest
 *     match: "exact" | "fuzzy",
 *     source: "apkmirror"
 *   }
 *
 * Notes on how APKMirror is scraped (verified against live pages, Dec 2026):
 *   - The search endpoint `/?post_type=app_release&searchtype=apk&s=<pkg>` returns a
 *     "Results for <pkg>" table of release rows, followed by an unrelated
 *     "Popular In Last 30 Days" widget. Only the part before that widget is relevant.
 *   - When nothing matches, the page contains "No results found matching your query"
 *     and only the unrelated popular rows.
 *   - Each row carries Version/Uploaded/File size/Downloads in infoSlide spans and the
 *     human date in <span class="dateyear_utc">. Icon URLs often embed the package name
 *     (`..._com.oplus.games.png`), which gives an exact package match without a second
 *     request.
 *   - App pages may be Cloudflare-challenged from data-center IPs while the search
 *     endpoint is not. When that happens we transparently fall back to a public
 *     HTML reader (r.jina.ai) for app pages. Disable with `reader: false` or
 *     APKMIRROR_READER=off.
 *   - APKMirror also burst-limits the search endpoint (HTTP 429). The module widens
 *     its shared 400 ms spacing, retries once, then cools direct calls down for 90 s
 *     and serves pages through the reader in the meantime.
 *   - `deep: true` additionally fetches the app page even on an exact icon match,
 *     which fills arch/DPI/Android for the newest release and yields the full
 *     version history. It costs one extra (possibly proxied) request per package.
 *   - Nothing is ever invented: every version string returned is copied from the HTML.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const BASE = "https://www.apkmirror.com";
const READER_BASE = process.env.APKMIRROR_READER_URL || "https://r.jina.ai/";
const UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
const ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";

const MAX_VARIANTS = 10;
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // same 6h TTL style as the rest of the tool
const DEFAULT_TIMEOUT_MS = 20000;

/** @typedef {{version: string|null, uploaded: string|null, channel: string|null, arch: string|null, dpi: string|null, android: string|null}} Variant */
/** @typedef {{pkg: string, name: string|null, version: string, uploaded: string|null, url: string, variants: Variant[], match: "exact"|"fuzzy", source: "apkmirror"}} LookupResult */

// ---------------------------------------------------------------------------
// Politeness: a single module-wide gate so every request (from any concurrent
// lookup) is spaced out. 400 ms default, widened automatically on HTTP 429.
// ---------------------------------------------------------------------------

let gapMs = 400;
let nextSlotAt = 0;
/** Epoch ms until which direct APKMirror requests are skipped after a 429. */
let directCooldownUntil = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function throttle() {
  const now = Date.now();
  const at = Math.max(now, nextSlotAt);
  nextSlotAt = at + gapMs;
  if (at > now) await sleep(at - now);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function retryAfterMs(response) {
  const raw = response?.headers?.get?.("retry-after");
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30000);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), 30000);
  return 0;
}

/**
 * GET with polite spacing, one retry on 5xx and one on 429.
 * `cooldown: true` marks the request as a direct APKMirror call: after a 429 the
 * shared cooldown is armed, and later direct calls short-circuit to the reader.
 * Never throws: returns { status: 0, error } on network failure.
 */
async function httpGet(url, { timeoutMs = DEFAULT_TIMEOUT_MS, headers = {}, cooldown = false } = {}) {
  let throttled = 0;
  let serverErrors = 0;

  for (;;) {
    if (cooldown && Date.now() < directCooldownUntil) {
      return { status: 0, text: "", ok: false, coolingDown: true };
    }

    await throttle();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        headers: {
          "user-agent": UA,
          accept: ACCEPT,
          "accept-language": "en-US,en;q=0.9",
          "cache-control": "no-cache",
          ...headers,
        },
        redirect: "follow",
        signal: controller.signal,
      });
      const text = await response.text();

      if (response.status === 429) {
        if (cooldown) directCooldownUntil = Date.now() + 90000;
        if (throttled < 1) {
          throttled += 1;
          // APKMirror's burst limiter is tight: widen the shared spacing and wait.
          gapMs = Math.min(Math.round(gapMs * 2.5), 3000);
          await sleep(retryAfterMs(response) || 3000);
          continue;
        }
      }
      if ([500, 502, 504].includes(response.status) && serverErrors < 1) {
        serverErrors += 1;
        await sleep(1200);
        continue;
      }
      return { status: response.status, text, ok: response.ok };
    } catch (error) {
      if (serverErrors < 1) {
        serverErrors += 1;
        await sleep(1200);
        continue;
      }
      return { status: 0, text: "", ok: false, error: error?.message || String(error) };
    } finally {
      clearTimeout(timer);
    }
  }
}

// NB: do not match "challenge-platform": legitimate APKMirror pages carry that
// Cloudflare script too, which would flag every normal page as a challenge.
const CHALLENGE_RE =
  /Just a moment\.\.\.|cf-browser-verification|_cf_chl_opt|Enable JavaScript and cookies to continue/i;

function isChallengePage(text) {
  return typeof text === "string" && CHALLENGE_RE.test(text);
}

function looksLikeApkmirrorHtml(text) {
  return typeof text === "string" && /class="appRow"|href="\/apk\/|APKMirror/i.test(text);
}

function readerEnabled(explicit) {
  if (explicit === false) return false;
  if (String(process.env.APKMIRROR_READER || "").toLowerCase() === "off") return false;
  return Boolean(READER_BASE);
}

/**
 * Fetch a page, transparently falling back to the HTML reader when APKMirror
 * answers with a Cloudflare challenge / 403 / 429 / 503. Returns null when
 * nothing usable could be fetched.
 */
async function fetchHtml(url, { timeoutMs = DEFAULT_TIMEOUT_MS, log = () => {}, label = url, reader = true } = {}) {
  // After a 429 the whole origin is throttled for a while; skip the doomed
  // direct attempt and go straight to the reader (which uses another IP).
  const direct = await httpGet(url, { timeoutMs, cooldown: true });

  if (direct.status === 200 && !isChallengePage(direct.text)) {
    return { text: direct.text.slice(0, MAX_HTML_BYTES), via: "direct", status: 200 };
  }

  if (direct.coolingDown) {
    log(
      `[apkmirror] ${label}: direct requests cooling down after HTTP 429${
        reader ? ", using reader" : ""
      }`,
    );
  } else if (direct.status === 200) {
    log(`[apkmirror] ${label}: Cloudflare challenge on direct request`);
  } else if (direct.status) {
    log(`[apkmirror] ${label}: HTTP ${direct.status}${direct.status === 403 ? " (blocked)" : ""}`);
  } else {
    log(`[apkmirror] ${label}: network error (${direct.error})`);
  }

  if (!reader) return null;

  const readerUrl = READER_BASE.replace(/\/?$/, "/") + url;
  const proxied = await httpGet(readerUrl, {
    timeoutMs: Math.max(timeoutMs, 25000),
    headers: { "x-respond-with": "html", accept: "text/html" },
  });

  if (
    proxied.status === 200 &&
    !isChallengePage(proxied.text) &&
    looksLikeApkmirrorHtml(proxied.text)
  ) {
    log(`[apkmirror] ${label}: fetched via reader fallback`);
    return { text: proxied.text.slice(0, MAX_HTML_BYTES), via: "reader", status: 200 };
  }

  log(`[apkmirror] ${label}: reader fallback failed (HTTP ${proxied.status || "error"})`);
  return null;
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  ldquo: "“",
  rdquo: "”",
  middot: "·",
  times: "×",
};

function decodeEntities(value) {
  if (!value) return "";
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (match, name) => {
      const key = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : match;
    });
}

function stripTags(value) {
  return decodeEntities(String(value || "").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toAbsolute(pathOrUrl) {
  try {
    return new URL(pathOrUrl, BASE).toString();
  } catch {
    return null;
  }
}

/** `/apk/<dev>/<app>/<release>/` -> `/apk/<dev>/<app>/` */
function appPathFromAny(href) {
  try {
    const url = new URL(href, BASE);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "apk" || parts.length < 3) return null;
    return `/${parts.slice(0, 3).join("/")}/`;
  } catch {
    return null;
  }
}

/** APKMirror dates are US-style: "12/4/2026 18:00 UTC" -> epoch ms (0 when unknown). */
function parseUtcDate(raw) {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/.exec(String(raw || "").trim());
  if (!match) return 0;
  return Date.UTC(
    Number(match[3]),
    Number(match[1]) - 1,
    Number(match[2]),
    Number(match[4] || 0),
    Number(match[5] || 0),
  );
}

/**
 * Normalize the human date shown by APKMirror. Pages served from a US edge
 * append a timezone abbreviation ("December 4, 2026 EST") and some layouts add
 * "at 6:00PM UTC"; strip both so `uploaded` stays a plain date.
 */
function cleanUploaded(raw) {
  if (!raw) return null;
  const cleaned = String(raw)
    .replace(/\s+at\s+\d{1,2}:\d{2}\s*(?:AM|PM)/i, "")
    .replace(/\s+(?:UTC|GMT|EST|EDT|CST|CDT|MST|MDT|PST|PDT|BST|CET|CEST|WET|WEST)$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || null;
}

function channelOf(version, title) {  const haystack = `${version || ""} ${title || ""}`.toLowerCase();
  if (/alpha/.test(haystack)) return "alpha";
  if (/beta/.test(haystack)) return "beta";
  if (/\brc\d*\b/.test(haystack)) return "rc";
  return "stable";
}

/** Last version-looking token of a release title ("Theme 17.23.0" -> "17.23.0"). */
function versionFromTitle(title) {
  if (!title) return null;
  const matches = [
    ...String(title).matchAll(/(?:^|\s)((?:EXP_)?v?\d+(?:\.\d+)+[0-9a-z._+-]*)/gi),
  ];
  if (!matches.length) return null;
  return matches[matches.length - 1][1].replace(/^v/i, "");
}

// ---------------------------------------------------------------------------
// HTML parsing
// ---------------------------------------------------------------------------

/**
 * Parse every `<div class="appRow">` block on a page.
 * Tolerates missing cells: only `href` + title are required.
 */
function parseRows(html) {
  const rows = [];
  if (!html) return rows;

  const marker = '<div class="appRow">';
  const starts = [];
  let index = html.indexOf(marker);
  while (index !== -1) {
    starts.push(index);
    index = html.indexOf(marker, index + marker.length);
  }

  for (let i = 0; i < starts.length; i += 1) {
    const from = starts[i];
    const to = Math.min(i + 1 < starts.length ? starts[i + 1] : from + 14000, from + 14000);
    const chunk = html.slice(from, to);

    const titleMatch =
      /<h5[^>]*title="([^"]*)"[^>]*>[\s\S]{0,400}?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(chunk);
    const title = titleMatch ? decodeEntities(titleMatch[1]).trim() : null;
    const href = titleMatch ? titleMatch[2] : null;
    const label = titleMatch ? stripTags(titleMatch[3]) : null;

    if (!href) continue;

    const versionMatch = /infoSlide-name">\s*Version:?\s*<\/span>\s*<span class="infoSlide-value">([\s\S]*?)<\/span>/i.exec(chunk);
    const uploadedRawMatch = /infoSlide-name">\s*Uploaded:?\s*<\/span>\s*<span class="infoSlide-value">([\s\S]*?)<\/span>/i.exec(chunk);
    const dateMatch = /<span[^>]*data-utcdate="([^"]+)"[^>]*>([\s\S]*?)<\/span>/i.exec(chunk);
    const iconMatch = /_([a-zA-Z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\.(?:png|webp|jpg)/i.exec(chunk);
    const badgeMatch = /class="apkm-badge[^"]*"[^>]*>\s*([A-Z]+)\s*</i.exec(chunk);

    const version = versionMatch ? stripTags(versionMatch[1]) : null;
    const dateHuman = dateMatch ? stripTags(dateMatch[2]) : null;
    const uploadedRaw = uploadedRawMatch ? stripTags(uploadedRawMatch[1]) : null;

    rows.push({
      title: title || label,
      href,
      appPath: appPathFromAny(href),
      version: version || versionFromTitle(title || label),
      uploaded: cleanUploaded(dateHuman || uploadedRaw),
      uploadedRaw,
      timestamp: dateMatch ? parseUtcDate(dateMatch[1]) : 0,
      iconPkg: iconMatch ? iconMatch[1] : null,
      type: badgeMatch ? badgeMatch[1].toUpperCase() : null,
    });
  }

  return rows;
}

function isPackageInHtml(html, pkg) {
  if (!html || !pkg) return false;
  const pattern = new RegExp(`(?<![\\w.])${escapeRegex(pkg)}(?![\\w])`, "i");
  if (pattern.test(html)) return true;
  // Play Store links on app pages: .../details?id=<pkg>
  return html.includes(`id=${pkg}`);
}

function parseHeaderAlt(html) {
  if (!html) return null;
  const match = /id="primaryimage"[^>]*alt="([^"]*)"/i.exec(html) || /alt="([^"]*)"[^>]*id="primaryimage"/i.exec(html);
  if (!match) return null;
  const alt = decodeEntities(match[1]);
  const versionMatch = /\s((?:EXP_)?v?\d+(?:\.\d+)+[0-9a-z._+-]*)/i.exec(alt);
  const groups = [...alt.matchAll(/\(([^)]*)\)/g)].map((group) => group[1].trim());
  const arch = groups.find((group) => /arm|x86|mips/i.test(group) && !/dpi|android/i.test(group)) || null;
  const dpi = groups.find((group) => /dpi/i.test(group)) || null;
  const android = groups.find((group) => /android/i.test(group)) || null;
  return { version: versionMatch ? versionMatch[1].replace(/^v/i, "") : null, arch, dpi, android };
}

/** The search page appends an unrelated "Popular In Last 30 Days" widget. */
function searchResultSection(html) {
  const cut = html.indexOf("Popular In Last 30 Days");
  return cut > 0 ? html.slice(0, cut) : html;
}

// ---------------------------------------------------------------------------
// Core lookup
// ---------------------------------------------------------------------------

function groupByAppPath(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!row.appPath || !row.href.includes("/apk/")) continue;
    if (row.appPath.split("/").filter(Boolean).length !== 3) continue;
    if (!groups.has(row.appPath)) groups.set(row.appPath, []);
    groups.get(row.appPath).push(row);
  }
  return groups;
}

function buildVariants(appRows, searchRows, headerAlt) {
  /** @type {Map<string, {variant: Variant, timestamp: number}>} */
  const byVersion = new Map();

  const add = (row) => {
    if (!row.version) return;
    const key = row.version.toLowerCase();
    const variant = {
      version: row.version,
      uploaded: row.uploaded || row.uploadedRaw || null,
      channel: channelOf(row.version, row.title),
      arch: null,
      dpi: null,
      android: null,
    };
    const existing = byVersion.get(key);
    if (!existing) {
      byVersion.set(key, { variant, timestamp: row.timestamp });
      return;
    }
    if (!existing.variant.uploaded && variant.uploaded) existing.variant.uploaded = variant.uploaded;
    if (row.timestamp > existing.timestamp) existing.timestamp = row.timestamp;
  };

  for (const row of appRows || []) add(row);
  for (const row of searchRows || []) add(row);

  if (headerAlt?.version) {
    const entry = byVersion.get(headerAlt.version.toLowerCase());
    if (entry) {
      entry.variant.arch = headerAlt.arch || null;
      entry.variant.dpi = headerAlt.dpi || null;
      entry.variant.android = headerAlt.android || null;
    }
  }

  return [...byVersion.values()]
    .sort((a, b) => b.timestamp - a.timestamp)
    .map((entry) => entry.variant);
}

function resultName(rows, appHtml, pkg) {
  const h1 = appHtml ? /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(appHtml) : null;
  const heading = h1 ? stripTags(h1[1]) : null;
  if (heading) return heading;

  const title = rows[0]?.title;
  if (!title) return pkg;

  const version = rows[0]?.version;
  if (version && title.toLowerCase().endsWith(version.toLowerCase())) {
    return title.slice(0, title.length - version.length).replace(/\bEXP_$/i, "").trim() || pkg;
  }
  return title;
}

/**
 * Look up the latest published APK version of an Android package on APKMirror.
 * Never throws; returns null when the package is not found or the site blocks us.
 *
 * @param {string} pkg
 * @param {{log?: (msg: string) => void, timeoutMs?: number, reader?: boolean, deep?: boolean}} [options]
 * @returns {Promise<LookupResult|null>}
 */
export async function lookupPackage(
  pkg,
  { log = () => {}, timeoutMs = DEFAULT_TIMEOUT_MS, reader, deep = false } = {},
) {
  const clean = typeof pkg === "string" ? pkg.trim() : "";
  if (!clean) return null;

  const useReader = readerEnabled(reader);

  try {
    const searchUrl = `${BASE}/?post_type=app_release&searchtype=apk&s=${encodeURIComponent(clean)}`;
    const searchPage = await fetchHtml(searchUrl, {
      timeoutMs,
      log,
      label: `${clean} (search)`,
      reader: useReader,
    });

    if (!searchPage) {
      log(`[apkmirror] ${clean}: search unavailable, giving up`);
      return null;
    }

    if (/No results found matching your query/i.test(searchPage.text)) {
      log(`[apkmirror] ${clean}: no results`);
      return null;
    }

    const rows = parseRows(searchResultSection(searchPage.text));
    const groups = groupByAppPath(rows);
    if (!groups.size) {
      log(`[apkmirror] ${clean}: no app rows in search page`);
      return null;
    }

    let chosenPath = null;
    let match = "fuzzy";
    let appHtml = null;

    // 1) exact match from the package name embedded in icon URLs
    const byIcon = rows.filter((row) => row.iconPkg && row.iconPkg.toLowerCase() === clean.toLowerCase());
    if (byIcon.length && byIcon[0].appPath) {
      chosenPath = byIcon[0].appPath;
      match = "exact";
    }

    // 2) otherwise verify candidates by fetching their app page (one level deep)
    if (!chosenPath) {
      const candidates = [...groups.keys()].slice(0, 3);
      for (const candidate of candidates) {
        const page = await fetchHtml(BASE + candidate, {
          timeoutMs,
          log,
          label: `${clean} (app ${candidate})`,
          reader: useReader,
        });
        if (page && isPackageInHtml(page.text, clean)) {
          chosenPath = candidate;
          appHtml = page.text;
          match = "exact";
          break;
        }
      }
    }

    // 3) fall back to the first result, explicitly marked as fuzzy
    if (!chosenPath) {
      chosenPath = [...groups.keys()][0];
      match = "fuzzy";
      log(`[apkmirror] ${clean}: no exact package match, fuzzy -> ${chosenPath}`);
    }

    const chosenRows = (groups.get(chosenPath) || []).filter((row) => row.appPath === chosenPath);
    if (!chosenRows.length) return null;

    // Fetch the app page for the display name / full version list when we do not
    // have it yet. Default is skipped when the icon URL already proved the package:
    // app pages are Cloudflare-challenged from this IP and the reader fallback
    // costs ~10-20 s per page. `deep: true` forces the extra page (richer variants:
    // arch/DPI/Android for the newest release, full version history).
    if (!appHtml && (deep || match !== "exact")) {
      const page = await fetchHtml(BASE + chosenPath, {
        timeoutMs,
        log,
        label: `${clean} (app ${chosenPath})`,
        reader: useReader,
      });
      if (page) appHtml = page.text;
    }

    let appRows = [];
    if (appHtml) {
      appRows = parseRows(appHtml).filter((row) => row.appPath === chosenPath && row.version);
    }

    const variants = buildVariants(appRows, chosenRows, appHtml ? parseHeaderAlt(appHtml) : null);
    if (!variants.length) {
      log(`[apkmirror] ${clean}: no version present in HTML`);
      return null;
    }

    const latest = variants.find((variant) => variant.channel === "stable") || variants[0];
    const name = resultName(chosenRows, appHtml, clean);

    log(`[apkmirror] ${clean}: ${name} ${latest.version} (${match})`);

    return {
      pkg: clean,
      name,
      version: latest.version,
      uploaded: latest.uploaded || null,
      url: BASE + chosenPath,
      variants: variants.slice(0, MAX_VARIANTS),
      match,
      source: "apkmirror",
    };
  } catch (error) {
    log(`[apkmirror] ${clean}: unexpected error (${error?.message || error})`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Cache + batch
// ---------------------------------------------------------------------------

async function readCache(file) {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeCache(file, data) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tmp, file);
}

function isFresh(entry, now) {
  if (!entry || !entry.result) return false;
  const fetchedAt = Date.parse(entry.fetchedAt);
  if (!Number.isFinite(fetchedAt)) return false;
  return now - fetchedAt < CACHE_TTL_MS;
}

/**
 * Resolve many packages with a small worker pool.
 *
 * @param {string[]} pkgs
 * @param {{log?: Function, concurrency?: number, cacheFile?: string, refresh?: boolean, timeoutMs?: number, reader?: boolean, deep?: boolean}} [options]
 * @returns {Promise<Record<string, LookupResult|null>>}
 */
export async function lookupMany(
  pkgs,
  { log = () => {}, concurrency = 3, cacheFile, refresh = false, timeoutMs = DEFAULT_TIMEOUT_MS, reader, deep = false } = {},
) {
  const list = [...new Set((Array.isArray(pkgs) ? pkgs : []).map((pkg) => String(pkg || "").trim()).filter(Boolean))];
  if (!list.length) return {};

  const now = Date.now();
  const cache = cacheFile ? await readCache(cacheFile) : {};
  const resolved = new Map();
  const pending = [];

  for (const pkg of list) {
    if (!refresh && isFresh(cache[pkg], now)) {
      resolved.set(pkg, cache[pkg].result);
      log(`[apkmirror] ${pkg}: cache hit`);
      continue;
    }
    pending.push(pkg);
  }

  const queue = pending.slice();
  const workerCount = Math.max(1, Math.min(Math.floor(concurrency) || 1, queue.length || 1));

  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const pkg = queue.shift();
      if (!pkg) return;
      let result = null;
      try {
        result = await lookupPackage(pkg, { log, timeoutMs, reader, deep });
      } catch (error) {
        log(`[apkmirror] ${pkg}: lookup failed (${error?.message || error})`);
        result = null;
      }
      resolved.set(pkg, result);
      if (result && cacheFile) {
        cache[pkg] = { fetchedAt: new Date().toISOString(), result };
      }
    }
  });

  await Promise.all(workers);

  if (cacheFile && pending.length) {
    // Drop expired entries so the cache file does not grow forever.
    for (const [key, entry] of Object.entries(cache)) {
      const fetchedAt = Date.parse(entry?.fetchedAt);
      if (!Number.isFinite(fetchedAt) || now - fetchedAt > CACHE_TTL_MS * 4) delete cache[key];
    }
    try {
      await writeCache(cacheFile, cache);
    } catch (error) {
      log(`[apkmirror] cache write failed (${error?.message || error})`);
    }
  }

  const out = {};
  for (const pkg of list) out[pkg] = resolved.has(pkg) ? resolved.get(pkg) : null;
  return out;
}

/** No-op: global fetch keeps no sockets that need closing. Kept for interface symmetry. */
export function closeAll() {
  /* nothing to close */
}

export default { lookupPackage, lookupMany, closeAll };
