/**
 * A small in-memory stand-in for the parts of Firestore that these routes use:
 * collection/doc/collection/doc paths, get, set (with merge), update (with a
 * field map or a FieldPath), and the delete and server-timestamp sentinels.
 * Query support is limited to where('field', '==', value).limit(n).
 *
 * It lets a test seed documents and read back what a route wrote, by path,
 * instead of queueing one mock answer per read.
 */

export const DELETE_SENTINEL = { __sentinel: "delete" };
export const TIMESTAMP_SENTINEL = { __sentinel: "serverTimestamp" };

export class FakeFieldPath {
  segments: string[];
  constructor(...segments: string[]) {
    this.segments = segments;
  }
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date) && !(v as { __sentinel?: string }).__sentinel;

function clone<T>(value: T): T {
  if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
  if (Array.isArray(value)) return value.map(clone) as unknown as T;
  if (isPlain(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = clone(v);
    return out as T;
  }
  return value;
}

function mergeInto(target: Record<string, unknown>, data: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(data)) {
    // Never merge into the prototype chain.
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (value === DELETE_SENTINEL) delete target[key];
    else if (isPlain(value) && isPlain(target[key])) mergeInto(target[key] as Record<string, unknown>, value);
    else if (isPlain(value)) {
      const fresh: Record<string, unknown> = {};
      mergeInto(fresh, value);
      target[key] = fresh;
    } else target[key] = clone(value);
  }
}

export function createFakeDb() {
  const store = new Map<string, Record<string, unknown>>();
  /** Paths whose next write should fail, for the error-path tests. */
  const failWrites = new Set<string>();

  const snapshot = (path: string) => ({
    exists: store.has(path),
    id: path.split("/").pop() as string,
    data: () => (store.has(path) ? clone(store.get(path)) : undefined),
  });

  const docRef = (path: string): any => ({
    path,
    id: path.split("/").pop(),
    collection: (name: string) => collectionRef(`${path}/${name}`),
    get: async () => snapshot(path),
    set: async (data: Record<string, unknown>, options?: { merge?: boolean }) => {
      if (failWrites.has(path)) throw new Error(`write failed: ${path}`);
      if (options?.merge) {
        const current = store.get(path) ?? {};
        mergeInto(current, data);
        store.set(path, current);
      } else {
        const fresh: Record<string, unknown> = {};
        mergeInto(fresh, data);
        store.set(path, fresh);
      }
    },
    create: async (data: Record<string, unknown>) => {
      if (failWrites.has(path)) throw new Error(`write failed: ${path}`);
      if (store.has(path)) throw Object.assign(new Error("ALREADY_EXISTS"), { code: 6 });
      const fresh: Record<string, unknown> = {};
      mergeInto(fresh, data);
      store.set(path, fresh);
    },
    delete: async () => {
      if (failWrites.has(path)) throw new Error(`write failed: ${path}`);
      store.delete(path);
    },
    update: async (...args: unknown[]) => {
      if (failWrites.has(path)) throw new Error(`write failed: ${path}`);
      const current = store.get(path);
      if (!current) throw Object.assign(new Error("NOT_FOUND"), { code: 5 });
      if (args[0] instanceof FakeFieldPath) {
        const segments = (args[0] as FakeFieldPath).segments;
        let node: Record<string, unknown> = current;
        for (const seg of segments.slice(0, -1)) {
          if (!isPlain(node[seg])) node[seg] = {};
          node = node[seg] as Record<string, unknown>;
        }
        const last = segments[segments.length - 1];
        if (args[1] === DELETE_SENTINEL) delete node[last];
        else node[last] = clone(args[1]);
        return;
      }
      for (const [key, value] of Object.entries(args[0] as Record<string, unknown>)) {
        if (value === DELETE_SENTINEL) delete current[key];
        else current[key] = clone(value);
      }
    },
  });

  const collectionRef = (path: string): any => {
    const query = (filters: Array<[string, unknown]>, max: number): any => ({
      where: (field: string, _op: string, value: unknown) => query([...filters, [field, value]], max),
      limit: (n: number) => query(filters, n),
      get: async () => {
        const docs = [...store.keys()]
          .filter((p) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes("/"))
          .filter((p) => filters.every(([f, v]) => store.get(p)?.[f] === v))
          .slice(0, max)
          .map((p) => snapshot(p));
        return { empty: docs.length === 0, docs };
      },
    });
    return { doc: (id: string) => docRef(`${path}/${id}`), ...query([], Infinity) };
  };

  /**
   * A transaction that reads at once and applies its writes when the callback
   * returns, as Firestore does. A failed write leaves the store unchanged.
   */
  const runTransaction = async (fn: (tx: any) => Promise<unknown>) => {
    const writes: Array<() => Promise<void>> = [];
    const tx = {
      get: (ref: any) => ref.get(),
      set: (ref: any, data: Record<string, unknown>, options?: { merge?: boolean }) => { writes.push(() => ref.set(data, options)); },
      create: (ref: any, data: Record<string, unknown>) => { writes.push(() => ref.create(data)); },
      update: (ref: any, ...args: unknown[]) => { writes.push(() => ref.update(...args)); },
      delete: (ref: any) => { writes.push(() => ref.delete()); },
    };
    const result = await fn(tx);
    const before = new Map([...store].map(([k, v]) => [k, clone(v)]));
    try {
      for (const write of writes) await write();
    } catch (error) {
      store.clear();
      for (const [k, v] of before) store.set(k, v as Record<string, unknown>);
      throw error;
    }
    return result;
  };

  return {
    db: { collection: (name: string) => collectionRef(name), runTransaction },
    store,
    failWrites,
    /** Seed or replace a document. */
    seed: (path: string, data: Record<string, unknown>) => store.set(path, clone(data)),
    get: (path: string) => (store.has(path) ? clone(store.get(path)) : undefined),
    reset: () => {
      store.clear();
      failWrites.clear();
    },
  };
}
