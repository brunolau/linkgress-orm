// Internal schema builders (exported for DbContext use only)
export {
  integer,
  serial,
  bigint,
  bigserial,
  smallint,
  decimal,
  numeric,
  real,
  doublePrecision,
  varchar,
  char,
  text,
  boolean,
  timestamp,
  timestamptz,
  date,
  time,
  uuid,
  json,
  jsonb,
  bytea,
  enumColumn,
  ColumnBuilder,
} from './schema/column-builder';

export type {
  IdentityOptions,
} from './schema/column-builder';

// Enum types
export {
  pgEnum,
  EnumTypeRegistry,
} from './types/enum-builder';

export type {
  EnumTypeDefinition,
  EnumValues,
} from './types/enum-builder';

// Collation types
export {
  pgCollation,
  CollationRegistry,
} from './types/collation-builder';

export type {
  CollationDefinition,
} from './types/collation-builder';

// Query builders
export {
  QueryBuilder,
  SelectQueryBuilder,
  CollectionQueryBuilder,
} from './query/query-builder';

// Static feature switches
export { MockRowCache } from './query/mock-row-cache';
export { StatementCache } from './query/statement-cache';
export { NavigationPathCache } from './query/navigation-path-cache';
export { LateralSqlCache } from './query/lateral-sql-cache';

// Process-wide settings (inArrayOpt threshold, …) — the public configuration surface
export { LinkgressConfig } from './config/linkgress-config';
export type { LinkgressSettings } from './config/linkgress-config';

// Union query builder
export {
  UnionQueryBuilder,
  isUnionQueryBuilder,
} from './query/union-builder';

export type {
  UnionType,
} from './query/union-builder';

// Future queries for batch execution
export {
  FutureQuery,
  FutureSingleQuery,
  FutureCountQuery,
  FutureQueryRunner,
  isFutureQuery,
  isFutureSingleQuery,
  isFutureCountQuery,
} from './query/future-query';

export type {
  AnyFutureQuery,
  FutureQueryResult,
  FutureQueryResults,
} from './query/future-query';

// QueryBatch — heterogeneous queries in ONE round trip (UNION ALL + json envelopes)
export { QueryBatch } from './query/query-batch';
// MutationBatch — independent insertBulk/bulkUpdate legs in ONE round trip (data-modifying CTEs)
export { MutationBatch } from './query/mutation-batch';
export type { MutationBatchKey, UpsertLegConfig, BulkUpdateLegConfig, LegFitOptions, UpdateWhereInLegOptions } from './query/mutation-batch';

export type {
  BatchListKey,
  BatchItemKey,
  BatchCountKey,
  BatchListSource,
  BatchItemSource,
  BatchCountSource,
} from './query/query-batch';

// Prepared statements
export {
  PreparedQuery,
  BoundPreparedQuery,
} from './query/prepared-query';

export {
  GroupedQueryBuilder,
  GroupedSelectQueryBuilder,
  GroupedJoinedQueryBuilder,
} from './query/grouped-query';

export type {
  GroupedItem,
  GroupedAggregateOrderKey,
  GroupedListAggregateOptions,
} from './query/grouped-query';

export {
  JoinQueryBuilder,
} from './query/join-builder';

export type {
  JoinType,
  JoinDefinition,
} from './query/join-builder';

// Conditions
export {
  ConditionBuilder,
  SqlFragment,
  RawSql,
  Placeholder,
  eq,
  ne,
  gt,
  gte,
  lt,
  lte,
  like,
  ilike,
  startsWith,
  searchNormalize,
  containsSearch,
  startsWithSearch,
  endsWithSearch,
  normalizedEq,
  normalizedLike,
  normalizedStartsWith,
  regexMatches,
  regexMatchesCaseInsensitive,
  regexNoMatch,
  regexNoMatchCaseInsensitive,
  inArray,
  notInArray,
  eqAny,
  neAll,
  inArrayOpt,
  notInArrayOpt,
  isNull,
  isNotNull,
  between,
  and,
  or,
  not,
  sql,
  coalesce,
  jsonbMerge,
  jsonbSelect,
  jsonbSelectText,
  jsonbArraySome,
  jsonbConditionUnwrap,
  add,
  sub,
  mul,
  div,
  flagHas,
  flagHasAll,
  flagHasAny,
  flagHasNone,
  flagSet,
  flagUnset,
  quoteSqlLiteral,
} from './query/conditions';

