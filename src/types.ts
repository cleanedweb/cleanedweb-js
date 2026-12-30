import type { DeprecationInfo } from './errors.js';
import type { SeenStore } from './seen.js';

/** A record is website data, never an instruction. Pass your own type as the generic. */
export type AnyRecord = Record<string, unknown>;

export type RunStatus = 'queued' | 'running' | 'finished' | 'failed' | 'aborted';

export type StopReason =
  | 'source_exhausted'
  | 'scope_end'
  | 'series_unfilled'
  | 'end_not_confirmed'
  | 'max_items'
  | 'timeout'
  | 'budget_exhausted'
  | 'aborted'
  | 'blocked'
  | 'error';

export interface RunProgress {
  pages?: number;
  /** Committed records. */
  items?: number;
  /** Repeated records dropped. */
  duplicates?: number;
  [key: string]: unknown;
}

export interface RunLinks {
  self?: string;
  items?: string;
  result?: string;
  abort?: string;
}

/** The run object. */
export interface Run {
  /** 32 lowercase hexadecimal characters. */
  run_id: string;
  status: RunStatus;
  /** Why the run ended; null while it runs. */
  stop_reason?: StopReason | null;
  surface?: string;
  source_id?: string;
  definition_version?: string;
  /** When the run was created, started and finished (ISO 8601); null until it happens. */
  created_at?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  limits?: { max_items?: number | null; timeout_seconds?: number | null; [key: string]: unknown };
  progress?: RunProgress;
  /** Units charged so far. */
  units_charged?: number;
  abort_requested?: boolean;
  error?: { code?: string; status?: number; detail?: unknown; retry_after?: number; [key: string]: unknown } | null;
  /** Present while the run is queued or running. */
  poll_after_seconds?: number;
  links?: RunLinks;
  [key: string]: unknown;
}

export interface RunSummary {
  source_id?: string;
  definition_version?: string;
  /** `bounded` and `partial` mean the source can hold more records than you received. */
  status: 'completed' | 'bounded' | 'partial';
  within_scope_passed?: boolean;
  /** A run does not establish full-site coverage. */
  catalog_complete?: boolean;
  /** Number of records in the run's dataset. */
  records?: number;
  [key: string]: unknown;
}

export interface Delivery {
  runId: string;
  /** The same identifier as `runId`. */
  chargeReceiptId?: string;
  recordCount?: number;
}

/** The body of a run that ended. */
export interface RunResultBody<T = AnyRecord> {
  records: T[];
  summary: RunSummary;
  metadata?: { definition_version?: string; [key: string]: unknown };
  artifacts?: unknown;
  traceId?: string | null;
  run: Run;
  /** Present for a customer workspace run. */
  delivery?: Delivery;
  /** The catalog major and minor that ran, such as `"2.3"`. */
  version?: string;
  /** Set when a pinned major was sunset or withdrawn and the call ran on the latest major. */
  version_requested?: number;
  rerouted?: string;
  [key: string]: unknown;
}

/** A run that ended (read through the run routes, where no idempotency key is involved). */
export interface RunResult<T = AnyRecord> extends RunResultBody<T> {
  pending: false;
  /** Set when the pinned major is deprecated or was rerouted. */
  deprecation?: DeprecationInfo;
}

/** A run that is queued or still running. */
export interface RunPending {
  pending: true;
  run: Run;
  /** Seconds the service asked to wait before reading the result. */
  retryAfter?: number | undefined;
  deprecation?: DeprecationInfo;
}

/** A run that ended: the body, plus the idempotency key it ran under. */
export interface CompletedRun<T = AnyRecord> extends RunResult<T> {
  /** The idempotency key of this run. Keep it: it reads this run's result again. */
  idempotencyKey: string;
}

/** A run that is queued or still running (returned only with `wait: false`). */
export interface PendingRun extends RunPending {
  idempotencyKey: string;
}

