import { BuildFailedError, CleanedWebError, PreviewLimitError } from './errors.js';
import type { HttpClient } from './http.js';
import type {
  ApisCreateManyOptions,
  ApisCreateOptions,
  ApisResumeOptions,
  Build,
  BuildOptions,
  Draft,
} from './types.js';
import { encodeSegment, isRecord, throwIfAborted } from './util.js';

/*
 * The routes are the key-authorized builder routes of the console origin:
 *
 *   POST /api/builder/previews {url}, then GET /api/builder/previews/{draft_id} until the inspection ends;
 *   POST /api/builder/previews/{draft_id}/create {} (the router's choice), and GET .../create?wait= until it names a job_id;
 *   GET  /api/builder/builds/{job_id}?wait= until the job ends, then GET .../result for source_id, version and schema.
 *
 * The create request is sent once per draft; waiting only reads.
 */

const BUILDER = '/api/builder';
/** Longest the server holds a status read (`?wait=`, at most 60 seconds). */
const HOLD_SECONDS = 30;
const MIN_BUILD_POLL_MS = 1000;
const INSPECTION_POLL_FIRST_MS = 2000;
const INSPECTION_POLL_CEILING_MS = 15_000;
const DEFAULT_LIMIT_WAIT_MS = 30_000;
/** `inspection.status` values that mean the page is still being read. */
const INSPECTING = new Set<string | null>([null, '', 'queued', 'running', 'inspecting']);
/** `inspection.status` values that end the build before it starts. */
const INSPECTION_FAILED = new Set(['unsupported', 'needs_scope', 'failed']);
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

