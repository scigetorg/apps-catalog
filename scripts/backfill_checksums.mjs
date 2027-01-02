// Cross-mirror consensus backfill for historical unsigned SIF images.
//
// Streams each unsigned image from every configured mirror (Nectar Swift +
// AWS S3) directly into SHA-256 without writing the multi-GB SIF to disk.
// A digest is only added to checksums.json (with source: "backfill" and size)
// when all mirrors return HTTP 200 and agree on both exact byte size and
// SHA-256. Existing records in checksums.json are never overwritten.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { readChecksums, validateChecksums, writeChecksums } from "./checksums.mjs";

const DEFAULT_CONCURRENCY = 2;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 3_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const MAX_SHARDS = 20;

export async function planUnsignedImages(root, { limit = 0, title = "" } = {}) {
  const { domains } = JSON.parse(await readFile(join(root, "domains.json"), "utf8"));
  const existing = await readChecksums(root);
  const mirrorsByTitle = new Map();

  for (const [domainId, config] of Object.entries(domains)) {
    if (!config.source_repositories?.length) continue;
    const templates = (config.downloadUrls ?? []).filter((url) => url.includes("{file}"));
    const apps = JSON.parse(await readFile(join(root, domainId, "apps.json"), "utf8"));
    for (const tool of Object.values(apps)) {
      for (const app of Object.values(tool.apps ?? {})) {
        const imageTitle = `${app.image}_${app.version}`;
        if (Object.hasOwn(existing, imageTitle)) continue;
        if (title && imageTitle !== title) continue;
        let mirrorSet = mirrorsByTitle.get(imageTitle);
        if (!mirrorSet) {
          mirrorSet = new Set();
          mirrorsByTitle.set(imageTitle, mirrorSet);
        }
        const encoded = encodeURIComponent(`${imageTitle}.simg`);
        for (const template of templates) {
          mirrorSet.add(template.replaceAll("{file}", encoded));
        }
      }
    }
  }

  let items = [...mirrorsByTitle.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([imageTitle, mirrorSet]) => ({
      title: imageTitle,
      mirrors: [...mirrorSet].sort(),
    }));
  if (limit > 0) items = items.slice(0, limit);
  return items;
}

export function shardItems(items, shardIndex, totalShards) {
  if (!Number.isInteger(totalShards) || totalShards < 1) {
    throw new Error(`totalShards must be a positive integer, got ${totalShards}`);
  }
  if (!Number.isInteger(shardIndex) || shardIndex < 0 || shardIndex >= totalShards) {
    throw new Error(`shardIndex must be in [0, ${totalShards - 1}], got ${shardIndex}`);
  }
  return items.filter((_, index) => index % totalShards === shardIndex);
}

export async function hashMirrorUrl(url, {
  fetchImpl = fetch,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
} = {}) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) await sleep(retryDelayMs * (attempt - 1));
    const controller = new AbortController();
    let timer;
    const armTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new Error(`idle timeout after ${idleTimeoutMs}ms`)), idleTimeoutMs);
    };
    try {
      armTimer();
      const response = await fetchImpl(url, { redirect: "error", signal: controller.signal });
      if (response.status === 403 || response.status === 404) {
        await response.body?.cancel();
        return { url, status: "missing", httpStatus: response.status };
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        lastError = new Error(`HTTP ${response.status}`);
        continue;
      }
      const headerLength = response.headers?.get?.("content-length");
      const expectedLength = headerLength !== null && headerLength !== undefined && /^\d+$/.test(headerLength)
        ? Number(headerLength)
        : null;
      if (!response.body) {
        lastError = new Error("empty response body");
        continue;
      }
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const chunk of response.body) {
        armTimer();
        hash.update(chunk);
        bytes += chunk.length;
      }
      if (bytes <= 0) {
        lastError = new Error("empty response body");
        continue;
      }
      if (expectedLength !== null && bytes !== expectedLength) {
        lastError = new Error(`truncated stream: got ${bytes} bytes, expected ${expectedLength}`);
        continue;
      }
      return { url, status: "ok", sha256: hash.digest("hex"), size: bytes };
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  return { url, status: "error", error: lastError?.message ?? String(lastError) };
}

