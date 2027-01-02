import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildCatalog } from "../scripts/catalog.mjs";
import {
  cosignVerifier, fetchSidecar, ingestChecksums, PROMOTION_IDENTITY, PROMOTION_ISSUER,
  readChecksums, SIDECAR_BASE_URL, statementDigest, validateChecksums, verifyImage,
} from "../scripts/checksums.mjs";
import { consolidateDomains, recordChecksums, sourcePath } from "../scripts/workflow.mjs";

const title = "demo_1.0_20260921";
const filename = `${title}.simg`;
const digest = "1".repeat(64);
const other = "2".repeat(64);

function statement(name = filename, sha256 = digest, overrides = {}) {
  return {
    _type: "https://in-toto.io/Statement/v1",
    predicateType: "https://neurodesk.org/attestations/promotion/v1",
    predicate: {
      workflow_identity: PROMOTION_IDENTITY,
      merge_sha: "c".repeat(40),
      candidate: { sif: name, sif_sha256: sha256 },
    },
    subject: [
      { name: "ghcr.io/neurodesk/demo", digest: { sha256: "3".repeat(64) } },
      { name, digest: { sha256 } },
    ],
    ...overrides,
  };
}

const bytes = (value) => Buffer.from(JSON.stringify(value));

// The bucket: the three sidecars of each given image; anything else is absent.
function bucket(images, { missing = [] } = {}) {
  const objects = new Map();
  for (const [name, document] of Object.entries(images)) {
    objects.set(`${name}.simg.promotion.json`, bytes(document));
    objects.set(`${name}.simg.promotion.sigstore.json`, Buffer.from("statement bundle"));
    objects.set(`${name}.simg.sigstore.json`, Buffer.from("sif bundle"));
  }
  for (const key of missing) objects.delete(key);
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    assert.ok(url.startsWith(`${SIDECAR_BASE_URL}/`), url);
    const body = objects.get(decodeURIComponent(url.slice(SIDECAR_BASE_URL.length + 1)));
    return body ? new Response(body) : new Response("AccessDenied", { status: 403 });
  };
  return { fetchImpl, requests };
}

// A cosign stand-in that accepts everything and records what it was given.
function verifier({ reject } = {}) {
  const calls = [];
  const verify = async (blob, bundle, cwd) => {
    calls.push({ blob, bundle, files: (await readdir(cwd)).sort() });
    if (reject?.(blob)) throw new Error("cosign verify-blob failed: none of the expected identities matched");
  };
  return { verify, calls };
}

const ingest = (titles, records, { fetchImpl, verify, recheck }) => ingestChecksums(titles, records, {
  recheck, verifyTitle: (name) => verifyImage(name, { fetchImpl, verify, retryDelayMs: 0 }),
});

test("a validly signed image is recorded, after both signatures are checked", async () => {
  const { fetchImpl } = bucket({ [title]: statement() });
  const { verify, calls } = verifier();
  const records = {};
  const result = await ingest([title, title], records, { fetchImpl, verify });
  assert.deepEqual(records, { [title]: { sha256: digest, source: "promotion" } });
  assert.deepEqual(result.added, [title]);
  assert.deepEqual(calls.map(({ blob, bundle }) => [blob, bundle]), [
    ["statement.json", "statement.sigstore.json"],
    [`sha256:${digest}`, "sif.sigstore.json"],
  ]);
  // cosign would read a file named like the digest argument instead.
  assert.deepEqual(calls[1].files, ["sif.sigstore.json", "statement.json", "statement.sigstore.json"]);
});

