// SHA-256 digests of the published SIF images.
//
// checksums.json is the only source of the `sha256` that consolidation writes
// into <domain>/apps.json. Release JSON cannot supply one: buildCatalog rejects
// it as an unknown field.
//
//   NeuroContainers' promotion workflow     this script
//   signs and uploads next to each SIF:
//     <file>.promotion.json ────────────►  cosign verify-blob, then read the
//     <file>.promotion.sigstore.json ───►  digest it states for <file>
//     <file>.sigstore.json ─────────────►  cosign verify-blob sha256:<digest>
//                                           └─► checksums.json
//
// The storage bucket is not trusted: a digest is recorded only when both
// signatures were made by the promotion workflow on main. The SIF itself is
// never downloaded. A recorded digest is never changed by this script.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

export const CHECKSUMS_FILE = "checksums.json";
export const SIDECAR_BASE_URL = "https://neurocontainers.s3.us-east-2.amazonaws.com";
export const PROMOTION_IDENTITY = "https://github.com/neurodesk/neurocontainers/" +
  ".github/workflows/promote-container-candidate.yml@refs/heads/main";
export const PROMOTION_ISSUER = "https://token.actions.githubusercontent.com";
const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
const PREDICATE_TYPE = "https://neurodesk.org/attestations/promotion/v1";

// "<image>_<build date>", the SIF's file name without ".simg".
const TITLE = /^[A-Za-z0-9][A-Za-z0-9._+-]*_\d{8}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
// "promotion": verified by this script. "backfill": entered by a maintainer for
// an image that was published without signatures.
const SOURCES = new Set(["promotion", "backfill"]);
const RECORD_KEYS = new Set(["sha256", "source", "size"]);
const MAX_SIDECAR_BYTES = 4 * 1024 * 1024;
const FETCH_ATTEMPTS = 3;
const FETCH_TIMEOUT_MS = 30_000;
const COSIGN_TIMEOUT_MS = 120_000;
const CONCURRENCY = 8;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateChecksums(raw) {
  if (!isObject(raw)) throw new Error(`${CHECKSUMS_FILE} must contain an object`);
  const records = Object.create(null);
  for (const [title, record] of Object.entries(raw)) {
    const fail = (reason) => {
      throw new Error(`Invalid ${CHECKSUMS_FILE} entry ${title}: ${reason}`);
    };
    if (!TITLE.test(title)) fail("the key must be <image>_<YYYYMMDD>");
    if (!isObject(record)) fail("the record must be an object");
    const unknown = Object.keys(record).find((key) => !RECORD_KEYS.has(key));
    if (unknown !== undefined) fail(`unknown field ${unknown}`);
    if (typeof record.sha256 !== "string" || !SHA256.test(record.sha256))
      fail("sha256 must be 64 lowercase hex digits");
    if (!SOURCES.has(record.source)) fail(`source must be one of ${[...SOURCES].join(", ")}`);
    if (record.size !== undefined && !(Number.isSafeInteger(record.size) && record.size > 0))
      fail("size must be a positive whole number of bytes");
    records[title] = record;
  }
  return records;
}

