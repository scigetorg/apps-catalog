// Cross-mirror consensus backfill for historical unsigned SIF images.
//
// Verifies every unsigned image across both configured mirrors (Nectar Swift +
// AWS S3) without writing multi-GB SIFs to disk:
//   - For OpenStack Swift mirrors (Nectar), fetches the server-computed MD5
//     plan via HEAD (single-object ETag, DLO segment listing, or SLO manifest)
//     and checks internal manifest consistency against the object's ETag and
//     Content-Length.
//   - Streams the SIF once from the other mirror (AWS S3), computing full-file
//     SHA-256 and exact per-segment MD5s across every Swift segment boundary.
//   - Falls back to full dual-mirror streaming whenever a Swift MD5 plan is
//     unavailable.
//
// A digest is only added to checksums.json (with source: "backfill" and size)
// when both mirrors return HTTP 200 and agree byte-for-byte on size and hashes.
// Existing records in checksums.json are never overwritten.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { readChecksums, validateChecksums, writeChecksums } from "./checksums.mjs";

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 3_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const MAX_SHARDS = 20;
const MD5_HEX = /^[0-9a-f]{32}$/;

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

// Queries an OpenStack Swift URL for its exact byte size and server-computed
// per-segment MD5 plan (single-object ETag, DLO segment listing, or SLO
// manifest). Returns:
//   - { url, status: "plan", kind, size, etag, segments: [{ bytes, md5 }] }
//   - { url, status: "missing", httpStatus }
//   - { url, status: "fallback" } (when no verifiable Swift MD5 plan exists)
//   - { url, status: "error", error }
export async function fetchSwiftSegmentPlan(url, {
  fetchImpl = fetch,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
} = {}) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) await sleep(retryDelayMs * (attempt - 1));
    try {
      const head = await fetchImpl(url, {
        method: "HEAD",
        redirect: "error",
        signal: AbortSignal.timeout(idleTimeoutMs),
      });
      await head.body?.cancel();
      if (head.status === 403 || head.status === 404) {
        return { url, status: "missing", httpStatus: head.status };
      }
      if (head.status !== 200) {
        lastError = new Error(`HEAD HTTP ${head.status}`);
        continue;
      }
      const rawLength = head.headers?.get?.("content-length");
      const size = rawLength && /^\d+$/.test(rawLength) ? Number(rawLength) : 0;
      const etag = head.headers?.get?.("etag") ?? "";
      if (!(size > 0) || !etag) return { url, status: "fallback" };

      // Single-object Swift file: unquoted 32-hex ETag is the exact full-file MD5.
      if (MD5_HEX.test(etag)) {
        return { url, status: "plan", kind: "single", size, etag, segments: [{ bytes: size, md5: etag }] };
      }

      const unquoted = etag.replace(/^"|"$/g, "");
      if (!MD5_HEX.test(unquoted)) return { url, status: "fallback" };

      // DLO: x-object-manifest points to "<container>/<prefix>" in the same Swift account.
      const manifestHeader = head.headers?.get?.("x-object-manifest");
      if (manifestHeader) {
        let decoded;
        try {
          decoded = decodeURIComponent(manifestHeader);
        } catch {
          return { url, status: "fallback" };
        }
        const slash = decoded.indexOf("/");
        if (slash <= 0 || slash === decoded.length - 1) return { url, status: "fallback" };
        const container = decoded.slice(0, slash);
        const prefix = decoded.slice(slash + 1);
        const parsed = new URL(url);
        const pathParts = parsed.pathname.split("/").filter(Boolean);
        // Swift object URL path: /v1/<account>/<container>/<object>
        if (pathParts.length < 4) return { url, status: "fallback" };
        const accountPrefix = `/${pathParts.slice(0, -2).join("/")}`;
        const listUrl = `${parsed.origin}${accountPrefix}/${encodeURIComponent(container)}` +
          `?format=json&prefix=${encodeURIComponent(prefix)}`;
        const listRes = await fetchImpl(listUrl, {
          redirect: "error",
          signal: AbortSignal.timeout(idleTimeoutMs),
        });
        if (listRes.status !== 200) {
          await listRes.body?.cancel();
          return { url, status: "fallback" };
        }
        const rawSegments = await listRes.json();
        if (!Array.isArray(rawSegments) || rawSegments.length === 0) return { url, status: "fallback" };
        const segments = rawSegments.map((s) => ({ bytes: Number(s?.bytes), md5: String(s?.hash ?? "") }));
        const total = segments.reduce((sum, s) => sum + s.bytes, 0);
        const composite = createHash("md5").update(segments.map((s) => s.md5).join("")).digest("hex");
        if (
          segments.every((s) => Number.isSafeInteger(s.bytes) && s.bytes > 0 && MD5_HEX.test(s.md5)) &&
          total === size &&
          composite === unquoted
        ) {
          return { url, status: "plan", kind: "dlo", size, etag: unquoted, segments };
        }
        return { url, status: "fallback" };
      }

      // SLO: x-static-large-object: True serves its JSON manifest via ?multipart-manifest=get&format=raw.
      const isSlo = head.headers?.get?.("x-static-large-object")?.toLowerCase() === "true";
      if (isSlo) {
        const sloUrl = `${url}?multipart-manifest=get&format=raw`;
        const sloRes = await fetchImpl(sloUrl, {
          redirect: "error",
          signal: AbortSignal.timeout(idleTimeoutMs),
        });
        if (sloRes.status !== 200) {
          await sloRes.body?.cancel();
          return { url, status: "fallback" };
        }
        const rawSegments = await sloRes.json();
        if (!Array.isArray(rawSegments) || rawSegments.length === 0) return { url, status: "fallback" };
        const segments = rawSegments.map((s) => ({
          bytes: Number(s?.size_bytes ?? s?.bytes),
          md5: String(s?.etag ?? s?.hash ?? ""),
        }));
        const total = segments.reduce((sum, s) => sum + s.bytes, 0);
        const composite = createHash("md5").update(segments.map((s) => s.md5).join("")).digest("hex");
        if (
          segments.every((s) => Number.isSafeInteger(s.bytes) && s.bytes > 0 && MD5_HEX.test(s.md5)) &&
          total === size &&
          composite === unquoted
        ) {
          return { url, status: "plan", kind: "slo", size, etag: unquoted, segments };
        }
        return { url, status: "fallback" };
      }

      return { url, status: "fallback" };
    } catch (error) {
      lastError = error;
    }
  }
  return { url, status: "error", error: lastError?.message ?? String(lastError) };
}

