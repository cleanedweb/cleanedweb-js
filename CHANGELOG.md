# Changelog

All notable changes to this package are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package follows
[Semantic Versioning](https://semver.org/). Until 1.0.0, a minor release can change the API.

## [Unreleased]

### Added

- `schedules.testAlert` calls `POST /v1/schedules/test`: one test message to Slack or a schedule's webhook.
- `notify_slack`, `skip_seen` and `newest_first` on schedule alert types, and `delivery_problems` on a schedule.
- `alert_channels` on the schedule list: the alert fields that can send a message.

## [0.6.0] - 2026-12-27

### Added

- `schedules.create` takes every schedule the API runs: `every: 'minute'` with `intervalMinutes` (15, 20, 30 or 45),
  `every: 'month'` with `monthDays`, `intervalHours`, several `times` a day in a `timezone`, `weekdays` and `endsOn`.
  `atUtc` and `weekday` work as before.
- `schedules.update(id, changes)` changes when a schedule runs or what it sends, keeping its id and history.
- `notify_email` on a schedule alert, and `next_runs` on a schedule.

### Changed

- `schedules.create` no longer refuses an `every` it does not know: the server answers with the ones it accepts.

## [0.5.0] - 2026-12-17

### Added

- `catalog.filters(apiId, endpointId, { category, search, filters })` reads
  `GET /v1/catalog/public/apis/{api_id}/endpoints/{endpoint_id}/filters`: the category's subcategories and each
  category filter with its kind, allowed values with counts, range bounds and `depends_on`. Free: one live page
  read, no run. `filters` is sent as JSON text. New types `CatalogFilters`, `CatalogFilter`, `CatalogFilterValue`,
  `CatalogCategoryChild` and `CatalogFiltersParams`.

### Fixed

- Errors whose body is `{"error": {code, message, details}}` (the `/filters` refusals) now carry `code` and
  `message`, and `detail` is that object. Before, they showed only `HTTP 404`.

## [0.4.0] - 2026-12-05

### Added

- `schedules.create({ alert })`: a condition alert (`{ field, op, value }`) or a changes alert
  (`{ on: ['new', 'changed', 'removed'], fields }`), each with an optional https `notify_url`. New types
  `ScheduleAlert`, `ScheduleConditionAlert` and `ScheduleChangesAlert`. Alerts need a service with schedule
  alerts on.

- `runs.changes(runId, { against, fields, on })` reads `GET /v1/runs/{run_id}/changes`: the records that are new,
  changed in a watched field or removed since an earlier finished run, matched by the API's record identity.
  Arrays are sent comma-joined. New types `RunChanges`, `RunChangeEvent`, `RunFieldChange`, `RunChangeCounts`,
  `RunChangeType` and `RunChangesOptions`. Needs a service release that has the route.

## [0.3.0] - 2026-12-01

### Added

- `apis`: build an API from a URL: `create`, `resume`, `getBuild`, `getDraft`, `createMany`. Drives the
  key-authorized builder routes on the console origin (new `appUrl` option, default
  `https://app.cleanedweb.com`): preview, inspection, create, build job, then `sourceId`, `version` and
  `schema`. Waiting only reads: the create request is sent once and `draftId` / `jobId` are the resume
  handles. `pollTimeoutMs` returns the unfinished build; `createMany` waits out the hourly preview limit.
  New `Build` and `Draft` types, `BuildFailedError` (`code`, `reason`, `stage`), `PreviewLimitError`
  (a `RateLimitError` with `limitCause`, `limit`, `retryAfter`) and `ScopeRequiredError` (a
  `PermissionError` naming `missingScopes`). Needs a key with the `discover` and `build` scopes.
- `schedules`: `create`, `list`, `get`, `pause`, `resume`, `delete` against `/v1/schedules`, with
  idempotency keys (`schedule.replayed`, `schedule.idempotencyKey`), plus `runs` and `newRecords`.
  `schedule_idempotency_conflict` maps to `IdempotencyConflictError`.
- Only new records, on the client: `SeenStore` with a pluggable `SeenBackend` (in memory by default, so
  it works in browsers and workers), `sources.run(..., { newOnly })` and `schedules.newRecords`. Identity
  is the contract's `record_identity_path(s)`, else a hash of the record. Runs are still billed for every
  record they deliver.
- `runs.iter` follows `next_cursor` across run list pages.

### Changed

- `Run` types `created_at`, `started_at` and `finished_at` as `string | null` (they were `unknown`);
  `source_id` and `definition_version` were already carried.
- `catalog.find({ site })` matches the catalog site's new optional `aliases` hosts as well as its
  `domain`, so `seek.com.au` finds an API whose domain is `au.seek.com`. A dotted `site` matches on
  host boundaries only (never `notseek.com.au`); a name without a dot still matches by substring.
  `CatalogSite` gains `aliases?: string[] | null`.
- Build and test tooling moved to vitest 5, tsup 9, eslint 10 and TypeScript 6.0, which need Node 22 or
  later. The package still runs on Node 18 or later; CI loads the built package on Node 18 and 20.

## [0.2.0] - 2026-11-23

### Added

- `cleanedweb/ai-sdk`: Vercel AI SDK tools `findApi`, `getApi` and `runApi`, and `cleanedwebTools()`
  for all three. `findApi` ranks catalog APIs by topic words and wanted fields; `getApi` returns
  inputs, output fields and saved sample records; `runApi` runs an endpoint (default 20 records) and
  reports whether the result passes the acceptance checks. Works with AI SDK 5, 6 and 7; `ai` is an
  optional peer dependency, so the core SDK keeps zero runtime dependencies.

## [0.1.1] - 2026-11-21

### Changed

- Published from GitHub Actions through npm trusted publishing, with provenance. No code changes.
- README installs from npm.

## [0.1.0] - 2026-11-21

First release on npm.

### Added

- `CleanedWeb` client with `catalog`, `runs` and `sources`. Zero runtime dependencies; uses the global `fetch`.
- `catalog.list`, `iterate`, `get` (by `api_id` or slug), `contract`, `index` and `find` (client-side filter by site and fields). Anonymous: no API key is sent.
- `catalog.run` and `catalog.result`: required `Idempotency-Key` (generated and returned), `202` handling that reads `/result` with the same key after `Retry-After`, `wait: false`, `onProgress`, `AbortSignal`, major pinning with `version`.
- `runs.get`, `items` (async iterator over cursor pages, following a running run), `itemsPage`, `pages`, `result`, `abort` and `list`.
- `sources.run` and `sources.start` for private source APIs.
- Typed errors: `AuthenticationError`, `PermissionError`, `InsufficientCreditError`, `UsageBudgetExceededError`, `RateLimitError`, `VersionConflictError`, `IdempotencyConflictError`, `NotFoundError`, `ValidationError`, `ServerError`, `RunFailedError`, plus connection, timeout, abort and configuration errors. Errors carry the idempotency key and run id.
- Bounded automatic retries (same idempotency key) for lost connections, `429`, `502`, `503` and `504`; a failed run is never retried.
- `isAccepted` and `assertAccepted` for the documented result checks.
- ESM and CJS builds with types. Node 18 or later.
