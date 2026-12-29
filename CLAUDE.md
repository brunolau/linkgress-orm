# Linkgress ORM - Project Guide

## Project Structure

```
src/
  config/            # LinkgressConfig — the public process-wide settings surface
  database/          # Database client implementations (PgClient, PostgresClient, BunClient)
  entity/            # Entity system: DbContext, entity builders, model config
  query/             # Query builder system (core of the ORM)
    strategies/      # Collection aggregation strategies (CTE, Lateral, TempTable)
  schema/            # Table schema builders, navigation metadata
  migration/         # Schema manager (ensureCreated/migrate), migration runner, journal, loader, scaffold
tests/               # bun:test suite (runner: tests/run.ts, preload: tests/setup.ts)
  queries/           # Query-specific integration tests
  package/           # What the npm package hands out: exports, Bun AOT
  utils/             # Test helpers (test-database.ts, shared fixtures)
debug/schema/        # Test entity definitions (AppDatabase, model classes) — the example model of every docs page
docs/                # AI-first documentation; ships in the npm package (package.json "files")
  guides/            # User guides
llms.txt             # llmstxt.org index of docs/ for agents; ships in the npm package
changelog/           # Versioned changelog files (v0.3.0.md, v0.4.0.md, etc.)
```

## Configuration Surface

Three scopes, documented for users in `docs/guides/configuration.md` (keep it in sync when adding
an option):

- **Context** — `QueryOptions` in `src/entity/db-context.ts`: logging (`logQueries`,
  `logFailedQueries`, `logger`/`LogSection`), `preparedStatements`, `collectionStrategy`,
  slow-query detection (`onQueryTakingTooLong`, `longRunningQueryThreshold`,
  `slowQueryStackTraceLimit`), `disableMappers`, `rawResult`, `traceTime`, `useBinaryProtocol`
- **Per query** — `.withQueryOptions()` (tables), `.withPreparedStatements()` (tables,
  `QueryBuilder`, `SelectQueryBuilder`, `JoinQueryBuilder`), `.withTimeout()`,
  `.expectedExecutionTime()`. Precedence in `QueryExecutor.buildExecutionOptions()`:
  per-call → builder override → context option
- **Process-wide** — `LinkgressConfig` (`src/config/linkgress-config.ts`) is the ONLY exported
  way to set `inArrayOptThreshold` / `inArrayPadBuckets` / `inArrayUsesOpt` / `orUsesOpt` /
  `serverVersion`; the underlying setters live next to their readers (`src/query/conditions.ts`,
  `serverVersion` in `src/query/sql-utils.ts`) and are not exported from the package.
  `serverVersion` (1.0.43, default unknown) is the PostgreSQL major SQL may assume — 16+ renders
  objects past 50 keys as `JSON_OBJECT` (see Collection Strategies); `detectServerVersion(client)`
  sets it from one `SHOW server_version_num`; it has no `QueryOptions` key. `QueryOptions` keys of the same name write the same process-wide values at
  context construction. `inArrayUsesOpt` (default off) routes plain `inArray`/`notInArray` through
  the `inArrayOpt` rendering — both paths bottom out in the private `renderInArrayOpt`/
  `renderNotInArrayOpt`, NEVER in each other, or the pair becomes mutually recursive.
  `orUsesOpt` (default ON, 1.0.34) renders an `or()` that lists keys — every arm an `EqComparison`,
  or an `and()` of them, over the same typed columns with plain values — past the threshold as one
  array per column (`LogicalCondition.renderKeyMembership`: `(a, b) IN (SELECT … FROM unnest(…))`,
  one column `= ANY(…)`); anything else in an arm, or a `context.substitute`, renders as written
- **Opt-in query-build caches** — `MockRowCache.setEnabled(true)` also gates `NavigationPathCache`
  and `LateralSqlCache`; `StatementCache.setEnabled(true)` (1.0.50) keeps the SQL of whole statements, see
  Kept Statements

## npm Package and Bun AOT

- The package ships `dist/` AND `src/` (1.0.50). `exports` offers `src/*.ts` under the condition `aot`, which only Bun's ahead-of-time compiler (`bun compile`, `--aot`; Bun 1.5) sets, and `dist/` to everyone else. `aot` stays FIRST in each entry. A new folder with an `index.ts` needs its own `./dist/<folder>` entry (a pattern cannot map a folder to its index)
- Bun reads a package's compiler options from `compilerOptions` in `package.json`, NEVER from a tsconfig. `useDefineForClassFields: false` mirrors what `tsc` does for the ES2020 target; without it the compiled program has other class-field semantics than `dist/` (declared-only fields become own keys, a re-declared field hides the base class's value). Change the two together
- An executable loads no code from disk, and linkgress reads property names from the SOURCE TEXT of selectors (`extractPropertyName` in `entity-builder.ts`, `extractPropertyNames` in `db-context.ts`). So in `src/`: no new `require()` of a path made at run time (the migration loader is the one exception, documented for users), and builds that strip function source are not supported
- No literal `delete require.cache[…]`, import with a query string or `Bun.plugin()` in `src/`: one of them makes `bun test --aot` build the whole run for modules that load twice, and Bun 1.5.0 then resolves a test file's own imports without `aot` (test on `dist/`, program on `src/`: two copies, and `instanceof` fails between them). The migration loader reaches `require.cache` by a name put together at run time for that reason
- Pinned by `tests/package/bun-aot.test.ts`: the map, the options, and (Bun >= 1.5) a program and a test run compiled against a copy of the package WITHOUT `dist/`. Users read `docs/installation.md#compile-ahead-of-time-with-bun-bun-compile`

