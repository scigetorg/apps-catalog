# AGENTS.md

Context for coding agents working in this repository. `README.md` is the
operator-facing guide; this file covers what you need to change code safely.

## What this repo is

The Neurodesk apps catalog (`Neurodesk/apps.json`), migrated from
`neurocommand`. Scheduled GitHub Actions read release metadata from configured
containers repositories (currently `NeuroDesk/neurocontainers`), generate a
per-domain catalog, publish it to a Cloudflare Worker, mint Zenodo DOIs for
container images, and commit the results back to `main`.

## Layout

```text
domains.json                 # HAND-EDITED: domains -> source_repositories + optional EESSI & launch fields (see below)
checksums.json               # SIF SHA-256s; CI adds verified ones, never changes one (see README "SIF checksums")
eessi/curation.yaml          # HAND-EDITED: curated EESSI packages -> domains, categories, safe argv launchers
<domain>/apps.json           # GENERATED Neurocontainers SIF catalog for each configured domain
<domain>/manifest.json       # GENERATED image count and source commits
<domain>/eessi.json          # GENERATED curated EESSI Lmod catalog (when domain sets eessi_stacks)
eessi/catalog.json           # GENERATED combined curated EESSI catalog across enabled domains
licenses/zenodo.json         # GENERATED Zenodo∩SPDX license IDs, served for neurocontainers-ui
scripts/workflow.mjs         # CLI: checkout | run | eessi | output-paths | eessi-output-paths | needs-consolidation | needs-eessi
scripts/catalog.mjs          # reads releases, builds catalog/manifest, license + DOI carry-over
scripts/checksums.mjs        # cosign-verifies SIF digests into checksums.json, stamps them into apps.json
scripts/backfill_checksums.mjs # manual: sharded cross-mirror (Nectar + S3) SHA-256 consensus backfill into checksums.json
scripts/eessi.mjs            # validates eessi/curation.yaml, joins EESSI metadata feed -> <domain>/eessi.json + eessi/catalog.json
scripts/cloudflare.mjs       # Worker static-asset upload + post-deploy URL verification
scripts/domains.mjs          # validates domains.json for publishing (ajv); CLI: npm run validate:domains
scripts/default_version.mjs  # bumps container defaultVersion to the release history's Latest (tag must be on Docker Hub)
scripts/zenodo_catalog.py    # DOI CLI: plan | publish
scripts/doi_license.py       # recipe license resolution against Zenodo's live license catalog
scripts/zenodo_licenses.py   # writes licenses/zenodo.json (public Zenodo API, no token)
scripts/recipe_history.py    # license = newest recipe commit declaring the image's version (local git)
scripts/doi_metadata.py      # records-API draft metadata
scripts/audit_doi_licenses.py# weekly read-only audit: Zenodo license vs apps.json -> JSON report
scripts/backfill_zenodo_rights.py # manual: rewrite verified_legacy records' rights from apps.json
test/*.test.mjs              # node:test suites (catalog, checksums, workflow, cloudflare, domains, default-version, eessi)
test/test_*.py               # unittest suites (zenodo_catalog, doi_licenses, recipe_history, backfill)
```

`.catalog-sources/<owner>/<repo>/` holds local clones of source repositories
(gitignored), created by `node scripts/workflow.mjs checkout`.

## Generated files — do not hand-edit

