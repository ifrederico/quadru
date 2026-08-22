/* eslint-disable @typescript-eslint/no-explicit-any */
import type { PrismaMock } from "./prisma-mock";

// Wires the squareOAuthState prisma-mock methods to an in-memory Map so the
// single-use consume path (create -> findUnique -> guarded updateMany) behaves
// like a real row store: a second consume of the same nonce hits the
// `consumedAt IS NULL` guard and matches ZERO rows, exactly as Postgres would
// serialize a concurrent double-callback. Without this the default mocks make
// findUnique return null and every consume fail, so any test that exercises a
// real authorize -> callback round trip installs this in beforeEach (AFTER the
// global resetAllMocks, which runs first).

interface StoredState {
  nonceHash: string;
  shop: string;
  sessionId: string;
  userId: string | null;
  returnPath: string | null;
  consumedAt: Date | null;
  expiresAt: Date;
}

export function installOAuthStateStore(db: PrismaMock) {
  const store = new Map<string, StoredState>();

  db.squareOAuthState.create.mockImplementation(async ({ data }: any) => {
    const row: StoredState = {
      userId: null,
      returnPath: null,
      consumedAt: null,
      ...data,
    };
    store.set(row.nonceHash, row);
    return { id: `mock-oauth-state-${store.size}`, createdAt: new Date(), ...row };
  });

  // Return a COPY so a caller's read is a snapshot: a concurrent second
  // consume can still observe consumedAt === null until the guarded updateMany
  // below flips the LIVE row.
  db.squareOAuthState.findUnique.mockImplementation(async ({ where }: any) => {
    const row = store.get(where.nonceHash);
    return row ? { ...row } : null;
  });

  db.squareOAuthState.updateMany.mockImplementation(
    async ({ where, data }: any) => {
      const row = store.get(where.nonceHash);
      if (!row) return { count: 0 };
      // Enforce the `consumedAt: null` guard against the live row.
      if (where.consumedAt === null && row.consumedAt !== null) {
        return { count: 0 };
      }
      Object.assign(row, data);
      return { count: 1 };
    },
  );

  db.squareOAuthState.deleteMany.mockImplementation(async ({ where }: any) => {
    let count = 0;
    const cutoff = where?.expiresAt?.lt as Date | undefined;
    for (const [key, row] of store) {
      const matchShop = where?.shop === undefined || row.shop === where.shop;
      const matchExpiry = cutoff === undefined || row.expiresAt < cutoff;
      if (matchShop && matchExpiry) {
        store.delete(key);
        count += 1;
      }
    }
    return { count };
  });

  return { store };
}