export async function hashMirrorUrl(url, {
  fetchImpl = fetch,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  segments = null,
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
      let segIndex = 0;
      let segRemaining = segments?.[0]?.bytes ?? 0;
      let segHash = segments?.length ? createHash("md5") : null;
      const segmentMd5s = segments ? [] : null;
      let extraSegmentBytes = false;

      for await (const chunk of response.body) {
        armTimer();
        hash.update(chunk);
        bytes += chunk.length;
        if (segments) {
          let offset = 0;
          while (offset < chunk.length) {
            if (segIndex >= segments.length) {
              extraSegmentBytes = true;
              break;
            }
            const take = Math.min(chunk.length - offset, segRemaining);
            segHash.update(chunk.subarray(offset, offset + take));
            offset += take;
            segRemaining -= take;
            if (segRemaining === 0) {
              segmentMd5s.push(segHash.digest("hex"));
              segIndex++;
              if (segIndex < segments.length) {
                segRemaining = segments[segIndex].bytes;
                segHash = createHash("md5");
              }
            }
          }
        }
      }
      if (bytes <= 0) {
        lastError = new Error("empty response body");
        continue;
      }
      if (expectedLength !== null && bytes !== expectedLength) {
        lastError = new Error(`truncated stream: got ${bytes} bytes, expected ${expectedLength}`);
        continue;
      }
      const result = { url, status: "ok", sha256: hash.digest("hex"), size: bytes };
      if (segments) {
        result.segmentMd5s = segmentMd5s;
        result.segmentsComplete = !extraSegmentBytes && segIndex === segments.length;
      }
      return result;
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  return { url, status: "error", error: lastError?.message ?? String(lastError) };
}

function isSwiftUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.pathname.includes("/v1/AUTH_") || parsed.hostname.includes("nectar.org.au");
  } catch {
    return false;
  }
}