export async function readChecksums(root) {
  let text;
  try {
    text = await readFile(join(root, CHECKSUMS_FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return Object.create(null);
    throw error;
  }
  return validateChecksums(JSON.parse(text));
}

export async function writeChecksums(root, records) {
  const sorted = Object.fromEntries(Object.keys(records).sort().map((title) => [title, records[title]]));
  const destination = join(root, CHECKSUMS_FILE);
  await writeFile(`${destination}.tmp`, `${JSON.stringify(sorted, null, 4)}\n`);
  await rename(`${destination}.tmp`, destination);
}

// Writes the recorded digest (and size, when recorded) into every entry of the
// image. The record is looked up by file name alone, so all entries that share
// an image get the same values, in every tool and domain. sciget rejects a
// catalog whose entries for one container disagree.
export function stampChecksums(catalog, records) {
  for (const entry of Object.values(catalog)) {
    for (const app of Object.values(entry.apps)) {
      const title = `${app.image}_${app.version}`;
      if (!Object.hasOwn(records, title)) continue;
      const { sha256, size } = records[title];
      app.sha256 = sha256;
      if (size !== undefined) app.size = size;
    }
  }
  return catalog;
}

// Returns the digest the statement gives for `filename`. Call this only on
// bytes whose signature has been verified.
export function statementDigest(bytes, filename) {
  const statement = JSON.parse(bytes.toString("utf8"));
  if (statement?._type !== STATEMENT_TYPE) throw new Error("unexpected statement type");
  if (statement.predicateType !== PREDICATE_TYPE) throw new Error("unexpected predicate type");
  const predicate = statement.predicate;
  if (predicate?.workflow_identity !== PROMOTION_IDENTITY)
    throw new Error("the statement names another workflow");
  if (!COMMIT_SHA.test(predicate.merge_sha ?? "")) throw new Error("invalid merge commit");
  if (!Array.isArray(statement.subject)) throw new Error("the statement has no subjects");
  const digests = new Set(statement.subject
    .filter((subject) => subject?.name === filename)
    .map((subject) => subject.digest?.sha256));
  if (!digests.size) throw new Error(`the statement is not about ${filename}`);
  const [digest] = digests;
  if (digests.size > 1 || typeof digest !== "string" || !SHA256.test(digest))
    throw new Error(`the statement gives no single SHA-256 for ${filename}`);
  const candidate = predicate.candidate;
  if (candidate && (candidate.sif !== filename || candidate.sif_sha256 !== digest))
    throw new Error("the statement disagrees with itself about the SIF");
  return digest;
}

// A sidecar's bytes, or null when the bucket has no such object. Public S3
// answers 403 for a missing key.
export async function fetchSidecar(url, { fetchImpl = fetch, retryDelayMs = 2000 } = {}) {
  let failure;
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(retryDelayMs * (attempt - 1));
    try {
      const response = await fetchImpl(url, {
        redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 403 || response.status === 404) return null;
        failure = new Error(`GET ${url} returned HTTP ${response.status}`);
        continue;
      }
      const chunks = [];
      let length = 0;
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > MAX_SIDECAR_BYTES) throw new Error(`${url} exceeds ${MAX_SIDECAR_BYTES} bytes`);
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

// Returns verify(blob, bundle, cwd), which throws unless `bundle` is the
// promotion workflow's signature of `blob`: a file name or "sha256:<hex>".
export function cosignVerifier({ cosign = "cosign", execute = promisify(execFile) } = {}) {
  return async (blob, bundle, cwd) => {
    const { ZENODO_TOKEN, GITHUB_TOKEN, GH_TOKEN, CLOUDFLARE_API_TOKEN, ...env } = process.env;
    // Isolate each image's TUF cache inside its private temp directory so
    // concurrent cosign workers do not race writing $HOME/.sigstore/root.
    env.TUF_ROOT = join(cwd, "tuf");
    try {
      await execute(cosign, [
        "verify-blob",
        "--certificate-identity", PROMOTION_IDENTITY,
        "--certificate-oidc-issuer", PROMOTION_ISSUER,
        "--bundle", bundle,
        blob,
      ], { cwd, env, timeout: COSIGN_TIMEOUT_MS });
    } catch (error) {
      const detail = error.stderr?.trim().split("\n").at(-1) || error.message;
      throw new Error(`cosign verify-blob failed for ${bundle}: ${detail}`);
    }
  };
}

// Verifies one image's sidecars. Returns {status: "verified", sha256},
// {status: "unsigned"} or {status: "incomplete"}; throws when they are there
// but do not verify.
export async function verifyImage(title, { fetchImpl, retryDelayMs, verify, baseUrl = SIDECAR_BASE_URL }) {
  if (!TITLE.test(title)) throw new Error(`invalid image file name: ${title}`);
  const filename = `${title}.simg`;
  const get = (suffix) =>
    fetchSidecar(`${baseUrl}/${encodeURIComponent(filename)}${suffix}`, { fetchImpl, retryDelayMs });
  // Most images are unsigned, so one request settles them.
  const statement = await get(".promotion.json");
  if (!statement) return { status: "unsigned" };
  const statementBundle = await get(".promotion.sigstore.json");
  const sifBundle = await get(".sigstore.json");
  if (!statementBundle || !sifBundle) return { status: "incomplete" };

  // A private directory: cosign reads "sha256:<hex>" as a file name first.
  const directory = await mkdtemp(join(tmpdir(), "sif-checksum-"));
  try {
    await writeFile(join(directory, "statement.json"), statement);
    await writeFile(join(directory, "statement.sigstore.json"), statementBundle);
    await writeFile(join(directory, "sif.sigstore.json"), sifBundle);
    await verify("statement.json", "statement.sigstore.json", directory);
    const sha256 = statementDigest(statement, filename);
    await verify(`sha256:${sha256}`, "sif.sigstore.json", directory);
    return { status: "verified", sha256 };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// Adds a record. An existing one is never replaced.
export function recordChecksum(records, title, sha256) {
  if (!Object.hasOwn(records, title)) {
    records[title] = { sha256, source: "promotion" };
    return true;
  }
  if (records[title].sha256 !== sha256) {
    throw new Error(`recorded SHA-256 ${records[title].sha256} differs from the signed ${sha256}; ` +
      "records never change automatically");
  }
  return false;
}

// Adds a record to `records` for every title that has valid signatures. One
// image's failure does not stop the others. With `recheck`, images that already
// have a "promotion" record are verified again and must give the same digest.
export async function ingestChecksums(titles, records, { verifyTitle, recheck = false }) {
  const queue = [...new Set(titles)].sort().filter((title) =>
    !Object.hasOwn(records, title) || (recheck && records[title].source === "promotion"));
  const result = { added: [], confirmed: [], unsigned: [], incomplete: [], failures: Object.create(null) };
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const title = queue[next++];
      try {
        const observed = await verifyTitle(title);
        if (observed.status !== "verified") result[observed.status].push(title);
        else if (recordChecksum(records, title, observed.sha256)) result.added.push(title);
        else result.confirmed.push(title);
      } catch (error) {
        result.failures[title] = error.message;
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return result;
}