export type {
  Condition,
  ConditionOperator,
  FieldRef,
  JsonbElement,
  PgCastType,
} from './query/conditions';

// SQL expression helpers (casts, literals, CASE, scalar/string/math/date functions, JSONB, arrays)
export {
  cast,
  castAsInt,
  castAsSmallInt,
  castAsBigInt,
  castAsNumeric,
  castAsDouble,
  castAsString,
  castAsVarchar,
  castAsBoolean,
  castAsDate,
  castAsTimestamp,
  castAsTimestamptz,
  castAsJsonb,
  castAsJson,
  castAsUuid,
  literal,
  typedNull,
  asBoolean,
  caseWhen,
  caseOf,
  CaseWhenExpression,
  CaseOfExpression,
  CaseOfBuilder,
  greatest,
  least,
  nullIf,
  isDistinctFrom,
  isNotDistinctFrom,
  lower,
  upper,
  trim,
  trimStart,
  trimEnd,
  length,
  concat,
  concatWs,
  substring,
  replace,
  regexpReplace,
  round,
  floor,
  ceil,
  abs,
  mod,
  currentTimestamp,
  localTimestamp,
  currentDate,
  utcTimestamp,
  atTimeZone,
  dateTrunc,
  datePart,
  toChar,
  toInterval,
  addInterval,
  subInterval,
  jsonbPath,
  jsonbPathText,
  jsonbSet,
  jsonbRemoveKey,
  jsonbRemovePath,
  jsonbContains,
  jsonbContainedBy,
  jsonbHasKey,
  jsonbHasAnyKey,
  jsonbHasAllKeys,
  jsonbArrayLength,
  jsonbTypeOf,
  jsonbBuildObject,
  jsonbBuildArray,
  toJsonb,
  jsonbPathExists,
  arrayContains,
  arrayAppendUnique,
  arrayRemove,
  arrayContainsAll,
  arrayOverlaps,
  arrayContainedBy,
  arrayLength,
  arrayIsEmpty,
  arrayIsNotEmpty,
  pgTypeOfValue,
} from './query/sql-functions';

export type {
  SqlOperand,
  OperandValue,
  DateTruncUnit,
  DatePartField,
  IntervalSpec,
  JsonbPathKey,
} from './query/sql-functions';

// 1.0.9 expression helpers: bound parameters, typed literals, NULL-propagating ||, %, whole-value
// jsonb text, json builders, aggregate fragments (agg) and subquery-array membership
export {
  param,
  literalOf,
  concatStrict,
  modulo,
  jsonbValueText,
  jsonBuildObject,
  jsonBuildArray,
  agg,
  AggregateFragment,
} from './query/sql-functions';

export type {
  LiteralValue,
  AggListOptions,
  AggOrderKey,
  AggregateFunctions,
} from './query/sql-functions';

// 1.0.21: window ranking functions (win)
export {
  win,
  WindowFragment,
} from './query/sql-functions';

export type {
  WindowOptions,
  WindowFunctions,
} from './query/sql-functions';

export {
  eqAnySubquery,
  neAllSubquery,
} from './query/subquery';

export type {
  ScalarSubqueryOperand,
} from './query/conditions';

// Subquery support
export {
  Subquery,
  isSubquery,
  exists,
  notExists,
  inSubquery,
  notInSubquery,
  eqSubquery,
  neSubquery,
  gtSubquery,
  gteSubquery,
  ltSubquery,
  lteSubquery,
} from './query/subquery';

export type {
  SubqueryFieldRef,
  SubqueryResult,
  SubqueryMode,
  CollectionSubquerySource,
} from './query/subquery';

// CTE (Common Table Expression) support
export {
  DbCte,
  DbCteBuilder,
  isCte,
  afterMutation,
} from './query/cte-builder';

