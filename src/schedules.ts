import { CleanedWebError } from './errors.js';
import type { HttpClient } from './http.js';
import type { Runs } from './runs.js';
import type { NewRecords, SeenStore } from './seen.js';
import type { Sources } from './sources.js';
import type {
  AnyRecord,
  CreatedSchedule,
  Run,
  RunStatus,
  Schedule,
  ScheduleDeleted,
  ScheduleList,
  ScheduleNewRecordsOptions,
  ScheduleParams,
} from './types.js';
import { assertIdempotencyKey, encodeSegment, generateIdempotencyKey, isRecord } from './util.js';

const SCHEDULES_PATH = '/v1/schedules';
const EVERY = ['hour', 'day', 'week'];
const AT_UTC = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

/** The create body, checked the way the server checks it (the server stays the authority). */
export function scheduleBody(params: ScheduleParams): Record<string, unknown> {
  const hasCatalog = Boolean(params.apiId || params.endpointId);
  if (Boolean(params.sourceId) === hasCatalog || (hasCatalog && !(params.apiId && params.endpointId))) {
    throw new TypeError('give apiId and endpointId, or sourceId, not both');
  }
  if (!EVERY.includes(params.every)) throw new TypeError("every must be 'hour', 'day' or 'week'");
  if (params.atUtc !== undefined && !AT_UTC.test(params.atUtc)) throw new TypeError("atUtc must be a UTC time 'HH:MM'");
  if (params.weekday !== undefined && (!Number.isInteger(params.weekday) || params.weekday < 0 || params.weekday > 6)) {
    throw new RangeError('weekday must be 0 (Monday) to 6 (Sunday)');
  }
  if (params.maxItems !== undefined && (!Number.isInteger(params.maxItems) || params.maxItems < 1)) {
    throw new RangeError('maxItems must be an integer of at least 1.');
  }
  const body: Record<string, unknown> = { every: params.every };
  const text: Array<[string, string | undefined]> = [
    ['source_id', params.sourceId],
    ['api_id', params.apiId],
    ['endpoint_id', params.endpointId],
    ['at_utc', params.atUtc],
    ['name', params.name],
  ];
  for (const [key, value] of text) if (value) body[key] = value;
  if (params.input !== undefined) body.input = { ...params.input };
  if (params.fields !== undefined) body.fields = [...params.fields];
  const numbers: Array<[string, number | undefined]> = [
    ['version', params.version],
    ['max_items', params.maxItems],
    ['timeout_seconds', params.timeoutSeconds],
    ['weekday', params.weekday],
  ];
  for (const [key, value] of numbers) if (value !== undefined) body[key] = value;
  if (params.runNow) body.run_now = true;
  if (params.alert !== undefined) body.alert = structuredClone(params.alert);
  return body;
}

/**
 * Recurring runs: `/v1/schedules`. Run a catalog endpoint or one of your own APIs every hour, day
 * or week (UTC).
 *
 * Each due slot starts an ordinary run, **charged for every record it delivers**, owned by your
 * workspace; read them with `runs` or `newRecords`. The key that creates a schedule stands behind it
 * and must keep the `run` scope (a workspace holds at most 50 schedules).
 */
export class Schedules {
  constructor(
    private readonly http: HttpClient,
    private readonly runsApi: Runs,
    private readonly sourcesApi: Sources,
  ) {}

  /**
   * Creates a schedule for `sourceId` (one of your APIs) or `apiId` + `endpointId` (a catalog API).
   *
   * The idempotency key is generated when omitted and returned as `schedule.idempotencyKey`: a retry
   * with the same key and arguments answers the same schedule (`schedule.replayed`) and never makes
   * a second one; another request under the same key is an `IdempotencyConflictError`.
   */
  async create(params: ScheduleParams): Promise<CreatedSchedule> {
    const body = scheduleBody(params);
    const idempotencyKey = params.idempotencyKey ?? generateIdempotencyKey();
    assertIdempotencyKey(idempotencyKey);
    let res;
    try {
      res = await this.http.request({
        target: 'run',
        method: 'POST',
        path: SCHEDULES_PATH,
        body,
        idempotencyKey,
        signal: params.signal,
      });
    } catch (error) {
      if (error instanceof CleanedWebError) error.idempotencyKey ??= idempotencyKey;
      throw error;
    }
    const schedule = object<Schedule>(res.body);
    return {
      ...schedule,
      replayed: res.headers.get('idempotent-replayed')?.toLowerCase() === 'true' || schedule.replayed === true,
      idempotencyKey,
    };
  }

