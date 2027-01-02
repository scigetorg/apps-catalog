# Neurodesk apps catalog

This directory is the root of the future public `Neurodesk/apps.json` GitHub
repository. The container-backed domains are `neuroimaging`, `microscopy`, `datascience`,
`dermatology`, `preclinical`, `molecular-imaging`, `genomics`, `omop`, and `ecology` (sourced from `Neurodesk/neurocontainers`), alongside EESSI-only domains `molecular-modelling`, `engineering`, and `astronomy`.
Catalogs are generated from configured source repositories; edit their recipe
metadata and release files, not generated `apps.json` files.

## Workflows

```
                     neurocontainers repo                      Zenodo (production)
                (releases/*.json, recipes/*/build.yaml)
                              │
 ┌─ consolidate.yml ── 6-hourly 01:15/07:15/13:15/19:15 UTC, manual, or push ─────┐
 │  prepare: reuse existing catalogs for launch-only pushes                        │
 │  container sources (when needed or scheduled):                                  │
 │  clone sources ─► build catalog from release JSON (domains from build.yaml)     │
 │                   ├─ DOIs:     look up published records ◄──────────── Zenodo   │
 │                   └─ licenses: every image, from recipe git history             │
 │                                → newest commit declaring its version            │
 │  ─► write <domain>/apps.json + manifest.json                                    │
 │  ─► refresh licenses/zenodo.json from Zenodo ∩ SPDX (failure keeps old file)    │
 │  EESSI sources (when needed or scheduled):                                      │
 │  validate eessi/curation.yaml ─► join EESSI metadata feed (fail-soft on outage) │
 │  ─► write <domain>/eessi.json + eessi/catalog.json (+ empty apps.json for       │
 │     EESSI-only domains so neurocontainers merge never sees a missing file)      │
 │  ─► commit + push main                                                          │
 │  deploy: validate and publish the prepared commit to Cloudflare                 │
 └─────────────────────────────────────────────────────────────────────────────────┘
                              │ after full preparation (01:15 UTC daily schedule,
                              │ manual, or non-EESSI-only push)
                              ▼
 ┌─ publish-dois.yml ── called with the prepared commit, or run manually ─────────┐
 │  plan:    unit tests ─► licensed images in apps.json with no Zenodo record      │
 │           ─► split into ≤ 6 batches (none missing → stop)                       │
 │  publish: 6 parallel jobs, per image:                                           │
 │           recipe-history license == apps.json license?                          │
 │             no  ─► log FAILED, continue with the next image                     │
 │             yes ─► Zenodo draft ─► stream S3 SIF ─► publish ─────────► DOI      │
 │  (the DOI enters apps.json at the next full consolidation)                      │
 └─────────────────────────────────────────────────────────────────────────────────┘

 ┌─ sync-default-version.yml ── daily 03:40 UTC ──────────────────────────────────┐
 │  releaseHistoryUrl "Latest" newer than defaultVersion and tag on Docker Hub?    │
 │  ─► rewrite domains.json ─► npm test ─► open PR (merge triggers consolidate)    │
 └─────────────────────────────────────────────────────────────────────────────────┘

 ┌─ audit-doi-licenses.yml ── Sundays 05:00 UTC (read-only) ──────────────────────┐
 │  list Zenodo records ─► keep software records whose title is in apps.json       │
 │  ─► Zenodo licenses vs apps.json licenses (all of them, any order)              │
 │        verified │ verified_legacy │ mismatch │ no_catalog_license               │
 │  ─► JSON report artifact; job fails on any mismatch                             │
 └─────────────────────────────────────────────────────────────────────────────────┘
```

On a domain push, preparation regenerates if any configured domain lacks
`apps.json` or `manifest.json`, or its manifest lists different source
repositories. Other domain edits deploy the committed catalogs immediately.
Scheduled and manual runs always regenerate. Preparation, Cloudflare deployment,
and DOI publication each have their own queue. A failed Cloudflare job can be
retried independently. A retry skips publication if its deployment inputs have
changed on `main`.

The `Test` workflow
(not shown) runs the unit tests on pull requests and code pushes; it does not
run on the bot's PRs (GitHub skips workflows for PRs opened with
`GITHUB_TOKEN`), which is why the bot runs `npm test` itself.