test("cosign is given the promotion workflow's identity and issuer, without tokens", async () => {
  process.env.ZENODO_TOKEN = "secret";
  try {
    let seen;
    await cosignVerifier({ execute: async (...args) => { seen = args; } })("statement.json", "b.json", "/work");
    const [command, args, options] = seen;
    assert.equal(command, "cosign");
    assert.deepEqual(args, ["verify-blob",
      "--certificate-identity", PROMOTION_IDENTITY,
      "--certificate-oidc-issuer", PROMOTION_ISSUER,
      "--bundle", "b.json", "statement.json"]);
    assert.equal(options.cwd, "/work");
    assert.equal(options.env.TUF_ROOT, join("/work", "tuf"));
    assert.equal(Object.hasOwn(options.env, "ZENODO_TOKEN"), false);
    assert.equal(PROMOTION_IDENTITY, "https://github.com/neurodesk/neurocontainers/" +
      ".github/workflows/promote-container-candidate.yml@refs/heads/main");
    assert.equal(PROMOTION_ISSUER, "https://token.actions.githubusercontent.com");
  } finally {
    delete process.env.ZENODO_TOKEN;
  }
});

test("a failed cosign run is an error that keeps its last message", async () => {
  const execute = async () => {
    throw Object.assign(new Error("exit 1"), { stderr: "Error: verifying\nnone of the expected identities matched\n" });
  };
  await assert.rejects(cosignVerifier({ execute })("statement.json", "b.json", "/work"),
    /cosign verify-blob failed for b\.json: none of the expected identities matched/);
});

test("an image without sidecars, or with only some, gets no record", async () => {
  for (const missing of [
    [`${filename}.promotion.json`],
    [`${filename}.promotion.sigstore.json`],
    [`${filename}.sigstore.json`],
  ]) {
    const { fetchImpl, requests } = bucket({ [title]: statement() }, { missing });
    const { verify, calls } = verifier();
    const records = {};
    const result = await ingest([title], records, { fetchImpl, verify });
    assert.deepEqual(records, {}, missing[0]);
    assert.deepEqual(result.failures, Object.create(null));
    assert.equal(calls.length, 0);
    const unsigned = missing[0].endsWith(".simg.promotion.json");
    assert.deepEqual(unsigned ? result.unsigned : result.incomplete, [title]);
    if (unsigned) assert.equal(requests.length, 1);
  }
});

test("a failed signature on either bundle records nothing and fails", async () => {
  for (const reject of [(blob) => blob === "statement.json", (blob) => blob.startsWith("sha256:")]) {
    const { fetchImpl } = bucket({ [title]: statement() });
    const records = {};
    const result = await ingest([title], records, { fetchImpl, ...verifier({ reject }) });
    assert.deepEqual(records, {});
    assert.match(result.failures[title], /cosign verify-blob failed/);
  }
});

test("a signed statement must be about this image, from this workflow", async () => {
  const predicate = statement().predicate;
  const cases = [
    [statement("demo_1.0_20250101.simg"), /not about demo_1\.0_20260921\.simg/],
    [statement(filename, digest, { predicate: { ...predicate, workflow_identity:
      PROMOTION_IDENTITY.replace("main", "branch") } }), /another workflow/],
    [statement(filename, digest, { _type: "other" }), /statement type/],
    [statement(filename, digest, { predicateType: "other" }), /predicate type/],
    [statement(filename, digest, { predicate: { ...predicate, merge_sha: "main" } }), /merge commit/],
    [statement(filename, "ABC"), /no single SHA-256/],
    [statement(filename, digest, { subject: [
      { name: filename, digest: { sha256: digest } },
      { name: filename, digest: { sha256: other } },
    ] }), /no single SHA-256/],
    [statement(filename, digest, { predicate: { ...predicate, candidate:
      { sif: filename, sif_sha256: other } } }), /disagrees with itself/],
  ];
  for (const [document, message] of cases) {
    assert.throws(() => statementDigest(bytes(document), filename), message);
    const { fetchImpl } = bucket({ [title]: document });
    const records = {};
    const result = await ingest([title], records, { fetchImpl, ...verifier() });
    assert.deepEqual(records, {});
    assert.match(result.failures[title], message);
  }
});

