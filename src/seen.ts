/**
 * Only new records, on the client: a store of the records you have already seen.
 *
 * The server has no "changed since" read yet, so every run still delivers (and bills) all of its
 * records. A {@link SeenStore} remembers which of them you already handled, keyed by the record
 * identity the API's contract declares (`record_identity_path` or `record_identity_paths`); without
 * a declared identity, or when a record lacks it, the key is a SHA-256 of the whole record, which
 * treats any changed field as a new record.
 *
 * The default store keeps keys in memory. To keep them across restarts, pass a {@link SeenBackend}
 * that reads and writes your own storage (a file, a database, KV), or save and load a
 * {@link MemorySeenBackend} with `snapshot()`. Namespaces keep sources apart: one store serves many
 * APIs (the namespace is the `source_id`, or a schedule's own name for run bookkeeping).
 */

import type { AnyRecord } from './types.js';

/** Where a {@link SeenStore} keeps its keys. Methods may be async. Keys are opaque hex strings. */
export interface SeenBackend {
  /** The subset of `keys` the namespace already holds. */
  known(namespace: string, keys: string[]): Promise<Iterable<string>> | Iterable<string>;
  /** Remember `keys` (idempotent). */
  add(namespace: string, keys: string[]): Promise<void> | void;
  /** How many keys the namespace holds. */
  count(namespace: string): Promise<number> | number;
}

/** The saved form of a {@link MemorySeenBackend}: namespace to keys. */
export type SeenSnapshot = Record<string, string[]>;

/** Keeps keys in memory. `snapshot()` and the constructor save and restore them. */
export class MemorySeenBackend implements SeenBackend {
  private readonly data = new Map<string, Set<string>>();

  constructor(snapshot: SeenSnapshot = {}) {
    for (const [namespace, keys] of Object.entries(snapshot)) this.data.set(namespace, new Set(keys));
  }

  known(namespace: string, keys: string[]): string[] {
    const have = this.data.get(namespace);
    return have ? keys.filter((key) => have.has(key)) : [];
  }

  add(namespace: string, keys: string[]): void {
    let have = this.data.get(namespace);
    if (!have) {
      have = new Set();
      this.data.set(namespace, have);
    }
    for (const key of keys) have.add(key);
  }

  count(namespace: string): number {
    return this.data.get(namespace)?.size ?? 0;
  }

  /** A JSON-serializable copy of every namespace. */
  snapshot(): SeenSnapshot {
    return Object.fromEntries([...this.data].map(([namespace, keys]) => [namespace, [...keys].sort()]));
  }
}

/** How the keys of a batch were made: the contract's identity, a hash of each record, or both. */
export type SeenIdentity = 'contract' | 'hash' | 'mixed';

/** The unseen records of a batch, and what was left out. */
export interface NewRecords<T = AnyRecord> {
  records: T[];
  /** Records skipped because they were seen before (or repeated in the batch). */
  seenCount: number;
  /** `contract`: the API's declared identity. `hash`: a hash of the whole record (a changed field makes it new). `mixed`: both. */
  identity: SeenIdentity;
  /** For a schedule, the runs that were read. */
  runIds: string[];
  /** Remembers these records (and the runs they came from). Already done unless you passed `mark: false`; safe to call twice. */
  commit(): Promise<void>;
}

