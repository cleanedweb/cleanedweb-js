import { describe, expect, it } from 'vitest';
import {
  BuildFailedError,
  CleanedWebConnectionError,
  ConfigurationError,
  PreviewLimitError,
  RateLimitError,
  ScopeRequiredError,
} from '../src/index.js';
import type { Build } from '../src/index.js';
import { API_KEY, json, setup } from './helpers.js';
import type { RecordedCall } from './helpers.js';

const APP = 'https://app.cleanedweb.com';
const BUILDER = `${APP}/api/builder`;
const DRAFT_ID = 'draft_0123456789abcdef';
const JOB_ID = 'job_0123456789abcdef';
const SOURCE_ID = 'src_0123456789abcdef0123456789';
const VERSION = 'e'.repeat(64);
const URL_ = 'https://careers.example.org/jobs';
const SCHEMA = { type: 'object', properties: { title: { type: 'string' } } };

const draft = (status: string | null, extra: Record<string, unknown> = {}) => ({
  draft_id: DRAFT_ID,
  state: status === null || status === 'running' ? 'inspecting' : 'inspected',
  inspection: status === null ? {} : { status },
  ...extra,
});

const job = (state: string, extra: Record<string, unknown> = {}) => ({
  job_id: JOB_ID,
  state,
  source_id: state === 'succeeded' ? SOURCE_ID : null,
  definition_version: state === 'succeeded' ? VERSION : null,
  error_code: null,
  ...extra,
});

const result = { source_id: SOURCE_ID, version: VERSION, schema: SCHEMA };

const limit = (retryAfter: string) =>
  json(
    429,
    { detail: { code: 'preview_limit', message: 'used its previews', cause: 'owner_hourly', limit: 20, window_seconds: 3600 } },
    { 'retry-after': retryAfter },
  );

const route = (call: RecordedCall) => `${call.method} ${call.url.replace(BUILDER, '')}`;

