import { describe, test, expect, beforeEach } from 'bun:test';
import { createFreshClient, testConnectionConfig } from '../utils/test-database';
import {
  DbContext, DbEntityTable, DbModelConfig, DbEntity, DbColumn, DatabaseClient, PostgresClient,
  integer, varchar, boolean as boolColumn, timestamptz, ixNormalized, literal, modulo,
} from '../../src';
import { EntityMetadataStore } from '../../src/entity/entity-base';
import { MigrationOperation } from '../../src/migration/db-schema-manager';

const TABLE = 'recreate_idx_users';

class IdxUser extends DbEntity {
  id!: DbColumn<number>;
  email!: DbColumn<string>;
  hash!: DbColumn<string>;
  username!: DbColumn<string>;
  active!: DbColumn<boolean>;
}

// Distinct entity classes are used per index signature so the global
// EntityMetadataStore (keyed by class) doesn't accumulate indexes across the two
// model versions — both still map to the SAME physical table.
function defineColumns(entity: any): void {
  entity.toTable(TABLE);
  entity.property((e: IdxUser) => e.id).hasType(integer('id').primaryKey().generatedAlwaysAsIdentity({ name: `${TABLE}_id_seq` }));
  entity.property((e: IdxUser) => e.email).hasType(varchar('email', 255)).isRequired();
  entity.property((e: IdxUser) => e.hash).hasType(varchar('hash', 64)).isRequired();
  entity.property((e: IdxUser) => e.username).hasType(varchar('username', 200)).isRequired();
  entity.property((e: IdxUser) => e.active).hasType(boolColumn('active')).isRequired();
  // Extra columns used by the partial-predicate confirmation tests below.
  entity.property((e: any) => e.age).hasType(integer('age'));
  entity.property((e: any) => e.createdAt).hasType(timestamptz('created_at'));
}

// ---- Model versions, all sharing TABLE / columns, differing only by index ----

class PlainUsernameV1 extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }
class GinUsernameV2 extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }
class UniqueEmailV1 extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }
class PlainEmailV2 extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }
class NormEmailModel extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }

// v1: plain btree index on username
class PlainUsernameDb extends DbContext {
  get users(): DbEntityTable<PlainUsernameV1> { return this.table(PlainUsernameV1); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(PlainUsernameV1, e => { defineColumns(e); e.hasIndex('ix_sig', (u: IdxUser) => [u.username]); });
  }
}
// v2: SAME index name, now a trigram-GIN normalized index
class GinUsernameDb extends DbContext {
  get users(): DbEntityTable<GinUsernameV2> { return this.table(GinUsernameV2); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(GinUsernameV2, e => { defineColumns(e); e.hasIndex('ix_sig', (u: IdxUser) => [ixNormalized(u.username, { gin: true })]); });
  }
}
// v1: UNIQUE index on email
class UniqueEmailDb extends DbContext {
  get users(): DbEntityTable<UniqueEmailV1> { return this.table(UniqueEmailV1); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(UniqueEmailV1, e => { defineColumns(e); e.hasIndex('ix_email', (u: IdxUser) => [u.email]).isUnique(); });
  }
}
// v2: SAME index name, no longer unique
class PlainEmailDb extends DbContext {
  get users(): DbEntityTable<PlainEmailV2> { return this.table(PlainEmailV2); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(PlainEmailV2, e => { defineColumns(e); e.hasIndex('ix_email', (u: IdxUser) => [u.email]); });
  }
}
// The critical no-churn case: ixNormalized on a VARCHAR column (PG injects ::text)
class NormEmailDb extends DbContext {
  get users(): DbEntityTable<NormEmailModel> { return this.table(NormEmailModel); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(NormEmailModel, e => {
      defineColumns(e);
      e.hasIndex('ix_email_norm', (u: IdxUser) => [ixNormalized(u.email), u.hash]).isUnique();
    });
  }
}

// ---- Partial-index (WHERE) model versions, same TABLE / columns / index name --
class PartialV1 extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }
class PartialV2 extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }
class PartialV3 extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }

// partial index: WHERE active = true
class PartialActiveDb extends DbContext {
  get users(): DbEntityTable<PartialV1> { return this.table(PartialV1); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(PartialV1, e => { defineColumns(e); e.hasIndex('ix_partial', (u: IdxUser) => [u.email]).where('active = true'); });
  }
}
// same index name, predicate flipped to WHERE active = false
class PartialInactiveDb extends DbContext {
  get users(): DbEntityTable<PartialV2> { return this.table(PartialV2); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(PartialV2, e => { defineColumns(e); e.hasIndex('ix_partial', (u: IdxUser) => [u.email]).where('active = false'); });
  }
}
// same index name, no predicate at all (full index)
class PartialNoneDb extends DbContext {
  get users(): DbEntityTable<PartialV3> { return this.table(PartialV3); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(PartialV3, e => { defineColumns(e); e.hasIndex('ix_partial', (u: IdxUser) => [u.email]); });
  }
}

// Predicates PostgreSQL rewrites in ways text normalization can't reverse, used
// to prove the authoritative (Tier-2) confirmation prevents churn end-to-end.
class TsPartialV extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }
class ParenPartialV extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }

// bare date literal -> PG expands to a fully-qualified timestamptz
class TimestampPartialDb extends DbContext {
  get users(): DbEntityTable<TsPartialV> { return this.table(TsPartialV); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(TsPartialV, e => { defineColumns(e); e.hasIndex('ix_ts', (u: IdxUser) => [u.email]).where("created_at > '2020-01-01'"); });
  }
}
// arithmetic -> PG re-parenthesizes to (age + id) > 5
class ParenPartialDb extends DbContext {
  get users(): DbEntityTable<ParenPartialV> { return this.table(ParenPartialV); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(ParenPartialV, e => { defineColumns(e); e.hasIndex('ix_paren', (u: IdxUser) => [u.email]).where('age + id > 5'); });
  }
}

// ---- Expression indexes where only a CAST differs: the fast comparison folds `CAST(x AS t)` to `x`, so
// only the authoritative (mirror) comparison can tell `(age % 10)` from `(age % CAST(10 AS bigint))` ----
class ModPlainV extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }
class ModCastV extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }
class PredPlainV extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }
class PredCastV extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }

// v1: the expression as an earlier model spelled it — no cast
class ModPlainDb extends DbContext {
  get users(): DbEntityTable<ModPlainV> { return this.table(ModPlainV); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(ModPlainV, e => { defineColumns(e); e.hasIndex('ix_age_mod').withExpression('(age % 10)'); });
  }
}
// v2: SAME index name, re-declared with the builder, which ADDS a cast — a genuinely different expression
// (a query spelled the new way cannot use the old index)
class ModCastDb extends DbContext {
  get users(): DbEntityTable<ModCastV> { return this.table(ModCastV); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(ModCastV, e => { defineColumns(e); e.hasIndex('ix_age_mod').withExpression((u: any) => modulo(u.age, literal(10, 'bigint'))); });
  }
}
// partial index: WHERE age = 1 …
class PredPlainDb extends DbContext {
  get users(): DbEntityTable<PredPlainV> { return this.table(PredPlainV); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(PredPlainV, e => { defineColumns(e); e.hasIndex('ix_age_pred', (u: IdxUser) => [u.email]).where('age = 1'); });
  }
}
// … then WHERE CAST(age AS bigint) = 1
class PredCastDb extends DbContext {
  get users(): DbEntityTable<PredCastV> { return this.table(PredCastV); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(PredCastV, e => { defineColumns(e); e.hasIndex('ix_age_pred', (u: IdxUser) => [u.email]).where('CAST(age AS bigint) = 1'); });
  }
}

// ---- The mirror comparison itself: which session it runs on, and what a comparison that fails costs ----
class OneSessionV extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }
class UnbuildableV extends DbEntity { id!: DbColumn<number>; email!: DbColumn<string>; hash!: DbColumn<string>; username!: DbColumn<string>; active!: DbColumn<boolean>; }

