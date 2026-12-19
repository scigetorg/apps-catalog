import Ajv from "ajv";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { RESERVED_DOMAIN_IDS, STACK_ID } from "./eessi.mjs";

// domains.json is published for Neurodesk App. Each domain has one container
// image, described by optional fields alongside source_repositories, which the app fetches
// to know what it can launch. readDomains (workflow.mjs) checks only what the
// catalog pipeline needs; this file checks the whole document against the
// app's JSON Schema before it is published. The app re-validates every
// container with the same rules (neurodesk-desktop
// src/main/config/containerCatalogSchema.ts) and drops what fails, so this
// check exists to stop a bad edit before it is published, not after.
//
// The schema lives only in neurodesk-desktop and is fetched from there, so the
// two repositories cannot drift apart. DOMAINS_SCHEMA_FILE points at a local
// copy instead (offline work, or testing a schema change before it is merged);
// DOMAINS_SCHEMA_URL points at another branch or fork.

export const DOMAINS_PATH = "domains.json";
export const DOMAINS_SCHEMA_URL =
  "https://raw.githubusercontent.com/scigetorg/sciget-app/master/src/main/config/domains.schema.json";
const SCHEMA_FETCH_TIMEOUT_MS = 15000;
const MAX_SCHEMA_BYTES = 1024 * 1024;
// Local defense-in-depth floor for fields reaching docker run / HTML even if
// the remote schema is unexpectedly loosened.
const SAFE_REGISTRY = /^[a-z0-9][a-z0-9.-]*(?:\/[a-z0-9._-]+)+$/i;
const SAFE_DOCKER_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_HTTPS_URL = /^https:\/\/[^\s"'<>`\\\x00-\x1f\x7f]+$/;
const SAFE_DISPLAY_TEXT = /^[^<>&"'\x00-\x1f\x7f]+$/;

let compiled;

export async function loadSchema(env = process.env, fetchImpl = fetch) {
  if (env.DOMAINS_SCHEMA_FILE) {
    return JSON.parse(await readFile(env.DOMAINS_SCHEMA_FILE, "utf8"));
  }
  const url = env.DOMAINS_SCHEMA_URL || DOMAINS_SCHEMA_URL;
  if (typeof url !== "string" || !url.startsWith("https://")) {
    throw new Error(`DOMAINS_SCHEMA_URL must use https://: ${url}`);
  }
  let response;
  try {
    response = await fetchImpl(url, {
      signal: AbortSignal.timeout(SCHEMA_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Could not fetch the domains schema from ${url}: ${error.message}`);
  }
  if (!response.ok) {
    throw new Error(
      `Could not fetch the domains schema from ${url}: HTTP ${response.status}`,
    );
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_SCHEMA_BYTES) {
    throw new Error(`The domains schema at ${url} exceeds ${MAX_SCHEMA_BYTES} bytes`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`The domains schema at ${url} is not valid JSON: ${error.message}`);
  }
}

async function validator() {
  if (!compiled) {
    // Fails closed: without the schema nothing is validated, so nothing is
    // published and the Worker keeps serving the previous files.
    compiled = new Ajv({ strict: true, allErrors: true }).compile(
      await loadSchema(),
    );
  }
  return compiled;
}

/**
 * Validation errors for a parsed domains.json; empty if valid. Besides the
 * schema, no two domains may share a containerName (their containers would
 * collide in the app), and EESSI cross-field invariants are enforced here.
 */
export async function domainsErrors(document, { schema } = {}) {
  const validate = schema
    ? new Ajv({ strict: true, allErrors: true }).compile(schema)
    : await validator();
  if (!validate(document))
    return validate.errors.map(
      ({ instancePath, message }) => `${instancePath || "/"} ${message}`,
    );
  const errors = [];
  const owners = new Map();
  for (const [id, domain] of Object.entries(document.domains)) {
    if (RESERVED_DOMAIN_IDS.has(id)) {
      errors.push(`/domains/${id} is a reserved domain ID`);
    }
    const hasRepos = Array.isArray(domain.source_repositories) && domain.source_repositories.length > 0;
    const hasEessi = Array.isArray(domain.eessi_stacks) && domain.eessi_stacks.length > 0;
    if (!hasRepos && !hasEessi) {
      errors.push(`/domains/${id} must declare non-empty source_repositories or eessi_stacks`);
    }
    if (domain.eessiCatalogUrl && !hasEessi) {
      errors.push(`/domains/${id}/eessiCatalogUrl requires non-empty eessi_stacks`);
    }
    if (domain.eessi_stacks !== undefined) {
      if (!Array.isArray(domain.eessi_stacks) || !domain.eessi_stacks.length ||
          domain.eessi_stacks.some((stack) => typeof stack !== "string" || !STACK_ID.test(stack)) ||
          new Set(domain.eessi_stacks).size !== domain.eessi_stacks.length) {
        errors.push(`/domains/${id}/eessi_stacks must list unique YYYY.MM stacks`);
      }
    }
    if (domain.registry !== undefined &&
        (typeof domain.registry !== "string" || !SAFE_REGISTRY.test(domain.registry))) {
      errors.push(`/domains/${id}/registry fails local safety pattern`);
    }
    for (const field of ["defaultVersion", "containerName", "volumeMount", "defaultStorageMount"]) {
      const value = domain[field];
      if (value !== undefined && (typeof value !== "string" || value === "." || value === ".." ||
          !SAFE_DOCKER_TOKEN.test(value))) {
        errors.push(`/domains/${id}/${field} fails local safety pattern`);
      }
    }
    for (const field of ["title", "description"]) {
      const value = domain[field];
      if (value !== undefined && (typeof value !== "string" || !SAFE_DISPLAY_TEXT.test(value))) {
        errors.push(`/domains/${id}/${field} contains disallowed characters`);
      }
    }
    for (const field of ["appJsonUrl", "eessiCatalogUrl", "releaseHistoryUrl"]) {
      const value = domain[field];
      if (value !== undefined && (typeof value !== "string" || !SAFE_HTTPS_URL.test(value))) {
        errors.push(`/domains/${id}/${field} must be a safe https:// URL`);
      }
    }
    for (const field of ["remoteUrl", "downloadUrls"]) {
      const list = domain[field];
      if (list !== undefined && (!Array.isArray(list) ||
          list.some((value) => typeof value !== "string" || !SAFE_HTTPS_URL.test(value)))) {
        errors.push(`/domains/${id}/${field} must contain only safe https:// URLs`);
      }
    }
    if (!domain.containerName) continue;
    const owner = owners.get(domain.containerName);
    if (owner)
      errors.push(
        `/domains/${id}/containerName ${domain.containerName} is already used by ${owner}`,
      );
    else owners.set(domain.containerName, id);
  }
  return errors;
}

/**
 * Read <root>/domains.json and validate it for publishing. Returns its bytes;
 * throws when it is not valid JSON or fails validation.
 */
export async function readPublishedDomains(root, options) {
  const bytes = await readFile(join(root, DOMAINS_PATH));
  let document;
  try {
    document = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`${DOMAINS_PATH} is not valid JSON: ${error.message}`);
  }
  const errors = await domainsErrors(document, options);
  if (errors.length)
    throw new Error(`${DOMAINS_PATH} is invalid:\n  ${errors.join("\n  ")}`);
  return bytes;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await readPublishedDomains(process.cwd());
    console.log(`${DOMAINS_PATH} is valid`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
