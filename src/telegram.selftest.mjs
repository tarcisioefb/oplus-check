/**
 * Self-test / smoke harness for telegram.js — hits the live channel.
 *
 *   node /hdd-projects/oplus-app-check/src/telegram.selftest.mjs
 *   node /hdd-projects/oplus-app-check/src/telegram.selftest.mjs --refresh
 *
 * Exits 0 on success, 1 when the index is empty or structurally broken.
 */

import { buildIndex, latestFor } from "./telegram.js";

const CACHE = "/tmp/tg-test.json";
const PAGES = 5;

const shortDate = (iso) => (iso ? iso.slice(0, 10) : "-");

function bar(title) {
  console.log(`\n== ${title} ${"=".repeat(Math.max(2, 60 - title.length))}`);
}

const started = Date.now();
const index = await buildIndex({
  pages: PAGES,
  cacheFile: CACHE,
  log: (msg) => console.log(msg),
});

const failures = [];
const posts = index.posts ?? [];
const byPackage = index.byPackage ?? {};
const packageIds = Object.keys(byPackage);

bar("summary");
console.log(`source      : ${index.source}`);
console.log(`fetchedAt   : ${index.fetchedAt}`);
console.log(`elapsed     : ${Date.now() - started} ms`);
console.log(`apk posts   : ${posts.length}`);
console.log(`packages    : ${packageIds.length}`);
console.log(`byPackage   : ${packageIds.reduce((n, p) => n + byPackage[p].length, 0)} releases`);

if (posts.length) {
  const dates = posts.map((p) => p.date).filter(Boolean).sort();
  console.log(`date range  : ${shortDate(dates[0])} .. ${shortDate(dates[dates.length - 1])}`);
  const regions = posts.reduce((acc, p) => {
    const k = p.region ?? "null";
    acc[k] = (acc[k] ?? 0) + 1;
    return acc;
  }, {});
  console.log(`regions     : ${JSON.stringify(regions)}`);
}

bar("newest 5 apk posts");
for (const post of posts.slice(0, 5)) {
  console.log(
    `${shortDate(post.date)}  #${post.id}  ${post.appName} ${post.version ?? "?"}  ` +
      `[${post.region ?? "-"}]  ${post.packages.join(", ") || "(no package line)"}`,
  );
}

bar("latestFor() samples");
const probe = [
  "com.oplus.games",
  "com.android.incallui",
  "com.coloros.weather.service",
  "com.oplus.pantanal.ums",
  "com.nonexistent.package",
];
for (const pkg of probe) {
  const hit = latestFor(index, pkg);
  console.log(
    `${pkg.padEnd(34)} ${hit ? `${hit.version}  ${shortDate(hit.date)}  [${hit.region ?? "-"}]  ${hit.fileName}` : "null"}`,
  );
}

bar("busiest packages");
const top = Object.entries(byPackage)
  .map(([pkg, list]) => [pkg, list.length])
  .sort((a, b) => b[1] - a[1])
  .slice(0, 10);
for (const [pkg, count] of top) {
  const first = byPackage[pkg][0];
  console.log(`${pkg.padEnd(38)} ${String(count).padStart(3)} releases, latest ${first.version} ${shortDate(first.date)}`);
}

bar("sanity checks");
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(label);
};

check(posts.length > 0, "posts parsed", `${posts.length}`);
check(packageIds.length > 0, "packages parsed", `${packageIds.length}`);
check(
  posts.every((p) => /\.(apk|apks|apkm|xapk)$/i.test(p.fileName)),
  "every post has an apk/apks file name",
);
check(
  posts.every((p) => p.version === null || /^\d+(\.\d+)+/.test(p.version)),
  "versions look like version strings",
);
check(
  posts.every((p, i) => i === 0 || posts[i - 1].id > p.id),
  "posts sorted newest-first by id",
);
check(
  !posts.some((p) => p.text.includes("<") && p.text.includes(">")),
  "text has markup stripped",
);
check(
  Object.values(byPackage).every((list) =>
    list.every((e, i) => i === 0 || Date.parse(list[i - 1].date) >= Date.parse(e.date)),
  ),
  "byPackage releases newest-first",
);
check(
  Object.keys(byPackage).every((p) => /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){2,}$/.test(p)),
  "package ids are lowercase and dotted",
);

const apkWithoutPackages = posts.filter((p) => p.packages.length === 0);
if (apkWithoutPackages.length) {
  console.log(
    `\nnote: ${apkWithoutPackages.length} apk post(s) without a package line ` +
      `(modules/custom builds): ${apkWithoutPackages.slice(0, 5).map((p) => p.fileName).join(", ")}`,
  );
}

bar("result");
if (failures.length) {
  console.log(`FAILED: ${failures.join("; ")}`);
  process.exit(1);
}
console.log(`OK — ${posts.length} apk posts / ${packageIds.length} packages (cache: ${CACHE})`);