describe('apis.create', () => {
  it('inspects, starts the build once, follows the job and reads the result', async () => {
    const { cw, calls, sleeps } = setup([
      () => json(201, draft('running')),
      () => json(200, draft('running')),
      () => json(200, draft('ready')),
      () => json(202, { state: 'running' }),
      () => json(200, { state: 'started', job_id: JOB_ID }),
      () => json(200, job('queued')),
      () => json(200, job('running')),
      () => json(200, job('succeeded')),
      () => json(200, result),
    ]);
    const states: string[] = [];
    const build = await cw.apis.create(URL_, { want: 'open jobs', onProgress: (b) => void states.push(b.state) });

    expect(build).toMatchObject({
      succeeded: true,
      terminal: true,
      draftId: DRAFT_ID,
      jobId: JOB_ID,
      sourceId: SOURCE_ID,
      version: VERSION,
      schema: SCHEMA,
    });
    expect(calls.map(route)).toEqual([
      'POST /previews',
      `GET /previews/${DRAFT_ID}`,
      `GET /previews/${DRAFT_ID}`,
      `POST /previews/${DRAFT_ID}/create`,
      `GET /previews/${DRAFT_ID}/create?wait=30`,
      `GET /builds/${JOB_ID}?wait=30`,
      `GET /builds/${JOB_ID}?wait=30`,
      `GET /builds/${JOB_ID}?wait=30`,
      `GET /builds/${JOB_ID}/result`,
    ]);
    expect(calls[0]!.body).toEqual({ url: URL_, want: 'open jobs' });
    expect(calls[3]!.body).toEqual({});
    // The key goes to the console origin the builder routes live on.
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/create'))).toHaveLength(1);
    expect(states).toEqual(['inspecting', 'inspecting', 'creating', 'queued', 'running', 'succeeded']);
    expect(sleeps.length).toBeGreaterThan(0);
  });

  it('sends page_kind and country, and trims the url', async () => {
    const { cw, calls } = setup([() => json(201, draft('ready', { job_id: JOB_ID })), () => json(200, job('succeeded')), () => json(200, result)]);
    await cw.apis.create(`  ${URL_} `, { pageKind: 'listing', country: 'AU' });
    expect(calls[0]!.body).toEqual({ url: URL_, page_kind: 'listing', country: 'AU' });
    // A draft that already names its job is followed without a create request.
    expect(calls.some((c) => c.url.endsWith('/create'))).toBe(false);
  });

  it('throws BuildFailedError for a page that cannot be inspected, without creating', async () => {
    const { cw, calls } = setup([
      () => json(201, draft('unsupported', { inspection: { status: 'unsupported', failure: { code: 'no_gateway' } } })),
    ]);
    const error = await cw.apis.create(URL_).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BuildFailedError);
    expect(error).toMatchObject({ code: 'no_gateway', stage: 'inspection', draftId: DRAFT_ID, build: { state: 'failed' } });
    expect(calls).toHaveLength(1);
  });

  it('throws for a typed inspection failure on the draft', async () => {
    const { cw } = setup([
      () => json(201, draft(null)),
      () => json(200, draft(null, { failure: { step: 'inspection', code: 'page_blocked' } })),
    ]);
    await expect(cw.apis.create(URL_)).rejects.toMatchObject({ code: 'page_blocked', stage: 'inspection' });
  });

  it('throws BuildFailedError with code, reason and stage when the job fails', async () => {
    const failure = { code: 'records_not_found', reason: 'no_record_collection', stage: 'record_preview' };
    const { cw } = setup([
      () => json(201, draft('ready', { job_id: JOB_ID })),
      () => json(200, job('running')),
      () => json(200, job('failed', { error_code: 'build_failed', failure })),
    ]);
    const error = (await cw.apis.create(URL_).catch((e: unknown) => e)) as BuildFailedError;
    expect(error).toBeInstanceOf(BuildFailedError);
    expect(error).toMatchObject({ code: 'records_not_found', reason: 'no_record_collection', stage: 'record_preview', jobId: JOB_ID });
    expect(error.build?.state).toBe('failed');
    expect(error.message).toBe('build failed: records_not_found (no_record_collection) at record_preview');
  });

  it('names a cancelled job by its state', async () => {
    const { cw } = setup([() => json(201, draft('ready', { job_id: JOB_ID })), () => json(200, job('cancelled'))]);
    await expect(cw.apis.create(URL_)).rejects.toMatchObject({ code: 'cancelled', stage: 'cancelled' });
  });

  it('refuses an idle create that never named a job, with the draft failure', async () => {
    const { cw } = setup([
      () => json(201, draft('ready')),
      () => json(200, { state: 'idle', refused: 'budget' }),
      () => json(200, draft('ready', { failure: { code: 'quota_exceeded', stage: 'create' } })),
    ]);
    await expect(cw.apis.create(URL_)).rejects.toMatchObject({ code: 'quota_exceeded', stage: 'create' });
  });

  it('wait: false returns right after the preview is accepted', async () => {
    const { cw, calls } = setup([() => json(201, draft('running'))]);
    const build = await cw.apis.create(URL_, { wait: false });
    expect(build).toMatchObject({ state: 'inspecting', draftId: DRAFT_ID, terminal: false });
    expect(calls).toHaveLength(1);
  });

  it('pollTimeoutMs returns the unfinished build, and resume continues it without a second build', async () => {
    const first = setup([
      () => json(201, draft('ready')),
      () => json(200, { state: 'started', job_id: JOB_ID }),
      () => json(200, job('running')),
    ]);
    const unfinished = await first.cw.apis.create(URL_, { pollTimeoutMs: 0 });
    expect(unfinished).toMatchObject({ state: 'running', jobId: JOB_ID, terminal: false });

    const second = setup([() => json(200, job('running')), () => json(200, job('succeeded')), () => json(200, result)]);
    const done = await second.cw.apis.resume({ jobId: JOB_ID, draftId: DRAFT_ID });
    expect(done).toMatchObject({ succeeded: true, sourceId: SOURCE_ID, draftId: DRAFT_ID });
    expect(second.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('does not resend a preview POST after a lost connection, which could make a second preview', async () => {
    const { cw, calls } = setup([() => new TypeError('fetch failed')], { maxRetries: 2 });
    await expect(cw.apis.create(URL_)).rejects.toBeInstanceOf(CleanedWebConnectionError);
    expect(calls).toHaveLength(1);
  });

  it('rejects an empty url', async () => {
    const { cw, calls } = setup([]);
    await expect(cw.apis.create('  ')).rejects.toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(0);
  });

  it('awaits an async onProgress', async () => {
    const { cw } = setup([() => json(201, draft('ready', { job_id: JOB_ID })), () => json(200, job('succeeded')), () => json(200, result)]);
    const order: string[] = [];
    await cw.apis.create(URL_, {
      onProgress: async (b: Build) => {
        await Promise.resolve();
        order.push(b.state);
      },
    });
    expect(order).toEqual(['succeeded']);
  });
});

describe('apis.resume, getDraft, getBuild', () => {
  it('resumes a draft that was never started: reads create status, posts create once', async () => {
    const { cw, calls } = setup([
      () => json(200, draft('ready')), // getDraft
      () => json(200, { state: 'idle' }), // GET create status: nothing started it
      () => json(200, draft('ready')), // no job, no failure
      () => json(202, { state: 'running' }), // POST create
      () => json(200, { state: 'started', job_id: JOB_ID }),
      () => json(200, job('succeeded')),
      () => json(200, result),
    ]);
    const build = await cw.apis.resume({ draftId: DRAFT_ID });
    expect(build.sourceId).toBe(SOURCE_ID);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('resumes a draft whose creation already started: never posts create', async () => {
    const { cw, calls } = setup([
      () => json(200, draft('ready')),
      () => json(200, { state: 'started', job_id: JOB_ID }),
      () => json(200, job('succeeded')),
      () => json(200, result),
    ]);
    await cw.apis.resume({ draftId: DRAFT_ID });
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('needs a handle', async () => {
    const { cw } = setup([]);
    await expect(cw.apis.resume({})).rejects.toBeInstanceOf(TypeError);
  });

  it('getDraft reads the preview', async () => {
    const { cw, calls } = setup([() => json(200, draft('ready', { job_id: JOB_ID }))]);
    const found = await cw.apis.getDraft(DRAFT_ID);
    expect(found).toMatchObject({ draftId: DRAFT_ID, jobId: JOB_ID, inspectionStatus: 'ready' });
    expect(calls[0]!.url).toBe(`${BUILDER}/previews/${DRAFT_ID}`);
  });

  it('getBuild reads once, holds only with wait, and returns a failed build', async () => {
    const { cw, calls } = setup([
      () => json(200, job('failed', { error_code: 'build_failed' })),
      () => json(200, job('succeeded')),
      () => json(200, result),
    ]);
    const failed = await cw.apis.getBuild(JOB_ID);
    expect(failed).toMatchObject({ state: 'failed', errorCode: 'build_failed', terminal: true, succeeded: false });
    expect(calls[0]!.url).toBe(`${BUILDER}/builds/${JOB_ID}`);
    const ok = await cw.apis.getBuild(JOB_ID, { wait: true });
    expect(ok).toMatchObject({ sourceId: SOURCE_ID, schema: SCHEMA });
    expect(calls[1]!.url).toBe(`${BUILDER}/builds/${JOB_ID}?wait=30`);
  });
});

describe('apis errors', () => {
  it('maps preview_limit to PreviewLimitError, a RateLimitError', async () => {
    const { cw } = setup([() => limit('1200')], { maxRetries: 0 });
    const error = (await cw.apis.create(URL_).catch((e: unknown) => e)) as PreviewLimitError;
    expect(error).toBeInstanceOf(PreviewLimitError);
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error).toMatchObject({ limitCause: 'owner_hourly', limit: 20, windowSeconds: 3600, retryAfter: 1200, status: 429 });
  });

  it('maps api_key_scope_required to ScopeRequiredError naming the missing scopes', async () => {
    const { cw } = setup([
      () =>
        json(403, {
          detail: {
            code: 'api_key_scope_required',
            message: 'api key scope required',
            required_scope: 'discover',
            required_scopes: ['discover', 'build'],
            granted_scopes: ['run', 'build'],
          },
        }),
    ]);
    const error = (await cw.apis.create(URL_).catch((e: unknown) => e)) as ScopeRequiredError;
    expect(error).toBeInstanceOf(ScopeRequiredError);
    expect(error).toMatchObject({ requiredScopes: ['discover', 'build'], grantedScopes: ['run', 'build'], missingScopes: ['discover'], status: 403 });
  });

  it('needs a key and sends nothing without one', async () => {
    const { cw, calls } = setup([], { apiKey: undefined });
    await expect(cw.apis.create(URL_)).rejects.toBeInstanceOf(ConfigurationError);
    expect(calls).toHaveLength(0);
  });

  it('sends the key to appUrl only, never to the catalog origin', async () => {
    const { cw, calls } = setup(
      [() => json(201, draft('ready', { job_id: JOB_ID })), () => json(200, job('succeeded')), () => json(200, result), () => json(200, { items: [] })],
      { appUrl: 'http://localhost:3000', catalogUrl: 'http://localhost:4000' },
    );
    await cw.apis.create(URL_);
    expect(calls.every((c) => c.url.startsWith('http://localhost:3000/api/builder'))).toBe(true);
    expect(calls.every((c) => c.headers.authorization === `Bearer ${API_KEY}`)).toBe(true);
    await cw.catalog.list().catch(() => undefined);
    expect(calls[calls.length - 1]!.url.startsWith('http://localhost:4000')).toBe(true);
    expect(calls[calls.length - 1]!.headers.authorization).toBeUndefined();
  });
});

describe('apis.createMany', () => {
  it('returns failed builds, waits out the preview limit and sends the same url again', async () => {
    const second = 'https://careers.example.net/jobs';
    const { cw, calls, sleeps } = setup(
      [
        () => json(201, draft('ready', { job_id: JOB_ID })), // url 1
        () => json(200, job('succeeded')),
        () => json(200, result),
        () => limit('90'), // url 2 refused ...
        () => json(201, draft('unsupported')), // ... then taken, and not buildable
      ],
      { maxRetries: 0 },
    );
    const builds = await cw.apis.createMany([URL_, second]);
    expect(builds.map((b) => b.state)).toEqual(['succeeded', 'failed']);
    expect(builds[1]!.failure).toBeTruthy();
    expect(sleeps).toContain(90_000);
    const previews = calls.filter((c) => c.url.endsWith('/previews'));
    expect(previews.map((c) => (c.body as { url: string }).url)).toEqual([URL_, second, second]);
  });

  it('throws PreviewLimitError when waiting is off or the wait is too long', async () => {
    const off = setup([() => limit('90')], { maxRetries: 0 });
    await expect(off.cw.apis.createMany([URL_], { waitForLimit: false })).rejects.toBeInstanceOf(PreviewLimitError);
    const long = setup([() => limit('1200')], { maxRetries: 0 });
    await expect(long.cw.apis.createMany([URL_], { maxLimitWaitMs: 60_000 })).rejects.toBeInstanceOf(PreviewLimitError);
    expect(long.sleeps).toEqual([]);
  });
});