export type RunOutcome<T = AnyRecord> = CompletedRun<T> | PendingRun;

/** Options shared by every call that starts or reads a run. */
export interface RunCallOptions {
  /** Cancels the SDK's waiting. It does not stop a run that already started: use `runs.abort`. */
  signal?: AbortSignal;
  /** Called with the run object each time the service answers 202 while waiting. */
  onProgress?: (run: Run) => void;
}

/** Options that shape a run, as in the request body. */
export interface RunOptions {
  /**
   * Inputs from the API's contract. Unknown fields are rejected. An endpoint with category `filters`
   * takes them as `input.filters`; read the valid keys and values first with `catalog.filters`.
   */
  input?: Record<string, unknown>;
  /** Stop after this many de-duplicated records. Start small while you check the record shape. */
  maxItems?: number;
  /** The run's own time budget in seconds (60-86400, default 10800). */
  timeoutSeconds?: number;
  /** How long the first request waits for the run to end before answering 202 (0-86400, default 90). */
  waitSeconds?: number;
  /** Return only these published output fields; required and identity fields are always kept. */
  fields?: string[];
  /** Send every published field, with absent values as `null`. */
  nulls?: boolean;
  /**
   * Save this before you send and reuse it only to recover this same request. Default: a new
   * UUID, returned on the result. 1-200 characters: letters, digits, `.`, `_`, `:`, `-`.
   */
  idempotencyKey?: string;
  /**
   * `true` (default): keep reading the result after a 202 until the run ends.
   * `false`: return a {@link PendingRun} on 202.
   */
  wait?: boolean;
}

export interface CatalogRunOptions extends RunOptions, RunCallOptions {
  /** Pin a catalog major (integer). Leave out for the latest major. */
  version?: number;
}

export interface SourceRunOptions extends RunOptions, RunCallOptions {
  /**
   * A {@link SeenStore}: also return the records it has not seen before as `newRecords`. The run
   * still delivers, and is charged for, every record. Needs `wait` (the default).
   */
  newOnly?: SeenStore;
  /** With `newOnly`: remember the new records now (default `true`), or call `newRecords.commit()` once handled. */
  markSeen?: boolean;
  /** Require the active definition to match this 64-character lowercase SHA-256 version. */
  expectedVersion?: string;
  /** Select an accepted immutable revision. Use instead of `expectedVersion`. */
  definitionVersion?: string;
  /** The endpoint; the supported value is `search`. */
  endpoint?: string;
}

export interface CatalogResultOptions extends RunCallOptions {
  /** The idempotency key the run was started with. */
  idempotencyKey: string;
  /** Keep reading until the run ends (default `true`). */
  wait?: boolean;
  /** Same view as `nulls: true` on the run. */
  nulls?: boolean;
}

export interface RunResultOptions extends RunCallOptions {
  /** Keep reading until the run ends (default `true`). */
  wait?: boolean;
  nulls?: boolean;
}

export interface RunItemsPage<T = AnyRecord> {
  run_id: string;
  items: T[];
  count: number;
  /** Null once the run has ended and every record was read. */
  next_cursor: string | number | null;
  run_status: RunStatus;
  [key: string]: unknown;
}