// Two candidates for the comparison once the database's `ix_email` is rebuilt UNIQUE (seedUniqueEmail): that one
// genuinely differs from the model; `ix_ts` is only spelled differently (PostgreSQL stores the date literal expanded).
class OneSessionDb extends DbContext {
  get users(): DbEntityTable<OneSessionV> { return this.table(OneSessionV); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(OneSessionV, e => {
      defineColumns(e);
      e.hasIndex('ix_email', (u: IdxUser) => [u.email]);
      e.hasIndex('ix_ts', (u: IdxUser) => [u.email]).where("created_at > '2020-01-01'");
    });
  }
}
// `ix_sig` comes first and cannot be built on the mirror: its expression calls a function that does not exist.
class UnbuildableDb extends DbContext {
  get users(): DbEntityTable<UnbuildableV> { return this.table(UnbuildableV); }
  protected override setupModel(model: DbModelConfig): void {
    model.entity(UnbuildableV, e => {
      defineColumns(e);
      e.hasIndex('ix_sig').withExpression('recreate_idx_missing_fn(username)');
      e.hasIndex('ix_email', (u: IdxUser) => [u.email]);
    });
  }
}

function indexOps(ops: MigrationOperation[]): MigrationOperation[] {
  return ops.filter(o => o.type === 'create_index' || o.type === 'recreate_index' || o.type === 'drop_index');
}

async function indexDef(client: any, indexName: string): Promise<string | null> {
  const res = await client.query(
    `SELECT indexdef FROM pg_indexes WHERE tablename = $1 AND indexname = $2`,
    [TABLE, indexName]
  );
  return res.rows.length ? res.rows[0].indexdef : null;
}

async function indexOid(client: any, indexName: string): Promise<number | null> {
  const res = await client.query(`SELECT to_regclass($1)::oid::int AS oid`, [indexName]);
  return res.rows[0].oid;
}