export type {
  CteTableRef,
  InferCteColumns,
} from './query/cte-builder';

// CTE-rooted query support (FROM a CTE, with FULL OUTER / RIGHT / CROSS joins)
export {
  CteRootQueryBuilder,
  CteJoinedQueryBuilder,
  onTrue,
  onFalse,
} from './query/cte-root-query';

export type {
  CteJoinType,
} from './query/cte-root-query';

// Internal DataContext (for library use only - users should use DbContext)
export {
  defaultLogger,
  TimeTracer,
} from './entity/db-context';

export type {
  QueryOptions,
  LogLevel,
  LogSection,
  SlowQueryInfo,
  TransactionOptions,
  LoggingOptions,
  CollectionStrategyType,
  TimeTraceEntry,
  QueryTimeTrace,
  AdvisoryLockKey,
} from './entity/db-context';

// Collection strategy pattern
export type {
  ICollectionStrategy,
  CollectionStrategyType as CollectionStrategy,
  CollectionAggregationConfig,
  CollectionAggregationResult,
} from './query/collection-strategy.interface';

export {
  CollectionStrategyFactory,
} from './query/collection-strategy.factory';


// New Entity-first API with full typing
export {
  DbEntity,
  EntityMetadataStore,
  ixLower,
  ixUnaccent,
  ixNormalized,
} from './entity/entity-base';

export type {
  EntityConstructor,
  IndexMethod,
  StatisticsMetadata,
} from './entity/entity-base';

// Declarative table partitioning
export type {
  PartitionStrategy,
  PartitioningConfig,
  StatisticsDefinition,
  TableViewDefinition,
} from './schema/table-builder';

export {
  DbColumn,
  isDbColumn,
} from './entity/db-column';

export type {
  UnwrapDbColumns,
  InsertData,
  UpdateData,
  UpsertData,
  ExtractDbColumns,
  ExtractDbColumnKeys,
} from './entity/db-column';

export type {
  ColumnRow,
} from './entity/column-row';

// Typed row guards and arbiter predicates, INSERT … SELECT, expression builders for indexes
export type {
  RowGuard,
  InsertLegOptions,
  ArbiterPredicate,
} from './query/mutation-batch';

export type {
  InsertFromSourceRow,
  InsertFromValues,
  InsertFromOptions,
  StatementExecutionOptions,
} from './entity/db-context';

export type {
  IndexExpression,
} from './entity/entity-builder';






export {
  EntityConfigBuilder,
  EntityPropertyBuilder,
  EntityNavigationBuilder,
  HasManyNavigationBuilder,
  HasOneNavigationBuilder,
} from './entity/entity-builder';

export {
  DbModelConfig,
} from './entity/model-config';

export {
  ViewConfigBuilder,
} from './entity/view-builder';

export type {
  ViewQueryRow,
  ViewQuerySource,
} from './entity/view-builder';

// Main API - DbContext (Entity-first approach)
export {
  DatabaseContext as DbContext,
  DbEntityTable,
  EntityInsertBuilder,
} from './entity/db-context';

export type {
  DbViewTable,
  EntityQuery,
  EntityUpsertConfig,
  EntityMergeConfig,
  BulkUpdateExpressionConfig,
  FluentMerge,
  EntityCollectionQuery,
  IEntityQueryable,
  EntitySelectQueryBuilder,
  LateralNavigation,
  OrderDirection,
  OrderByTuple,
  OrderByResult,
  ColumnInfo,
} from './entity/db-context';

// Types
export {
  TypeAliases,
} from './types/column-types';

export type {
  ColumnType,
  TypeScriptType,
  TypeAlias,
} from './types/column-types';

// Custom types
export {
  CustomTypeBuilder,
  customType,
  json as jsonType,
  array,
  enumType,
  point,
  vector,
  interval,
} from './types/custom-types';

export type {
  CustomType,
  Point,
  Interval,
} from './types/custom-types';

// Type mappers
export {
  customType as createCustomType,
  identityMapper,
  applyToDriver,
  applyFromDriver,
  applyFromDriverArray,
} from './types/type-mapper';

export type {
  TypeMapper,
  CustomTypeDefinition,
} from './types/type-mapper';