test("one image's failure does not stop the others", async () => {
  const bad = "bad_1.0_20260921";
  const { fetchImpl } = bucket({ [bad]: statement("wrong.simg"), [title]: statement() });
  const records = {};
  const result = await ingest([bad, title, "../x"], records, { fetchImpl, ...verifier() });
  assert.deepEqual(Object.keys(records), [title]);
  assert.deepEqual(Object.keys(result.failures).sort(), ["../x", bad]);
});

test("a recorded digest is not fetched again, and a recheck never changes it", async () => {
  const records = { [title]: { sha256: other, source: "promotion" } };
  const { fetchImpl, requests } = bucket({ [title]: statement() });
  await ingest([title], records, { fetchImpl, ...verifier() });
  assert.equal(requests.length, 0);
  const result = await ingest([title], records, { fetchImpl, ...verifier(), recheck: true });
  assert.match(result.failures[title], /differs from the signed/);
  assert.equal(records[title].sha256, other);

  records[title].sha256 = digest;
  const again = await ingest([title], records, { fetchImpl, ...verifier(), recheck: true });
  assert.deepEqual(again.confirmed, [title]);

  // A maintainer's backfill record has nothing signed to compare with.
  records[title] = { sha256: other, source: "backfill" };
  requests.length = 0;
  await ingest([title], records, { fetchImpl, ...verifier(), recheck: true });
  assert.equal(requests.length, 0);
});

test("sidecar requests refuse redirects and oversized files, and retry server errors", async () => {
  const url = `${SIDECAR_BASE_URL}/x`;
  let options;
  await fetchSidecar(url, { fetchImpl: async (_, init) => { options = init; return new Response("ok"); } });
  assert.equal(options.redirect, "error");
  assert.equal(await fetchSidecar(url, { fetchImpl: async () => new Response("", { status: 404 }) }), null);

  let calls = 0;
  const flaky = async () => (++calls < 3 ? new Response("", { status: 503 }) : new Response("ok"));
  assert.equal(String(await fetchSidecar(url, { fetchImpl: flaky, retryDelayMs: 0 })), "ok");
  await assert.rejects(fetchSidecar(url, {
    fetchImpl: async () => new Response("", { status: 500 }), retryDelayMs: 0,
  }), /HTTP 500/);
  await assert.rejects(fetchSidecar(url, {
    fetchImpl: async () => new Response(Buffer.alloc(5 * 1024 * 1024)), retryDelayMs: 0,
  }), /exceeds/);
});

test("checksums.json accepts only well-formed records", () => {
  const record = { sha256: digest, source: "promotion" };
  assert.deepEqual({ ...validateChecksums({ [title]: { ...record, size: 5 } }) },
    { [title]: { ...record, size: 5 } });
  for (const [raw, message] of [
    [[], /must contain an object/],
    [{ "demo_1.0": record }, /key must be/],
    [{ [title]: digest }, /must be an object/],
    [{ [title]: { ...record, sha256: "A".repeat(64) } }, /lowercase hex/],
    [{ [title]: { sha256: digest } }, /source must be/],
    [{ [title]: { ...record, size: 0 } }, /size must be/],
    [{ [title]: { ...record, sha512: digest } }, /unknown field sha512/],
  ]) assert.throws(() => validateChecksums(raw), message);
});

test("the committed checksums.json is valid", async () => {
  await readChecksums(fileURLToPath(new URL("..", import.meta.url)));
});

test("release JSON cannot supply a digest or size", () => {
  for (const key of ["sha256", "size"]) {
    const release = { path: "releases/demo/1.0.json", data: {
      apps: { "demo 1.0": { version: "20260921", [key]: key === "size" ? 1 : other } }, categories: [],
    } };
    assert.throws(() => buildCatalog([release], { catalog: {} }), new RegExp(`Unknown app field ${key}`));
  }
});

