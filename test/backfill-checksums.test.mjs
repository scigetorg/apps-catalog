import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  formatSummary,
  hashMirrorUrl,
  mergeBackfillReports,
  planUnsignedImages,
  scanShard,
  shardItems,
  verifyCrossMirror,
} from "../scripts/backfill_checksums.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function mirrorFetch(files) {
  return async (url, init) => {
    assert.equal(init.redirect, "error");
    const entry = files[url];
    if (!entry) return new Response("Not Found", { status: 404 });
    if (typeof entry === "function") return entry();
    if (typeof entry === "object" && entry.status) return new Response(entry.body ?? "", { status: entry.status });
    const bytes = Buffer.from(entry);
    return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });
  };
}

test("planUnsignedImages skips already-recorded images and deduplicates across domains", async () => {
  const root = await mkdtemp(join(tmpdir(), "backfill-plan-"));
  const urls = ["https://mirror-a.example/{file}", "https://mirror-b.example/{file}"];
  await writeFile(join(root, "domains.json"), JSON.stringify({
    domains: {
      neuroimaging: { source_repositories: ["NeuroDesk/neurocontainers"], downloadUrls: urls },
      microscopy: { source_repositories: ["NeuroDesk/neurocontainers"], downloadUrls: urls },
      astronomy: { source_repositories: [] },
    },
  }));
  await writeFile(join(root, "checksums.json"), JSON.stringify({
    "signed_1.0_20270101": { sha256: "a".repeat(64), source: "promotion" },
  }));
  await mkdir(join(root, "neuroimaging"));
  await mkdir(join(root, "microscopy"));
  const catalog = {
    signed: { apps: { "signed 1.0": { image: "signed_1.0", version: "20270101" } } },
    legacy: {
      apps: {
        "legacy 1.0": { image: "legacy_1.0", version: "20240101" },
        "legacy-gui 1.0": { image: "legacy_1.0", version: "20240101" },
      },
    },
  };
  await writeFile(join(root, "neuroimaging", "apps.json"), JSON.stringify(catalog));
  await writeFile(join(root, "microscopy", "apps.json"), JSON.stringify(catalog));

  const items = await planUnsignedImages(root);
  assert.deepEqual(items, [{
    title: "legacy_1.0_20240101",
    mirrors: [
      "https://mirror-a.example/legacy_1.0_20240101.simg",
      "https://mirror-b.example/legacy_1.0_20240101.simg",
    ],
  }]);
});

test("shardItems partitions round-robin without overlap or loss", () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ title: `img_${i}_20240101`, mirrors: [] }));
  const seen = [];
  for (let s = 0; s < 3; s++) seen.push(...shardItems(items, s, 3).map((x) => x.title));
  assert.deepEqual(seen.sort(), items.map((x) => x.title).sort());
});

test("hashMirrorUrl retries server errors and rejects truncated streams", async () => {
  let attempts = 0;
  const flaky = mirrorFetch({
    "https://m.example/a.simg": () => {
      attempts++;
      if (attempts < 3) return new Response("", { status: 503 });
      return new Response("hello", { status: 200, headers: { "content-length": "5" } });
    },
    "https://m.example/trunc.simg": () => new Response("hi", { status: 200, headers: { "content-length": "99" } }),
  });
  const ok = await hashMirrorUrl("https://m.example/a.simg", { fetchImpl: flaky, retryDelayMs: 0 });
  assert.deepEqual(ok, { url: "https://m.example/a.simg", status: "ok", sha256: sha256("hello"), size: 5 });

  const truncated = await hashMirrorUrl("https://m.example/trunc.simg", { fetchImpl: flaky, retryDelayMs: 0 });
  assert.equal(truncated.status, "error");
  assert.match(truncated.error, /truncated stream/);
});

test("verifyCrossMirror accepts matching mirrors and flags mismatches, missing, and errors", async () => {
  const mirrors = (name) => [`https://a.example/${name}.simg`, `https://b.example/${name}.simg`];
  const fetchImpl = mirrorFetch({
    "https://a.example/ok_1_20240101.simg": "same-bytes",
    "https://b.example/ok_1_20240101.simg": "same-bytes",
    "https://a.example/diff_1_20240101.simg": "bytes-a",
    "https://b.example/diff_1_20240101.simg": "bytes-b",
    "https://a.example/miss_1_20240101.simg": "only-on-a",
    "https://a.example/err_1_20240101.simg": { status: 500 },
    "https://b.example/err_1_20240101.simg": "ok-on-b",
  });

  const agreed = await verifyCrossMirror("ok_1_20240101", mirrors("ok_1_20240101"), { fetchImpl, retryDelayMs: 0 });
  assert.equal(agreed.status, "agreed");
  assert.equal(agreed.sha256, sha256("same-bytes"));
  assert.equal(agreed.size, 10);

  const mismatch = await verifyCrossMirror("diff_1_20240101", mirrors("diff_1_20240101"), { fetchImpl, retryDelayMs: 0 });
  assert.equal(mismatch.status, "mismatch");

  const missing = await verifyCrossMirror("miss_1_20240101", mirrors("miss_1_20240101"), { fetchImpl, retryDelayMs: 0 });
  assert.equal(missing.status, "missing");

  const err = await verifyCrossMirror("err_1_20240101", mirrors("err_1_20240101"), { fetchImpl, retryDelayMs: 0 });
  assert.equal(err.status, "error");
});

test("scanShard and mergeBackfillReports write backfill entries without overwriting existing records", async () => {
  const root = await mkdtemp(join(tmpdir(), "backfill-merge-"));
  const existingDigest = "1".repeat(64);
  await writeFile(join(root, "checksums.json"), JSON.stringify({
    "keep_1.0_20270101": { sha256: existingDigest, source: "promotion" },
  }));

  const fetchImpl = mirrorFetch({
    "https://a.example/new_1.0_20240101.simg": "sif-payload",
    "https://b.example/new_1.0_20240101.simg": "sif-payload",
    "https://a.example/keep_1.0_20270101.simg": "different-bytes",
    "https://b.example/keep_1.0_20270101.simg": "different-bytes",
  });
  const shard = await scanShard([
    { title: "new_1.0_20240101", mirrors: ["https://a.example/new_1.0_20240101.simg", "https://b.example/new_1.0_20240101.simg"] },
    { title: "keep_1.0_20270101", mirrors: ["https://a.example/keep_1.0_20270101.simg", "https://b.example/keep_1.0_20270101.simg"] },
  ], { fetchImpl, retryDelayMs: 0, log: () => {} });

  const dry = await mergeBackfillReports(root, [shard], { apply: false });
  assert.equal(dry.added.length, 1);
  assert.equal(dry.conflicts.length, 1);
  assert.deepEqual(JSON.parse(await readFile(join(root, "checksums.json"), "utf8")), {
    "keep_1.0_20270101": { sha256: existingDigest, source: "promotion" },
  });

  const applied = await mergeBackfillReports(root, [shard], { apply: true });
  assert.equal(applied.added.length, 1);
  assert.equal(applied.conflicts.length, 1);
  const saved = JSON.parse(await readFile(join(root, "checksums.json"), "utf8"));
  assert.deepEqual(saved, {
    "keep_1.0_20270101": { sha256: existingDigest, source: "promotion" },
    "new_1.0_20240101": { sha256: sha256("sif-payload"), source: "backfill", size: 11 },
  });
  assert.match(formatSummary(applied), /New consensus backfill records added \| 1/);
  assert.match(formatSummary(applied), /keep_1\.0_20270101/);
});