## Conventions

- **Changelogs**: Written to `changelog/` folder as versioned files (e.g., `v0.4.4.md`), never a single CHANGELOG.md
- **Docs**: AI-first — the first reader is an agent picking a call. Page template: H1, a `> **For agents:**` block (question · Use this page when / Look elsewhere when · Key APIs · Round trips), task-named sections, SQL captured from a real run of the example (a `logger` with `logQueries`, or `future().getSql()`) and never hand-written (otherwise labeled `illustrative (not captured)`), `## Pitfalls` (Don't → Do), `## See also`. Adding or renaming a page means updating `llms.txt`, `docs/README.md` and `docs/api-index.md`; a new data-access API also goes into `docs/choosing-the-right-query.md`
- **Tests**: Integration tests against a real PostgreSQL database. Use `withDatabase()` and `seedTestData()` from `tests/utils/test-database.ts`
- **Test isolation**: Use unique timestamps/table names per test to avoid require cache conflicts. Use `createFreshClient()` for isolated schema tests, `getSharedDatabase()` for shared performance

## Database Clients

- `PgClient` - Uses the `pg` npm package (`supportsBinaryProtocol()` = false — pg's `rowMode:'array'` is NOT a binary protocol and corrupts name-based mappings)
- `PostgresClient` - Uses the `postgres` npm package (unwraps ESM-namespace `require()` results for Bun interop; `connect()` pins a real session via `sql.reserve()`)
- `BunClient` - For Bun runtime; resolves `Bun.SQL` from the global (fallback `require('bun')`) — there is NO `bun:sql` module. Options: `prepare: false` (text-results mode, see below), `datesAsStrings` (Date results → PG-text strings, replaces the missing type-parser hook)
- `PGliteClient` - Uses `@electric-sql/pglite` (PostgreSQL 18 in WASM, in-process, ONE session). A FIFO `SessionLock` per PGlite instance (WeakMap keyed by the instance, so every client over one instance shares it) serializes root calls; `connect()` holds it until `release()` — pool-of-one semantics, so awaiting a root query while holding it deadlocks by design. Root calls from inside a `transaction()` callback on the same instance throw at once instead (AsyncLocalStorage `heldSessions`, marked inactive when the transaction settles). Instances it creates get pg-parity defaults where pg and postgres.js agree (`DEFAULT_PARSERS`/`DEFAULT_SERIALIZERS`): int8 → string, bytea → Buffer, and Date params bound to date/timestamp/timestamptz serialized in LOCAL time with offset like pg — PGlite's own UTC text puts local-midnight dates on the previous day east of UTC and shifts `timestamp` round trips. Caller `parsers`/`serializers` win; a passed-in instance is used as configured and never closed by `end()`. `querySimple`/`querySimpleMulti` via `exec()` (one result per statement, row-less ones included). `timeoutMs`/`prepare` ignored — PGlite cannot cancel a statement
- A transaction is only usable inside its callback: `TransactionalClient` (and the query function every client's `transaction()` hands out) refuses statements once the callback settled with `TransactionEndedError` — the connection is back in the pool. Objects of `db.transaction()`'s context (tables, model sequences, builders, futures, batch legs, prepared queries, its schema manager) inherit that; an ended context's `transaction()` throws it too (`.sql` `'BEGIN'`). `QueryBatch` and `FutureQueryRunner.runAsync()` refuse legs of different contexts (client or executor — `.withTimeout()` & co. derive an executor of their own). The deprecated `PostgresClient.begin()` is NOT guarded (postgres.js's raw handle)
- Likewise every `PooledConnection` from `connect()` (pg, postgres.js, Bun, PGlite; memory rides the pg / postgres.js wrappers) refuses statements after `release()` with `ConnectionReleasedError`; a second `release()` never reaches the driver (it could free ANOTHER caller's lease there): pg's wrapper throws node-postgres's own "Release called on client which has already been released to the pool.", the others do nothing
- A statement that FAILED inside `PostgresClient.transaction()` costs the transaction, also when the callback caught the error and went on with `ROLLBACK TO SAVEPOINT`: postgres.js (`sql.begin`) ends such a transaction with `ROLLBACK` and that statement's error once the callback returns. `PgClient`, `BunClient` and `PGliteClient` hold a caught failure against nothing. A statement its caller recovers from is sent with `QueryExecutionOptions.recoverable` (`@internal`, 1.0.49): `PostgresClient` runs it in a savepoint scope of the driver's own (`sql.savepoint`: one more statement, `savepoint "s<n>"`, which the driver never releases), where a failure stays with the scope; the other clients ignore the option. It is an option and not a hook on the transaction's query function because a wrapper around that function (the suite's param audit, a custom client that counts or logs) passes `(sql, params, options)` on and nothing else. Its one user is the schema manager's changed-index comparison (`confirmIndexChanges`), which runs on ONE session — a TEMP table lives in the session that created it: on a pool in a transaction of its own (`CREATE TEMP TABLE … ON COMMIT DROP`), inside the caller's transaction between `SAVEPOINT lkg_idxchk` and the rollback to it, the mirror named per comparison (`tests/schema/recreate-changed-index.test.ts`)
- Use `db.query()` for SQL execution (works with all clients)
- `querySimple()` only exists on PostgresClient/BunClient, not PgClient
- `array()` custom type serializes JS arrays to PG array LITERAL strings (driver-universal); `DbCteBuilder` takes an optional client so CTE bodies respect `supportsBinaryArrayResults()`

### Bun runtime notes

- The suite runs on bun:test. `pnpm test` (`bun tests/run.ts`) runs every file in its own `bun test` process (fresh module registry per file; a single shared module graph breaks schema-mutating files) against PostgreSQL; `pnpm test:memory` runs the same files against the in-memory database; `pnpm test:parity` runs both at once and fails on any per-test or per-file outcome difference — it is the `prepublishOnly` gate. PostgreSQL runs use worker databases: a template (`pg_trgm`, `unaccent`, the AppDatabase schema) cloned into `--pg-jobs` (default 6) `<DB_NAME>_<host-hash>_<pid>_w<k>` databases, one per parallel file slot, dropped `WITH (FORCE)` in `finally`, on SIGINT·SIGTERM·SIGHUP and on uncaught exceptions / unhandled rejections; databases of a dead runner pid on the same host are dropped at the start of the next PostgreSQL run (never other hosts' — pids are only checkable locally). `--pg-jobs 1` = the old serial run on `DB_NAME` (then `SERVER_BOUND_IN_MEMORY` files of a parity run wait for the PostgreSQL leg); it is the only PostgreSQL run whose files run on `DB_NAME` — a one-file run gets one private worker database (`tests/utils/run-plan.ts`, pinned by `tests/runner/database-plan.test.ts`). `DB_NAME` is still where the runner connects to CREATE / DROP the worker databases, where memory and parity runs run `tests/memory/sql-parity.test.ts` (in transactions it rolls back), and where a PGlite run falls back (schema created and dropped there, as before) when it cannot create private databases. Anything a test needs from the server must come from the template, not from leftovers in `DB_NAME`. `--driver bun|postgres|pglite|pg` (default `pg`) picks the DatabaseClient. Never run the whole suite as `bun test tests/`.
- Test files import `describe`/`test`/`expect`/`jest`/`mock` from `bun:test`; module mocks use `mock.module()`. Memory mode swaps `pg`/`postgres` in the preload via `mock.module(require.resolve(...))` — a bare specifier does not replace an already-loaded module.
- **Never use `expect(...).rejects` / `.resolves` matchers in this suite** — Bun only awaits real promises there; driver queries and some builders are lazy thenables that never start, so the test hangs or misreports. Use `expectToReject()` from `tests/utils/expect-rejects.ts` (same matching semantics), or plain `await` for "should not throw".
- Under Bun, `require('postgres')` returns the package's ES module namespace — unwrap `.default` (or `import postgres from 'postgres'`).
- **BunClient is suite-green in BOTH modes**: Bun.SQL (≤ 1.3.14) cannot decode native ARRAY result columns in binary/prepared mode — arrays either PANIC the runtime ("incorrect alignment", data-dependent on preceding column byte lengths) or decode as numeric-keyed objects. Default (prepared) mode: `supportsBinaryArrayResults()` = false → strategies emit `json_agg` instead of `array_agg`; raw SQL selecting native arrays can still crash (repro: `debug/bun-sql-binary-array-repro.ts`). **`prepare: false` (text-results) mode**: arrays decode correctly, the panic surface disappears entirely, capability auto-reports true (array_agg kept), and the client pre-stringifies object params (Bun's text mode would send "[object Object]"). ~0.05–0.08 ms/query re-parse cost; run the suite in this mode with `LINKGRESS_TEST_BUN_PREPARE=false`. BunClient result sets are passed through without copying — never re-introduce `Array.from` on them.
- Up to Bun 1.4.3 Bun.SQL serializes JS-array params as JSON: fine for `jsonb` targets, but binding a JS array to a native `int[]` parameter fails with a protocol error (08P01). Bun 1.4.4 reworked the client: its default mode binds one, and reads arrays of several dimensions or with NULLs; with `prepare: false` BunClient sends the array as JSON text, which still fails (22P02). A native array column (`.array()`) and `cast(values, 'int[]')` therefore bind a PostgreSQL array LITERAL on every driver (`toPgArrayLiteral`); a raw JS array handed to raw SQL for an array parameter still fails on Bun before 1.4.4 and in text mode.
- Bun's binary numeric decoder reads a scaled zero as `"0"`: `BunClient.losesNumericZeroScale()` is `true` in that mode and the query builders restore the scale of columns declared with one (`numericZeroScaleMapper`) — entity rows, projections, one-value selections, every RETURNING.
- Multi-statement `.simple()` result shapes differ by driver (postgres.js collapses row-less statements and mislabels commands; Bun emits one entry per statement; both return the bare result set for a single statement) — `querySimple`/`querySimpleMulti` normalize via `normalizeSimpleResultSets` + last-row-bearing-set selection. Keep mocks faithful to REAL shapes (result sets are true arrays with `command`/`count`).

### PGlite test runs

- `pnpm test:pglite` (`bun tests/run.ts --driver pglite`) — the whole suite on PGlite, files in parallel on half the cores (`-j` to change; every file owns its PGlite). ~21 s on 8 files vs ~145 s serially on the server. Bun loads PGlite's WASM natively (under jest/node it needs `--experimental-vm-modules` — that is a note for library users, not this suite).
- The runner builds the AppDatabase schema once (plus `pg_trgm`/`unaccent`, which a long-lived test server has from earlier runs) with `bun tests/global-schema.ts pglite-snapshot <file>` and `dumpDataDir()`s it (`LINKGRESS_TEST_PGLITE_SNAPSHOT`); every test file boots its OWN instance from it (`tests/utils/pglite-server.ts`, ~150 ms). Shared and fresh harness clients borrow that instance; `disposeSharedDatabase()` stops it. Without a snapshot (a file run with plain `bun test`) the server builds the schema itself behind a gate.
- Files that construct `PgClient`/`PostgresClient` directly still hit the real server — on private worker databases (one per parallel slot) the runner creates when it can; when it cannot (no CREATEDB, say) they use `DB_NAME`, the test schema created there and dropped at the end, as before; with an explicit `--pg-jobs 1` they use `DB_NAME` too; the run only warns when the server is unreachable.
- Expected on PGlite: 0 failures and 247 skips (1.0.49), all attributed (`LINKGRESS_TEST_DRIVER === 'pglite'` guards in the specs): advisory locks held against a second session (10, the two-session `tryAdvisoryXactLockAll` cases among them), a live `FOR UPDATE NOWAIT`, the end-to-end `query-timeout` block (PGlite cannot cancel a statement), ICU collation, the cases that need a second session beside an open transaction or lease (`runtime-sequences` 1, `transaction-model-sequences` 9, `transaction-ended` 1, `sequence-session-state` 1, `released-connection` 1, `insert-from-on-conflict` 1, `invalid-index-repair` 1, `foreign-key-check-concurrency` 192, the two-connection pool of `recreate-changed-index` 2), the blocks that query their own `PostgresClient` (`query-batch` passthrough, the single round-trip temp-table form of `collection-schema-qualified`, `query-batch-client-parsers` 10, `query-batch-subquery-columns` 1, `recreate-changed-index` 3), and `grouped-query-batch`'s driver-text timestamp key 1. The 4 `query-batch-fidelity` date-revival failures `bench/pglite/README.md` measured under jest do not occur under Bun. PGlite's database collation is `C` and its session `TimeZone` a fixed offset (`Etc/GMT-1`). `@electric-sql/pglite` and `postgres` are devDependencies.
- `LINKGRESS_TEST_RECORD_DIR=<dir>` records every harness statement with a result digest (`tests/utils/query-recorder.ts`; under Bun the test is its position in the file, set by the preload); `node bench/pglite/compare-runs.mjs --a <pg.json> --b <pglite.json> --a-rec <dir> --b-rec <dir>` diffs two runs (the runner's `--json` output or jest reports): outcomes, per-file timings, statement results.
- `MemorySocket` delivers server output with `process.nextTick` under Bun, `setImmediate` under Node: `bun test` does not wake for immediates queued as a test settles (each response then waited ~0.1–0.9 s for a timer tick — the memory suite took 44.6 s instead of 12.7 s).

## Query Builder Architecture

### Core Files
- `src/query/query-builder.ts` — `QueryBuilder`, `SelectQueryBuilder`, `ReferenceQueryBuilder`, `CollectionQueryBuilder`
- `src/query/grouped-query.ts` — `GroupedQueryBuilder`, `GroupedSelectQueryBuilder` (for `.groupBy()` chains). `g.arrayAgg()` / `g.countDistinct()` are `agg` fragments over operands of the grouped row (`listAggregatesOver`); a build collects those operands (`GroupedBuildState.rowOperands`) and `withSubstitutions` renders each where an aggregate's argument renders (`GroupedRenderer.argument`: off the joined rows, or as a `"q1"."__arg<n>"` column of the subquery that computes expression keys) — an operand interpolated as it is names a table the wrapped statement does not have. `listAggregatesOver` hands out ONE operand object per column and per expression (expressions keyed by their rendered SQL + parameters), so an argument and its ORDER BY key written as two equal `sql` fragments are one `__arg<n>`; DISTINCT with any other ORDER BY key is refused at build time. Over the grouped subquery a key exists only as `"q1"."<key>"`: the SELECT / HAVING render it so through `SqlBuildContext.substitute` (and so does whatever builds in that context: an aliased scope, a set or CTE-rooted subquery); a subquery that builds its statement in a context of its own (`asSubquery()`) reads it from `GroupedKeyColumns` (`src/query/grouped-key-columns.ts`, 1.0.46: the keys listed by identity while the SELECT / HAVING render, every grouped subquery in scope, suspended while the subquery's own columns render). A grouped subquery nested in another one's SELECT / HAVING is `"q2"`, … (`GroupedKeyColumns.subqueryAlias()`), so an enclosing key stays reachable in it. `keyAliasOf` reads a ref to the same column as the key (the name fallback) only for this query's own row: never a key of another grouped query in scope (`GroupedKeyColumns.isKey`) or a ref of another chain (`isForeignChainRef`) — read so, the HAVING compared the key with itself. Conditions and `sql` fragments read both through `substitutedSql` (conditions.ts) — a new place that renders an operand reads it there too
- `src/query/conditions.ts` — `Condition`, `SqlFragment`, `FieldRef`, WHERE clause building
- `src/query/subquery.ts` — `Subquery`, `ExistsCondition`, `NotExistsCondition`. Each subquery comparison helper (`inSubquery`, `notInSubquery`, `eq`/`ne`/`gt`/`gte`/`lt`/`lteSubquery`) has TWO signatures: the first takes `T` from the column alone (`NotInferred`; TypeScript 7 otherwise infers it from a one-column projection's `{ id }` rows), the second is the 1.0.36 one, kept for subqueries wider than their column. Keep both (pinned by `tests/types/subquery-helper-inference.test.ts`)
- `src/query/join-utils.ts` — Shared `formatJoinValue()` helper for JOIN conditions
- `src/query/cte-builder.ts` — CTE (Common Table Expression) support

### Schema Registry
`schemaRegistry` is a `Map<string, TableSchema>` keyed by **table name** (not entity class name). It is central to resolving navigation property chains. It lives in `DataContext` and is threaded through:

`DataContext` → `TableAccessor` → `QueryBuilder` → `SelectQueryBuilder` → `GroupedQueryBuilder` → `GroupedSelectQueryBuilder`

Every builder that creates mock rows for navigation must receive and propagate `schemaRegistry`.

### Mock Row Pattern (`createMockRow()`)
Each query builder class has a `createMockRow()` method that builds proxy objects with lazy `FieldRef` getters. These proxies are invoked by user-provided selector functions to capture field references and navigation paths at query-build time.

A `FieldRef` object looks like:
```typescript
{
  __fieldName: 'email',
  __dbColumnName: 'email',
  __tableAlias: 'createdBy',       // leaf navigation alias (used in SQL)
  __sourceTable: 'users',           // actual table name (for mapper lookup)
  __navigationAliases: ['task', 'level'],  // intermediate aliases for JOIN resolution
  __mapper: ...,                     // optional column type mapper
}
```

The rows a callback over a table, a grouped query or an own-columns row gets are read ON DEMAND
(`src/query/row-on-demand.ts`): a Proxy that makes a member when it is read. The first look at it as an object
(`{ ...row }`, `Object.keys(row)`, an assignment) puts every member on the row and gives up the traps. A callback that
returns the row nobody looked at selects the whole table row; one that changed it selects what it returns
(`SelectQueryBuilder.selectFromRow()`, pinned by `tests/queries/rows-on-demand.test.ts`).

### Kept Statements (`StatementCache`, 1.0.50)
`src/query/statement-cache.ts`, `src/query/statement-shape.ts`. A query writes its SHAPE (`writeShape()` next to its
`buildSql()`): all its SQL depends on as atoms, compared with `===`, and the values it binds apart from them. A query
whose shape came before gets the SQL kept then, with its own values. When you touch a query node:

- **What `buildSql()` reads, `writeShape()` writes**, in the same change. A field left out hands one query the SQL of
  another. `tests/queries/statement-cache.test.ts` lists every field that is not in a shape, with the reason
  (`NOT_IN_A_SHAPE`): a new field fails it until it is written or listed. A class without `writeShape()` is built every
  time (`refuse`): slower, never wrong
- **A value goes in with `shape.bound()`, in the form the driver gets** (after the column's `toDriver`). Its `$n` is found
  by the value, so the order does not matter
- **How a value is READ belongs to the query that runs**, at the root. A collection's items are read by what the build
  left on its builder: `_readPlan()` / `_adoptReadPlan()`, and `shape.mapper()` for the readers inside
- **A setting that changes SQL calls `StatementCache.forget()`** in its setter
- **Shape and SQL share ONE evaluation of a selector** (`once()`, `SharedSelection`): a callback may read the clock
- Check it with `bun tests/run.ts --memory --statement-cache verify` (the in-memory half of `--parity` does it) and a
  longer random search (`tests/README.md`, "Random queries"); add the new node to `tests/utils/random-query.ts`

### Navigation Resolution
`ReferenceQueryBuilder.createMockTargetRow()` creates nested mock objects for navigation properties (e.g., `ot.task!.level!.createdBy!.email`). Each level creates a new `ReferenceQueryBuilder` with:
- `schemaRegistry` for resolving the next level's schema
- `navigationPath` tracking the chain of joins
- `sourceAlias` identifying where the FK lives

### JOIN Detection (Two-Phase Pattern)
Used by `SelectQueryBuilder` and `GroupedSelectQueryBuilder`:

1. **`collectTableAliasesFromSelection()`** — Walks the selection object, collecting `__tableAlias` from FieldRefs AND `__navigationAliases` for intermediate tables that have no directly selected fields
2. **`resolveJoinsForTableAliases()`** — Iteratively resolves joins through the schema graph. Each iteration builds a map of already-joined schemas, then looks for unresolved aliases in those schemas' relations. Handles arbitrary navigation depth (e.g., 3-level: task → level → createdBy)

### Collection Strategies
Three strategies for aggregating nested collections, all in `src/query/strategies/`:

| Strategy | File | How it works |
|----------|------|-------------|
| CTE | `cte-collection-strategy.ts` | Independent CTE subqueries joined to main query via `parent_id` |
| Lateral | `lateral-collection-strategy.ts` | `LEFT JOIN LATERAL` correlated subqueries |
| TempTable | `temptable-collection-strategy.ts` | Temp table with parent IDs, then JOIN |

Key config fields in `CollectionAggregationConfig`:
- `aggregationType`: `'jsonb' | 'array' | 'count' | 'min' | 'max' | 'sum' | 'exists'`
- `foreignKeyTableAlias`: Used by `selectMany()` when the FK is on an intermediate table, not the target: the alias of the first of its HOPS (`SelectManyHop`), each rendered under `<relation>__bridge<n>` — never its table's name. A hop keeps what was written on its items (filters, and limits: `LevelConstraint` / `LevelRank`); a build renames the refs minted from its item to its alias (`renderHops`) and renders its constraints as WHERE predicates (`levelPredicates` / `rankPredicate`) — a limit as `pk IN (SELECT pk … ORDER BY … LIMIT n)` tied to the row it ranks within where the build is correlated to its parent (correlated subquery, LATERAL), as a `ROW_NUMBER()` ranking in the set-based CTE / temp-table forms. A collection nested in a collection subquery correlates to the ROW that minted it (`mintedBy`), found through `SqlBuildContext.collectionScope` (`EnclosingCollectionScope`: item chains, hop rows, taken aliases, the bare names outer rows are read by — never taken by a nested subquery, its path joins or its item navigations — and, inside the projection of the collection a selector returns, the rows a collection there may belong to), never by a table-name lookup alone
- `selectorNavigationJoins`: JOINs within the collection's selector (not the outer navigation path)

Every object a query builds in SQL (items of all three strategies, `withAggregation()`, navigation rows rendered as one
object, MutationBatch RETURNING) renders through `renderJsonBuildObject(entries)` (`src/query/sql-utils.ts`): ONE
`json_build_object` up to 50 keys, byte for byte under every setting. Past that it depends on the process-wide
`LinkgressConfig.serverVersion` (module variable in `sql-utils.ts`, read at build time by `usesSqlJsonConstructors()`):
- **16+**: ONE `JSON_OBJECT('k' VALUE v, … RETURNING json)` — a SQL/JSON constructor, not a function call, so no
  argument cap; keys through `quoteSqlLiteral`. `RETURNING json` is mandatory (a jsonb value otherwise turns the object
  jsonb, keys re-sorted).
- **Unknown (the default) or below 16**: `(SELECT row_to_json(r.*) FROM (SELECT v AS "k", …) r)` (`r.*`, never a bare
  `r`: a column named r wins), or — a key empty or over 63 bytes, over 1 664 keys — the json TEXTS of 50-key calls
  spliced (`spliceJsonTexts`). PostgreSQL 15 cannot parse JSON_OBJECT's VALUE syntax, so this stays the default.

PostgreSQL takes at most 100 arguments per call (54023), and the in-memory engine enforces it too
(`parseFuncOrColumn`; its `JSON_OBJECT` / `JSON_ARRAY` constructors are `JsonConstructorExpr` nodes, never counted).
Never emit a `json_build_object(` of a caller-sized list by hand. The LateralSqlCache key carries the setting (`O`).
- **Values are columns of the object's own row source** (`JsonObjectEntry.value`): a column ref or a nested object of
  them, never an aggregate / window / set-returning / uncorrelated volatile expression — below 16 / unknown, past 50
  keys the value is evaluated inside the row_to_json sub-select, one query level down (`count(*)` reads 1 there).
  Compute such a value in the row source and reference its column, as every builder does (pinned: projection-reads "a
  nested collection and aggregates in a wide item stay exact", under both settings).
- The `json(b)BuildObject()` / `json(b)BuildArray()` helpers take arbitrary operands, so past the cap they never use
  row_to_json: on 16+ one `JSON_OBJECT(… RETURNING json|jsonb)` / `JSON_ARRAY(… NULL ON NULL RETURNING json|jsonb)`
  (`NULL ON NULL` mandatory: JSON_ARRAY drops NULLs by default); below 16 / unknown json splices the texts
  (`jsonTextSpliceParts`), jsonb merges with `||`.

## Custom Type Mappers

### How They Work
Custom mappers provide bidirectional conversion between application types and database types via `createCustomType<{ data: TData; driverData: TDriver }>()` from `src/types/custom-types.ts`. Each mapper has:
- `toDriver(value)` — converts app type → DB type (used in WHERE, INSERT, UPDATE)
- `fromDriver(value)` — converts DB type → app type (used when reading results)

### Attaching Mappers
```typescript
entity.property(e => e.publishTime)
  .hasType(smallint('publish_time'))
  .hasCustomMapper(pgHourMinute);  // EntityPropertyBuilder.hasCustomMapper() → ColumnBuilder.mapWith()
```

### Storage & Caching
- Mapper stored on `ColumnConfig` via `ColumnBuilder.mapWith()`
- Pre-cached in `TableSchema.columnMetadataCache` (`Map<string, { hasMapper, mapper? }>`)
- Also attached directly on FieldRefs as `__mapper` (set by `ReferenceQueryBuilder.createMockTargetRow()`). `__mapper` is INHERITED: every expression helper takes its operand's mapper for its own (`pickResultMapper` — `coalesce`, arithmetic, GREATEST / LEAST / NULLIF, CASE, an aggregate fragment), binding its plain operands through `toDriver` and reading its result through `fromDriver`
- A mapped column of a COLLECTION'S ITEM carries its mapper under `__itemMapper` (`ITEM_COLUMN_MAPPER`, set by `CollectionQueryBuilder.buildMockItemDescriptors()`; absent on an unmapped column) — never under `__mapper`: an expression over an item column binds and reads as it did before 1.0.31. Exactly two readers: `getComparisonMapper()` (conditions.ts — a value compared DIRECTLY with the column: the comparisons, `between`, `IN` / `NOT IN`, the array-parameter membership forms) and `CollectionQueryBuilder.getAggregateReadMapper()` (`min()` / `max()` of the BARE column, read at the root, in a nested item and in a RETURNING; not through a CTE column or a table subquery). A collection's item LISTS read through `selectedFieldConfigs` (`propertyName` / `sourceTable`) — nothing is mapped twice. Do not move the marker to `__mapper` (pinned by `tests/queries/collection-item-mapper-scope.test.ts`)
- `MockRowCache` keys carry the MODEL (`MockRowCache.modelKey(schemaRegistry)`; an entity-first context registers its registry under its CLASS in the `DataContext` constructor; a schema-first one registers none and keeps the table-name key, `m0`): a prototype holds what its builder read of its model (the registry, a navigation's mappers, an item's), so two context classes naming a table alike never share one
- A navigation row's key (`ReferenceQueryBuilder.createMockTargetRow`) also carries the navigation's OWN join (`navigationJoinSignature`: foreign keys, principal keys, INNER / LEFT), not only the path above it: the row's collections and deeper navigations carry that hop as the last step of their path, and the source alias does not always name the source table — a table-level RETURNING (`createMockEntity(MUTATION_ROW_ALIAS)`) anchors EVERY table's first hop on `__mutation__`, where `a.user` and `b.user` over different keys used to share one prototype and the key of whichever table minted it first (pinned by `tests/mutations/insert-returning-navigation.test.ts`, "MockRowCache: one navigation name, two tables, two foreign keys"). Anything a prototype's getters close over belongs in its key

### Shared (immutable) values
A mapper declared `immutable: true` (`createCustomType`, `customType`, `TypeMapper.immutable`) has its
`fromDriver` called once per distinct primitive driver value of a column within ONE result set
(`src/query/shared-values.ts`). Every read path that applies `fromDriver` reads through
`forResultSet(mapper, count)`, made once per result set and column (a RETURNING's collection: once per
shape entry, i.e. per key) — never on a plan that serves several result sets (a future's, a prepared
query's, a join's grouped readers, a RETURNING plan): those keep the declared mapper and make it per
result set (`readerThrough` / `readersForResultSet`, `shapeForResultSet`). `count` = the values the
reader reads (`rows.length`; a collection's items via `valuesAt`, computed only when asked): it sizes
the probe window (`probeWindow`) and skips the memo under 2 values (an `agg.arrayAgg` list's elements are
not rows and get no count: `readerThrough(…, false)`). A mapper without the flag comes back
from `forResultSet` as it is; the factories of derived mappers / plan readers live in a module
`WeakMap`, never on the objects.

### Result Mapping Pipeline (`transformResults()` in query-builder.ts)
1. **Pre-analysis phase**: `compileFieldRead()` compiles each projected value into a `FieldRead` (FieldType FIELD_REF_MAPPER, FIELD_REF_NO_MAPPER, SQL_FRAGMENT_MAPPER, SIMPLE, LITERAL, NESTED, collections, CTE_AGGREGATION)
2. **Per-row phase**: `readField()` applies it — `mapper.fromDriver()`, a literal as itself, a NESTED read value by value

Every value reads the way its own column reads, wherever it sits:
- A nested object and a navigation row projected whole (`{ author: p.user }`) are NESTED reads over their values; a navigation row renders as its columns (`__nested__author__<col>`, flattened like a nested object — never `json_build_object`). `reconstructNestedObjects()` folds the flat aliases and converts NOTHING.
- SIMPLE converts a numeric string to a number only for a value of numeric or unknown SQL type (`coercesNumericText(__sqlType)`) — a text/uuid/json column keeps '01234'. At the top level SIMPLE reads NULL as `undefined`; in a nested object (`keepNull`) as `null`.
- A CTE / table-subquery column ref is minted by `projectedColumnRef()` / `projectedValueRef()` (cte-builder.ts) and carries `__cteKind` ('column' with the body column's `__mapper` / `__sqlType`, 'literal', 'expression'): it never goes through the reading table's mapper found by name. A CTE body's and a subquery's literals render typed (`QueryContext.typedLiterals` → `projectionLiteralSql()` → `CAST($n AS …)`).

Mapper lookup order for plain FieldRefs:
1. Base table's `schemaColumnCache` (fast path for direct fields)
2. `__mapper` on the FieldRef itself (fallback for navigation property fields from other tables)

`buildQueryBody()` has a near-twin for UNION legs, `buildQueryCoreBody()`: a projection-rendering change belongs in both.

### Key Locations
- `createCustomType()`: `src/types/custom-types.ts`
- `hasCustomMapper()`: `src/entity/entity-builder.ts`
- `transformResults()` mapper application: `src/query/query-builder.ts` (FieldType.FIELD_REF_MAPPER case)
- `transformCollectionItems()`: Handles mappers for fields inside collections
- Test custom types: `debug/types/hour-minute.ts` (HourMinute↔smallint), `debug/types/int-datetime.ts` (Date↔integer)

## Entity System

### Entity Definitions
- Test entities: `debug/schema/appDatabase.ts` (imported by `tests/utils/test-database.ts`)
- Production pattern: Subclass `DataContext`, configure entities in `DbModelConfig`
- Navigation: `entity.hasOne(e => e.nav, () => TargetClass).withForeignKey(...).withPrincipalKey(...)`
- Composite keys: `.withForeignKey(e => [e.col1, e.col2])` — array syntax for multi-column FKs
- Constant keys: `.withPrincipalKey(e => [e.id, true])` — literal values in join conditions
- SQL fragment keys: `.withForeignKey(e => sql\`\${e.levelId}\`)` — raw SQL expressions

### Navigation Metadata
Stored in `TableSchema.relations`:
```typescript
{
  type: 'one' | 'many',
  targetTable: string,          // table name
  foreignKey?: string,          // single FK column
  foreignKeys?: string[],       // composite FK columns
  matches?: string[],           // target PK columns
  isMandatory?: boolean,        // INNER vs LEFT JOIN
  targetTableBuilder?: any,     // for lazy schema resolution
}
```

## Migration System

- `MigrationRunner` — Executes migrations
- `MigrationJournal` — Tracks applied migrations in `__migrations` table (configurable)
- `MigrationLoader` — Loads migration files from disk
- `MigrationScaffold` — Generates migration file templates
- Files: Any `.ts` file accepted, `YYYYMMDD-HHMMSS.ts` recommended naming
- Sorted lexicographically for execution order
- Each migration runs in a transaction for atomicity