`*/apps.json`, `*/manifest.json`, `*/eessi.json`, `eessi/catalog.json` and `licenses/zenodo.json` are rewritten by CI. Most
commits on `main` are bot commits ("Update domain apps catalogs from container
releases", "Add published DOI metadata ..."). Fix data problems in the source
repository's recipes / release JSON, or fix the generator here. When a
code change alters output, regenerate locally rather than editing JSON by hand,
and keep unrelated regenerated diffs out of code PRs.

## Domain containers (`domains.json` → domain fields)

Each domain has one container image, which Neurodesk App launches. Its
settings are optional fields alongside `source_repositories` in `domains.json`.
The Worker serves the whole file at `/domains.json`, so adding a domain's image
or bumping its `defaultVersion` needs no app release. A domain may have no
launch fields yet.

Other readers depend on this shape. NeuroDesk/neurocontainers checks recipe
`domains` against the domain IDs and `source_repositories`
(`tools/validate_domains.py`), merges each `<domain>/apps.json` for upload and
dashboard inventories (`tools/merge_domain_catalogs.py`), and uses those
inventories plus source releases to protect images during cleanup and registry
pruning (`tools/cleanup_stale_containers.py`). A recipe `domains:` edit changes
catalog routing without rebuilding the container. Neurodesk App reads the
`schemaVersion: 1` envelope and flat launch fields; scidesktop reads each
domain's `title` and `appJsonUrl`.

- Two checks, on purpose. `readDomains` (pipeline) checks launch field names
  but not their values, so a bad value never stops catalog generation.
  `scripts/domains.mjs` validates the whole file against sciget-app's
  `domains.schema.json` in `npm test` and in `catalogAssets` before
  every deploy, so a bad edit fails the deploy and the Worker keeps the
  previous version.
- Container fields reach the app's `docker run` script and its HTML, so the
  schema only allows safe characters. The app re-validates and drops bad
  entries, falling back to its last good copy; CI exists to stop the bad edit
  first.
- No two domains may share a `containerName` (their containers would collide
  in the app); `domainsErrors` checks this, since JSON Schema cannot.
- Never change an existing container's `containerName`, `volumeMount` or
  `defaultStorageMount`: users' running containers and home volumes are found
  by those names.
- The schema is not stored here. `scripts/domains.mjs` fetches
  `src/main/config/domains.schema.json` from the app repository
  (`DOMAINS_SCHEMA_URL` in that file: `scigetorg/sciget-app`, branch `master`).
  Override with `DOMAINS_SCHEMA_FILE` for a local copy or the
  `DOMAINS_SCHEMA_URL` env var for another ref. That file's source of truth is
  `containerCatalogSchema.ts`, whose tests check the two match. A fetch
  failure fails validation, so nothing is published, and the nightly catalog
  deploy fails with it. Change the app's schema first; a new domain-level
  field must also be added to `readDomains`.
- After a consumer release, a breaking change bumps `schemaVersion`; old apps
  then ignore the file and keep their cache. A new optional launch field
  needs no bump (old apps drop unknown fields), but add it to the app's schema
  first or CI rejects it. Use
  `minAppVersion` on a container that only newer apps can launch.

## Key rules encoded in the code

- Domain IDs: lowercase slug, letters/digits/single hyphens, starts with a
  letter, at most 64 characters. Stable even if the source repo is renamed;
  Neurodesk App identifies the domain's container by this ID.
- A source recipe declares `domains: [...]` in `recipes/<recipe>/build.yaml`;
  retired recipes declare them in `workflows/retired_recipes.yaml` in the
  source repo. Every release must resolve to a declared domain, and the source
  must be listed under that domain in `domains.json`.
- `source_repositories` must be an array (the old single `source-repository`
  command is retired and throws).
- Duplicate app or image identities across repositories fail generation.
- Each app carries the exact SIF `image` name (GUI launchers included).
  `show_in_menu` / `show_in_applist` appear only if the release JSON sets them.
  The catalog omits a `domains` field (the path implies it).
- `sha256` (and `size`) come only from `checksums.json`. Never add them to
  `ALLOWED_APP_KEYS`: a release file could then vouch for its own image.
  Consolidation looks records up by `<image>_<build date>`, so every entry of
  an image gets the same value; `sciget` rejects a catalog where they differ.
- Each app carries `architecture`. The release's value wins. Without one, a name
  with `arm64` or `aarch64` gives `aarch64`, and any other name gives `x86_64`.
- Tool-level `citation` and `description` come from the source repository's
  own `tools/generate_apps_json.py`. In CI (`consolidate.yml`), that external
  script runs in an isolated, secret-free `tool-text` job (`permissions: contents: read`,
  no persisted credentials, no caches) and passes validated JSON via artifact to
  `prepare`, which never executes external source-repo code (locally pass
  `--tool-text-file` or `--allow-source-generator`). Only `citation` and
  `description` are taken from its output, by tool key; a source without that
  script contributes none, and if it fails the run warns and keeps the
  published text.
- `checkout` clones with `-c core.symlinks=false`; `prepare` checks out the
  exact commits recorded by `tool-text`, and `publish-dois.yml` runs
  `checkout --from-manifests` so recipe history is bound to the prepared
  catalog's manifest commits.
- Incoming release JSON app entries are allowlisted and have `license` /
  `license_details` stripped in `buildCatalog` so release JSON cannot bypass
  recipe-history license provenance.
- `scripts/domains.mjs` enforces a local regex safety floor in `domainsErrors`
  for `docker run` / HTML / URL fields in addition to validating against the
  remote `domains.schema.json`.
- Privileged Python workflows install hash-pinned dependencies from
  `requirements.lock` (`--require-hashes --only-binary :all:`), and all GitHub
  Actions are pinned to commit SHAs (managed by Renovate). Production jobs run
  under `main`-only GitHub Environments (`cloudflare-production`,
  `zenodo-production`, `zenodo-backfill`).
- When the generator gives no `description`, the recipe's is used: the
  `build.yaml` `readme`, else `README.md`: the text after the `## name/version ##`
  title up to the first usage section, with `{{ context.* }}` rendered from
  `name`, `version` and scalar `variables` (`describeReadme`). A tool may also
  carry `openrecon: true` (the recipe directory has an `OpenReconLabel*.json`).
  Both come from the current recipe, so retired recipes have neither.
  neurodesk.org's application browser reads them.
- Licenses come from recipe history (`scripts/recipe_history.py`): the newest
  commit of `recipes/<recipe>/build.yaml` whose `version:` equals the release
  file name. Consolidate resolves every image on every run, and publish
  resolves the same way; both need full-history source clones. Only the
  `tool-text` job, which reads just `HEAD`, runs `checkout --depth 1`.
  Consolidate resolves all titles in one pass and shares the result across
  domains. Versions are read with `yaml.BaseLoader`, so `1.10`
  stays a string, and commits with invalid YAML are skipped. The stored
  `apps.json` license is kept only when history has no license for the
  version. Custom terms (`license_terms.is_custom_term`) are listed in
  `license` by their `name` (`license_terms.license_label`) and keep their name and
  URL in `license_details`; `rights_from_catalog` accepts the name or the older
  `other-*`/`LicenseRef-` form, and `rights_from_catalog` refuses to turn such
  terms into IDs. No registry (GHCR/Docker Hub) or OCI label is used.
- Recipes are read as plain YAML, so `RecipeHistory.license` renders Jinja in
  `copyright` (`license_terms.render_copyright`) before catalog/plan/publish use
  it. Only `{{ context.<key> }}` / `{{ <key> }}` with `version`, `name` or a
  top-level scalar `variables` key is supported (e.g. `.../blob/v{{ context.version }}/LICENSE`);
  anything else is a license error, and neurocontainers' validation rejects it.
- Never borrow a license from another version of a tool: licenses change
  between versions. An image with no recipe license for its version and none
  stored stays unlicensed (logged by the catalog run).
- Retiring an image = deleting its release JSON upstream; there is no
  `retired-images.json` any more. Deleting the last release produces an empty
  catalog. Cleanup is time-based: neurocontainers' `cleanup-stale-containers`
  (11:25 UTC) deletes SIFs absent from apps.json, releases and CVMFS once
  they are older than 7 days.
- DOI publication validates the license from recipe history and fails if
  `apps.json` licenses disagree; the plan skips images with no recipe license
  for their version, and images whose SIF is absent from the bucket
  (`sif_reason`: HEAD answers 403/404, e.g. release JSON left by a recipe rename;
  fix by deleting that release JSON upstream). Entries that state no license is known
  (`license_terms.declares_no_license`: NOASSERTION, NONE, unknown, "no license
  published" names) add no `rights`; an image with only those is published
  without `rights` (verified on sandbox Zenodo), and `build_metadata` omits the
  key. An empty `license` list in apps.json is still skipped. A legacy
  `cc-by-4.0`/`other-*` record for such an image is `verified_legacy`, and the
  backfill clears it. The weekly audit
  compares each Zenodo record with apps.json only (no recipe calls),
  using `doi_license.same_rights`. A Zenodo failure must not block catalog updates.
- `licenses/zenodo.json` lists Zenodo license IDs that are also non-deprecated
  SPDX IDs in Python `packaging` (what the neurocontainers builder accepts), in
  SPDX casing, plus `deprecated_aliases` from `DEPRECATED_SPDX`. The
  neurocontainers-ui editor fetches it from the Worker and treats anything else
  as a custom license. DOI publication still validates against Zenodo live.
  A Cloudflare deploy replaces every asset, so `catalogAssets` always ships
  this file with the catalogs; never publish it on its own.
- The Worker serves every JSON asset compact, whatever the committed file's
  indentation (`domains.json` alone is published byte for byte), with
  `Cache-Control: public, max-age=300,
  stale-while-revalidate=3600`, so a browser may show a catalog up to that old.
- Zenodo is used through its records API (InvenioRDM). Always send
  `User-Agent: doi_license.USER_AGENT` (from some networks, GitHub's AWS
  `us-west-2` runners among them, Zenodo answers 403 to library defaults) and
  `Accept: application/vnd.inveniordm.v1+json` (otherwise `/api/user/records`
  answers in the legacy format with one license and no `pids`), write `rights`
  in bare form (`{id}` or `{title, link}`; Zenodo rejects its own expanded
  entries), and treat a non-empty `errors` list on a draft write as a failure
  even though the HTTP status is 200/201.
- EESSI tools on `/cvmfs/software.eessi.io` are EasyBuild Lmod modules, not
  Neurocontainers SIF images. Never mix EESSI entries into `<domain>/apps.json`
  (which drives Zenodo DOIs, license audits, and `neurocontainers` cleanup).
  Instead, `scripts/eessi.mjs` validates `eessi/curation.yaml` strictly and
  joins it with EESSI's `eessi_api_metadata_software.json` feed to generate
  sibling `<domain>/eessi.json` catalogs (for domains with `eessi_stacks` in
  `domains.json`) plus `/eessi/catalog.json`, selecting the newest CPU build per
  package per stack (with optional `gpu: optional|only`, `version_pattern`, or
  `pin` overrides). `scripts/cloudflare.mjs` derives sciget's module catalogs,
  `/eessi/<stack>/catalog.json` and `apps.json`, from `eessi/catalog.json` at
  publish (`moduleCatalog` in `scripts/eessi.mjs`; CPU builds, and GPU builds
  as `<version>-cuda` with `"gpu": "cuda"`; graphical apps as the entry's
  `launchers`, `{label, exec}` with exec joined by spaces; never
  committed); consolidation runs the same check so a build sciget would refuse
  fails softly there instead of at deploy. Every EESSI catalog sets `explicitSelectionRequired: true`
  so Neurocontainers stay default and EESSI requires explicit selection. Feed
  fetches in `consolidate.yml` run with `--fail-soft` (keeping committed
  `eessi.json` files on upstream outage) and EESSI-only refreshes do not trigger
  `publish-dois.yml`. An EESSI-only domain (`source_repositories: []` with
  non-empty `eessi_stacks`) still gets an empty `{}` `apps.json` so
  `neurocontainers/tools/merge_domain_catalogs.py` never hits a missing file,
  and `scripts/zenodo_catalog.py` asserts that `apps.json` is `{}`.

## Workflows (`.github/workflows/`)

Preparation, Cloudflare deployment, and DOI publication serialize independently
in `apps-catalog-prepare`, `apps-catalog`, and `zenodo-doi-publication`.

| Workflow | Trigger | Does |
| --- | --- | --- |
| `consolidate.yml` | every 6h (`01:15`, `07:15`, `13:15`, `19:15` UTC), manual, push to `main` touching `domains.json` or `eessi/curation.yaml` | Record signed SIF checksums (a verification failure fails `checksum-status`, not publication), prepare every domain (`apps.json` + fail-soft `eessi.json` / `eessi/catalog.json`), refresh the license list (failure keeps the old file), commit outputs, then deploy the prepared revision. EESSI-only pushes skip container checkout and `publish-dois.yml`; scheduled runs only invoke `publish-dois.yml` on the daily `01:15` UTC tick. |
| `publish-dois.yml` | called after full preparation (`01:15` UTC daily schedule, manual, or non-EESSI-only push), manual | Python tests → plan every missing licensed image (others skipped and listed; `limit` input for a smoke test) into ≤6 batches (`PUBLISH_JOBS`) → matrix publish, 6 in parallel, no new upload after 5 h (skipped when nothing is missing) |
| `audit-doi-licenses.yml` | Sundays 05:00 UTC, manual | read-only audit, uploads JSON artifact |
| `audit-checksums.yml` | Sundays 06:00 UTC, manual | read-only audit: `node scripts/workflow.mjs checksums --recheck` re-verifies all `promotion` digests against live S3 cosign signatures |
| `backfill-zenodo-rights.yml` | manual only | dry run by default; `apply` edits `verified_legacy` records' license list (same DOI) |
| `backfill-checksums.yml` | manual only | sharded cross-mirror (Nectar + S3) SHA-256 verification of unsigned SIFs; dry run by default, `apply` opens a PR updating `checksums.json` |
| `sync-default-version.yml` | daily 03:40 UTC, manual | bump `defaultVersion` to the `releaseHistoryUrl` Latest once on Docker Hub → `npm test` → open PR (merge triggers consolidate) |
| `test.yml` | PRs and code pushes to `main` (incl. `domains.json`) | `npm test` + Python unittest, no secrets |

Never add `pull_request` triggers to workflows that receive `ZENODO_TOKEN`:
`publish-dois` mints permanent production DOIs.

Secrets/vars: `ZENODO_TOKEN` (production zenodo.org, deposit:write +
deposit:actions), `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, optional
`CLOUDFLARE_WORKER_NAME` (default `apps-json`), `GITHUB_TOKEN`.

## Commands

Node.js 24 (ESM, only dependency is `yaml`); Python 3.11 with `requests` and
`pyyaml>=6.0.2` (consolidate also needs `packaging`, `jinja2` and `attrs` for
the source generator).

```bash
npm ci
npm test                                            # all node:test suites
python -m unittest discover -s test -p 'test_*.py'  # Python DOI tests

node scripts/workflow.mjs checkout                  # clone sources (network)
npm run consolidate                                 # regenerate every domain
node scripts/workflow.mjs output-paths              # files CI commits
python -m scripts.zenodo_catalog plan --catalog-root .
```

Run Python scripts as modules (`python -m scripts.<name>`) from the repo root.

## Things that touch production — ask first

- `npm run publish:cloudflare` updates the public Worker.
- `python -m scripts.zenodo_catalog publish` mints permanent production DOIs.
- `python -m scripts.backfill_zenodo_rights --apply` edits published production records.

Tests must not hit the network; existing tests stub `fetch`/`requests`. The
one exception is the domains schema: `domains.test.mjs` and
`cloudflare.test.mjs` fetch it from the app repository (set
`DOMAINS_SCHEMA_FILE` to run them offline).
Follow that pattern when adding tests.