const repo = "Example/containers";
const domains = {
  neuroimaging: { source_repositories: [repo] },
  microscopy: { source_repositories: [repo] },
};
const options = {
  sourceCommits: { [repo]: "a".repeat(40) }, publishedDois: {},
  resolveLicenses: async () => ({ resolved: {}, errors: {} }),
};

// demo is in both domains and has two launchers on one image; "plain" is unsigned.
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "catalog-checksums-"));
  const source = sourcePath(root, repo);
  const releases = {
    demo: { "demo 1.0": { version: "20260921" },
      "viewerGUI-demo 1.0": { version: "20260921", image: "demo_1.0", exec: "viewer" } },
    plain: { "plain 2.0": { version: "20260921" } },
  };
  for (const [tool, apps] of Object.entries(releases)) {
    await mkdir(join(source, "releases", tool), { recursive: true });
    await mkdir(join(source, "recipes", tool), { recursive: true });
    await writeFile(join(source, "releases", tool, tool === "demo" ? "1.0.json" : "2.0.json"),
      JSON.stringify({ apps, categories: ["visualization"] }));
    await writeFile(join(source, "recipes", tool, "build.yaml"), "domains: [neuroimaging, microscopy]\n");
  }
  const apps = async (domain) =>
    JSON.parse(await readFile(join(root, domain, "apps.json"), "utf8"));
  return { root, apps };
}

test("every entry of an image gets the same digest, in every domain", async () => {
  const { root, apps } = await fixture();
  await writeFile(join(root, "checksums.json"),
    JSON.stringify({ [title]: { sha256: digest, source: "promotion" } }));
  await consolidateDomains(root, domains, options);
  const seen = [];
  for (const domain of Object.keys(domains)) {
    const catalog = await apps(domain);
    for (const app of Object.values(catalog.demo.apps)) seen.push([app.image, app.sha256]);
    assert.equal(Object.hasOwn(catalog.plain.apps["plain 2.0"], "sha256"), false);
    assert.equal(Object.hasOwn(catalog.demo.apps["demo 1.0"], "size"), false);
  }
  assert.deepEqual(seen, Array(4).fill(["demo_1.0", digest]));

  // The record is the only source: without it the published digest goes too.
  await writeFile(join(root, "checksums.json"), "{}");
  await consolidateDomains(root, domains, options);
  assert.equal(Object.hasOwn((await apps("neuroimaging")).demo.apps["demo 1.0"], "sha256"), false);
});

test("a recorded size is published with the digest", async () => {
  const { root, apps } = await fixture();
  await writeFile(join(root, "checksums.json"),
    JSON.stringify({ [title]: { sha256: digest, source: "backfill", size: 1234 } }));
  await consolidateDomains(root, domains, options);
  for (const app of Object.values((await apps("microscopy")).demo.apps)) {
    assert.deepEqual([app.sha256, app.size], [digest, 1234]);
  }
});

test("a malformed checksums.json stops the run before any catalog is written", async () => {
  const { root, apps } = await fixture();
  await writeFile(join(root, "checksums.json"), JSON.stringify({ [title]: { sha256: "no" } }));
  await assert.rejects(consolidateDomains(root, domains, options), /Invalid checksums\.json/);
  await assert.rejects(apps("neuroimaging"), /ENOENT/);
});

test("the checksums command records the checked-out releases' signed images", async () => {
  const { root, apps } = await fixture();
  const { fetchImpl } = bucket({ [title]: statement() });
  const result = await recordChecksums(root, domains, { fetchImpl, verify: verifier().verify });
  assert.deepEqual(result.added, [title]);
  assert.deepEqual(result.unsigned, ["plain_2.0_20260921"]);
  assert.deepEqual(JSON.parse(await readFile(join(root, "checksums.json"), "utf8")),
    { [title]: { sha256: digest, source: "promotion" } });
  await consolidateDomains(root, domains, options);
  assert.equal((await apps("microscopy")).demo.apps["viewerGUI-demo 1.0"].sha256, digest);
});