type Failure = Record<string, unknown>;
type Progress = BuildOptions['onProgress'];

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function object(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function failureOf(value: unknown): Failure | null {
  return isRecord(value) && Object.keys(value).length > 0 ? value : null;
}

function makeBuild(init: Partial<Build> & { state: string }): Build {
  const build: Build = {
    draftId: null,
    jobId: null,
    sourceId: null,
    version: null,
    schema: null,
    errorCode: null,
    failure: null,
    progress: null,
    queuePosition: null,
    raw: {},
    ...init,
    terminal: TERMINAL.has(init.state),
    succeeded: init.state === 'succeeded',
  };
  return build;
}

function buildFromJob(job: Record<string, unknown>, draftId: string | null = null): Build {
  const position = job.queue_position;
  return makeBuild({
    draftId,
    jobId: str(job.job_id),
    state: typeof job.state === 'string' ? job.state : '',
    sourceId: str(job.source_id),
    version: str(job.definition_version) ?? str(job.version),
    schema: object(job.schema),
    errorCode: str(job.error_code),
    failure: failureOf(job.failure),
    progress: object(job.progress),
    queuePosition: typeof position === 'number' && Number.isInteger(position) ? position : null,
    raw: job,
  });
}

function draftFrom(data: Record<string, unknown>): Draft {
  const draftId = str(data.draft_id);
  if (!draftId) throw new CleanedWebError('the preview answer carried no draft_id');
  const inspection = object(data.inspection) ?? {};
  return {
    draftId,
    state: typeof data.state === 'string' ? data.state : '',
    inspection,
    failure: failureOf(data.failure),
    jobId: str(data.job_id),
    inspectionStatus: str(inspection.status),
    raw: data,
  };
}

/** `[code, reason, stage]` of a typed failure object (a draft's `failure` or a job's `failure`). */
function failureParts(failure: Failure | null, fallback: string): [string, string | undefined, string | undefined] {
  const data = failure ?? {};
  const code = str(data.code) ?? str(data.reason) ?? fallback;
  const reason = typeof data.reason === 'string' && data.reason !== code ? data.reason : undefined;
  const stage = str(data.stage) ?? str(data.step) ?? undefined;
  return [code, reason, stage];
}

function inspectionError(draft: Draft): BuildFailedError | undefined {
  const status = draft.inspectionStatus;
  if (draft.failure !== null && INSPECTING.has(status)) {
    const [code, reason, stage] = failureParts(draft.failure, 'inspection_failed');
    return new BuildFailedError(code, {
      reason,
      stage: stage ?? 'inspection',
      draftId: draft.draftId,
      build: makeBuild({ draftId: draft.draftId, state: 'failed', failure: draft.failure }),
    });
  }
  if (status !== null && INSPECTION_FAILED.has(status)) {
    const failure = failureOf(draft.inspection.failure);
    const [code, reason, stage] = failureParts(failure, status);
    return new BuildFailedError(code, {
      reason: reason ?? (code !== status ? status : undefined),
      stage: stage ?? 'inspection',
      draftId: draft.draftId,
      build: makeBuild({ draftId: draft.draftId, state: 'failed', failure: failure ?? { code } }),
    });
  }
  return undefined;
}

function jobError(build: Build): BuildFailedError {
  const [parsed, reason, stage] = failureParts(build.failure, build.errorCode ?? build.state);
  const code = build.failure === null && build.errorCode ? build.errorCode : parsed;
  return new BuildFailedError(code, {
    reason,
    stage: stage ?? (build.state === 'cancelled' ? 'cancelled' : 'build'),
    draftId: build.draftId ?? undefined,
    jobId: build.jobId ?? undefined,
    build,
  });
}

/** An idle create with no job: the creation stopped; its reason is the draft's failure or the status's `refused`. */
function createRefusal(status: Record<string, unknown>, draft: Draft | undefined): BuildFailedError {
  const refused = status.refused;
  let failure: Failure | null = null;
  if (draft?.failure) failure = draft.failure;
  else if (isRecord(refused)) failure = refused;
  else if (typeof refused === 'string') failure = { code: refused };
  const [code, reason, stage] = failureParts(failure, 'build_not_started');
  return new BuildFailedError(code, {
    reason,
    stage: stage ?? 'create',
    draftId: draft?.draftId,
    build: makeBuild({ draftId: draft?.draftId ?? null, state: 'failed', failure: failure ?? { code } }),
  });
}

/**
 * Build an API of your own from a URL: inspect the page, build it, read its `source_id`.
 *
 * Needs a personal API key with the creation scopes `discover` and `build` (the console's "Create
 * APIs" option); a key with only `run` throws {@link ScopeRequiredError}. The key is sent to the
 * console origin (`appUrl`). The create request is sent once per page: waiting only reads, and
 * `draftId` / `jobId` are the handles to continue with (`resume`, `getBuild`). Builds are slow
 * (minutes); previews are limited per hour ({@link PreviewLimitError}).
 */
export class Apis {
  constructor(private readonly http: HttpClient) {}

  private async call(
    method: 'GET' | 'POST',
    suffix: string,
    options: { body?: unknown; hold?: boolean; signal?: AbortSignal | undefined } = {},
  ): Promise<Record<string, unknown>> {
    const res = await this.http.request({
      target: 'app',
      method,
      path: `${BUILDER}${suffix}`,
      body: options.body,
      query: options.hold ? { wait: HOLD_SECONDS } : undefined,
      timeoutMs: options.hold ? Math.max(this.http.config.timeoutMs, (HOLD_SECONDS + 30) * 1000) : undefined,
      signal: options.signal,
      // A lost POST may have created a preview or started a build; resending would make a second one.
      retryLostConnection: method === 'GET',
    });
    if (!isRecord(res.body)) throw new CleanedWebError(`${method} ${BUILDER}${suffix} answered without a JSON object`);
    return res.body;
  }

  /** The preview (`GET /api/builder/previews/{draft_id}`): its inspection and failure. */
  async getDraft(draftId: string, options: { signal?: AbortSignal } = {}): Promise<Draft> {
    return draftFrom(await this.call('GET', `/previews/${encodeSegment(draftId)}`, options));
  }

  /**
   * One read of a build job. A succeeded build also carries `sourceId`, `version` and `schema`. A
   * failed build is returned, not thrown. With `wait` the server holds the read up to 30 seconds
   * for a change.
   */
  async getBuild(jobId: string, options: { wait?: boolean; signal?: AbortSignal } = {}): Promise<Build> {
    const job = await this.call('GET', `/builds/${encodeSegment(jobId)}`, { hold: options.wait === true, signal: options.signal });
    const build = buildFromJob(job);
    build.jobId ??= jobId;
    return build.succeeded ? this.withResult(build, options.signal) : build;
  }

  private async withResult(build: Build, signal: AbortSignal | undefined): Promise<Build> {
    const result = await this.call('GET', `/builds/${encodeSegment(build.jobId ?? '')}/result`, { signal });
    build.sourceId = str(result.source_id) ?? build.sourceId;
    build.version = str(result.version) ?? build.version;
    build.schema = object(result.schema) ?? build.schema;
    build.raw = { ...build.raw, result };
    return build;
  }

  /**
   * Builds an API from `url` (a careers page, a listing, a catalog page). Inspects the page, starts
   * the build with the router's choice (every observed field) and waits until the build ends, then
   * returns it with `sourceId`, `version` and `schema`. `want` says in your own words what the
   * records are. `onProgress(build)` is called at each read. `wait: false` returns right after the
   * preview is accepted; `pollTimeoutMs` stops waiting after some time and returns the unfinished
   * build: continue it with `resume` (it never starts a second build).
   *
   * Throws {@link BuildFailedError} when the page cannot be built or the build fails,
   * {@link PreviewLimitError} (429) when the hourly preview limit is used up, and
   * {@link ScopeRequiredError} for a key without `discover` and `build`.
   */
  async create(url: string, options: ApisCreateOptions = {}): Promise<Build> {
    if (typeof url !== 'string' || url.trim() === '') throw new TypeError('url must be a non-empty string');
    const body: Record<string, string> = { url: url.trim() };
    if (options.want) body.want = options.want;
    if (options.pageKind) body.page_kind = options.pageKind;
    if (options.country) body.country = options.country;
    const draft = draftFrom(await this.call('POST', '/previews', { body, signal: options.signal }));
    if (options.wait === false) return makeBuild({ draftId: draft.draftId, state: 'inspecting', raw: draft.raw });
    return this.drive(draft, deadlineAfter(options.pollTimeoutMs), options, true);
  }

  /**
   * Continues a build from its handle (`jobId` wins over `draftId`) and waits for its end. With a
   * `draftId` it reads where the build stands: waiting for the page, for the build to start, or for
   * the job; the create request is sent again only when nothing started it.
   */
  async resume(options: ApisResumeOptions): Promise<Build> {
    const deadline = deadlineAfter(options.pollTimeoutMs);
    if (options.jobId !== undefined) return this.follow(options.draftId ?? null, options.jobId, deadline, options);
    if (options.draftId === undefined) throw new TypeError('give draftId or jobId');
    const draft = await this.getDraft(options.draftId, options);
    return this.drive(draft, deadline, options, undefined);
  }

  /**
   * Builds one API per URL, one after the other, and returns a `Build` per URL in order. A failed
   * build is returned (`state` `failed`, `failure`), not thrown, so one bad page does not stop the
   * rest. When the hourly preview limit answers 429 the call waits the server's `Retry-After` and
   * sends the same URL again (`waitForLimit: false` throws {@link PreviewLimitError} instead; so does
   * a wait above `maxLimitWaitMs`).
   */
  async createMany(urls: Iterable<string>, options: ApisCreateManyOptions = {}): Promise<Build[]> {
    const { waitForLimit = true, maxLimitWaitMs, ...rest } = options;
    const builds: Build[] = [];
    for (const url of urls) {
      for (;;) {
        try {
          builds.push(await this.create(url, rest));
        } catch (error) {
          if (error instanceof PreviewLimitError) {
            const delay = error.retryAfter === undefined ? DEFAULT_LIMIT_WAIT_MS : error.retryAfter * 1000;
            if (!waitForLimit || (maxLimitWaitMs !== undefined && delay > maxLimitWaitMs)) throw error;
            await this.http.sleep(Math.max(delay, MIN_BUILD_POLL_MS), options.signal);
            continue;
          }
          if (error instanceof BuildFailedError) {
            builds.push(error.build ?? makeBuild({ state: 'failed' }));
            break;
          }
          throw error;
        }
        break;
      }
    }
    return builds;
  }

  // -- the stages ---------------------------------------------------------------------------

  private async notify(onProgress: Progress, build: Build): Promise<void> {
    if (onProgress) await onProgress(build);
  }

  /** Inspect, start and follow. `postCreate` undefined: decide from the create status. */
  private async drive(
    start: Draft,
    deadline: number | undefined,
    options: Pick<BuildOptions, 'onProgress' | 'signal'>,
    postCreate: boolean | undefined,
  ): Promise<Build> {
    let draft = start;
    const { signal, onProgress } = options;
    let jobId = draft.jobId;
    if (jobId === null) {
      let delay = INSPECTION_POLL_FIRST_MS;
      while (INSPECTING.has(draft.inspectionStatus) && draft.failure === null) {
        await this.notify(onProgress, makeBuild({ draftId: draft.draftId, state: 'inspecting', raw: draft.raw }));
        if (outOfTime(deadline, delay)) return makeBuild({ draftId: draft.draftId, state: 'inspecting', raw: draft.raw });
        await this.http.sleep(delay, signal);
        delay = Math.min(INSPECTION_POLL_CEILING_MS, delay * 1.5);
        draft = await this.getDraft(draft.draftId, { signal });
      }
      const error = inspectionError(draft);
      if (error) throw error;
      jobId = draft.jobId;
    }
    if (jobId === null) {
      if (draft.failure !== null) throw createRefusal({}, draft); // the creation already ended on a failure: not resent
      jobId = await this.startBuild(draft.draftId, deadline, options, postCreate);
      if (jobId === null) return makeBuild({ draftId: draft.draftId, state: 'creating' });
    }
    return this.follow(draft.draftId, jobId, deadline, options);
  }

  /** The job id of the build of this draft, starting it once if nothing did. `null` when time ran out. */
  private async startBuild(
    draftId: string,
    deadline: number | undefined,
    options: Pick<BuildOptions, 'onProgress' | 'signal'>,
    postCreate: boolean | undefined,
  ): Promise<string | null> {
    const { signal, onProgress } = options;
    const path = `/previews/${encodeSegment(draftId)}/create`;
    let status: Record<string, unknown>;
    if (postCreate) {
      status = await this.call('POST', path, { body: {}, signal });
    } else {
      status = await this.call('GET', path, { signal });
      if (status.state === 'idle' && !str(status.job_id)) {
        const draft = await this.getDraft(draftId, { signal });
        if (draft.jobId) return draft.jobId;
        if (draft.failure !== null) throw createRefusal(status, draft);
        status = await this.call('POST', path, { body: {}, signal });
      }
    }
    for (;;) {
      const jobId = str(status.job_id);
      if (jobId) return jobId;
      if (status.state === 'idle') {
        // It ended with no job: the draft says why.
        const draft = await this.getDraft(draftId, { signal });
        if (draft.jobId) return draft.jobId;
        throw createRefusal(status, draft);
      }
      const position = status.queue_position;
      await this.notify(
        onProgress,
        makeBuild({
          draftId,
          state: 'creating',
          raw: status,
          queuePosition: typeof position === 'number' && Number.isInteger(position) ? position : null,
        }),
      );
      if (outOfTime(deadline, MIN_BUILD_POLL_MS)) return null;
      await this.http.sleep(MIN_BUILD_POLL_MS, signal);
      throwIfAborted(signal);
      status = await this.call('GET', path, { hold: true, signal });
    }
  }

  private async follow(
    draftId: string | null,
    jobId: string,
    deadline: number | undefined,
    options: Pick<BuildOptions, 'onProgress' | 'signal'>,
  ): Promise<Build> {
    const { signal, onProgress } = options;
    const path = `/builds/${encodeSegment(jobId)}`;
    let build: Build;
    for (;;) {
      build = buildFromJob(await this.call('GET', path, { hold: true, signal }), draftId);
      build.jobId ??= jobId;
      await this.notify(onProgress, build);
      if (build.terminal) break;
      if (outOfTime(deadline, MIN_BUILD_POLL_MS)) return build;
      await this.http.sleep(MIN_BUILD_POLL_MS, signal);
    }
    if (!build.succeeded) throw jobError(build);
    return this.withResult(build, signal);
  }
}

function deadlineAfter(timeoutMs: number | undefined): number | undefined {
  return timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
}

/** True when sleeping `delayMs` more would pass `deadline` (`undefined`: never). */
function outOfTime(deadline: number | undefined, delayMs: number): boolean {
  return deadline !== undefined && Date.now() + delayMs > deadline;
}
