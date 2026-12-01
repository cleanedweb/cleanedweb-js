import { describe, expect, it } from 'vitest';
import { MemorySeenBackend, SeenStore, identityPathsFromContract, recordKey } from '../src/index.js';
import { sha256Hex } from '../src/seen.js';
import { finishedBody, json, setup } from './helpers.js';

const SOURCE_ID = 'src_0123456789abcdef0123456789';
const VERSION = 'e'.repeat(64);
const CONTRACT = `https://api.cleanedweb.com/v1/sources/${SOURCE_ID}/versions/${VERSION}/contract`;

describe('sha256Hex', () => {
  it('matches the known test vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('a'.repeat(1000))).toBe('41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3');
    expect(sha256Hex('é€')).toBe('f0165711145fd4315008feb1f589eb75f63fb382417be0782a1c1cab418bc0c4');
  });
});

describe('recordKey', () => {
  it('uses the declared identity, nested paths included, and ignores other fields', () => {
    const a = recordKey({ id: 1, title: 'x', meta: { ref: 'r' } }, ['id', 'meta.ref']);
    const b = recordKey({ meta: { ref: 'r' }, title: 'changed', id: 1 }, ['id', 'meta.ref']);
    expect(a).toEqual(b);
    expect(a.declared).toBe(true);
  });

  it('hashes the whole record without an identity, whatever the key order, and notices a changed field', () => {
    const base = recordKey({ a: 1, b: [1, 2] });
    expect(base.declared).toBe(false);
    expect(recordKey({ b: [1, 2], a: 1 }).key).toBe(base.key);
    expect(recordKey({ a: 2, b: [1, 2] }).key).not.toBe(base.key);
  });

  it('falls back to the hash when a record lacks the identity', () => {
    expect(recordKey({ title: 'x' }, ['id']).declared).toBe(false);
    expect(recordKey({ id: '', title: 'x' }, ['id']).declared).toBe(false);
  });
});

describe('identityPathsFromContract', () => {
  it('reads one or many paths from the contract marker', () => {
    expect(identityPathsFromContract({ openapi: { 'x-cleanedweb-contract': { record_identity_path: 'url' } } })).toEqual(['url']);
    expect(identityPathsFromContract({ 'x-cleanedweb-contract': { record_identity_paths: ['a', 'b'], record_identity_path: 'z' } })).toEqual(['a', 'b']);
    expect(identityPathsFromContract({ openapi: {} })).toEqual([]);
    expect(identityPathsFromContract(null)).toEqual([]);
  });
});

