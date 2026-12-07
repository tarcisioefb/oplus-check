/**
 * telegram.js — zero-dependency indexer for public Telegram channel previews.
 *
 * Source: https://t.me/s/oneoxygenos  ("ColorOS System Apps")
 *
 * The preview HTML is parsed defensively: first via the expected widget markup,
 * then via regex fallbacks over the raw block, so a Telegram layout change does
 * not silently produce an empty index.
 *
 * Usage:
 *   import { buildIndex, latestFor } from "./telegram.js";
 *   const index = await buildIndex({ pages: 20, cacheFile: "/tmp/tg.json" });
 *   console.log(latestFor(index, "com.oplus.games"));
 *
 * Node >= 20 (global fetch). No dependencies.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const SOURCE = "https://t.me/s/oneoxygenos";

/* ---------------------------------------------------------------- constants */

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const PAGE_DELAY_MS = 600; // polite delay between page requests
const REQUEST_TIMEOUT_MS = 20_000;
const RETRIES = 2; // retries *after* the first attempt
const DEFAULT_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6 hours

/** File extensions that count as an app release (apks = split-APK bundle). */
const APK_EXT_RE = /\.(apks|apkm|xapk|apk)$/i;

/** Release markers that may trail the version inside a file name. */
const VERSION_RE =
  /(\d+(?:\.\d+)+(?:[-_]?(?:beta|alpha|rc|preview|test)\d*)?)/gi;

/** Region markers used by the channel: `[CN]`, `[IN]`, `[GLO]` ... */
const REGION_ALIASES = new Map([
  ["cn", "CN"],
  ["glo", "GLO"],
  ["glb", "GLO"],
  ["global", "GLO"],
  ["in", "IN"],
  ["india", "IN"],
  ["eea", "EEA"],
  ["eu", "EEA"],
]);

/* ------------------------------------------------------------------ helpers */

function toTime(value) {
  const t = Date.parse(value ?? "");
  return Number.isFinite(t) ? t : 0;
}

function formatAge(ms) {
  const m = Math.round(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m old`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h old`;
  return `${Math.round(h / 24)}d old`;
}

function normalizeSpace(s) {
  return s.replace(/[ \t\u00a0]+/g, " ").trim();
}

/** Decode the handful of HTML entities Telegram emits (incl. numeric ones). */
function decodeEntities(s) {
  return s.replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]+);/gi, (full, ent) => {
    const e = String(ent).toLowerCase();
    if (e.startsWith("#")) {
      const code =
        e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return full;
      try {
        return String.fromCodePoint(code);
      } catch {
        return full;
      }
    }
    const named = {
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      apos: "'",
      nbsp: " ",
      ndash: "–",
      mdash: "—",
      hellip: "…",
      middot: "·",
      bull: "•",
      times: "×",
    };
    return named[e] ?? full;
  });
}

/** Inner HTML -> plain text (keeps newlines, drops markup, decodes entities). */
function htmlToText(html) {
  if (!html) return "";
  let s = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/(p|div|blockquote|li|h[1-6]|tr)>/gi, "\n");
  s = s.replace(/<[^>]*>/g, "");
  s = decodeEntities(s);
  return s
    .split("\n")
    .map((line) => normalizeSpace(line))
    .filter((line) => line.length > 0)
    .join("\n");
}

/**
 * Return the inner HTML of the first element carrying `className`, tracking
 * nested <div> depth so a nested wrapper cannot truncate the text.
 */
function elementInner(html, className) {
  if (!html) return null;
  const open = new RegExp(
    `<div\\b[^>]*\\bclass=["'][^"']*\\b${className}\\b[^"']*["'][^>]*>`,
    "i",
  );
  const m = open.exec(html);
  if (!m) return null;
  const start = m.index + m[0].length;
  let depth = 1;
  const tagRe = /<div\b[^>]*>|<\/div\s*>/gi;
  tagRe.lastIndex = start;
  let t;
  while ((t = tagRe.exec(html))) {
    if (t[0][1] === "/") {
      depth--;
      if (depth === 0) return html.slice(start, t.index);
    } else {
      depth++;
    }
  }
  return html.slice(start);
}