describe('recreate changed indexes (auto-migration)', () => {
  beforeEach(() => { (EntityMetadataStore as any).metadata.clear(); });

  test('does NOT recreate an unchanged ixNormalized index on a varchar column', async () => {
    // This is the case the comparison must get exactly right: PostgreSQL stores
    // search_normalize(email::text) while the model emits search_normalize("email").
    const client = createFreshClient();
    const db = new NormEmailDb(client);
    try {
      await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await db.getSchemaManager().ensureCreated();

      // Re-analyzing the exact same model must produce no index work at all.
      const ops = await db.getSchemaManager().analyze();
      expect(indexOps(ops)).toHaveLength(0);
    } finally {
      await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await db.dispose();
    }
  });

  test('detects + applies an operator-class/method change (plain btree -> gin trgm), then converges', async () => {
    const clientV1 = createFreshClient();
    const v1 = new PlainUsernameDb(clientV1);
    let v2: GinUsernameDb | null = null;
    try {
      await clientV1.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await v1.getSchemaManager().ensureCreated();

      const beforeDef = await indexDef(clientV1, 'ix_sig');
      expect(beforeDef).toContain('USING btree');
      expect(beforeDef).not.toContain('gin');
      const beforeOid = await indexOid(clientV1, 'ix_sig');
      await v1.dispose();

      // Switch the model to the GIN-normalized signature under the same name.
      (EntityMetadataStore as any).metadata.clear();
      const clientV2 = createFreshClient();
      v2 = new GinUsernameDb(clientV2);

      // analyze() confirms a change by rebuilding the model's index on a scratch table, which needs
      // search_normalize — migrate() creates it before analyzing; a fresh database has none yet.
      await v2.getSchemaManager().ensureSearchNormalizeSupport();
      const plannedOps = await v2.getSchemaManager().analyze();
      const recreate = plannedOps.find(o => o.type === 'recreate_index');
      expect(recreate).toBeDefined();
      expect((recreate as any).indexName).toBe('ix_sig');
      expect((recreate as any).reason).toMatch(/method|columns/);

      await v2.getSchemaManager().migrate();

      const afterDef = await indexDef(clientV2, 'ix_sig');
      expect(afterDef).toContain('USING gin');
      expect(afterDef).toContain('gin_trgm_ops');
      expect(afterDef).toContain('search_normalize');
      const afterOid = await indexOid(clientV2, 'ix_sig');
      expect(afterOid).not.toBe(beforeOid); // genuinely dropped + recreated

      // Re-analyzing after the recreate must be a no-op (convergence, no churn).
      const settledOps = await v2.getSchemaManager().analyze();
      expect(indexOps(settledOps)).toHaveLength(0);
    } finally {
      if (v2) await v2.dispose();
      const c = createFreshClient();
      await c.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await c.end();
    }
  });

  test('detects an index expression that ADDS a cast (the fast comparison folds it away; the mirror decides), then converges', async () => {
    const clientV1 = createFreshClient();
    const v1 = new ModPlainDb(clientV1);
    let v2: ModCastDb | null = null;
    try {
      await clientV1.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await v1.getSchemaManager().ensureCreated();
      expect(await indexDef(clientV1, 'ix_age_mod')).not.toContain('bigint');
      await v1.dispose();

      (EntityMetadataStore as any).metadata.clear();
      const clientV2 = createFreshClient();
      v2 = new ModCastDb(clientV2);

      const recreate = (await v2.getSchemaManager().analyze()).find(o => o.type === 'recreate_index');
      expect(recreate).toBeDefined();
      expect((recreate as any).indexName).toBe('ix_age_mod');

      await v2.getSchemaManager().migrate();
      expect(await indexDef(clientV2, 'ix_age_mod')).toContain('bigint');
      // Converged: the recreated index is exactly what the model declares — no further work, no churn.
      expect(indexOps(await v2.getSchemaManager().analyze())).toHaveLength(0);
    } finally {
      if (v2) await v2.dispose();
      const c = createFreshClient();
      await c.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await c.end();
    }
  });

  test('detects a partial predicate that ADDS a cast', async () => {
    const clientV1 = createFreshClient();
    const v1 = new PredPlainDb(clientV1);
    let v2: PredCastDb | null = null;
    try {
      await clientV1.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await v1.getSchemaManager().ensureCreated();
      await v1.dispose();

      (EntityMetadataStore as any).metadata.clear();
      const clientV2 = createFreshClient();
      v2 = new PredCastDb(clientV2);

      expect((await v2.getSchemaManager().analyze()).find(o => o.type === 'recreate_index')).toBeDefined();
    } finally {
      if (v2) await v2.dispose();
      const c = createFreshClient();
      await c.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await c.end();
    }
  });

  test('does NOT recreate an unchanged CAST-spelled expression index (the mirror confirms it)', async () => {
    const client = createFreshClient();
    const db = new ModCastDb(client);
    try {
      await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await db.getSchemaManager().ensureCreated();

      expect(indexOps(await db.getSchemaManager().analyze())).toHaveLength(0);
    } finally {
      await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await db.dispose();
    }
  });

  test('detects a uniqueness change', async () => {
    const clientV1 = createFreshClient();
    const v1 = new UniqueEmailDb(clientV1);
    let v2: PlainEmailDb | null = null;
    try {
      await clientV1.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await v1.getSchemaManager().ensureCreated();
      expect(await indexDef(clientV1, 'ix_email')).toContain('UNIQUE');
      await v1.dispose();

      (EntityMetadataStore as any).metadata.clear();
      const clientV2 = createFreshClient();
      v2 = new PlainEmailDb(clientV2);

      const ops = await v2.getSchemaManager().analyze();
      const recreate = ops.find(o => o.type === 'recreate_index');
      expect(recreate).toBeDefined();
      expect((recreate as any).reason).toMatch(/unique/);

      await v2.getSchemaManager().migrate();
      expect(await indexDef(clientV2, 'ix_email')).not.toContain('UNIQUE');
    } finally {
      if (v2) await v2.dispose();
      const c = createFreshClient();
      await c.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await c.end();
    }
  });

  test('recreateChangedIndexes: false keeps the legacy name-only behavior', async () => {
    const clientV1 = createFreshClient();
    const v1 = new UniqueEmailDb(clientV1);
    let v2: PlainEmailDb | null = null;
    try {
      await clientV1.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await v1.getSchemaManager().ensureCreated();
      await v1.dispose();

      (EntityMetadataStore as any).metadata.clear();
      const clientV2 = createFreshClient();
      v2 = new PlainEmailDb(clientV2);

      const ops = await v2.getSchemaManager({ recreateChangedIndexes: false }).analyze();
      expect(ops.find(o => o.type === 'recreate_index')).toBeUndefined();
      // The index is left exactly as it was — still UNIQUE.
      expect(await indexDef(clientV2, 'ix_email')).toContain('UNIQUE');
    } finally {
      if (v2) await v2.dispose();
      const c = createFreshClient();
      await c.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await c.end();
    }
  });

  // ---- Partial-index WHERE predicate ----------------------------------------

  test('does NOT churn an unchanged partial index (WHERE active = true)', async () => {
    const client = createFreshClient();
    const db = new PartialActiveDb(client);
    try {
      await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await db.getSchemaManager().ensureCreated();
      expect(await indexDef(client, 'ix_partial')).toMatch(/WHERE .*active/i);

      const ops = await db.getSchemaManager().analyze();
      expect(indexOps(ops)).toHaveLength(0);
    } finally {
      await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await db.dispose();
    }
  });

  test('detects + applies a changed partial predicate (active=true -> active=false), then converges', async () => {
    const clientV1 = createFreshClient();
    const v1 = new PartialActiveDb(clientV1);
    let v2: PartialInactiveDb | null = null;
    try {
      await clientV1.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await v1.getSchemaManager().ensureCreated();
      await v1.dispose();

      (EntityMetadataStore as any).metadata.clear();
      const clientV2 = createFreshClient();
      v2 = new PartialInactiveDb(clientV2);

      const ops = await v2.getSchemaManager().analyze();
      const recreate = ops.find(o => o.type === 'recreate_index');
      expect(recreate).toBeDefined();
      expect((recreate as any).reason).toMatch(/where/);

      await v2.getSchemaManager().migrate();
      const def = await indexDef(clientV2, 'ix_partial');
      expect(def).toMatch(/active = false/i);

      // Converges — re-analyzing the applied model is a no-op.
      expect(indexOps(await v2.getSchemaManager().analyze())).toHaveLength(0);
    } finally {
      if (v2) await v2.dispose();
      const c = createFreshClient();
      await c.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await c.end();
    }
  });

  test('detects adding a partial predicate to a previously-full index', async () => {
    const clientV1 = createFreshClient();
    const v1 = new PartialNoneDb(clientV1);
    let v2: PartialActiveDb | null = null;
    try {
      await clientV1.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await v1.getSchemaManager().ensureCreated();
      expect(await indexDef(clientV1, 'ix_partial')).not.toMatch(/WHERE/i);
      await v1.dispose();

      (EntityMetadataStore as any).metadata.clear();
      const clientV2 = createFreshClient();
      v2 = new PartialActiveDb(clientV2);

      const ops = await v2.getSchemaManager().analyze();
      expect(ops.find(o => o.type === 'recreate_index')).toBeDefined();

      await v2.getSchemaManager().migrate();
      expect(await indexDef(clientV2, 'ix_partial')).toMatch(/WHERE .*active/i);
    } finally {
      if (v2) await v2.dispose();
      const c = createFreshClient();
      await c.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await c.end();
    }
  });

  test('detects removing a partial predicate', async () => {
    const clientV1 = createFreshClient();
    const v1 = new PartialActiveDb(clientV1);
    let v2: PartialNoneDb | null = null;
    try {
      await clientV1.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await v1.getSchemaManager().ensureCreated();
      await v1.dispose();

      (EntityMetadataStore as any).metadata.clear();
      const clientV2 = createFreshClient();
      v2 = new PartialNoneDb(clientV2);

      const ops = await v2.getSchemaManager().analyze();
      expect(ops.find(o => o.type === 'recreate_index')).toBeDefined();

      await v2.getSchemaManager().migrate();
      expect(await indexDef(clientV2, 'ix_partial')).not.toMatch(/WHERE/i);
    } finally {
      if (v2) await v2.dispose();
      const c = createFreshClient();
      await c.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await c.end();
    }
  });

  // ---- Bulletproof: predicates PostgreSQL rewrites must NOT churn -------------
  // The model SQL differs textually from what PostgreSQL stores, so the fast
  // string compare flags a difference — but the Tier-2 canonical confirmation
  // recognizes the definitions as equivalent and suppresses the rebuild.

  test('does NOT churn a partial index with a bare timestamp literal (PG expands it)', async () => {
    const client = createFreshClient();
    const db = new TimestampPartialDb(client);
    try {
      await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await db.getSchemaManager().ensureCreated();
      // PostgreSQL stored a fully-qualified timestamptz, unlike the model string.
      expect(await indexDef(client, 'ix_ts')).toMatch(/00:00:00/);

      // Run twice — neither run may propose a rebuild.
      expect(indexOps(await db.getSchemaManager().analyze())).toHaveLength(0);
      await db.getSchemaManager().migrate();
      expect(indexOps(await db.getSchemaManager().analyze())).toHaveLength(0);
    } finally {
      await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await db.dispose();
    }
  });

  test('does NOT churn a partial index that PostgreSQL re-parenthesizes', async () => {
    const client = createFreshClient();
    const db = new ParenPartialDb(client);
    try {
      await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await db.getSchemaManager().ensureCreated();
      // PostgreSQL stored "(age + id) > 5" — parenthesized, unlike the model string.
      expect(await indexDef(client, 'ix_paren')).toMatch(/\(age \+ id\)/);

      expect(indexOps(await db.getSchemaManager().analyze())).toHaveLength(0);
      await db.getSchemaManager().migrate();
      expect(indexOps(await db.getSchemaManager().analyze())).toHaveLength(0);
    } finally {
      await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await db.dispose();
    }
  });
});