describe('SeenStore', () => {
  it('returns new records once each, in order, and counts the repeats', async () => {
    const store = new SeenStore();
    const first = await store.filterNew('ns', [{ id: 1 }, { id: 2 }, { id: 1 }], ['id']);
    expect(first.records).toEqual([{ id: 1 }, { id: 2 }]);
    expect(first).toMatchObject({ seenCount: 1, identity: 'contract' });
    const second = await store.filterNew('ns', [{ id: 2 }, { id: 3 }], ['id']);
    expect(second.records).toEqual([{ id: 3 }]);
    expect(await store.count('ns')).toBe(3);
    // Namespaces are separate.
    expect((await store.filterNew('other', [{ id: 1 }], ['id'])).records).toEqual([{ id: 1 }]);
  });

  it('reports mixed identity when some records lack the declared one', async () => {
    const result = await new SeenStore().filterNew('ns', [{ id: 1 }, { title: 'no id' }], ['id']);
    expect(result.identity).toBe('mixed');
  });

  it('leaves records unmarked with mark: false until commit', async () => {
    const store = new SeenStore();
    const held = await store.filterNew('ns', [{ id: 1 }], ['id'], { mark: false });
    expect((await store.filterNew('ns', [{ id: 1 }], ['id'], { mark: false })).records).toHaveLength(1);
    await held.commit();
    expect((await store.filterNew('ns', [{ id: 1 }], ['id'])).records).toEqual([]);
  });

  it('keeps keys in a pluggable, async backend and restores them from a snapshot', async () => {
    const memory = new MemorySeenBackend();
    const slow = {
      known: async (ns: string, keys: string[]) => memory.known(ns, keys),
      add: async (ns: string, keys: string[]) => memory.add(ns, keys),
      count: async (ns: string) => memory.count(ns),
    };
    await new SeenStore(slow).filterNew('ns', [{ id: 1 }, { id: 2 }], ['id']);
    const restored = new SeenStore(new MemorySeenBackend(JSON.parse(JSON.stringify(memory.snapshot()))));
    const result = await restored.filterNew('ns', [{ id: 2 }, { id: 3 }], ['id']);
    expect(result.records).toEqual([{ id: 3 }]);
  });

  it('never stores record content, only fixed-size keys', async () => {
    const memory = new MemorySeenBackend();
    await new SeenStore(memory).filterNew('ns', [{ secret: 'password-1234' }]);
    expect(JSON.stringify(memory.snapshot())).not.toContain('password');
    expect(memory.snapshot().ns![0]).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('sources.run with newOnly', () => {
  const finished = (records: unknown[]) => ({
    ...finishedBody(records),
    summary: { ...finishedBody(records).summary, definition_version: VERSION },
    metadata: { definition_version: VERSION },
  });
  const contract = { openapi: { 'x-cleanedweb-contract': { record_identity_path: 'url' } } };

  it('returns the unseen records in newRecords and keeps every record in records', async () => {
    const store = new SeenStore();
    const a = { title: 'a', url: 'https://example.com/a' };
    const b = { title: 'b', url: 'https://example.com/b' };
    const { cw, calls } = setup([() => json(200, finished([a, b])), () => json(200, contract), () => json(200, finished([{ ...a, title: 'a renamed' }, b, { title: 'c', url: 'https://example.com/c' }]))]);

    const first = await cw.sources.run(SOURCE_ID, { newOnly: store });
    expect(first.records).toHaveLength(2);
    expect(first.newRecords!.records).toEqual([a, b]);
    expect(first.newRecords).toMatchObject({ seenCount: 0, identity: 'contract' });
    expect(calls[1]!.url).toBe(CONTRACT);

    // The contract is read once per client; a renamed record keeps its identity.
    const second = await cw.sources.run(SOURCE_ID, { newOnly: store });
    expect(second.records).toHaveLength(3);
    expect(second.newRecords!.records.map((r) => (r as { title: string }).title)).toEqual(['c']);
    expect(second.newRecords!.seenCount).toBe(2);
    expect(calls).toHaveLength(3);
  });

  it('falls back to hashing the record when the contract cannot be read', async () => {
    const { cw } = setup([() => json(200, finished([{ url: 'u1' }])), () => json(403, { detail: 'needs read' })], { maxRetries: 0 });
    const result = await cw.sources.run(SOURCE_ID, { newOnly: new SeenStore() });
    expect(result.newRecords).toMatchObject({ identity: 'hash', records: [{ url: 'u1' }] });
  });

  it('mark: false via markSeen leaves the commit to the caller', async () => {
    const store = new SeenStore();
    const answers = () => [() => json(200, finished([{ url: 'u1' }])), () => json(200, contract)];
    const held = await setup(answers()).cw.sources.run(SOURCE_ID, { newOnly: store, markSeen: false });
    expect(held.newRecords!.records).toHaveLength(1);
    await held.newRecords!.commit();
    const again = await setup(answers()).cw.sources.run(SOURCE_ID, { newOnly: store });
    expect(again.newRecords!.records).toEqual([]);
  });

  it('needs wait', async () => {
    const { cw, calls } = setup([]);
    await expect(cw.sources.run(SOURCE_ID, { newOnly: new SeenStore(), wait: false })).rejects.toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(0);
  });
});