/**
 * Split a preview page into message blocks.
 * Returns [{ post: "oneoxygenos/5310", html: "<inner block html>" }].
 *
 * Primary split uses the `data-post` attribute on the message wrapper; if that
 * markup ever changes, fall back to splitting on the wrapper class name.
 */
function splitMessageBlocks(html) {
  const tagRe = /<div\b[^>]*\bdata-post="([^"]+)"[^>]*>/g;
  const starts = [];
  let m;
  while ((m = tagRe.exec(html))) {
    // Only the message wrapper carries both data-post and the widget class.
    if (!/\btgme_widget_message\b/.test(m[0])) continue;
    starts.push({ post: m[1], start: m.index, contentStart: tagRe.lastIndex });
  }

  if (!starts.length) {
    // Fallback: split on the widget wrapper class and look for data-post inside.
    const chunks = html.split(/<div\b[^>]*\bclass=["'][^"']*\btgme_widget_message_wrap\b/i);
    for (let i = 1; i < chunks.length; i++) {
      const chunk = chunks[i];
      const post = /\bdata-post="([^"]+)"/.exec(chunk)?.[1] ?? null;
      if (!post) continue;
      starts.push({ post, start: 0, contentStart: 0 });
      starts[starts.length - 1].chunk = chunk;
    }
    return starts.map((s) => ({ post: s.post, html: s.chunk }));
  }

  const blocks = [];
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i];
    const end = i + 1 < starts.length ? starts[i + 1].start : html.length;
    blocks.push({ post: s.post, html: html.slice(s.contentStart, end) });
  }
  return blocks;
}

function postId(post) {
  if (typeof post !== "string") return NaN;
  const m = /(\d+)\s*$/.exec(post);
  return m ? Number(m[1]) : NaN;
}

/* --------------------------------------------------------- field extraction */

