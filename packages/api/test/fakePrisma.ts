/** A small in-memory stand-in for the parts of Prisma that the tested routes use. */
import { AuditAction } from '@prisma/client';

type Row = Record<string, any>;
type Where = Record<string, any>;

const DEFAULTS: Record<string, () => Row> = {
  user: () => ({
    authVersion: 1, passwordHash: '', keyDerivationSalt: '', loginSalt: null, kdfIterations: null, loginKeyHash: null,
    wrappedMasterKey: null, wrappedMasterKeyIv: null, emergencyKeyEncrypted: null, emergencyKeySalt: null,
    emergencyPhraseHash: null, emergencyKdfIterations: null, emergencyLoginKeyHash: null, emergencyWrappedKey: null,
    emergencyWrappedKeyIv: null, tier: 'FREE', emailVerified: true, twoFactorEnabled: false, twoFactorSecret: null,
    recoveryCodes: [], referralBonus: 0,
  }),
  file: () => ({ deletedAt: null, emergencyEncryptedKey: null, emergencyIV: null }),
};

/** Case-insensitive equals is ILIKE in Postgres: _ and % are wildcards unless escaped. */
const ilike = (value: string, pattern: string) => {
  const regex = pattern.replace(/\\([\s\S])|([%_])|([\s\S])/g, (_all, escaped, wildcard, plain) =>
    wildcard ? (wildcard === '%' ? '[\\s\\S]*' : '[\\s\\S]') : (escaped ?? plain).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  );
  return new RegExp(`^${regex}$`, 'i').test(value);
};

const matches = (row: Row, where: Where = {}): boolean =>
  Object.entries(where).every(([key, want]) => {
    if (want === undefined) return true;
    if (want === null || typeof want !== 'object') return (row[key] ?? null) === want;
    if ('equals' in want) return ilike(String(row[key]), want.equals);
    if ('not' in want) return row[key] !== want.not;
    if ('in' in want) return want.in.includes(row[key]);
    if ('gt' in want) return row[key] > want.gt;
    throw new Error(`fakePrisma: unsupported filter on ${key}`);
  });

let nextId = 1;

function table(name: string) {
  const rows: Row[] = [];
  const find = (where?: Where) => rows.filter((row) => matches(row, where));
  const first = async ({ where }: { where?: Where } = {}) => {
    const row = find(where)[0];
    return row ? { ...row } : null;
  };
  const updateMany = async ({ where, data }: { where?: Where; data: Row }) => {
    const found = find(where);
    found.forEach((row) => Object.assign(row, data));
    return { count: found.length };
  };
  return {
    rows,
    findUnique: first,
    findFirst: first,
    findUniqueOrThrow: async (args: { where: Where }) => (await first(args)) ?? Promise.reject(new Error(`No ${name}`)),
    findMany: async ({ where }: { where?: Where } = {}) => find(where).map((row) => ({ ...row })),
    count: async ({ where }: { where?: Where } = {}) => find(where).length,
    create: async ({ data }: { data: Row }) => {
      if (name === 'auditLog' && !(data.action in AuditAction)) throw new Error(`Unknown audit action ${data.action}`);
      const row = { id: `${name}-${nextId++}`, ...DEFAULTS[name]?.(), ...data };
      rows.push(row);
      return { ...row };
    },
    update: async (args: { where: Where; data: Row }) => {
      if ((await updateMany(args)).count === 0) throw new Error(`No ${name}`);
      return first(args);
    },
    updateMany,
    deleteMany: async ({ where }: { where?: Where } = {}) => {
      const found = find(where);
      found.forEach((row) => rows.splice(rows.indexOf(row), 1));
      return { count: found.length };
    },
    delete: async ({ where }: { where: Where }) => {
      const [row] = find(where);
      if (row) rows.splice(rows.indexOf(row), 1);
      return row;
    },
  };
}

const tables = {
  user: table('user'), session: table('session'), file: table('file'),
  auditLog: table('auditLog'), managedAgent: table('managedAgent'), emergencyContact: table('emergencyContact'),
};

/** The row locks that transactions asked for. This fake runs them one at a time anyway. */
export const locks: string[] = [];
const transaction = {
  ...tables,
  $queryRaw: async (sql: TemplateStringsArray, id: string) => {
    if (sql.join('?').includes('FOR NO KEY UPDATE')) locks.push(id);
    return [];
  },
};
let queue: Promise<unknown> = Promise.resolve();

export const prisma = {
  ...tables,
  /** One at a time, and undone if it fails. */
  $transaction: <T>(action: (tx: typeof transaction) => Promise<T>): Promise<T> => {
    const run = async () => {
      const before = Object.values(tables).map(({ rows }) => rows.map((row) => ({ ...row })));
      try {
        return await action(transaction);
      } catch (err) {
        Object.values(tables).forEach(({ rows }, i) => rows.splice(0, rows.length, ...before[i]));
        throw err;
      }
    };
    const result = queue.then(run);
    queue = result.catch(() => {});
    return result;
  },
};

export const clearTables = () => {
  Object.values(tables).forEach(({ rows }) => rows.splice(0));
  locks.splice(0);
};