// The mirror is a TEMP table, and a TEMP table lives in the session that created it: one comparison has to run on
// ONE session. A pool hands each statement to whichever connection is free, so the comparison takes a transaction of
// its own there; inside the caller's transaction it runs between a savepoint and the rollback to it, so that a
// comparison that fails does not cost the caller its transaction. Either way the mirror is gone when the comparison is.
describe('the mirror comparison of changed indexes: one session, nothing left behind', () => {
  beforeEach(() => { (EntityMetadataStore as any).metadata.clear(); });

  // PGlite runs ONE session: a pool that holds two cannot be shown there, and a PostgresClient of the test's own
  // would not reach the suite's PGlite.
  const onPglite = process.env.LINKGRESS_TEST_DRIVER === 'pglite';

  const MIRRORS = `SELECT relname FROM pg_class WHERE relname LIKE '\\_lkg\\_idxchk\\_%' ORDER BY relname`;

  /** The warnings the schema manager logs (the rest of its output is dropped). */
  const captureWarnings = () => {
    const warnings: string[] = [];
    const logger = (message: string, level?: string): void => {
      if (level === 'warn') {
        warnings.push(message.trim());
      }
    };

    return { warnings, logger };
  };

  const recreated = (ops: MigrationOperation[]): string[] => ops.filter(o => o.type === 'recreate_index').map(o => (o as any).indexName);

  /** The mirror tables left in the next `sessions` sessions the client hands a statement to. */
  const mirrorsLeftBehind = async (client: DatabaseClient, sessions: number): Promise<string[]> => {
    const names = new Set<string>();
    for (let i = 0; i < sessions; i++) {
      for (const row of (await client.query(MIRRORS)).rows) {
        names.add(row.relname);
      }
    }

    return [...names].sort();
  };

  /** `db`'s table, created fresh, then `ix_email` rebuilt UNIQUE behind the model's back. */
  const seedUniqueEmail = async (client: DatabaseClient, db: DbContext): Promise<void> => {
    await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
    await db.getSchemaManager().ensureCreated();
    await client.query('DROP INDEX "ix_email"');
    await client.query(`CREATE UNIQUE INDEX "ix_email" ON ${TABLE} ("email")`);
  };

  /** The same table for the model whose `ix_sig` cannot be built: the database holds a plain index under that name. */
  const seedUnbuildable = async (client: DatabaseClient, logger: (message: string, level?: string) => void): Promise<UnbuildableDb> => {
    await seedUniqueEmail(client, new OneSessionDb(client, { logger: () => undefined }));
    await client.query(`CREATE INDEX "ix_sig" ON ${TABLE} ("username")`);

    return new UnbuildableDb(client, { logger });
  };

  const UNBUILDABLE = /Could not verify index "ix_sig" \(function recreate_idx_missing_fn\(character varying\) does not exist\); leaving unchanged/;

  /** Every statement the client runs from here on, in transactions too (the schema manager talks to its client directly). */
  const recordStatements = (client: DatabaseClient): string[] => {
    const statements: string[] = [];
    const query = client.query.bind(client);
    client.query = ((sql: string, params?: unknown[], options?: unknown) => {
      statements.push(sql);
      return query(sql, params as never, options as never);
    }) as typeof client.query;
    const transaction = client.transaction.bind(client);
    client.transaction = (callback => transaction(inner => callback((sql: string, params?: unknown[], options?: unknown) => {
      statements.push(sql);
      return inner(sql, params as never, options as never);
    }))) as typeof client.transaction;

    return statements;
  };

  test('a mirror is named per comparison: two schema managers of one process do not share a name', async () => {
    const client = createFreshClient();
    const db = new OneSessionDb(client, { logger: () => undefined });
    try {
      await seedUniqueEmail(client, db);
      const statements = recordStatements(client);

      await db.getSchemaManager().analyze();
      await db.getSchemaManager().analyze();

      const mirrors = statements.map(s => /^CREATE TEMP TABLE "(_lkg_idxchk_\d+_\d+)"/.exec(s)?.[1]).filter(Boolean);
      expect(mirrors).toHaveLength(2);
      expect(mirrors[0]).not.toBe(mirrors[1]);
    } finally {
      await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
      await db.dispose();
    }
  });

  describe.skipIf(onPglite)('on a pool that holds two connections (postgres.js)', () => {
    /** Two connections open: postgres.js now hands consecutive statements to different sessions. */
    const openTwoSessions = async (client: DatabaseClient): Promise<void> => {
      await Promise.all([client.query('SELECT 1'), client.query('SELECT 1')]);
      const first = await client.query('SELECT pg_backend_pid() AS pid');
      const second = await client.query('SELECT pg_backend_pid() AS pid');
      expect(first.rows[0].pid).not.toBe(second.rows[0].pid);
    };

    test('analyze() compares on one session: no "Could not verify" warning, the changed index planned, no mirror left behind', async () => {
      const client = new PostgresClient(testConnectionConfig());
      const { warnings, logger } = captureWarnings();
      const db = new OneSessionDb(client, { logger });
      try {
        await seedUniqueEmail(client, db);
        await openTwoSessions(client);
        warnings.length = 0;

        const plan = recreated(await db.getSchemaManager().analyze());

        // `ix_email` changed (UNIQUE in the database, not in the model); `ix_ts` is only spelled differently
        expect({ warnings, plan, leftBehind: await mirrorsLeftBehind(client, 2) }).toEqual({ warnings: [], plan: ['ix_email'], leftBehind: [] });
      } finally {
        await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
        await db.dispose();
      }
    });

    test('the managers after it — on the pool, then inside a transaction on either connection — compare again and agree', async () => {
      const client = new PostgresClient(testConnectionConfig());
      const { warnings, logger } = captureWarnings();
      const db = new OneSessionDb(client, { logger });
      try {
        await seedUniqueEmail(client, db);
        await openTwoSessions(client);
        warnings.length = 0;

        const plans: string[][] = [];
        plans.push(recreated(await db.getSchemaManager().analyze()));
        plans.push(recreated(await db.getSchemaManager().analyze()));
        // two transactions in a row get the two connections
        const sessions = new Set<number>();
        for (let round = 0; round < 2; round++) {
          plans.push(await db.transaction(async trx => {
            sessions.add((await trx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))[0].pid);

            return recreated(await trx.getSchemaManager().analyze());
          }));
        }

        expect(sessions.size).toBe(2);
        expect({ warnings, plans, leftBehind: await mirrorsLeftBehind(client, 2) })
          .toEqual({ warnings: [], plans: [['ix_email'], ['ix_email'], ['ix_email'], ['ix_email']], leftBehind: [] });
      } finally {
        await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
        await db.dispose();
      }
    });

  });

  const clients: Array<{ driver: string; create: () => DatabaseClient; skip: boolean }> = [
    { driver: 'the suite\'s driver', create: () => createFreshClient(), skip: false },
    // postgres.js whatever the suite runs on: it ends a transaction in which a statement FAILED with ROLLBACK and that
    // statement's error — also when the transaction went on from it — unless the statement ran in a savepoint scope
    // of the driver's own.
    { driver: 'postgres.js', create: () => new PostgresClient(testConnectionConfig()), skip: onPglite },
  ];

  for (const { driver, create, skip } of clients) {
    describe.skipIf(skip)(`a comparison that fails (${driver})`, () => {
      test('on the pool, an index that cannot be built is left alone with a warning — the changed one beside it is still found', async () => {
        const client = create();
        const { warnings, logger } = captureWarnings();
        try {
          const db = await seedUnbuildable(client, logger);

          const plan = recreated(await db.getSchemaManager().analyze());

          expect({ plan, leftBehind: await mirrorsLeftBehind(client, 2) }).toEqual({ plan: ['ix_email'], leftBehind: [] });
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toMatch(UNBUILDABLE);
        } finally {
          await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
          await client.end();
        }
      });

      test('inside the caller\'s transaction, an index that cannot be built costs neither the other candidates nor the transaction', async () => {
        const client = create();
        const { warnings, logger } = captureWarnings();
        try {
          const db = await seedUnbuildable(client, logger);

          const seen = await db.transaction(async trx => {
            const plan = recreated(await trx.getSchemaManager().analyze());
            // the mirror is gone with the comparison: nothing of it stays in the caller's transaction
            const mirrors = await trx.query<{ relname: string }>(MIRRORS);
            await trx.query(`INSERT INTO ${TABLE} ("email", "hash", "username", "active") VALUES ('after', 'h', 'after', true)`);

            return { plan, mirrors };
          });

          expect(seen).toEqual({ plan: ['ix_email'], mirrors: [] });
          // …and the transaction committed what it did after the comparison
          expect((await client.query(`SELECT "username" FROM ${TABLE}`)).rows).toEqual([{ username: 'after' }]);
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toMatch(UNBUILDABLE);
        } finally {
          await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
          await client.end();
        }
      });

      test('inside the caller\'s transaction, a mirror that cannot be created (a read-only transaction) leaves the indexes unchanged with a warning — the transaction goes on', async () => {
        const client = create();
        const { warnings, logger } = captureWarnings();
        const db = new OneSessionDb(client, { logger });
        try {
          await seedUniqueEmail(client, db);
          warnings.length = 0;

          const seen = await db.transaction(async trx => {
            await trx.query('SET TRANSACTION READ ONLY');
            const plan = recreated(await trx.getSchemaManager().analyze());
            const rows = await trx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${TABLE}`);

            return { plan, rows };
          });

          expect(seen).toEqual({ plan: [], rows: [{ n: 0 }] });
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toMatch(/Could not verify index changes on "recreate_idx_users" \(cannot execute CREATE TABLE in a read-only transaction\); leaving indexes unchanged/);
        } finally {
          await client.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
          await db.dispose();
        }
      });
    });
  }
});
