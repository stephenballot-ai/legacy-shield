/** A small in-memory stand-in for the parts of Prisma that the tested routes use. */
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

const matches = (row: Row, where: Where = {}): boolean =>
  Object.entries(where).every(([key, want]) => {
    if (want === undefined) return true;
    if (want === null || typeof want !== 'object') return (row[key] ?? null) === want;
    if ('equals' in want) return String(row[key]).toLowerCase() === String(want.equals).toLowerCase();
    if ('not' in want) return row[key] !== want.not;
    if ('in' in want) return want.in.includes(row[key]);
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

export const prisma = {
  ...tables,
  $transaction: async <T>(action: (tx: typeof tables) => Promise<T>) => action(tables),
};

export const clearTables = () => Object.values(tables).forEach(({ rows }) => rows.splice(0));