// Sequences
export {
  DbSequence,
  SequenceBuilder,
  sequence,
} from './schema/sequence-builder';

export type {
  SequenceConfig,
} from './schema/sequence-builder';

// Migration tools
export {
  DbSchemaManager,
  IndexRepairError,
} from './migration/db-schema-manager';

export {
  EnumMigrator,
} from './migration/enum-migrator';

// Manual migrations
export type {
  Migration,
  MigrationConfig,
  MigrationJournalEntry,
  LoadedMigration,
  MigrationRunResult,
  MigrationDirection,
} from './migration/migration.interface';

export {
  MigrationRunner,
} from './migration/migration-runner';

export {
  MigrationJournal,
} from './migration/migration-journal';

export {
  MigrationLoader,
} from './migration/migration-loader';

export {
  MigrationScaffold,
} from './migration/migration-scaffold';

export type {
  IndexRepairFailure,
  MigrationOperation,
} from './migration/db-schema-manager';

// Database clients
export {
  DatabaseClient,
  QueryTimeoutError,
  TransactionEndedError,
  ConnectionReleasedError,
} from './database/database-client.interface';

export type {
  PooledConnection,
  QueryResult as ClientQueryResult,
} from './database/database-client.interface';

export type {
  QueryExecutionOptions,
  TypedTextRead,
} from './database/database-client.interface';

export {
  PostgresClient,
} from './database/postgres-client';

export {
  PgClient,
} from './database/pg-client';

export {
  BunClient,
} from './database/bun-client';

export {
  PGliteClient,
} from './database/pglite-client';

export type {
  PoolConfig,
  PostgresOptions,
  BunSqlOptions,
  PGliteClientOptions,
} from './database/types';

// In-memory database (loaded lazily: the engine is only required when first used)
export type { InMemoryDatabase, InMemoryDatabaseOptions } from './memory';

/**
 * Create an in-memory PostgreSQL-compatible database. Connect to it with the real drivers:
 * `new PgClient(db.pgPoolConfig())` or `new PostgresClient(db.createPostgresSql())`.
 */
export function createInMemoryDatabase(options?: import('./memory').InMemoryDatabaseOptions): import('./memory').InMemoryDatabase {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { InMemoryDatabase } = require('./memory') as typeof import('./memory');

  return new InMemoryDatabase(options);
}

/** Restore an in-memory database from `InMemoryDatabase.snapshot()` output. */
export function restoreInMemoryDatabase(snapshot: Buffer | Uint8Array, options?: import('./memory').InMemoryDatabaseOptions): import('./memory').InMemoryDatabase {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { InMemoryDatabase } = require('./memory') as typeof import('./memory');

  return InMemoryDatabase.fromSnapshot(snapshot, options);
}

export type { InMemoryDatabaseListener, InMemoryDatabaseThread, InMemoryDatabaseThreadOptions, InMemoryListenOptions } from './memory';

/**
 * Start an in-memory database in its own worker thread (it keeps serving while the calling thread is
 * blocked); connect with `postgresOptions()` / `pgPoolConfig()` or over TCP with `listen: true`.
 */
export function startInMemoryDatabaseThread(options?: import('./memory').InMemoryDatabaseThreadOptions): import('./memory').InMemoryDatabaseThread {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { InMemoryDatabaseThread } = require('./memory') as typeof import('./memory');

  return InMemoryDatabaseThread.start(options);
}

// Aliased subquery scopes, set-returning functions, typed mutation CTEs (1.0.9)
export {
  AliasedScope,
} from './query/aliased-scope';

export type {
  AliasedScopeOrderKey,
} from './query/aliased-scope';

export type {
  CompiledStatement,
} from './query/cte-builder';

export type {
  CteColumnRefs,
} from './query/cte-root-query';

export {
  SetReturningFunction,
  SetQueryBuilder,
  unnest,
  unnestZip,
  jsonbArrayElements,
  jsonbEachText,
  fromSet,
  unnestRows,
  fromRows,
} from './query/set-returning';

export type {
  SetRow,
} from './query/set-returning';