  /** Your schedules, paused ones included (scope `read`). */
  async list(options: { signal?: AbortSignal } = {}): Promise<ScheduleList> {
    const res = await this.http.request({ target: 'run', method: 'GET', path: SCHEDULES_PATH, signal: options.signal });
    const body = object<Partial<ScheduleList>>(res.body);
    return { ...body, schedules: Array.isArray(body.schedules) ? body.schedules : [] };
  }

  async get(scheduleId: string, options: { signal?: AbortSignal } = {}): Promise<Schedule> {
    const res = await this.http.request({
      target: 'run',
      method: 'GET',
      path: `${SCHEDULES_PATH}/${encodeSegment(scheduleId)}`,
      signal: options.signal,
    });
    return object<Schedule>(res.body);
  }

  /** No slot starts after this answer, except one already being started (`inflight_run_id`). */
  pause(scheduleId: string, options: { signal?: AbortSignal } = {}): Promise<Schedule> {
    return this.post(scheduleId, 'pause', options.signal);
  }

  /** Resumes a paused schedule from now; slots missed while paused count in `skipped_slots`. */
  resume(scheduleId: string, options: { signal?: AbortSignal } = {}): Promise<Schedule> {
    return this.post(scheduleId, 'resume', options.signal);
  }

  /** Deletes for good. A run a ticker was already starting is created and charged (`inflight_run_id`). */
  async delete(scheduleId: string, options: { signal?: AbortSignal } = {}): Promise<ScheduleDeleted> {
    const res = await this.http.request({
      target: 'run',
      method: 'DELETE',
      path: `${SCHEDULES_PATH}/${encodeSegment(scheduleId)}`,
      signal: options.signal,
    });
    return object<ScheduleDeleted>(res.body);
  }

  private async post(scheduleId: string, action: string, signal: AbortSignal | undefined): Promise<Schedule> {
    const res = await this.http.request({
      target: 'run',
      method: 'POST',
      path: `${SCHEDULES_PATH}/${encodeSegment(scheduleId)}/${action}`,
      signal,
    });
    return object<Schedule>(res.body);
  }

  // -- the runs of a schedule -----------------------------------------------------------------

  /**
   * The runs of the schedule's source, newest first. The server has no per-schedule list, so manual
   * runs of the same source are included; `schedule.last_run_id` names the latest slot.
   */
  async *runs(scheduleId: string, options: { status?: RunStatus; signal?: AbortSignal } = {}): AsyncGenerator<Run, void, undefined> {
    const sourceId = sourceOf(await this.get(scheduleId, options));
    yield* this.runsApi.iter({ sourceId, status: options.status, signal: options.signal });
  }

  /**
   * The records of the schedule's finished runs that `store` has not seen, oldest run first.
   *
   * Reads the runs newer than the last one a previous call handled (every finished run the first
   * time, or the newest `maxRuns`) and returns only unseen records. Every record the runs delivered
   * was still charged: this saves your processing, not the bill. Identity is the record identity the
   * source contract declares, else a hash of the whole record (see {@link SeenStore}). With
   * `mark: false` the records stay unmarked until you call `result.commit()`. The scan stops at the
   * first run already handled; `fullScan` reads every finished run (for a run that finished after a
   * newer one was read).
   */
  async newRecords<T extends AnyRecord = AnyRecord>(
    scheduleId: string,
    store: SeenStore,
    options: ScheduleNewRecordsOptions = {},
  ): Promise<NewRecords<T>> {
    const { signal } = options;
    const sourceId = sourceOf(await this.get(scheduleId, { signal }));
    const runNamespace = `schedule:${scheduleId}`;
    const unread: Run[] = [];
    for await (const run of this.runsApi.iter({ sourceId, status: 'finished', signal })) {
      if (await store.runSeen(runNamespace, run.run_id)) {
        if (options.fullScan) continue;
        break;
      }
      unread.push(run);
      if (options.maxRuns !== undefined && unread.length >= options.maxRuns) break;
    }
    unread.reverse();
    const records: T[] = [];
    for (const run of unread) {
      for await (const record of this.runsApi.items<T>(run.run_id, { follow: false, signal })) records.push(record);
    }
    const version = unread[unread.length - 1]?.definition_version;
    const paths = version ? await this.sourcesApi.identityPaths(sourceId, version, { signal }) : [];
    return store.filterNew<T>(sourceId, records, paths, {
      mark: options.mark,
      runs: { namespace: runNamespace, ids: unread.map((run) => run.run_id) },
    });
  }
}

function sourceOf(schedule: Schedule): string {
  if (!schedule.source_id) throw new CleanedWebError(`schedule ${schedule.schedule_id} names no source_id to read runs of`);
  return schedule.source_id;
}

function object<T>(body: unknown): T {
  if (!isRecord(body)) throw new CleanedWebError('the answer was not a JSON object');
  return body as T;
}
