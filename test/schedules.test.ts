import { describe, expect, it } from 'vitest';
import { IdempotencyConflictError, NotFoundError, SeenStore, ValidationError } from '../src/index.js';
import { json, setup } from './helpers.js';

const BASE = 'https://api.cleanedweb.com';
const SCHEDULES = `${BASE}/v1/schedules`;
const SID = 'sch_0123456789abcdef';
const SOURCE_ID = 'src_0123456789abcdef0123456789';
const VERSION = 'e'.repeat(64);
const RUN1 = '1'.repeat(32);
const RUN2 = '2'.repeat(32);
const RUN3 = '3'.repeat(32);

const schedule = (extra: Record<string, unknown> = {}) => ({
  schedule_id: SID,
  name: 'Daily jobs',
  state: 'active',
  target: { source_id: SOURCE_ID },
  source_id: SOURCE_ID,
  input: { query: 'python' },
  max_items: 100,
  timeout_seconds: 10800,
  cadence: { every: 'day', at_utc: '06:30', weekday: null },
  next_due_at: '2026-11-25T06:30:00Z',
  attention: [],
  ...extra,
});

describe('schedules.create', () => {
  it('sends the body and an idempotency key, and returns the schedule with the key', async () => {
    const { cw, calls } = setup([() => json(201, schedule())]);
    const created = await cw.schedules.create({
      sourceId: SOURCE_ID,
      input: { query: 'python' },
      every: 'day',
      atUtc: '06:30',
      maxItems: 100,
      runNow: true,
      name: 'Daily jobs',
      idempotencyKey: 'daily-jobs-1',
    });
    expect(calls[0]).toMatchObject({ method: 'POST', url: SCHEDULES });
    expect(calls[0]!.headers['idempotency-key']).toBe('daily-jobs-1');
    expect(calls[0]!.headers.authorization).toMatch(/^Bearer /);
    expect(calls[0]!.body).toEqual({
      every: 'day',
      source_id: SOURCE_ID,
      at_utc: '06:30',
      name: 'Daily jobs',
      input: { query: 'python' },
      max_items: 100,
      run_now: true,
    });
    expect(created).toMatchObject({ schedule_id: SID, state: 'active', replayed: false, idempotencyKey: 'daily-jobs-1' });
  });

  it('sends a changes alert or a condition alert as given', async () => {
    const changes = { on: ['new', 'changed'] as const, fields: ['price'], notify_url: 'https://hooks.example.com/a' };
    const { cw, calls } = setup([() => json(201, schedule()), () => json(201, schedule())]);
    await cw.schedules.create({ sourceId: SOURCE_ID, every: 'day', alert: { ...changes, on: [...changes.on] } });
    expect(calls[0]!.body).toMatchObject({ alert: { on: ['new', 'changed'], fields: ['price'], notify_url: 'https://hooks.example.com/a' } });
    await cw.schedules.create({ sourceId: SOURCE_ID, every: 'day', alert: { field: 'price', op: 'lt', value: 149 } });
    expect(calls[1]!.body).toMatchObject({ alert: { field: 'price', op: 'lt', value: 149 } });
  });

  it('schedules a catalog endpoint and generates the key when omitted', async () => {
    const { cw, calls } = setup([() => json(201, schedule({ source_id: null, target: { api_id: 'a', endpoint_id: 'a_search' } }))]);
    const created = await cw.schedules.create({ apiId: 'a', endpointId: 'a_search', every: 'week', weekday: 0, version: 2, fields: ['title'], timeoutSeconds: 600 });
    expect(calls[0]!.body).toEqual({
      every: 'week',
      api_id: 'a',
      endpoint_id: 'a_search',
      fields: ['title'],
      version: 2,
      timeout_seconds: 600,
      weekday: 0,
    });
    expect(created.idempotencyKey).toBe(calls[0]!.headers['idempotency-key']);
    expect(created.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('sends every way to say when it runs', async () => {
    const { cw, calls } = setup([1, 2, 3, 4].map(() => () => json(201, schedule())));
    await cw.schedules.create({ sourceId: SOURCE_ID, every: 'minute', intervalMinutes: 15 });
    await cw.schedules.create({ sourceId: SOURCE_ID, every: 'hour', intervalHours: 6, times: ['02:00'], weekdays: [0, 4] });
    await cw.schedules.create({ sourceId: SOURCE_ID, every: 'day', times: ['09:00', '15:00'], timezone: 'Europe/Berlin' });
    await cw.schedules.create({ sourceId: SOURCE_ID, every: 'month', monthDays: [1, 31], endsOn: '2027-03-31' });
    expect(calls.map((c) => c.body)).toEqual([
      { source_id: SOURCE_ID, every: 'minute', interval_minutes: 15 },
      { source_id: SOURCE_ID, every: 'hour', interval_hours: 6, times: ['02:00'], weekdays: [0, 4] },
      { source_id: SOURCE_ID, every: 'day', times: ['09:00', '15:00'], timezone: 'Europe/Berlin' },
      { source_id: SOURCE_ID, every: 'month', month_days: [1, 31], ends_on: '2027-03-31' },
    ]);
  });

  it('marks a replay answered with Idempotent-Replayed', async () => {
    const { cw } = setup([() => json(200, schedule(), { 'idempotent-replayed': 'true' })]);
    const again = await cw.schedules.create({ sourceId: SOURCE_ID, every: 'hour', idempotencyKey: 'k1' });
    expect(again.replayed).toBe(true);
  });

  it('retries a lost response with the same key and sends one schedule', async () => {
    const { cw, calls } = setup([() => new Error('socket hang up'), () => json(201, schedule())]);
    const created = await cw.schedules.create({ sourceId: SOURCE_ID, every: 'day', idempotencyKey: 'k2' });
    expect(created.schedule_id).toBe(SID);
    expect(calls.map((c) => c.headers['idempotency-key'])).toEqual(['k2', 'k2']);
  });

  it('maps a key reused for another request to IdempotencyConflictError and stamps the key', async () => {
    const { cw } = setup([() => json(409, { detail: { code: 'schedule_idempotency_conflict', message: 'key in use' } })]);
    const error = (await cw.schedules.create({ sourceId: SOURCE_ID, every: 'day', idempotencyKey: 'k3' }).catch((e: unknown) => e)) as IdempotencyConflictError;
    expect(error).toBeInstanceOf(IdempotencyConflictError);
    expect(error.idempotencyKey).toBe('k3');
  });

  it('maps a server refusal to ValidationError', async () => {
    const { cw } = setup([() => json(422, { detail: [{ loc: ['body', 'input'], msg: 'query is required' }] })]);
    await expect(cw.schedules.create({ sourceId: SOURCE_ID, every: 'day' })).rejects.toBeInstanceOf(ValidationError);
  });

  it('checks the arguments before sending anything', async () => {
    const { cw, calls } = setup([]);
    await expect(cw.schedules.create({ every: 'day' })).rejects.toThrow(/apiId and endpointId, or sourceId/);
    await expect(cw.schedules.create({ sourceId: 's', apiId: 'a', endpointId: 'e', every: 'day' })).rejects.toThrow(TypeError);
    await expect(cw.schedules.create({ apiId: 'a', every: 'day' })).rejects.toThrow(TypeError);
    await expect(cw.schedules.create({ sourceId: 's', every: '' as 'day' })).rejects.toThrow(/every/);
    await expect(cw.schedules.create({ sourceId: 's', every: 'day', times: ['9:00'] })).rejects.toThrow(/HH:MM/);
    await expect(cw.schedules.create({ sourceId: 's', every: 'week', weekdays: [7] })).rejects.toThrow(RangeError);
    await expect(cw.schedules.create({ sourceId: 's', every: 'month', monthDays: [0] })).rejects.toThrow(RangeError);
    await expect(cw.schedules.create({ sourceId: 's', every: 'day', atUtc: '24:00' })).rejects.toThrow(/HH:MM/);
    await expect(cw.schedules.create({ sourceId: 's', every: 'week', weekday: 7 })).rejects.toThrow(RangeError);
    await expect(cw.schedules.create({ sourceId: 's', every: 'day', maxItems: 0 })).rejects.toThrow(RangeError);
    await expect(cw.schedules.create({ sourceId: 's', every: 'day', idempotencyKey: 'bad key' })).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });
});

describe('schedules.update', () => {
  it('sends only what changes, and null removes a setting', async () => {
    const { cw, calls } = setup([1, 2, 3].map(() => () => json(200, schedule())));
    expect((await cw.schedules.update(SID, { every: 'minute', intervalMinutes: 30 })).schedule_id).toBe(SID);
    await cw.schedules.update(SID, { maxItems: null, name: null, alert: null });
    await cw.schedules.update(SID, { input: { query: 'go' }, fields: ['title'], timeoutSeconds: 600, maxItems: 5 });
    expect(calls[0]).toMatchObject({ method: 'POST', url: `${SCHEDULES}/${SID}` });
    expect(calls.map((c) => c.body)).toEqual([
      { every: 'minute', interval_minutes: 30 },
      { max_items: null, name: null, alert: null },
      { input: { query: 'go' }, fields: ['title'], timeout_seconds: 600, max_items: 5 },
    ]);
  });

  it('checks the changes before sending anything', async () => {
    const { cw, calls } = setup([]);
    await expect(cw.schedules.update(SID, {})).rejects.toThrow(/at least one/);
    await expect(cw.schedules.update(SID, { times: ['09:00'] })).rejects.toThrow(/every/);
    await expect(cw.schedules.update(SID, { maxItems: 0 })).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });
});

describe('schedules list, get, pause, resume, delete', () => {
  it('lists with the workspace limit', async () => {
    const { cw, calls } = setup([() => json(200, { schedules: [schedule()], limit: 50, alert_channels: ['notify_slack'] })]);
    const list = await cw.schedules.list();
    expect(list.limit).toBe(50);
    expect(list.alert_channels).toEqual(['notify_slack']);
    expect(list.schedules[0]!.schedule_id).toBe(SID);
    expect(calls[0]).toMatchObject({ method: 'GET', url: SCHEDULES });
  });

  it('gets, pauses and resumes by id', async () => {
    const { cw, calls } = setup([
      () => json(200, schedule()),
      () => json(200, schedule({ state: 'paused', pause_reason: 'paused_by_customer', inflight_run_id: RUN1 })),
      () => json(200, schedule({ skipped_slots: 3 })),
    ]);
    expect((await cw.schedules.get(SID)).state).toBe('active');
    const paused = await cw.schedules.pause(SID);
    expect(paused).toMatchObject({ state: 'paused', inflight_run_id: RUN1 });
    expect((await cw.schedules.resume(SID)).skipped_slots).toBe(3);
    expect(calls.map((c) => `${c.method} ${c.url.replace(BASE, '')}`)).toEqual([
      `GET /v1/schedules/${SID}`,
      `POST /v1/schedules/${SID}/pause`,
      `POST /v1/schedules/${SID}/resume`,
    ]);
    expect(calls.every((c) => c.headers['idempotency-key'] === undefined)).toBe(true);
  });

  it('deletes', async () => {
    const { cw, calls } = setup([() => json(200, { schedule_id: SID, deleted: true, inflight_run_id: null })]);
    expect(await cw.schedules.delete(SID)).toEqual({ schedule_id: SID, deleted: true, inflight_run_id: null });
    expect(calls[0]).toMatchObject({ method: 'DELETE', url: `${SCHEDULES}/${SID}` });
  });

  it('maps an unknown schedule to NotFoundError and encodes the id', async () => {
    const { cw, calls } = setup([() => json(404, { detail: 'Schedule not found' })], { maxRetries: 0 });
    await expect(cw.schedules.get('a/b')).rejects.toBeInstanceOf(NotFoundError);
    expect(calls[0]!.url).toBe(`${SCHEDULES}/a%2Fb`);
  });
});

const run = (id: string, extra: Record<string, unknown> = {}) => ({
  run_id: id,
  status: 'finished',
  source_id: SOURCE_ID,
  definition_version: VERSION,
  created_at: '2026-11-25T06:30:00Z',
  finished_at: '2026-11-25T06:31:00Z',
  ...extra,
});

const itemsPage = (id: string, items: unknown[]) => ({ run_id: id, items, count: items.length, next_cursor: null, run_status: 'finished' });

const contract = (paths: string[]) => ({ openapi: { 'x-cleanedweb-contract': { record_identity_paths: paths } } });

describe('schedules.runs and newRecords', () => {
  it('runs reads the runs of the schedule source, newest first, across pages', async () => {
    const { cw, calls } = setup([
      () => json(200, schedule()),
      () => json(200, { runs: [run(RUN2)], next_cursor: 'c1' }),
      () => json(200, { runs: [run(RUN1)], next_cursor: null }),
    ]);
    const ids: string[] = [];
    for await (const r of cw.schedules.runs(SID)) ids.push(r.run_id);
    expect(ids).toEqual([RUN2, RUN1]);
    expect(calls[1]!.url).toBe(`${BASE}/v1/runs?source_id=${SOURCE_ID}`);
    expect(calls[2]!.url).toBe(`${BASE}/v1/runs?source_id=${SOURCE_ID}&cursor=c1`);
  });

  it('newRecords returns only unseen records, oldest run first, and reads each run once', async () => {
    const store = new SeenStore();
    const first = setup([
      () => json(200, schedule()),
      () => json(200, { runs: [run(RUN2), run(RUN1)], next_cursor: null }),
      () => json(200, itemsPage(RUN1, [{ id: 'a' }, { id: 'b' }])),
      () => json(200, itemsPage(RUN2, [{ id: 'b' }, { id: 'c' }])),
      () => json(200, contract(['id'])),
    ]);
    const one = await first.cw.schedules.newRecords(SID, store);
    expect(one.records).toEqual([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
    expect(one).toMatchObject({ seenCount: 1, identity: 'contract', runIds: [RUN1, RUN2] });
    expect(first.calls[1]!.url).toContain('status=finished');
    expect(first.calls[4]!.url).toBe(`${BASE}/v1/sources/${SOURCE_ID}/versions/${VERSION}/contract`);

    // A later pass reads only the run it has not handled, and skips what it has seen.
    const next = setup([
      () => json(200, schedule()),
      () => json(200, { runs: [run(RUN3), run(RUN2), run(RUN1)], next_cursor: null }),
      () => json(200, itemsPage(RUN3, [{ id: 'c' }, { id: 'd' }])),
      () => json(200, contract(['id'])),
    ]);
    const two = await next.cw.schedules.newRecords(SID, store);
    expect(two.records).toEqual([{ id: 'd' }]);
    expect(two.runIds).toEqual([RUN3]);
    expect(next.calls.some((c) => c.url.includes(RUN2))).toBe(false);

    // Nothing new: no run is read, no contract is fetched.
    const none = setup([() => json(200, schedule()), () => json(200, { runs: [run(RUN3)], next_cursor: null })]);
    expect((await none.cw.schedules.newRecords(SID, store)).records).toEqual([]);
    expect(none.calls).toHaveLength(2);
  });

  it('mark: false leaves the records and runs unmarked until commit', async () => {
    const store = new SeenStore();
    const answers = () => [
      () => json(200, schedule()),
      () => json(200, { runs: [run(RUN1)], next_cursor: null }),
      () => json(200, itemsPage(RUN1, [{ id: 'a' }])),
      () => json(404, { detail: 'no contract' }),
    ];
    const held = await setup(answers(), { maxRetries: 0 }).cw.schedules.newRecords(SID, store, { mark: false });
    expect(held).toMatchObject({ identity: 'hash' });
    expect(held.records).toEqual([{ id: 'a' }]);
    const again = await setup(answers(), { maxRetries: 0 }).cw.schedules.newRecords(SID, store, { mark: false });
    expect(again.records).toEqual([{ id: 'a' }]);
    await held.commit();
    await held.commit(); // safe twice
    const after = setup([() => json(200, schedule()), () => json(200, { runs: [run(RUN1)], next_cursor: null })]);
    expect((await after.cw.schedules.newRecords(SID, store)).records).toEqual([]);
  });

  it('maxRuns reads only the newest unread runs; fullScan reads past a handled run', async () => {
    const store = new SeenStore();
    await store.markRuns(`schedule:${SID}`, [RUN2]);
    const limited = setup([
      () => json(200, schedule()),
      () => json(200, { runs: [run(RUN3), run(RUN2), run(RUN1)], next_cursor: null }),
      () => json(200, itemsPage(RUN3, [{ id: 'z' }])),
      () => json(200, contract(['id'])),
    ]);
    expect((await limited.cw.schedules.newRecords(SID, store, { maxRuns: 1 })).runIds).toEqual([RUN3]);

    const full = setup([
      () => json(200, schedule()),
      () => json(200, { runs: [run(RUN2), run(RUN1)], next_cursor: null }),
      () => json(200, itemsPage(RUN1, [{ id: 'q' }])),
      () => json(200, contract(['id'])),
    ]);
    const result = await full.cw.schedules.newRecords(SID, store, { fullScan: true });
    expect(result.runIds).toEqual([RUN1]);
    expect(result.records).toEqual([{ id: 'q' }]);
  });

  it('needs a schedule that names a source', async () => {
    const { cw } = setup([() => json(200, schedule({ source_id: null }))]);
    await expect(cw.schedules.newRecords(SID, new SeenStore())).rejects.toThrow(/names no source_id/);
  });
});

describe('schedules.testAlert', () => {
  const link = 'https://hooks.slack.com/services/T000/B000/XXXX';

  it('posts what was given and returns the answer', async () => {
    const answer = { delivered: true, records_shown: 0, results: [] };
    const { cw, calls } = setup([() => json(200, answer)]);
    expect(await cw.schedules.testAlert({ notifySlack: link, runId: RUN1 })).toEqual(answer);
    expect(calls[0]).toMatchObject({ method: 'POST', url: `${SCHEDULES}/test` });
    expect(calls[0]!.body).toEqual({ notify_slack: link, run_id: RUN1 });
  });

  it('needs a link or a schedule', async () => {
    const { cw, calls } = setup([]);
    await expect(cw.schedules.testAlert({ runId: RUN1 })).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });
});