export async function verifyCrossMirror(title, mirrors, options = {}) {
  if (!Array.isArray(mirrors) || mirrors.length < 2) {
    throw new Error(`cross-mirror verification for ${title} requires at least 2 mirrors`);
  }

  // Fast path: when exactly 2 mirrors include an OpenStack Swift mirror and a
  // second mirror (AWS S3), fetch Swift's server-computed MD5 segment plan and
  // verify every byte streamed from S3 against Swift's exact size + segment MD5s.
  if (mirrors.length === 2 && !options.forceFullStream) {
    const swiftUrl = mirrors.find(isSwiftUrl);
    const streamUrl = mirrors.find((u) => u !== swiftUrl);
    if (swiftUrl && streamUrl) {
      const swiftPlan = await fetchSwiftSegmentPlan(swiftUrl, options);
      if (swiftPlan.status === "missing") {
        return { title, status: "missing", mirrors: [swiftPlan] };
      }
      if (swiftPlan.status === "error") {
        return { title, status: "error", mirrors: [swiftPlan] };
      }
      if (swiftPlan.status === "plan") {
        const streamed = await hashMirrorUrl(streamUrl, { ...options, segments: swiftPlan.segments });
        if (streamed.status === "error") {
          return { title, status: "error", mirrors: [swiftPlan, streamed] };
        }
        if (streamed.status === "missing") {
          return { title, status: "missing", mirrors: [swiftPlan, streamed] };
        }
        const segmentsMatch =
          streamed.size === swiftPlan.size &&
          streamed.segmentsComplete &&
          streamed.segmentMd5s.length === swiftPlan.segments.length &&
          swiftPlan.segments.every((seg, i) => streamed.segmentMd5s[i] === seg.md5);
        if (!segmentsMatch) {
          return {
            title,
            status: "mismatch",
            mirrors: [
              { url: swiftUrl, status: "plan", kind: swiftPlan.kind, size: swiftPlan.size, etag: swiftPlan.etag },
              {
                url: streamUrl,
                status: "ok",
                size: streamed.size,
                sha256: streamed.sha256,
                segmentsMatched: swiftPlan.segments.filter((seg, i) => streamed.segmentMd5s[i] === seg.md5).length,
                segmentsTotal: swiftPlan.segments.length,
              },
            ],
          };
        }
        return {
          title,
          status: "agreed",
          sha256: streamed.sha256,
          size: streamed.size,
          mode: `swift-${swiftPlan.kind}`,
          mirrors: [
            { url: swiftUrl, status: "plan", kind: swiftPlan.kind, size: swiftPlan.size, etag: swiftPlan.etag },
            { url: streamUrl, status: "ok", size: streamed.size, sha256: streamed.sha256 },
          ],
        };
      }
    }
  }

  // Fallback path: stream every mirror in full and compare SHA-256 + size.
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
  return { title, status: "agreed", sha256: first.sha256, size: first.size, mode: "full-stream", mirrors: results };
}

export async function scanShard(items, {
  concurrency = DEFAULT_CONCURRENCY,
  timeBudgetMinutes = 0,
  now = Date.now,
  log = console.log,
  ...hashOptions
} = {}) {
  const deadline = timeBudgetMinutes > 0 ? now() + timeBudgetMinutes * 60_000 : Infinity;
  const report = {
    scanned: 0,
    deferred: 0,
    agreed: [],
    missing: [],
    mismatches: [],
    errors: [],
  };
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length) {
      if (now() >= deadline) break;
      const item = items[next++];
      const outcome = await verifyCrossMirror(item.title, item.mirrors, hashOptions);
      done++;
      report.scanned++;
      if (outcome.status === "agreed") {
        report.agreed.push({ title: outcome.title, sha256: outcome.sha256, size: outcome.size });
        log(`[${done}/${items.length}] agreed (${outcome.mode ?? "stream"}) ${outcome.title} (${(outcome.size / 1e6).toFixed(1)} MB)`);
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
  report.deferred = items.length - report.scanned;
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
  let deferred = 0;

  for (const report of reports) {
    scanned += report.scanned ?? 0;
    deferred += report.deferred ?? 0;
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
    deferred,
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
    `| Deferred (time budget) | ${result.deferred ?? 0} |`,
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
      const detail = item.mirrors.map((m) => `${m.url}: sha256=${m.sha256 ?? "-"} etag=${m.etag ?? "-"} size=${m.size}`).join("; ");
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
    const timeBudgetMinutes = Math.max(0, Number(argValue(args, "--time-budget-minutes", "0")) || 0);
    const output = argValue(args, "--output", "");
    if (!output) throw new Error("--output is required");
    const items = shardItems(await planUnsignedImages(root, { limit, title }), shard, shards);
    const report = await scanShard(items, { timeBudgetMinutes });
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      `Shard ${shard}/${shards}: scanned=${report.scanned} deferred=${report.deferred} ` +
      `agreed=${report.agreed.length} missing=${report.missing.length} ` +
      `mismatches=${report.mismatches.length} errors=${report.errors.length}`,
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