function extractFileName(blockHtml) {
  // 1) canonical document title element
  const titleInner = elementInner(blockHtml, "tgme_widget_message_document_title");
  if (titleInner != null) {
    const name = htmlToText(titleInner);
    if (name && APK_EXT_RE.test(name)) return name;
  }
  // 2) the document container itself: its first text line is the title
  const docInner = elementInner(blockHtml, "tgme_widget_message_document");
  if (docInner != null) {
    for (const line of htmlToText(docInner).split("\n")) {
      if (APK_EXT_RE.test(line)) return line;
    }
  }
  // 3) any text node that looks like an APK file name
  const textName = /([^\s<>"'/\\]+\.(?:apks|apkm|xapk|apk))\b/i.exec(blockHtml);
  if (textName) return decodeEntities(textName[1]).trim();
  // 4) a download href whose path ends with the file name
  const hrefName = /href="([^"]+?\.(?:apks|apkm|xapk|apk)(?:\?[^"]*)?)"/i.exec(
    blockHtml,
  );
  if (hrefName) {
    const path = decodeEntities(hrefName[1]).split(/[?#]/)[0];
    const base = path.split("/").pop();
    if (base) return base;
  }
  return null;
}

function extractText(blockHtml) {
  const inner =
    elementInner(blockHtml, "js-message_text") ??
    elementInner(blockHtml, "tgme_widget_message_text");
  return htmlToText(inner ?? "");
}

/**
 * `Game Assistant_11.1.3.apk`     -> { appName: "Game Assistant", version: "11.1.3" }
 * `Theme Store_17.24.0beta2.apks` -> { appName: "Theme Store", version: "17.24.0beta2" }
 * `soundpanel-1.2.4-release.apk`  -> { appName: "soundpanel", version: "1.2.4" }
 */
function parseFileName(fileName) {
  const stem = fileName.replace(APK_EXT_RE, "");
  VERSION_RE.lastIndex = 0;
  let best = null;
  let m;
  while ((m = VERSION_RE.exec(stem))) {
    best = { token: m[1], index: m.index };
  }
  if (!best) {
    // single-number versions such as `Private Space_17.apk`
    const simple = /^(.*?)[\s_.\-]+v?(\d+)$/i.exec(stem);
    if (simple && simple[1]) {
      return {
        appName: normalizeSpace(simple[1]),
        version: simple[2],
      };
    }
    return { appName: normalizeSpace(stem), version: null };
  }

  let name = stem.slice(0, best.index);
  name = name.replace(/[\s_.\-]+$/g, "");
  // drop region/build qualifiers glued to the name part (e.g. `Foo_GLO_1.0`)
  let prev;
  do {
    prev = name;
    name = name.replace(
      /[\s_.\-]+(beta|alpha|rc|preview|test|release|cn|glo|glb|global|india|eea|eu|in)$/i,
      "",
    );
  } while (name !== prev);
  name = name.replace(/[\s_.\-]+$/g, "");
  // a bare "v" right before the number belongs to the version, not the name
  name = name.replace(/[\s_.\-]*v$/i, "");
  name = name.replace(/[\s_.\-]+$/g, "");

  const appName = normalizeSpace(name) || normalizeSpace(stem);
  return { appName, version: best.token };
}

function extractPackages(text) {
  const out = [];
  const seen = new Set();
  for (const rawLine of text.split("\n")) {
    let line = rawLine.trim();
    if (!line) continue;
    line = line.replace(/^[·•*–—-]+\s*/, "").trim();
    line = line.replace(/^package\s*:\s*/i, "").trim();
    // a region marker can share the line: "com.oplus.games [CN]"
    line = line.replace(/\s*[\[(](?:cn|glo|glb|global|in|india|eea|eu)[\])]\s*$/i, "").trim();
    line = line.replace(/[\s·•,;]+$/g, "").trim();
    if (!line) continue;

    const m = /^([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)$/.exec(line);
    if (!m) continue;
    const pkg = m[1];
    if ((pkg.match(/\./g) ?? []).length < 2) continue;
    if (APK_EXT_RE.test(pkg)) continue;
    if (/^www\./i.test(pkg)) continue;

    const key = pkg.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function detectRegion(text, fileName) {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  // a line that is nothing but a marker: "[CN]" / "· [GLO]"
  for (const line of lines) {
    const m = /^[^\p{L}\p{N}]*[\[(]\s*([A-Za-z]{2,7})\s*[\])][^\p{L}\p{N}]*$/u.exec(
      line,
    );
    if (!m) continue;
    const region = REGION_ALIASES.get(m[1].toLowerCase());
    if (region) return region;
  }

  // trailing marker on a short final line: "Region: [CN]"
  const last = lines[lines.length - 1];
  if (last && last.length <= 40) {
    const m = /(?:^|\s)[\[(]\s*([A-Za-z]{2,7})\s*[\])]$/u.exec(last);
    if (m) {
      const region = REGION_ALIASES.get(m[1].toLowerCase());
      if (region) return region;
    }
  }

  // last resort: region/build suffix in the file name (`App Market_26.12.3_CN.apk`)
  if (fileName) {
    const stem = fileName.replace(APK_EXT_RE, "");
    const m = /[\s_.\-](cn|glo|glb|global|india|eea|eu|in)$/i.exec(stem);
    if (m) {
      const region = REGION_ALIASES.get(m[1].toLowerCase());
      if (region) return region;
    }
  }
  return null;
}

/* -------------------------------------------------------------- page parser */

function parsePostBlock(block) {
  const id = postId(block.post);
  if (!Number.isFinite(id)) return null;
  const html = block.html;

  const fileName = extractFileName(html);
  // APK posts only: photos, videos, text posts and image documents (.webp) go.
  if (!fileName || !APK_EXT_RE.test(fileName)) return null;

  const rawDate =
    /<time[^>]*\bdatetime="([^"]+)"/i.exec(html)?.[1] ??
    /\bdatetime="([^"]+)"/i.exec(html)?.[1] ??
    null;
  let date = null;
  if (rawDate) {
    const t = Date.parse(rawDate);
    date = Number.isFinite(t) ? new Date(t).toISOString() : rawDate;
  }

  const text = extractText(html);
  const { appName, version } = parseFileName(fileName);

  return {
    id,
    date,
    text,
    fileName,
    appName,
    version,
    packages: extractPackages(text),
    region: detectRegion(text, fileName),
    url: `https://t.me/${block.post}`,
  };
}

/* ------------------------------------------------------------- http fetching */

async function fetchPage(url, { log, page } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": USER_AGENT,
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      const html = await res.text();
      // A ~200 response that is suspiciously tiny is an error/empty-state page.
      if (html.length < 1000) throw new Error(`suspicious page (${html.length} bytes)`);
      return html;
    } catch (err) {
      lastErr = err;
      if (attempt < RETRIES) {
        log?.(
          `[telegram] page ${page ?? "?"} attempt ${attempt + 1} failed (${err.message}); retrying`,
        );
        await sleep(800 * (attempt + 1));
      }
    }
  }
  throw new Error(
    `fetch ${url} failed after ${RETRIES + 1} attempts: ${lastErr?.message ?? "unknown error"}`,
  );
}

/* ------------------------------------------------------------------- cache */

async function readCache(file, log) {
  try {
    const raw = await readFile(file, "utf8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") return null;
    if (!Array.isArray(data.posts) || !data.byPackage) return null;
    if (!Number.isFinite(Date.parse(data.fetchedAt ?? ""))) return null;
    return data;
  } catch (err) {
    if (err?.code !== "ENOENT") {
      log?.(`[telegram] ignoring unreadable cache: ${err.message}`);
    }
    return null;
  }
}

async function writeCache(file, data) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tmp, file); // atomic on the same filesystem
}