## Naming and layout

A **domain ID** is a stable lowercase slug: letters, digits, and single
hyphens, beginning with a letter. Examples are `neuroimaging` and
`microscopy`. The ID is the directory name in the catalog repository.
Keep it stable when a containers repository is renamed. Tool and app names
remain scoped inside each domain's `apps.json`.

`domains.json` maps each ID to a `source_repositories` list in
`owner/repository` form, optional EESSI fields (`eessi_stacks` and
`eessiCatalogUrl`), and optionally the launch fields Neurodesk App uses for
that domain (see [Domain containers](#domain-containers)). `source_repositories`
must be non-empty unless `eessi_stacks` is set (an EESSI-only domain still gets
an empty `{}` `<domain>/apps.json` and zero-entry `manifest.json` so
`NeuroDesk/neurocontainers`'s `tools/merge_domain_catalogs.py` never hits a
missing file). Before adding `eessi_stacks` or `eessiCatalogUrl` to
`domains.json`, update `scigetorg/sciget-app`'s `domains.schema.json` first, as
`scripts/domains.mjs` validates `domains.json` fail-closed against that schema.
It is the allowed domain list. A source recipe declares
`domains: [neuroimaging]` in `recipes/<recipe>/build.yaml`; retired recipes
declare domains in `workflows/retired_recipes.yaml`. Every release must resolve
to one of those declarations. The source must be listed for every domain it
declares.

```text
domains.json
neuroimaging/apps.json       # generated catalog
neuroimaging/manifest.json   # generated image count and source commits
microscopy/apps.json         # generated after its source is configured
microscopy/manifest.json     # generated
datascience/apps.json       # generated catalog
datascience/manifest.json   # generated image count and source commits
dermatology/apps.json       # generated catalog
dermatology/manifest.json   # generated image count and source commits
preclinical/apps.json       # generated catalog
preclinical/manifest.json   # generated image count and source commits
molecular-imaging/apps.json     # generated catalog
molecular-imaging/manifest.json # generated image count and source commits
genomics/apps.json              # generated catalog
genomics/manifest.json          # generated image count and source commits
omop/apps.json                  # generated catalog
omop/manifest.json              # generated image count and source commits
ecology/apps.json               # generated catalog
ecology/manifest.json           # generated image count and source commits
molecular-modelling/eessi.json  # generated EESSI-only catalog (+ empty apps.json/manifest.json)
engineering/eessi.json          # generated EESSI-only catalog (+ empty apps.json/manifest.json)
astronomy/eessi.json            # generated EESSI-only catalog (+ empty apps.json/manifest.json)
```

To add a domain, merge its entry in `domains.json` first. Wait for the catalog
workflow to generate its files and deploy `/<domain>/apps.json`, then merge
upstream recipes that declare it. A domain with no matching releases starts
with an empty catalog.

### Who reads `domains.json`

- **NeuroDesk/neurocontainers** validates each active and retired recipe's
  `domains: [...]` against the top-level `domains` map and checks that each
  domain's `source_repositories` allows `NeuroDesk/neurocontainers`
  (`tools/validate_domains.py`). A recipe's `domains:` controls where this
  catalog publishes it. Changing that field is a catalog change and does not
  require a new container build (`workflows/ONE_PR_RELEASES.md`).
- Neurocontainers workflows use each domain ID to read `<domain>/apps.json`
  and merge the catalogs into inventories for uploads and dashboard status
  (`tools/merge_domain_catalogs.py`). Storage cleanup and registry pruning use
  those inventories to keep published images. Cleanup also reads the listed
  source repositories' releases so images awaiting catalog publication are
  protected (`tools/cleanup_stale_containers.py`).
- **Neurodesk App** reads a `schemaVersion: 1` envelope with a `domains` map.
  Each domain ID has `source_repositories` and optional launch fields at the
  same level: `title`, `description`, `registry`, `defaultVersion`,
  `containerName`, `volumeMount`, `defaultStorageMount`,
  `releaseHistoryUrl`, `remoteUrl`, `appJsonUrl`, `downloadUrls`, `tags`, and
  `minAppVersion`. The app validates launch fields before using them.
- **scidesktop** reads each domain's `title` and `appJsonUrl` from this file.

## Consolidation rules

Each domain's `apps.json` contains releases from configured repositories whose
current recipe or retirement metadata names that domain. All versions move
together when a declaration changes. A recipe may name multiple domains. The
generated catalog omits the `domains` field because its path identifies the
domain. Duplicate app or image identities across repositories fail generation.
Each generated app carries the exact `image` name of its SIF, including GUI
launchers whose release has no primary app entry.
`show_in_menu` and `show_in_applist` appear only when release JSON explicitly
supplies them, at the app or release level. Existing license values follow the
same image build across domain moves. DOI values follow the same build when a
Zenodo lookup is unavailable.

Deleting a release JSON retires that version from the next catalog while
retaining other versions. Deleting the last release produces an empty catalog.
`manifest.json` records the image count and source commits.

### Where citations and descriptions come from

A tool entry may carry `citation` and `description` strings next to `apps`
and `categories`. The source repository decides them. When it ships
`tools/generate_apps_json.py`, every catalog run executes that script on the
clone (`--releases-dir`, `--output`) and copies the non-empty `citation` and
`description` of each tool in its output. neurocontainers compiles each recipe
for the release's variant and reads `structured_readme` or the readme. When the
script gives no `description`, or the source has no script, the catalog run
takes the paragraph after the recipe readme's `## name/version ##` title
instead; a source without the script gets no `citation`. If the script fails,
the run logs a warning and keeps the strings already in `apps.json`. Its Python dependencies
(`jinja2`, `attrs`, `pyyaml`, `requests`, `packaging`) are installed by the
catalog workflow; cairosvg is not needed.

### Where licenses come from

An image `<image>_<build date>` comes from `releases/<tool>/<release>.json`, and
the release file name is the recipe version. Its license is the `copyright` of
the **newest commit of `recipes/<recipe>/build.yaml` whose `version:` equals that
release** (`scripts/recipe_history.py`). The recipe is the release JSON's
`recipe`, else the tool name (`<tool>_arm64` falls back to `<tool>`); deleted
recipes are still found in history. Every catalog run resolves every image this
way. It is local git on a full clone of the source repository, with no registry
or network calls, so a license fixed in a recipe without a version bump reaches
`apps.json` on the next run, with no rebuild. The `license` list shows catalogue
IDs such as `MIT` as the ID, and custom terms (`other-*`, `LicenseRef-…`) by their
`name`, e.g. `FreeSurfer Software License Agreement`; their name and URL are also
in `license_details`. Templated values such as
`https://github.com/MASILab/PreQual/blob/v{{ context.version }}/LICENSE.md` are
rendered first, using the recipe's `version`, `name` and top-level scalar
`variables` at that commit; other Jinja is reported as a license error.

This states what the recipe declares for that version, not what the image was
built with: a build made before a license fix shows the fixed license. The
license in `apps.json` is kept when no commit declares the version or that
commit has no `copyright`. That mostly happens for images built before
2025-03-27, which came from `build.sh` recipes. An image with neither has no
license in `apps.json`; no license is borrowed from another version, because
licenses can change between versions. The catalog run logs these images.

### SIF checksums

`checksums.json` records the SHA-256 of published SIF images:

```json
{
    "demo_1.0_20270101": { "sha256": "<64 lowercase hex digits>", "source": "promotion" }
}
```

Consolidation copies a record into `sha256` on every `apps.json` entry of that
image, in every domain. `sciget` checks a download against it. This file is the
only source: release JSON with a `sha256` field is rejected.

Before consolidating, `consolidate.yml` runs
`node scripts/workflow.mjs checksums`. For each released image without a record
it reads the signature files that NeuroContainers' promotion workflow uploads
next to the SIF, and records a digest only when `cosign` confirms that
`promote-container-candidate.yml` on `main` signed both the statement naming the
digest and the digest itself. The SIF is not downloaded. An image without these
files gets no record and no `sha256`. If a signature or statement does not
verify, that image gets no record, the catalog is still published, and the
`checksum-status` job fails the run.

A record is never changed automatically. When an image is rebuilt under the same
file name, its download stops matching: check why, then remove or replace the
record in a pull request and run `consolidate.yml`.
`node scripts/workflow.mjs checksums --recheck` verifies the recorded
`promotion` digests against the current signatures and fails on a difference.

`source: "backfill"` is for an image published without signatures, whose digest
a maintainer computed from the stored file. Nothing writes such records
automatically, because they can only vouch for what the storage held at that
moment. A record may also carry `size` in bytes, which is published alongside.

### DOIs and the audit

A separate DOI workflow publishes missing SIF records to production Zenodo. The
next catalog run reads this account's published records once and adds their
DOIs to every launcher for the image. A Zenodo lookup failure leaves existing
catalog DOIs in place and does not stop catalog generation. Before publication
the workflow reads the license from recipe history the same way, validates it
against Zenodo's live license catalog, and fails if the `apps.json` licenses
differ. Images whose recipe history has no license for their version are
skipped by the plan, with the reason in its log. A recipe that states no license
is known (`NOASSERTION`, `NONE`, `unknown`, or a custom name such as "no license
published") is different: its record is published without `rights`, so Zenodo
shows no license instead of a default. `apps.json` keeps the `NOASSERTION`
label, and the source URL in `license_details`. When such an entry sits next to a
real license, only the real one is published. The DOI description links the
recipe commit for that version.

A weekly read-only audit compares each published Zenodo record's licenses with
the licenses `apps.json` lists for the same image, ignoring order and legacy ID
spellings. Records published by neurocommand's old pipeline carry one license
each, and it is often not a real statement: that pipeline sent `other-at` when it
could not read the recipe, `other-open` for a name-only entry, `other-closed` for
matlab, nothing at all when the recipe had no `copyright` (Zenodo then shows its
default, `cc-by-4.0`), and otherwise only the first license of the current recipe.
Any one-license record that differs from `apps.json` is therefore reported as
`verified_legacy` with its reason (placeholder category, Zenodo's default, a
subset of `apps.json`, or the first license of the recipe at publish time), not
as a failure, and the backfill replaces it with the licenses `apps.json` takes
from recipe history. A record with several licenses that differ from `apps.json`
can only have come from the records API, and is a `mismatch` to review. Images without
a catalog license are reported as `no_catalog_license`. Records for images
removed from the catalog are skipped. The audit uploads a JSON report and fails
on mismatches. It does not read recipes; the catalog run does that every night.
A Zenodo failure does not block catalog updates. These checks verify agreement
between the recipe, catalog, and Zenodo; they cannot determine whether the
recipe described the upstream legal terms correctly.

For DOI publication, records are created through Zenodo's records API, and
every `copyright` entry in the recipe becomes its own license on the
record. A `license` must be an ID in Zenodo's live license catalogue (deprecated
SPDX IDs such as `GPL-3.0` map to `gpl-3.0-only`). List multiple licenses as
separate `copyright` entries; an SPDX expression such as `MIT OR Apache-2.0` is
not one ID. Custom terms (a `name` only, an `other-*` category such as
`other-closed` or `other-nc`, or a
`LicenseRef-…` ID) are published under their `name` with a link to their `url`,
so they need both. `zenodo_license` is no longer used and is ignored.

## Backfill legacy license lists

Records published before the records API carry one license each. The manual
**Backfill Zenodo license lists** workflow edits the audit's `verified_legacy`
records so they list every license from `apps.json`. It changes only the
license list: the record, DOI, version and files stay the same. It is a dry run
unless `apply` is checked; `limit` and `title` narrow it. Suggested order: dry
run, then `apply` with `limit: 5`, check those records on zenodo.org, then a full
run. Re-running is safe because finished records are no longer `verified_legacy`.
Locally:

```bash
ZENODO_TOKEN=... python -m scripts.backfill_zenodo_rights --catalog-root .            # dry run
ZENODO_TOKEN=... python -m scripts.backfill_zenodo_rights --catalog-root . --apply --limit 5
```

Set `ZENODO_API_ROOT=https://sandbox.zenodo.org/api` with a sandbox token to try it there first.

## Enable the schedule

1. Create a public `Neurodesk/apps.json` repository with a `main` branch and
   place the **contents** of this directory at its root, including
   `.github/workflows/` and `neuroimaging/apps.json`. For a local checkout,
   use `cp -a catalog/apps-json-repo/. /path/to/apps.json/`.
2. Create a production `zenodo.org` access token with `deposit:write` and
   `deposit:actions` scopes, and save it as the `ZENODO_TOKEN` Actions secret in
   `Neurodesk/apps.json`. The workflow uses it to list and publish depositions.
   A sandbox Zenodo token is separate and will not work for production Zenodo.
   Each run publishes every missing SIF, newest first, split across at most 6
   parallel jobs. Images `apps.json` cannot license yet (no license, or custom
   terms without `license_details`) are skipped and listed in the plan log, not
   failed. A job starts no new upload after 5 hours, so it is not killed
   mid-upload; the rest waits for the next run.
3. Update the website's app catalog source to
   `https://apps-json.<your-workers-subdomain>.workers.dev/neuroimaging/apps.json`
   after configuring the Cloudflare publishing described below.
   Website consumers should read the catalog directly and use
   `show_in_applist` to select visible entries. The catalog workflow sends
   no dispatch event and needs no website token.
4. To smoke-test an existing committed catalog, run **Publish apps catalog DOIs**
   manually with `limit: 1` before enabling automatic runs. Check that record on zenodo.org (licenses, file, DOI)
   before the first full run, because DOIs are permanent. Check the files under `neuroimaging/` and website consumption before
   archiving `neurocommand` or disabling its old queue.

The catalog workflow runs every 6 hours at 01:15, 07:15, 13:15, and 19:15 UTC.
Scheduled DOI publication runs once daily on the 01:15 UTC tick (as well as on
manual and non-EESSI-only push runs).
The DOI license audit runs Sundays at 05:00 UTC.
The catalog workflow commits generated files using the repository `GITHUB_TOKEN`. GitHub may
disable scheduled workflows in public
repositories after a long period without activity; check that the schedule
remains enabled.

## Domain containers

Each domain has one container image, which Neurodesk App launches. Its
settings live alongside `source_repositories` in `domains.json`:
image registry, default tag, container and volume names, and remote session
URLs. The Worker serves `domains.json` at `/domains.json`, so adding a domain's
image or changing its default tag needs no app release.

```json
{
  "schemaVersion": 1,
  "domains": {
    "neuroimaging": {
      "source_repositories": ["NeuroDesk/neurocontainers"],
      "title": "neurodesk",
      "description": "Neuroimaging tools and resources ...",
      "registry": "docker.io/vnmd/neurodesktop",
      "defaultVersion": "2026-09-23",
      "containerName": "neurodeskapp",
      "volumeMount": "neurodesk-home",
      "defaultStorageMount": "neurodesktop-storage"
    }
  }
}
```

To change it, open a pull request. The `Test` workflow validates it against
neurodesk-desktop's schema, fetched from GitHub; run `npm run validate:domains`
locally. Once merged, **Consolidate apps catalog** prepares and deploys the update. Values reach the app's
container launch command and its HTML, so only safe characters are allowed: no
spaces or shell characters in names and tags, no `<`, `>`, `&` or quotes in
text, and `https://` URLs only. Set `minAppVersion` on a container that older
apps cannot launch. Each domain needs its own `containerName`. Do not rename an
existing container's `containerName`, `volumeMount` or `defaultStorageMount`:
users' containers and home volumes are found by those names.

Invalid launch fields do not stop the nightly catalog run; they fail the
Cloudflare deploy, and the Worker keeps serving the previous files.

The schema is not kept in this repository. `scripts/domains.mjs` fetches it
from the app repository (`src/main/config/domains.schema.json` on
`scigetorg/sciget-app` branch `master`, set by `DOMAINS_SCHEMA_URL`),
so a schema change is pushed there first and applies here at once. To validate
offline, or against an unmerged schema, set `DOMAINS_SCHEMA_FILE` to a local
copy (`DOMAINS_SCHEMA_URL` selects another branch or fork).

## Retire an image

Delete its versioned release JSON in the source repository. The next catalog
run removes its launchers from `apps.json`, even when it was the final release.
The DOI planner no longer selects the removed image. A previously published DOI
remains on Zenodo and is omitted from the catalog license audit.

The SIF is removed on a timer, not by an event. Neurocontainers'
`cleanup-stale-containers` runs daily at 11:25 UTC, after the 07:15 UTC catalog run,
and keeps any SIF named in a domain `apps.json`, a source release JSON, or signed
CVMFS. Unreferenced SIFs older than 7 days are deleted from Nectar and S3.

## Publish on Cloudflare Workers

The workflow commits the generated catalogs, then publishes every configured
domain as a Worker static asset at `/<domain>/apps.json` (plus `/<domain>/eessi.json`
and `/eessi/catalog.json` when domains configure `eessi_stacks`), together with
`/licenses/zenodo.json` and `/domains.json`. For each EESSI stack it also
publishes a sciget module catalog, `/eessi/<stack>/catalog.json` and its
`apps.json`, derived from `eessi/catalog.json` at publish time (CPU builds, and
GPU builds as `<version>-cuda` with `"gpu": "cuda"`; a build's graphical
apps as its `launchers`, each a label and a command; not committed), for
`sciget catalog add --append eessi-<stack> <url>` (after the container
catalogs). Every v1 EESSI catalog (`eessi.json`, `/eessi/catalog.json`) sets
`explicitSelectionRequired: true` (Neurocontainers remain default; EESSI requires
explicit selection), uses argv arrays in `exec` (`[]` means load the module in an
interactive shell / library context), and carries upstream `description` text that
HTML consumers must escape. The license list holds the license IDs a recipe can use and still get a DOI
(Zenodo's catalogue intersected with the SPDX IDs the builder accepts). The
neurocontainers-ui recipe editor reads that list; Neurodesk App reads
each domain's launch fields from `domains.json`, and invalid fields fail the deploy. If the push fails,
nothing is published. The GitHub
repository remains the source of truth. Cloudflare serves the latest deployed
catalog.

1. In Cloudflare, find your account ID and your account's `workers.dev`
   subdomain. Create an account-scoped API token with **Workers Scripts: Edit**
   permission for that account.
2. In this repository's GitHub Actions settings, add `CLOUDFLARE_API_TOKEN` as
   a secret and `CLOUDFLARE_ACCOUNT_ID` as a variable. Optionally set the
   `CLOUDFLARE_WORKER_NAME` variable; it defaults to `apps-json`.
3. Run **Consolidate apps catalog** manually. The publishing step creates or
   updates the Worker and enables its `workers.dev` address. Check
   `https://<worker-name>.<your-workers-subdomain>.workers.dev/neuroimaging/apps.json`.

The direct upload uses Cloudflare's [asset upload session API](https://developers.cloudflare.com/workers/static-assets/direct-upload/)
and uploads changed files only. Assets are served as compact `application/json`
(the committed files stay indented; `domains.json` is published as written) with
`Access-Control-Allow-Origin: *` for website clients and
`Cache-Control: public, max-age=300, stale-while-revalidate=3600`, so a browser
may show a catalog up to that old. The publishing command checks each public URL
against the generated catalog after deployment. For local publishing,
set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, then run
`npm run publish:cloudflare`. Publishing requires network access and changes the
public Worker.

## Local checks

Use Node.js 24.0.0, then run `npm ci` and `npm test`. The workflow tests run
small Python generator fixtures with `python3`. The DOI helper tests use
Python with `requests` and `pyyaml`: `python -m unittest discover -s test -p 'test_*.py'`.
The `Test` workflow runs both suites, without secrets, on pull requests and on
code pushes to `main`.
For a local consolidation of all configured domains, run:

```bash
node scripts/workflow.mjs checkout
npm run consolidate
```

The clone step writes to ignored `.catalog-sources/<repository>/` directories.
Consolidation needs `python3` with `requests`, `pyyaml`, `packaging`, `jinja2`
and `attrs`. Without `ZENODO_TOKEN` it skips the DOI lookup and keeps the DOIs
already in `apps.json`; it never mints DOIs or publishes to Cloudflare.
Discard the regenerated files (`git checkout -- neuroimaging`) unless they
belong in your change.
