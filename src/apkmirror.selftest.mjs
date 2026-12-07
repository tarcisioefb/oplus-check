#!/usr/bin/env node
/**
 * Selftest for src/apkmirror.js — run it with:
 *
 *   node src/apkmirror.selftest.mjs
 *   node src/apkmirror.selftest.mjs com.oplus.games com.heytap.themestore
 *   node src/apkmirror.selftest.mjs --no-cache        # ignore the 6h cache
 *   node src/apkmirror.selftest.mjs --deep            # also fetch app pages (arch/DPI)
 *
 * It performs three checks:
 *   1. lookupMany returns results for (most of) the sample packages.
 *   2. Every result is structurally valid (name, version, https URL on /apk/).
 *   3. The reported version string actually occurs on the result URL page
 *      (direct fetch, with the same HTML-reader fallback the module uses).
 *
 * Exit code 0 = all checks passed, 1 = failures, 2 = fewer than the expected
 * number of packages resolved (live site can be flaky / rate limited).
 */

import { readFile } from "node:fs/promises";
import { lookupMany, closeAll } from "./apkmirror.js";

const DEFAULT_PKGS = [
  "com.oplus.games",
  "com.oplus.aiassistant",
  "com.android.incallui",
  "com.oplus.filemanager",
  "com.heytap.themestore",
];

const UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
const READER = process.env.APKMIRROR_READER_URL || "https://r.jina.ai/";
const CHALLENGE_RE = /Just a moment\.\.\.|cf-browser-verification|_cf_chl_opt|Enable JavaScript and cookies/i;

const argv = process.argv.slice(2);
const noCache = argv.includes("--no-cache");
const deep = argv.includes("--deep");
const pkgs = argv.filter((arg) => !arg.startsWith("--"));
const targets = pkgs.length ? pkgs : DEFAULT_PKGS;
const cacheFile = noCache ? undefined : "/tmp/oplus-app-check-apkmirror-cache.json";

function line(char = "-", width = 96) {
  return char.repeat(width);
}

async function fetchPage(url) {
  const get = async (u, headers = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const response = await fetch(u, {
        headers: { "user-agent": UA, accept: "text/html", ...headers },
        signal: controller.signal,
      });
      return { status: response.status, text: await response.text() };
    } catch (error) {
      return { status: 0, text: "", error: error?.message || String(error) };
    } finally {
      clearTimeout(timer);
    }
  };

  const direct = await get(url);
  if (direct.status === 200 && !CHALLENGE_RE.test(direct.text)) return { ...direct, via: "direct" };
  const proxied = await get(READER.replace(/\/?$/, "/") + url, { "x-respond-with": "html" });
  if (proxied.status === 200 && !CHALLENGE_RE.test(proxied.text) && /class="appRow"|href="\/apk\//.test(proxied.text)) {
    return { ...proxied, via: "reader" };
  }
  return { status: proxied.status, text: "", via: "reader" };
}

const log = (message) => console.log(message);

console.log(line("="));
console.log(`apkmirror selftest — ${targets.length} package(s), cache ${cacheFile || "disabled"}`);
console.log(line("="));

const startedAt = Date.now();
const results = await lookupMany(targets, { log, concurrency: 3, cacheFile, refresh: noCache, deep });
const elapsed = Date.now() - startedAt;

console.log("");
console.log(line("="));
console.log("results");
console.log(line("="));

let ok = 0;
const failures = [];
const warnings = [];

for (const pkg of targets) {
  const result = results[pkg];
  if (!result) {
    console.log(`${pkg.padEnd(28)} -> (not found)`);
    warnings.push(`${pkg}: not found (usually means APKMirror does not index that package name)`);
    continue;
  }
  ok += 1;
  console.log(
    `${pkg.padEnd(28)} -> ${String(result.name).padEnd(26)} ${String(result.version).padEnd(12)} ${result.url}`,
  );
}

console.log("");
console.log(line("="));
console.log("structural checks");
console.log(line("="));

for (const pkg of targets) {
  const result = results[pkg];
  if (!result) continue;
  const problems = [];
  if (!result.name || typeof result.name !== "string") problems.push("missing name");
  if (!result.version || typeof result.version !== "string") problems.push("missing version");
  if (!/^https:\/\/www\.apkmirror\.com\/apk\/[^/]+\/[^/]+\/$/.test(result.url || "")) problems.push("bad url");
  if (!Array.isArray(result.variants) || result.variants.length === 0) problems.push("no variants");
  if (result.source !== "apkmirror") problems.push("bad source");
  if (problems.length) {
    failures.push(`${pkg}: ${problems.join(", ")}`);
    console.log(`${pkg.padEnd(28)} FAIL  ${problems.join(", ")}`);
  } else {
    console.log(
      `${pkg.padEnd(28)} OK    ${result.variants.length} variant(s), match=${result.match}, uploaded=${result.uploaded}`,
    );
  }
}

console.log("");
console.log(line("="));
console.log("page verification (reported version must exist on the URL page)");
console.log(line("="));

for (const pkg of targets) {
  const result = results[pkg];
  if (!result?.version) continue;
  const page = await fetchPage(result.url);
  if (!page.text) {
    console.log(`${pkg.padEnd(28)} SKIP  page unavailable (HTTP ${page.status || "error"})`);
    continue;
  }
  const present = page.text.includes(result.version);
  console.log(`${pkg.padEnd(28)} ${present ? "OK  " : "FAIL"}  ${result.version} ${present ? "found" : "NOT found"} on page (${page.via})`);
  if (!present) failures.push(`${pkg}: version ${result.version} not present on ${result.url}`);
  await new Promise((resolve) => setTimeout(resolve, 400));
}

console.log("");
console.log(line("="));
console.log(`resolved ${ok}/${targets.length} package(s) in ${(elapsed / 1000).toFixed(1)}s`);

if (failures.length) {
  console.log("failures:");
  for (const failure of failures) console.log(`  - ${failure}`);
}
if (warnings.length) {
  console.log("warnings:");
  for (const warning of warnings) console.log(`  - ${warning}`);
}
console.log(line("="));

if (cacheFile) {
  try {
    const raw = JSON.parse(await readFile(cacheFile, "utf8"));
    console.log(`cache entries: ${Object.keys(raw).length} (${cacheFile})`);
  } catch {
    console.log("cache file not written");
  }
}

closeAll();

if (failures.length) process.exit(1);
if (ok < Math.min(3, targets.length)) process.exit(2);
process.exit(0);