/* --------------------------------------------------------------------- api */

/**
 * Crawl the channel preview and build a release index.
 *
 * @param {object}   [opts]
 * @param {number}   [opts.pages=20]     max pages to crawl (20 posts each)
 * @param {string}   [opts.cacheFile]    JSON cache path; reused when fresh
 * @param {number}   [opts.maxAgeMs]     cache freshness window (default 6h)
 * @param {boolean}  [opts.refresh]      force a crawl (also `--refresh` in argv)
 * @param {(msg:string)=>void} [opts.log]
 * @returns {Promise<{fetchedAt:string, source:string, posts:Array, byPackage:Record<string,Array>}>}
 */
export async function buildIndex({
  pages = 20,
  cacheFile,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  refresh = process.argv.includes("--refresh"),
  log = () => {},
} = {}) {
  const wantedPages = Math.max(1, Math.floor(Number(pages) || 1));
  const cachePath = cacheFile ? resolve(cacheFile) : null;
  const cached = cachePath ? await readCache(cachePath, log) : null;

  if (cached && !refresh) {
    const age = Date.now() - Date.parse(cached.fetchedAt);
    const deepEnough = cached.exhausted === true || (cached.pages ?? 0) >= wantedPages;
    if (age >= 0 && age < maxAgeMs && deepEnough) {
      log(
        `[telegram] cache fresh (${formatAge(age)}): ${cachePath} — skipping crawl`,
      );
      return cached;
    }
    if (age >= 0 && age < maxAgeMs && !deepEnough) {
      log(
        `[telegram] cache raso (${cached.pages ?? 0} páginas < ${wantedPages}): re-crawling`,
      );
    } else {
      log(`[telegram] cache stale (${formatAge(Math.max(age, 0))}): re-crawling`);
    }
  }

  const seenPosts = new Map(); // id -> post (apk posts only)
  const seenMessageIds = new Set(); // every message id seen, apk or not
  let before = null;
  let oldestSeen = null;
  let pagesFetched = 0;
  let pageError = null;
  let exhausted = false;

  for (let page = 1; page <= wantedPages; page++) {
    const url = before == null ? SOURCE : `${SOURCE}?before=${before}`;
    let html;
    try {
      html = await fetchPage(url, { log, page });
    } catch (err) {
      pageError = err;
      log(`[telegram] page ${page} failed permanently: ${err.message}`);
      break;
    }
    pagesFetched++;

    const blocks = splitMessageBlocks(html);
    let apkCount = 0;
    let newMessages = 0;
    for (const block of blocks) {
      const id = postId(block.post);
      if (Number.isFinite(id) && !seenMessageIds.has(id)) {
        seenMessageIds.add(id);
        newMessages++;
      }
      const post = parsePostBlock(block);
      if (!post) continue;
      apkCount++;
      if (!seenPosts.has(post.id)) seenPosts.set(post.id, post);
    }

    const ids = blocks.map((b) => postId(b.post)).filter(Number.isFinite);
    const minId = ids.length ? Math.min(...ids) : null;
    log(
      `[telegram] page ${page}/${wantedPages}: ${blocks.length} messages, ` +
        `${apkCount} apk, ${newMessages} new (oldest id ${minId ?? "-"})`,
    );

    if (!blocks.length) {
      log("[telegram] page had no messages — end of channel");
      exhausted = true;
      break;
    }
    if (!newMessages) {
      log("[telegram] no new messages — stopping");
      exhausted = true;
      break;
    }
    if (minId == null) {
      log("[telegram] no older message id — stopping");
      exhausted = true;
      break;
    }
    if (oldestSeen != null && minId >= oldestSeen) {
      log("[telegram] pagination did not move backwards — stopping");
      exhausted = true;
      break;
    }
    oldestSeen = minId;
    before = minId;

    if (page < wantedPages) await sleep(PAGE_DELAY_MS);
  }

  if (seenPosts.size === 0) {
    if (cached) {
      log("[telegram] crawl produced no posts — returning stale cache");
      return cached;
    }
    if (pageError) throw pageError;
  }

  // Newest first: message ids are monotonic per channel.
  const posts = [...seenPosts.values()].sort(
    (a, b) => b.id - a.id || toTime(b.date) - toTime(a.date),
  );

  /** @type {Record<string, Array<{version:string|null,date:string|null,region:string|null,appName:string,fileName:string,url:string}>>} */
  const byPackage = {};
  for (const post of posts) {
    for (const pkg of post.packages) {
      const entry = {
        version: post.version,
        date: post.date,
        region: post.region,
        appName: post.appName,
        fileName: post.fileName,
        url: post.url,
      };
      (byPackage[pkg] ??= []).push(entry);
    }
  }

  // Drop reposts of the exact same build (same package, version, file, date).
  for (const [pkg, list] of Object.entries(byPackage)) {
    const keys = new Set();
    byPackage[pkg] = list.filter((entry) => {
      const key = `${entry.version}|${entry.fileName}|${entry.date}`;
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    });
  }

  const result = {
    fetchedAt: new Date().toISOString(),
    source: SOURCE,
    pages: pagesFetched,
    exhausted,
    posts,
    byPackage,
  };

  if (cachePath) {
    try {
      await writeCache(cachePath, result);
      log(`[telegram] cache written: ${cachePath}`);
    } catch (err) {
      log(`[telegram] cache write failed: ${err.message}`);
    }
  }

  log(
    `[telegram] indexed ${posts.length} apk posts, ` +
      `${Object.keys(byPackage).length} packages from ${pagesFetched} page(s)`,
  );
  return result;
}

/**
 * Newest indexed release for a package id, or null.
 * @param {ReturnType<typeof buildIndex> extends Promise<infer T> ? T : any} index
 * @param {string} pkg e.g. "com.oplus.games"
 */
export function latestFor(index, pkg) {
  if (!index || !pkg || typeof pkg !== "string") return null;
  const map = index.byPackage;
  if (!map || typeof map !== "object") return null;

  const key = pkg.trim().toLowerCase();
  const list = map[key] ?? map[pkg] ?? null;
  if (!Array.isArray(list) || list.length === 0) return null;

  let best = list[0];
  let bestTime = toTime(best?.date);
  for (let i = 1; i < list.length; i++) {
    const t = toTime(list[i]?.date);
    if (t > bestTime) {
      best = list[i];
      bestTime = t;
    }
  }
  return best;
}