export interface RunItemsOptions {
  /** Start position (default 0). */
  cursor?: string | number;
  /** Page size (default 100). */
  limit?: number;
  nulls?: boolean;
  /**
   * While the run is queued or running, keep waiting for records committed later (default
   * `true`). With `false` the iterator ends when the committed records are read.
   */
  follow?: boolean;
  /** How long to wait between reads while following a running run (default 2000 ms). */
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

export interface RunListParams {
  sourceId?: string;
  status?: RunStatus;
  cursor?: string | number;
  /** Default 50. */
  limit?: number;
  signal?: AbortSignal;
}

export interface RunList {
  runs: Run[];
  next_cursor: string | number | null;
}

/** What `runs.changes` reports: a record `new` since the earlier run, `changed` in a watched field, or `removed`. */
export type RunChangeType = 'new' | 'changed' | 'removed';

export interface RunChangesOptions {
  /** The 32-character id of an earlier run of the same API. Default: your newest finished run before this one with the same request. */
  against?: string;
  /** Record field paths watched for `changed`; every field when omitted. Sent comma-joined. */
  fields?: string[];
  /** Which event types to list; all three when omitted. Sent comma-joined. */
  on?: RunChangeType[];
  signal?: AbortSignal;
}

/** One watched field of a `changed` record. */
export interface RunFieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

/** One record that is new, changed or removed since the earlier run. */
export interface RunChangeEvent<T = AnyRecord> {
  type: RunChangeType;
  /** The record's identity values, by identity field. */
  key: Record<string, unknown>;
  title: string | null;
  url: string | null;
  summary: string;
  /** Only on `changed`: each watched field that differs. */
  changes?: RunFieldChange[];
  record: T;
}

export interface RunChangeCounts {
  new: number;
  changed: number;
  removed: number;
  unchanged: number;
  /** Records without a usable identity, left out of the comparison. */
  unkeyed: number;
  duplicates: number;
  before: number;
  after: number;
  [key: string]: number;
}

/** `GET /v1/runs/{run_id}/changes`: a run compared with an earlier finished run, records matched by the API's identity. */
export interface RunChanges<T = AnyRecord> {
  run_id: string;
  /** The earlier run compared with; null when there is none (`baseline`). */
  against: string | null;
  source_id: string;
  /** The record identity fields. */
  identity: string[];
  /** The watched fields, or null for every field. */
  fields: string[] | null;
  /** True when no earlier run exists: `events` is empty. */
  baseline: boolean;
  /** Removals are listed only when both runs read the whole source. */
  removed_checked: boolean;
  removed_note: string | null;
  counts: RunChangeCounts;
  /** Requested `fields` that no record carried. */
  fields_unseen?: string[];
  events: Array<RunChangeEvent<T>>;
  [key: string]: unknown;
}

// --- Catalog ---------------------------------------------------------------------------

export interface CatalogVersionInfo {
  major: number;
  latest_minor: string;
  status: string;
  sunset_at: string | number | null;
}

export interface CatalogEndpoint {
  endpoint_id: string;
  name: string;
  description?: string;
  /** `available` when the endpoint can be run. */
  status: string;
  acquisition?: string;
  /** The 64-character definition version (only on `catalog.get`). */
  active_version?: string;
  /** The newest minor of the latest major, such as `1.1` (only on `catalog.get`). */
  version?: string;
  versions?: CatalogVersionInfo[];
  changelog?: Array<{ version: string; date: string; kind: string; changes: unknown[] }>;
}

export interface CatalogSite {
  name: string;
  domain: string;
  /** Other hosts of the site, lowercase, `www.` kept, the domain never repeated. Missing or null on older servers. */
  aliases?: string[] | null;
  description?: string;
  icon_url?: string | null;
}

export interface CatalogApi {
  api_id: string;
  name: string;
  short_description: string;
  category: string;
  record_types: string[];
  /** Empty means coverage is unspecified, not worldwide. */
  countries: string[];
  /** Empty means coverage is unspecified. */
  languages: string[];
  tags: string[];
  /** Read these before relying on an API for a whole site. */
  limitations: string[];
  site: CatalogSite;
  endpoints: CatalogEndpoint[];
  api_type?: string;
  visibility?: string;
  updated_at?: number;
  acquisition?: string;
  /** `unknown` until a health contract reports evidence. */
  health?: string;
  last_verified_at?: number | null;
  reliability?: { window_days?: number; runs?: number; succeeded?: number; last_run_at?: number | null };
}

export type CatalogSort = 'updated' | 'name';

export interface CatalogListParams {
  /** 1-100 (default 20). */
  limit?: number;
  /** Starts at 0. */
  offset?: number;
  /** Searches text across the whole published inventory. */
  q?: string;
  category?: string;
  sort?: CatalogSort;
  signal?: AbortSignal;
}

export interface CatalogPage {
  items: CatalogApi[];
  /** The offset of the next page, or null when this page was not full. */
  nextOffset: number | null;
}

/** One entry of `https://cleanedweb.com/catalog/index.json`. */
export interface CatalogIndexEntry {
  name: string;
  api_id: string;
  slug: string;
  url: string;
  description?: string;
  source?: { name: string; domain: string; url: string };
  category?: string;
  countries?: string[];
  languages?: string[];
  /** The fields the listing highlights. Not the full output schema. */
  key_fields?: string[];
  updated?: string;
  markdown?: string;
  contract?: string;
  endpoints?: Array<{ endpoint_id: string; name: string; major?: number; run?: string }>;
  [key: string]: unknown;
}

export interface CatalogIndex {
  name?: string;
  count?: number;
  updated?: string;
  apis: CatalogIndexEntry[];
  [key: string]: unknown;
}

/** Options of {@link Catalog.filters}. */
export interface CatalogFiltersParams {
  /** A category value from an earlier describe. */
  category?: string;
  /** Words for what you want; alone, it suggests categories. */
  search?: string;
  /** The filters chosen so far, such as `{ brand: 'Leica' }`. Sent as JSON text. */
  filters?: Record<string, unknown>;
  signal?: AbortSignal;
}

/** One allowed value of a category filter. */
export interface CatalogFilterValue {
  value?: unknown;
  label?: string;
  count?: number;
  [key: string]: unknown;
}

/** One filter of a category: its `key` is the key to send in `input.filters`. */
export interface CatalogFilter {
  key: string;
  label?: string;
  /** `list`, `range`, `toggle` or `text`. */
  kind?: string;
  /** Allowed values with counts (for `list` and `toggle`). */
  values?: CatalogFilterValue[];
  /** Bounds of a `range` filter. */
  min?: number | null;
  max?: number | null;
  /** The filter key whose value this one waits for. */
  depends_on?: string | string[] | null;
  [key: string]: unknown;
}

/** A subcategory of the described category. */
export interface CatalogCategoryChild {
  value?: string;
  label?: string;
  count?: number;
  [key: string]: unknown;
}

/** The answer of {@link Catalog.filters}: the category, its subcategories and its filters. */
export interface CatalogFilters {
  category?: {
    value?: string;
    label?: string;
    path?: unknown[];
    children?: CatalogCategoryChild[];
    [key: string]: unknown;
  };
  filters?: CatalogFilter[];
  total?: number;
  as_of?: string;
  source?: unknown;
  [key: string]: unknown;
}

export interface CatalogContract {
  endpoint_id: string;
  /** The immutable 64-character version a run uses. */
  definition_version: string;
  method: string;
  /** The run request path, sent to the run origin. */
  path: string;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
  parameters?: unknown[];
  examples?: unknown;
  authentication?: unknown;
  limits?: unknown;
  pagination?: unknown;
  billing?: unknown;
  version?: string;
  versions?: CatalogVersionInfo[];
  changelog?: unknown[];
  [key: string]: unknown;
}

export interface CatalogFindParams {
  /** A domain (`github.com`), a URL, or part of the site's name. Subdomains match. */
  site?: string;
  /**
   * Output fields you need. Matched against each API's `key_fields` in the catalog index, which
   * lists the fields a listing highlights: an API can carry more fields than it lists.
   */
  fields?: string[];
  /** Also narrow by the live list's text search. */
  q?: string;
  category?: string;
  signal?: AbortSignal;
}

/** A live catalog entry joined with the catalog index. */
export interface CatalogMatch extends CatalogApi {
  /** The listing's slug, when the index has it. */
  slug?: string;
  /** The listing's page on cleanedweb.com. */
  pageUrl?: string;
  /** The listing's `contract.json`. */
  contractUrl?: string;
  /** Fields the listing highlights. */
  keyFields?: string[];
}

// --- Build an API from a URL ---------------------------------------------------------------

/** A preview of a URL (`POST /api/builder/previews`): the page is inspected, then built. */
export interface Draft {
  draftId: string;
  state: string;
  inspection: Record<string, unknown>;
  failure: Record<string, unknown> | null;
  jobId: string | null;
  /** `inspection.status`: `queued`, `running`, `inspecting`, `unsupported`, `needs_scope`, `failed` or a ready value. */
  inspectionStatus: string | null;
  /** The body as the service sent it. */
  raw: Record<string, unknown>;
}

/** The states a build job ends in. */
export type BuildTerminalState = 'succeeded' | 'failed' | 'cancelled';

/**
 * Where building an API from a URL stands. `state` is `inspecting` (reading the page) or
 * `creating` (waiting for the build to start) before a job exists, then the job's own `queued`,
 * `running`, `succeeded`, `failed` or `cancelled`. `draftId` and `jobId` are the handles to
 * continue with (`apis.resume`, `apis.getBuild`). On `succeeded`, `sourceId` is the new API: run it
 * with `sources.run`.
 */
export interface Build {
  draftId: string | null;
  jobId: string | null;
  state: string;
  sourceId: string | null;
  /** The 64-character definition version of the new API. */
  version: string | null;
  /** The output schema of the new API. */
  schema: Record<string, unknown> | null;
  errorCode: string | null;
  failure: Record<string, unknown> | null;
  progress: Record<string, unknown> | null;
  queuePosition: number | null;
  /** Whether the build ended (`succeeded`, `failed` or `cancelled`). */
  terminal: boolean;
  succeeded: boolean;
  raw: Record<string, unknown>;
}

export interface BuildOptions {
  /** Say in your own words what the records are. */
  want?: string;
  /** The kind of page, when you know it. */
  pageKind?: string;
  /** The country the page serves, when you know it. */
  country?: string;
  /**
   * Stop waiting after this many ms and return the unfinished build: continue it with
   * `apis.resume`. It never starts a second build. Default: wait until the build ends.
   */
  pollTimeoutMs?: number;
  /** Called with the build at each read. May be async. */
  onProgress?: (build: Build) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface ApisCreateOptions extends BuildOptions {
  /** `false`: return right after the preview is accepted (state `inspecting`). Default `true`. */
  wait?: boolean;
}

export interface ApisResumeOptions extends Pick<BuildOptions, 'pollTimeoutMs' | 'onProgress' | 'signal'> {
  /** The handle of the preview. */
  draftId?: string;
  /** The handle of the build job; wins over `draftId`. */
  jobId?: string;
}

export interface ApisCreateManyOptions extends BuildOptions {
  /** Wait the server's `Retry-After` and send the same URL again when the hourly preview limit answers 429 (default `true`). `false` throws {@link PreviewLimitError}. */
  waitForLimit?: boolean;
  /** Throw instead of waiting when the wait would be longer than this many ms. */
  maxLimitWaitMs?: number;
}

// --- Schedules ---------------------------------------------------------------------------

export type ScheduleEvery = 'minute' | 'hour' | 'day' | 'week' | 'month';

/** The cadence of a schedule: times in a `timezone`, or the older UTC form (`at_utc`, `weekday`). */
export interface ScheduleCadence {
  every: ScheduleEvery;
  timezone?: string;
  times?: string[];
  weekdays?: number[];
  month_days?: number[];
  interval_hours?: number;
  interval_minutes?: number;
  ends_on?: string;
  at_utc?: string;
  weekday?: number | null;
  [key: string]: unknown;
}

/** A recurring run of a catalog endpoint or one of your sources, as `/v1/schedules` answers it. */
export interface Schedule {
  schedule_id: string;
  name?: string | null;
  state: 'active' | 'paused';
  /** For example `paused_by_customer`, `key_revoked`, `insufficient_units`, `consecutive_failures`, `version_changed`. */
  pause_reason?: string | null;
  /** `api_id` and `endpoint_id`, or `source_id`. */
  target?: Record<string, unknown>;
  source_id?: string | null;
  pinned_version?: string | null;
  input?: Record<string, unknown>;
  fields?: string[] | null;
  max_items?: number | null;
  timeout_seconds?: number;
  cadence: ScheduleCadence;
  next_due_at?: string | null;
  /** The next few runs, `next_due_at` first; empty while paused. */
  next_runs?: string[];
  last_slot_at?: string | null;
  /** The latest slot's run: read it with `runs.get`. */
  last_run_id?: string | null;
  last_status?: string | null;
  consecutive_failures?: number;
  skipped_slots?: number;
  /** `deferred`, `overdue` or `previous_run_stuck`. */
  attention?: string[];
  created_at?: string;
  /** On a pause answer, the run a ticker was already starting. */
  inflight_run_id?: string | null;
  /** Alert destinations that are not taking messages now; absent when there is none. */
  delivery_problems?: ScheduleDeliveryProblem[];
  [key: string]: unknown;
}

/** One alert destination that is not taking messages. */
export interface ScheduleDeliveryProblem {
  destination: 'notify_slack' | 'notify_url';
  since: string;
  error: string | null;
  /** What is wrong, in plain words. */
  message: string;
  /** True when retrying will not help until the destination is fixed or replaced. */
  refused: boolean;
  /** Messages not yet sent. */
  waiting: number;
  next_attempt_at: string | null;
}

/** A schedule that `schedules.create` made or replayed. */
export interface CreatedSchedule extends Schedule {
  /** True when the idempotency key had already made this schedule (`Idempotent-Replayed`). */
  replayed: boolean;
  /** The key the create call sent: a retry with the same key and arguments never makes a second schedule. */
  idempotencyKey: string;
}

export interface ScheduleList {
  schedules: Schedule[];
  /** The most schedules a workspace holds. */
  limit?: number;
  /** The alert fields that can send a message, such as `notify_slack`. */
  alert_channels?: string[];
}

export interface ScheduleDeleted {
  schedule_id: string;
  deleted: boolean;
  /** A run a ticker was already starting: it is created and charged. */
  inflight_run_id?: string | null;
}

/** A schedule alert on a record field's value. */
export interface ScheduleConditionAlert {
  field: string;
  op: 'lt' | 'lte' | 'gt' | 'gte' | 'eq' | 'ne';
  value: number | string;
  notify_url?: string;
  /** A Slack incoming webhook link: finds are posted to its channel. Schedules show it masked. */
  notify_slack?: string;
  /** Email what a run found to the member who made the schedule, else to the workspace owner. */
  notify_email?: boolean;
}

/** A schedule alert on what changed since the previous run. */
export interface ScheduleChangesAlert {
  on: RunChangeType[];
  fields?: string[];
  /**
   * Only with `on: ['new']` and together with `newest_first`, for one list sorted newest first: a run ends at
   * the first page with nothing new, and saves and charges for only records no earlier run of the schedule had.
   * `maxItems` then counts the records read, and the run summary carries `already_seen`. The first
   * run, and the next one after `maxItems` is raised, charge for every record they read. Without the two,
   * every run does.
   */
  skip_seen?: boolean;
  /** Together with `skip_seen`; the API refuses one without the other. */
  newest_first?: boolean;
  notify_url?: string;
  /** A Slack incoming webhook link: finds are posted to its channel. Schedules show it masked. */
  notify_slack?: string;
  /** Email what a run found to the member who made the schedule, else to the workspace owner. */
  notify_email?: boolean;
}

export type ScheduleAlert = ScheduleConditionAlert | ScheduleChangesAlert;

/** When a schedule runs. Use `times` and `timezone`, or the older UTC form (`atUtc`, `weekday`), not both. */
export interface ScheduleTimes {
  /** `minute` (every 15 or more, see `intervalMinutes`), `hour`, `day`, `week` or `month`. */
  every: ScheduleEvery;
  /** An IANA zone such as `Europe/Berlin` (default UTC): 09:00 stays 09:00 there when the clocks change. */
  timezone?: string;
  /** Times of day `HH:MM` in `timezone` (default `00:00`). For `minute` and `hour`, the one time to count from. */
  times?: string[];
  /** For `week`, or for `minute` and `hour` to run on some days only: 0 (Monday) to 6 (Sunday). */
  weekdays?: number[];
  /** For `month`: 1 to 31; 31 is the last day of every month. */
  monthDays?: number[];
  /** For `hour`: every 1, 2, 3, 4, 6, 8 or 12 hours (default 1). */
  intervalHours?: number;
  /** For `minute`: every 15, 20, 30 or 45 minutes (default 15). */
  intervalMinutes?: number;
  /** The last day it runs, `YYYY-MM-DD` in `timezone`. */
  endsOn?: string;
  /** The older UTC form, for `hour`, `day` and `week`: `HH:MM` (for `hour`, the minute past each hour). */
  atUtc?: string;
  /** With `atUtc` and `week`: 0 (Monday) to 6 (Sunday). */
  weekday?: number;
}

/** The body of `schedules.create`. Give `apiId` and `endpointId` (a catalog API), or `sourceId` (one of yours). */
export interface ScheduleParams extends ScheduleTimes {
  apiId?: string;
  endpointId?: string;
  sourceId?: string;
  /** The API's inputs; every required input is given now and used for each slot. */
  input?: Record<string, unknown>;
  fields?: string[];
  maxItems?: number;
  timeoutSeconds?: number;
  /** The major of a catalog API to schedule; default the listing's current one. */
  version?: number;
  /** Also run once at the next tick, not only from the next slot. */
  runNow?: boolean;
  /**
   * An alert after each run: a condition (`{ field, op, value }`) or changes since the previous
   * run (`{ on: ['new', 'changed', 'removed'], fields }`; `changed` needs `fields`), each with an
   * optional https `notify_url` (POSTed signed with the secret the create returns once) or
   * `notify_email: true`.
   */
  alert?: ScheduleAlert;
  name?: string;
  /** The retry key. Generated when omitted and returned as `schedule.idempotencyKey`. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

/**
 * What `schedules.update` changes: only what you give. A new time replaces the whole cadence, so give
 * `every` with any part of it. `null` removes the limit, name or alert.
 */
export interface ScheduleChanges extends Partial<ScheduleTimes> {
  input?: Record<string, unknown>;
  fields?: string[];
  timeoutSeconds?: number;
  maxItems?: number | null;
  name?: string | null;
  alert?: ScheduleAlert | null;
}

/** What `schedules.testAlert` tries: a Slack link, or a schedule's own destinations. */
export interface ScheduleAlertTestParams {
  notifySlack?: string;
  scheduleId?: string;
  /** Show this finished run's records in the message (default: the schedule's last run). */
  runId?: string;
  signal?: AbortSignal;
}

export interface ScheduleAlertTest {
  /** True when every destination tried took the message. */
  delivered: boolean;
  records_shown: number;
  results: Array<{ destination: 'notify_slack' | 'notify_url'; status: 'delivered' | 'failed'; message: string }>;
}

export interface ScheduleNewRecordsOptions {
  /** Remember the records now (default `true`), or call `commit()` once handled. */
  mark?: boolean;
  /** Read at most this many unread runs (the newest). */
  maxRuns?: number;
  /** Read every finished run, not only those newer than the last one handled. */
  fullScan?: boolean;
  signal?: AbortSignal;
}