export async function verifyCrossMirror(title, mirrors, options = {}) {
  if (!Array.isArray(mirrors) || mirrors.length < 2) {
    throw new Error(`cross-mirror verification for ${title} requires at least 2 mirrors`);
  }
  const results = await Promise.all(mirrors.map((url) => hashMirrorUrl(url, options)));
  if (results.some((r) => r.status === "error")) {
    return { title, status: "error", mirrors: results };
  }
  if (results.some((r) => r.status === "missing")) {
    return { title, status: "missing", mirrors: results };
  }
  const first = results[0];
  const allMatch = results.every((r) => r.sha256 === first.sha256 && r.size === first.size);
  if (!allMatch) {
    return { title, status: "mismatch", mirrors: results };
  }
  return { title, status: "agreed", sha256: first.sha256, size: first.size, mirrors: results };
}

export async function scanShard(items, {
  concurrency = DEFAULT_CONCURRENCY,
  log = console.log,
  ...hashOptions
} = {}) {
  const report = {
    scanned: items.length,
    agreed: [],
    missing: [],
    mismatches: [],
    errors: [],
  };
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      const outcome = await verifyCrossMirror(item.title, item.mirrors, hashOptions);
      done++;
      if (outcome.status === "agreed") {
        report.agreed.push({ title: outcome.title, sha256: outcome.sha256, size: outcome.size });
        log(`[${done}/${items.length}] agreed ${outcome.title} (${(outcome.size / 1e6).toFixed(1)} MB)`);
      } else if (outcome.status === "missing") {
        report.missing.push(outcome);
        log(`[${done}/${items.length}] missing ${outcome.title}`);
      } else if (outcome.status === "mismatch") {
        report.mismatches.push(outcome);
        log(`[${done}/${items.length}] MISMATCH ${outcome.title}`);
      } else {
        report.errors.push(outcome);
        log(`[${done}/${items.length}] error ${outcome.title}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(items.length, 1)) }, worker));
  report.agreed.sort((a, b) => a.title.localeCompare(b.title));
  report.missing.sort((a, b) => a.title.localeCompare(b.title));
  report.mismatches.sort((a, b) => a.title.localeCompare(b.title));
  report.errors.sort((a, b) => a.title.localeCompare(b.title));
  return report;
}

async function collectJsonFiles(directory) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await collectJsonFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".json")) found.push(full);
  }
  return found.sort();
}

export async function mergeBackfillReports(root, reports, { apply = false } = {}) {
  const records = await readChecksums(root);
  const seenAgreed = new Map();
  const added = [];
  const alreadyRecorded = [];
  const conflicts = [];
  const missing = [];
  const mismatches = [];
  const errors = [];
  let scanned = 0;

  for (const report of reports) {
    scanned += report.scanned ?? 0;
    for (const item of report.agreed ?? []) {
      const prior = seenAgreed.get(item.title);
      if (prior && (prior.sha256 !== item.sha256 || prior.size !== item.size)) {
        throw new Error(`Shard reports disagree on ${item.title}`);
      }
      seenAgreed.set(item.title, item);
    }
    missing.push(...(report.missing ?? []));
    mismatches.push(...(report.mismatches ?? []));
    errors.push(...(report.errors ?? []));
  }

  for (const [title, { sha256, size }] of [...seenAgreed.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (Object.hasOwn(records, title)) {
      if (records[title].sha256 !== sha256) {
        conflicts.push({ title, recorded: records[title].sha256, observed: sha256 });
      } else {
        alreadyRecorded.push(title);
      }
      continue;
    }
    records[title] = { sha256, source: "backfill", size };
    added.push({ title, sha256, size });
  }

  validateChecksums(records);
  if (apply && added.length > 0) {
    await writeChecksums(root, records);
  }

  return {
    scanned,
    added,
    alreadyRecorded,
    conflicts,
    missing: missing.sort((a, b) => a.title.localeCompare(b.title)),
    mismatches: mismatches.sort((a, b) => a.title.localeCompare(b.title)),
    errors: errors.sort((a, b) => a.title.localeCompare(b.title)),
    totalRecords: Object.keys(records).length,
  };
}

export function formatSummary(result) {
  const lines = [
    "## Cross-Mirror SIF Checksum Backfill Summary",
    "",
    `| Metric | Count |`,
    `| --- | ---: |`,
    `| Images scanned | ${result.scanned} |`,
    `| New consensus backfill records added | ${result.added.length} |`,
    `| Already recorded (unchanged) | ${result.alreadyRecorded.length} |`,
    `| Missing from one or more mirrors (skipped) | ${result.missing.length} |`,
    `| Cross-mirror mismatches (skipped) | ${result.mismatches.length} |`,
    `| Conflicts with existing checksums.json (skipped) | ${result.conflicts.length} |`,
    `| Transient errors (skipped) | ${result.errors.length} |`,
    `| Total records in checksums.json | ${result.totalRecords} |`,
    "",
  ];
  if (result.mismatches.length) {
    lines.push("### Cross-mirror mismatches (requires investigation)", "");
    for (const item of result.mismatches) {
      const detail = item.mirrors.map((m) => `${m.url}: sha256=${m.sha256} size=${m.size}`).join("; ");
      lines.push(`- \`${item.title}\`: ${detail}`);
    }
    lines.push("");
  }
  if (result.conflicts.length) {
    lines.push("### Conflicts with existing checksums.json", "");
    for (const item of result.conflicts) {
      lines.push(`- \`${item.title}\`: recorded=${item.recorded}, observed=${item.observed}`);
    }
    lines.push("");
  }
  if (result.missing.length) {
    lines.push("### Missing from mirrors", "");
    for (const item of result.missing) {
      const detail = item.mirrors.map((m) => `${m.url}: ${m.status}${m.httpStatus ? ` (${m.httpStatus})` : ""}`).join("; ");
      lines.push(`- \`${item.title}\`: ${detail}`);
    }
    lines.push("");
  }
  if (result.errors.length) {
    lines.push("### Errors", "");
    for (const item of result.errors) {
      const detail = item.mirrors.map((m) => `${m.url}: ${m.status}${m.error ? ` (${m.error})` : ""}`).join("; ");
      lines.push(`- \`${item.title}\`: ${detail}`);
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function argValue(args, flag, fallback = "") {
  const index = args.indexOf(flag);
  if (index === -1 || index + 1 >= args.length) return fallback;
  return args[index + 1];
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const root = process.cwd();

  if (command === "plan") {
    const requestedShards = Math.max(1, Math.min(MAX_SHARDS, Number(argValue(args, "--shards", "20")) || 20));
    const limit = Math.max(0, Number(argValue(args, "--limit", "0")) || 0);
    const title = argValue(args, "--title", "").trim();
    const items = await planUnsignedImages(root, { limit, title });
    const activeShards = Math.min(requestedShards, items.length);
    const shards = Array.from({ length: activeShards }, (_, index) => index);
    console.log(JSON.stringify({ total: items.length, shardsCount: activeShards, shards }));
    return;
  }

  if (command === "scan") {
    const shard = Number(argValue(args, "--shard", "0"));
    const shards = Number(argValue(args, "--shards", "1"));
    const limit = Math.max(0, Number(argValue(args, "--limit", "0")) || 0);
    const title = argValue(args, "--title", "").trim();
    const output = argValue(args, "--output", "");
    if (!output) throw new Error("--output is required");
    const items = shardItems(await planUnsignedImages(root, { limit, title }), shard, shards);
    const report = await scanShard(items);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      `Shard ${shard}/${shards}: scanned=${report.scanned} agreed=${report.agreed.length} ` +
      `missing=${report.missing.length} mismatches=${report.mismatches.length} errors=${report.errors.length}`,
    );
    return;
  }

  if (command === "merge") {
    const reportsDir = argValue(args, "--reports-dir", "");
    if (!reportsDir) throw new Error("--reports-dir is required");
    const summaryPath = argValue(args, "--summary", "");
    const reportOut = argValue(args, "--report-out", "");
    const apply = args.includes("--apply");
    const files = await collectJsonFiles(reportsDir);
    const reports = await Promise.all(files.map(async (file) => JSON.parse(await readFile(file, "utf8"))));
    const result = await mergeBackfillReports(root, reports, { apply });
    const summary = formatSummary(result);
    if (summaryPath) {
      await mkdir(dirname(summaryPath), { recursive: true });
      await writeFile(summaryPath, summary);
    }
    if (reportOut) {
      await mkdir(dirname(reportOut), { recursive: true });
      await writeFile(reportOut, `${JSON.stringify(result, null, 2)}\n`);
    }
    console.log(summary);
    return;
  }

  throw new Error(`Unknown command: ${command ?? "(none)"}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
