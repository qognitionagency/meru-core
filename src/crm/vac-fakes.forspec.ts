/**
 * Test-only: an in-memory `universal_entities` repository that behaves like
 * Postgres where the VAC lost-update fix depends on it.
 *
 * - `findOne` returns a deep copy, as a real row read does, so a caller that
 *   saves a stale copy really does overwrite a newer row.
 * - `manager.transaction(cb)` hands `cb` an EntityManager whose repository
 *   honours `lock: { mode: 'pessimistic_write' }` with a per-row mutex held
 *   until the transaction ends, like `SELECT … FOR UPDATE`.
 * - Every locked read is recorded in `lockedReads`, so a spec can assert the
 *   write path asked for the lock rather than trusting that it did.
 */
type Row = Record<string, any>;

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

export function lockingEntityRepo(seed: Row | Row[]) {
  const rows = new Map<string, Row>();
  for (const r of Array.isArray(seed) ? seed : [seed]) rows.set(r.id, clone(r));

  const lockTails = new Map<string, Promise<void>>();
  const lockedReads: Array<{ id: string; tenantId: string; mode: string }> = [];
  const saves: Row[] = [];
  let failNextSave: Error | null = null;

  async function acquire(id: string): Promise<() => void> {
    const prev = lockTails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    lockTails.set(id, prev.then(() => mine));
    await prev;
    return release;
  }

  function read(where: { id: string; tenantId: string }): Row | null {
    const r = rows.get(where.id);
    return r && r.tenantId === where.tenantId ? clone(r) : null;
  }

  async function write(e: Row): Promise<Row> {
    if (failNextSave) {
      const err = failNextSave;
      failNextSave = null;
      throw err;
    }
    rows.set(e.id, clone(e));
    saves.push(clone(e));
    return clone(e);
  }

  const repo = {
    rows,
    lockedReads,
    saves,
    /** Make the next save throw `err`, inside or outside a transaction. */
    failNextSave(err: Error) {
      failNextSave = err;
    },
    findOne: jest.fn(async ({ where }: { where: { id: string; tenantId: string } }) =>
      read(where),
    ),
    save: jest.fn(write),
    manager: {
      transaction: jest.fn(async (cb: (em: unknown) => Promise<unknown>) => {
        const held: Array<() => void> = [];
        const txRepo = {
          findOne: jest.fn(
            async ({
              where,
              lock,
            }: {
              where: { id: string; tenantId: string };
              lock?: { mode: string };
            }) => {
              if (lock) {
                held.push(await acquire(where.id));
                lockedReads.push({ ...where, mode: lock.mode });
              }
              return read(where);
            },
          ),
          save: jest.fn(write),
        };
        try {
          return await cb({ getRepository: () => txRepo });
        } finally {
          held.forEach((release) => release());
        }
      }),
    },
  };
  return repo;
}

/** A promise you resolve from outside — to hold one call at a chosen point. */
export function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/**
 * For the older VAC specs whose entity repository is a plain `{ findOne,
 * save }` mock: a `manager.transaction` that runs the callback against that
 * same mock, so their assertions on `findOne`/`save` keep their meaning. The
 * lock itself is proven in `vac-integrity.spec.ts` with `lockingEntityRepo`.
 */
export function sameRepoTransactions(repo: object) {
  return {
    manager: {
      transaction: async (cb: (em: unknown) => Promise<unknown>) =>
        cb({ getRepository: () => repo }),
    },
  };
}

/** The pack section reader VacService takes; no workflows unless given. */
export function fakePacks(workflows: unknown[] | null = null) {
  return {
    section: jest.fn(async (_v: unknown, key: string) =>
      key === 'workflows' ? workflows : null,
    ),
  };
}