/** The record identity paths a source version's contract declares, or `[]`. */
export function identityPathsFromContract(contract: unknown): string[] {
  if (!isObject(contract)) return [];
  const openapi = contract.openapi;
  let marker = isObject(openapi) ? openapi['x-cleanedweb-contract'] : undefined;
  if (!isObject(marker)) marker = contract['x-cleanedweb-contract'];
  if (!isObject(marker)) return [];
  const many = marker.record_identity_paths;
  if (Array.isArray(many) && many.length > 0 && many.every((p) => typeof p === 'string' && p !== '')) {
    return many as string[];
  }
  const one = marker.record_identity_path;
  return typeof one === 'string' && one !== '' ? [one] : [];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lookup(record: Record<string, unknown>, path: string): unknown {
  if (path in record) return record[path];
  let value: unknown = record;
  for (const part of path.split('.')) {
    if (!isObject(value) || !(part in value)) return null;
    value = value[part];
  }
  return value;
}

/** JSON with sorted keys and no spaces, so equal records give equal text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * `{ key, declared }`: the identity of `record` and whether it came from the declared paths. The
 * key is a SHA-256 of the identity values (or of the whole record when no path resolves to a
 * value), so keys have one size and the store never holds record content.
 */
export function recordKey(record: AnyRecord, identityPaths: readonly string[] = []): { key: string; declared: boolean } {
  if (identityPaths.length > 0) {
    const values = identityPaths.map((path) => lookup(record, path));
    if (values.every((value) => value !== null && value !== undefined && value !== '')) {
      return { key: sha256Hex(`id:${canonical(values)}`), declared: true };
    }
  }
  return { key: sha256Hex(`rec:${canonical(record)}`), declared: false };
}

function digest(value: string): string {
  return sha256Hex(`key:${value}`);
}

export interface FilterNewOptions {
  /** Remember the new records before returning (default `true`). */
  mark?: boolean;
  /** Runs the records came from, remembered under `namespace` on commit so a schedule's slots are read once. */
  runs?: { namespace: string; ids: string[] };
}

/** Remembers which records (and runs) you have already handled. */
export class SeenStore {
  private readonly backend: SeenBackend;

  /** `backend` defaults to an in-memory one. */
  constructor(backend: SeenBackend = new MemorySeenBackend()) {
    this.backend = backend;
  }

  /** How many keys the namespace holds. */
  async count(namespace: string): Promise<number> {
    return this.backend.count(namespace);
  }

  /**
   * The records of `records` not seen before in `namespace`, in order, once each. With `mark`
   * (default) they are remembered before this returns; with `mark: false` call `commit()` after you
   * have handled them, so a crash in between shows them again next time instead of losing them.
   */
  async filterNew<T extends AnyRecord = AnyRecord>(
    namespace: string,
    records: Iterable<T>,
    identityPaths: readonly string[] = [],
    options: FilterNewOptions = {},
  ): Promise<NewRecords<T>> {
    const keyed: Array<{ key: string; declared: boolean; record: T }> = [];
    for (const record of records) {
      if (!isObject(record)) continue;
      keyed.push({ ...recordKey(record, identityPaths), record });
    }
    const known = new Set(await this.backend.known(namespace, keyed.map((k) => k.key)));
    const fresh: T[] = [];
    const pending: string[] = [];
    const pendingSet = new Set<string>();
    let declaredCount = 0;
    for (const { key, declared, record } of keyed) {
      if (known.has(key) || pendingSet.has(key)) continue;
      pendingSet.add(key);
      pending.push(key);
      fresh.push(record);
      if (declared) declaredCount += 1;
    }
    let identity: SeenIdentity;
    if (fresh.length === 0) identity = identityPaths.length > 0 ? 'contract' : 'hash';
    else if (declaredCount === fresh.length) identity = 'contract';
    else identity = declaredCount === 0 ? 'hash' : 'mixed';

    let pendingKeys = pending;
    let pendingRuns = options.runs?.ids ?? [];
    const result: NewRecords<T> = {
      records: fresh,
      seenCount: keyed.length - fresh.length,
      identity,
      runIds: [...pendingRuns],
      commit: async () => {
        const keys = pendingKeys;
        const runs = pendingRuns;
        pendingKeys = [];
        pendingRuns = [];
        if (keys.length > 0) await this.backend.add(namespace, keys);
        if (options.runs && runs.length > 0) await this.markRuns(options.runs.namespace, runs);
      },
    };
    if (options.mark !== false) await result.commit();
    return result;
  }

  /** Whether the run was already read under `namespace` (a schedule's slots are read once). */
  async runSeen(namespace: string, runId: string): Promise<boolean> {
    const known = [...(await this.backend.known(namespace, [digest(runId)]))];
    return known.length > 0;
  }

  async markRuns(namespace: string, runIds: Iterable<string>): Promise<void> {
    const keys = [...runIds].map(digest);
    if (keys.length > 0) await this.backend.add(namespace, keys);
  }
}

// --- SHA-256 (sync, so it works in every runtime without crypto.subtle) -------------------

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** The SHA-256 of `text` (UTF-8) as lowercase hex. */
export function sha256Hex(text: string): string {
  const data = new TextEncoder().encode(text);
  const total = Math.ceil((data.length + 9) / 64) * 64;
  const bytes = new Uint8Array(total);
  bytes.set(data);
  bytes[data.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(total - 8, Math.floor((data.length * 8) / 0x100000000));
  view.setUint32(total - 4, (data.length * 8) >>> 0);
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Array<number>(64).fill(0);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }
    let a = h[0]!;
    let b = h[1]!;
    let c = h[2]!;
    let d = h[3]!;
    let e = h[4]!;
    let f = h[5]!;
    let g = h[6]!;
    let hh = h[7]!;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + K[i]! + w[i]!) | 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    h[0] = (h[0]! + a) | 0;
    h[1] = (h[1]! + b) | 0;
    h[2] = (h[2]! + c) | 0;
    h[3] = (h[3]! + d) | 0;
    h[4] = (h[4]! + e) | 0;
    h[5] = (h[5]! + f) | 0;
    h[6] = (h[6]! + g) | 0;
    h[7] = (h[7]! + hh) | 0;
  }
  return h.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
}
