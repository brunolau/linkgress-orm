import { and, Condition, ConditionBuilder, SqlFragment, SqlBuildContext, FieldRef, WhereConditionBase } from './conditions';
import { TableSchema } from '../schema/table-builder';
import type { DatabaseClient } from '../database/database-client.interface';
import type { OrderDirection } from '../entity/db-context';
import { QueryExecutor } from '../entity/db-context';
import { assertNoCorrelatedAliasShadowing, isForeignChainRef, parseOrderBy, getQualifiedFieldName, projectedAliasOf } from './query-utils';
import { Subquery } from './subquery';
import type { ManualJoinDefinition, JoinType } from './query-builder';
import {
  CollectionQueryBuilder,
  ReferenceQueryBuilder,
  aggregatedItemReads,
  assertProjectionArrayOfValues,
  coercesNumericText,
  fromDriverMapper,
  getColumnNameMapForSchema,
  getRelationEntriesForSchema,
  getSchemaColumnMeta,
  getTargetSchemaForRelation,
  mapAggregatedItems,
  projectionLiteralSql,
  writeLateralSetsShape,
  writeManualJoinsShape,
  writeValueShape,
} from './query-builder';
import { DbCte, isCte, projectedValueRef } from './cte-builder';
import { assertStatementLevelCtes, cteDeclarationAt, declareStatementCtes, isStatementCte, withCteDependencies } from './cte-builder';
import { formatJoinValue, NavigationAliasPlan } from './join-utils';
import { GroupedKeyColumns } from './grouped-key-columns';
import { agg, AggregateFragment, projectedValueRoot, ROW_ON_DEMAND, scalarSubqueryRead, selectorProjectingConditions } from './sql-functions';
import { StatementCache } from './statement-cache';
import { NO_NESTED_PATHS, once, SharedSelection } from './statement-shape';
import { RowOnDemand } from './row-on-demand';
import type { StatementShape } from './statement-shape';
import { lateralSetJoinsSql, lateralSetRefs } from './set-returning';
import type { LateralSetJoin } from './set-returning';
import { flatRowBatchMeta, FutureCountQuery, FutureQuery, FutureSingleQuery, isCustomReadMapper } from './future-query';
import type { BatchFieldDelivery, FutureBatchMeta } from './future-query';
import { forResultSet, readersForResultSet, readerThrough, valuesAt } from './shared-values';
import { getQualifiedTableName } from './sql-utils';
import { needsClientParse } from '../database/typed-text';

/**
 * The row a grouped query's selectors read: the columns and navigations of its table, and the columns of every table
 * joined by hand under the join's alias. Each is built when it is read, and all of them are own members of the row.
 */
class GroupedSourceRow extends RowOnDemand {
  private readonly columnNames: ReadonlyMap<string, string>;
  private readonly refs = new Map<string, unknown>();
  private readonly joined = new Map<string, unknown>();

  constructor(
    private readonly schema: TableSchema,
    private readonly schemaRegistry: Map<string, TableSchema> | undefined,
    joins: readonly ManualJoinDefinition[]
  ) {
    super();
    this.columnNames = getColumnNameMapForSchema(schema);

    for (const join of joins) {
      if (!(join as any).isSubquery && join.schema) {
        this.joined.set(join.alias, new Proxy({}, new JoinedColumns(join.schema, join.alias)));
      }
    }
  }

  protected holds(name: any): boolean {
    return this.columnNames.has(name) || Object.prototype.hasOwnProperty.call(this.schema.relations, name) || this.joined.has(name);
  }

  protected read(name: string): unknown {
    const dbColumnName = this.columnNames.get(name);

    if (dbColumnName === undefined) {
      return this.joined.get(name) ?? this.navigation(name, this.schema.relations[name]);
    }

    let ref = this.refs.get(name);

    if (ref === undefined) {
      ref = {
        __fieldName: name,
        __dbColumnName: dbColumnName,
        __tableAlias: this.schema.name,
        __mapper: getSchemaColumnMeta(this.schema).get(name)?.mapper,
      };
      this.refs.set(name, ref);
    }

    return ref;
  }

  protected define(row: any): void {
    for (const name of this.columnNames.keys()) {
      Object.defineProperty(row, name, { get: () => this.read(name), enumerable: true, configurable: true });
    }

    for (const [name, relation] of getRelationEntriesForSchema(this.schema)) {
      Object.defineProperty(row, name, { get: () => this.navigation(name, relation), enumerable: true, configurable: true });
    }

    for (const [alias, columns] of this.joined) {
      Object.defineProperty(row, alias, { value: columns, writable: true, enumerable: true, configurable: true });
    }
  }

  private navigation(name: string, relation: any): unknown {
    const target = this.schemaRegistry?.get(relation.targetTable) ?? getTargetSchemaForRelation(this.schema, name, relation);

    if (relation.type === 'many') {
      return new CollectionQueryBuilder(
        name,
        relation.targetTable,
        relation.foreignKey || relation.foreignKeys?.[0] || '',
        this.schema.name,
        target,
        this.schemaRegistry,
        undefined,
        relation.foreignKeys,  // Propagate composite FK / literal predicates
        relation.matches
      );
    }

    return new ReferenceQueryBuilder(
      name,
      relation.targetTable,
      relation.foreignKeys || [relation.foreignKey || ''],
      relation.matches || [],
      relation.isMandatory ?? false,
      target,
      this.schemaRegistry,
      [],
      this.schema.name
    ).createMockTargetRow();
  }
}

/** The columns of a table joined by hand, under the join's alias (see {@link GroupedSourceRow}). */
class JoinedColumns extends RowOnDemand {
  private readonly columnNames: ReadonlyMap<string, string>;
  private readonly refs = new Map<string, unknown>();

  constructor(schema: TableSchema, private readonly alias: string) {
    super();
    this.columnNames = getColumnNameMapForSchema(schema);
  }

  protected holds(name: any): boolean {
    return this.columnNames.has(name);
  }

  protected read(name: string): unknown {
    let ref = this.refs.get(name);

    if (ref === undefined) {
      ref = { __fieldName: name, __dbColumnName: this.columnNames.get(name), __tableAlias: this.alias };
      this.refs.set(name, ref);
    }

    return ref;
  }

  protected define(row: any): void {
    for (const name of this.columnNames.keys()) {
      Object.defineProperty(row, name, { get: () => this.read(name), enumerable: true, configurable: true });
    }
  }
}

/**
 * Query context for tracking CTEs and parameters
 */
interface QueryContext {
  ctes: Map<string, { sql: string; params: any[] }>;
  cteCounter: number;
  paramCounter: number;
  allParams: any[];
  /** True when the driver cannot decode native ARRAY result columns (BunClient). */
  useJsonArrayAggregation?: boolean;
  /** The driver reads this select's fields directly and cannot decode native arrays (see the query builder's). */
  jsonArrayProjection?: boolean;
  /**
   * Names of CTEs an enclosing builder has already declared at statement level
   * (see {@link SqlBuildContext.hoistedCteNames}). Carried so anything nested in
   * this query — notably a CTE-rooted subquery in the WHERE — reads the
   * statement-level relation instead of re-declaring it.
   */
  hoistedCteNames?: Set<string>;
  /**
   * Render the projection's constants typed from their JS type — set for a projection other queries
   * read as columns (a CTE body, a table subquery). See {@link SqlBuildContext.typedLiterals}.
   */
  typedLiterals?: boolean;
}

/**
 * Type helper to detect if a type is a class instance (has prototype methods)
 * vs a plain data object. See conditions.ts for detailed explanation.
 * Excludes DbColumn and SqlFragment which have valueOf but are not value types.
 */
type IsClassInstance<T> = T extends { __isDbColumn: true }
  ? false  // Exclude DbColumn
  : T extends SqlFragment<any>
  ? false  // Exclude SqlFragment
  : T extends { valueOf(): infer V }
  ? V extends T
    ? true
    : V extends number | string | boolean | bigint | symbol
    ? true
    : false
  : false;

/**
 * Check for types with known class method signatures
 */
type HasClassMethods<T> = T extends { getTime(): number }  // Date-like
  ? true
  : T extends { size: number; has(value: any): boolean }  // Set/Map-like
  ? true
  : T extends { byteLength: number }  // ArrayBuffer/TypedArray-like
  ? true
  : T extends { then(onfulfilled?: any): any }  // Promise-like
  ? true
  : T extends { message: string; name: string }  // Error-like
  ? true
  : T extends { exec(string: string): any }  // RegExp-like
  ? true
  : false;

/**
 * Combined check for value types that should not be recursively processed
 */
type IsValueType<T> = IsClassInstance<T> extends true
  ? true
  : HasClassMethods<T> extends true
  ? true
  : false;

/**
 * Type helper to resolve FieldRef types to their value types
 * Preserves class instances (Date, Map, Set, Temporal, etc.) as-is
 */
type ResolveFieldRefs<T> = T extends SqlFragment<infer V>
  ? V  // an expression (coalesce, caseWhen, casts, …) resolves to its value type
  : T extends WhereConditionBase
  ? boolean  // a condition projects as a boolean column
  : T extends FieldRef<any, infer V>
  ? V
  : T extends Array<infer U>
  ? Array<ResolveFieldRefs<U>>
  : T extends object
  ? IsValueType<T> extends true
    ? T  // Preserve class instances as-is
    : { [K in keyof T]: ResolveFieldRefs<T[K]> }
  : T;

/**
 * Type helper to convert resolved value types back to FieldRef for join conditions
 * This allows join conditions to accept either the value or FieldRef
 * If a field is already a FieldRef, it preserves it without double-wrapping
 * Preserves class instances (Date, Map, Set, Temporal, etc.) as-is
 */
type ToFieldRefs<T> = T extends object
  ? IsValueType<T> extends true
    ? FieldRef<string, T>  // Preserve class instances, wrap in FieldRef
    : { [K in keyof T]: T[K] extends FieldRef<any, infer V> ? FieldRef<string, V> : FieldRef<string, T[K]> }
  : T extends FieldRef<any, infer V> ? FieldRef<string, V> : FieldRef<string, T>;

/**
 * Represents a grouped item with access to the grouping key and aggregate functions
 * TGroupingKey: The shape of the grouping key (e.g., { street: string })
 * TOriginalRow: The original row type before grouping
 */
export interface GroupedItem<TGroupingKey, TOriginalRow> {
  /**
   * The grouping key - contains all fields specified in groupBy
   */
  readonly key: ResolveFieldRefs<TGroupingKey>;

  /**
   * Count the number of items in this group
   */
  count(): number;

  /**
   * Sum a numeric field across all items in this group
   * Returns the inferred type from the selector, or number if the type cannot be inferred
   */
  sum<TField>(selector: (item: TOriginalRow) => TField): TField extends FieldRef<any, infer V> ? V : TField extends number ? number : number;

  /**
   * Get the minimum value of a field across all items in this group
   * Returns the inferred type from the selector
   */
  min<TField>(selector: (item: TOriginalRow) => TField): TField extends FieldRef<any, infer V> ? V : TField;

  /**
   * Get the maximum value of a field across all items in this group
   * Returns the inferred type from the selector
   */
  max<TField>(selector: (item: TOriginalRow) => TField): TField extends FieldRef<any, infer V> ? V : TField;

  /**
   * Get the average value of a numeric field across all items in this group
   * Always returns number since average is always numeric
   * Accepts undefined since SQL AVG ignores NULL values
   */
  avg(selector: (item: TOriginalRow) => FieldRef<any, number | undefined> | number | undefined): number;

  /**
   * `array_agg([DISTINCT] value [ORDER BY …])` — the values of a column or expression of the grouped row
   * across the group's rows, as a list: one element per row (a NULL value is an element too), each read
   * like the column (through its mapper). A group has at least one row, so the list is never NULL.
   *
   * `orderBy` orders the elements: selectors over the grouped row, each with its direction — a list is in
   * no particular order without it. With `distinct`, PostgreSQL accepts only the aggregated value as a key.
   *
   * @example
   * db.prices
   *   .select(p => ({ id: p.id, productId: p.productId, slotId: p.slotId }))
   *   .groupBy(r => ({ productId: r.productId }))
   *   .select(g => ({
   *     productId: g.key.productId,
   *     priceIds: g.arrayAgg(r => r.id, { orderBy: [[r => r.id, 'ASC']] }),   // number[]
   *     slots: g.countDistinct(r => r.slotId),                                // number
   *   }))
   */
  arrayAgg<TField>(
    selector: (item: TOriginalRow) => TField,
    options?: GroupedListAggregateOptions<TOriginalRow>
  ): SqlFragment<Array<GroupedAggregateValue<TField>>>;

  /**
   * `COUNT(DISTINCT value)` — the distinct non-NULL values of a column or expression of the grouped row
   * across the group's rows; a number (0 when every value is NULL).
   */
  countDistinct<TField>(selector: (item: TOriginalRow) => TField): SqlFragment<number>;
}

/** The value a selector over the grouped row selects: a column's, an expression's, or the value itself. */
type GroupedAggregateValue<TField> = TField extends FieldRef<any, infer V> ? V : TField extends SqlFragment<infer V> ? V : TField;

/** One ORDER BY key of {@link GroupedItem.arrayAgg}: a selector over the grouped row (ascending), or `[selector, direction]`. */
export type GroupedAggregateOrderKey<TOriginalRow> =
  | ((item: TOriginalRow) => unknown)
  | readonly [(item: TOriginalRow) => unknown, 'ASC' | 'DESC'];

/** Options of {@link GroupedItem.arrayAgg}. */
export interface GroupedListAggregateOptions<TOriginalRow> {
  /** `DISTINCT` — each distinct value once (NULL is a value here, like in PostgreSQL). */
  distinct?: boolean;
  /** `ORDER BY` inside the aggregate: the order of the list's elements. */
  orderBy?: ReadonlyArray<GroupedAggregateOrderKey<TOriginalRow>>;
}

/** Column types whose values a MIN / MAX reads back as a JS number (as COUNT / SUM / AVG do). */
const NUMERIC_COLUMN_TYPES: ReadonlySet<string> = new Set([
  'smallint', 'integer', 'bigint', 'decimal', 'numeric', 'real', 'double precision',
  'smallserial', 'serial', 'bigserial', 'int2', 'int4', 'int8', 'float4', 'float8',
]);

/**
 * Aggregate field reference - used in HAVING clauses
 * Represents a field that is an aggregate function result (e.g., COUNT(*), SUM(column))
 */
export interface AggregateFieldRef<TValueType = any> extends FieldRef<string, TValueType> {
  readonly __isAggregate: true;
  readonly __aggregateType: 'COUNT' | 'SUM' | 'MIN' | 'MAX' | 'AVG';
  readonly __aggregateSelector?: (item: any) => any;
}

/**
 * Create an aggregate field reference that can be used in conditions
 */
function createAggregateFieldRef<T>(
  aggregateType: 'COUNT' | 'SUM' | 'MIN' | 'MAX' | 'AVG',
  selector?: (item: any) => any
): AggregateFieldRef<T> {
  return {
    __fieldName: aggregateType.toLowerCase(),
    __dbColumnName: aggregateType.toLowerCase(),
    __isAggregate: true,
    __aggregateType: aggregateType,
    __aggregateSelector: selector,
  };
}

/**
 * The group a `having()` callback reads: the key and aggregates of {@link GroupedItem}, typed as the
 * columns they are in the HAVING clause, so they go into conditions as they are —
 * `gt(g.count(), 2)`, `eq(g.key.status, 'open')`, `lt(g.max(r => r.label), 'M')` — without a cast.
 */
export interface HavingGroupedItem<TGroupingKey, TOriginalRow> {
  /** The grouping key's fields. */
  readonly key: { readonly [K in keyof ResolveFieldRefs<TGroupingKey>]: FieldRef<string, ResolveFieldRefs<TGroupingKey>[K]> };

  /** `COUNT(*)` of the group. */
  count(): FieldRef<string, number>;

  /** `SUM(...)` of a column or expression of the grouped row. */
  sum<TField>(selector: (item: TOriginalRow) => TField): FieldRef<string, number>;

  /** `MIN(...)` of a column or expression of the grouped row — a value of its type. */
  min<TField>(selector: (item: TOriginalRow) => TField): FieldRef<string, TField extends FieldRef<any, infer V> ? V : TField>;

  /** `MAX(...)` of a column or expression of the grouped row — a value of its type. */
  max<TField>(selector: (item: TOriginalRow) => TField): FieldRef<string, TField extends FieldRef<any, infer V> ? V : TField>;

  /** `AVG(...)` of a column or expression of the grouped row. */
  avg(selector: (item: TOriginalRow) => FieldRef<any, number | undefined> | number | undefined): FieldRef<string, number>;

  /** `array_agg(...)` of a column or expression of the grouped row (see {@link GroupedItem.arrayAgg}). */
  arrayAgg<TField>(
    selector: (item: TOriginalRow) => TField,
    options?: GroupedListAggregateOptions<TOriginalRow>
  ): SqlFragment<Array<GroupedAggregateValue<TField>>>;

  /** `COUNT(DISTINCT ...)` of a column or expression of the grouped row: `gt(g.countDistinct(r => r.slotId), 1)`. */
  countDistinct<TField>(selector: (item: TOriginalRow) => TField): SqlFragment<number>;
}

/** A `having()` callback: the condition a group must meet, over its key and aggregates. */
type HavingSelector<TGroupingKey, TOriginalRow> = (group: HavingGroupedItem<TGroupingKey, TOriginalRow>) => Condition;

/** Whether `value` is an aggregate ref minted by a mock group (`g.count()`, `g.sum(...)`, …). */
function isAggregateRef(value: unknown): value is AggregateFieldRef {
  return typeof value === 'object' && value !== null && (value as any).__isAggregate === true;
}

/** Whether `value` is a column ref (a FieldRef of the grouped row, of a navigation or of a join). */
function isFieldRefValue(value: unknown): value is FieldRef & { __tableAlias?: string } {
  return typeof value === 'object' && value !== null && '__dbColumnName' in value && !(value instanceof WhereConditionBase);
}

/**
 * Whether two operands of a list aggregate are the same expression of the grouped row: the same object
 * (listAggregatesOver hands out one per column and per expression), or two refs to one column.
 */
function sameOperand(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }

  return isFieldRefValue(a) && isFieldRefValue(b)
    && a.__dbColumnName === b.__dbColumnName
    && ((a as any).__tableAlias ?? '') === ((b as any).__tableAlias ?? '');
}

/** What `value` is, for an error that refuses it in a grouped query. */
function describeGroupedValue(value: unknown): string {
  if (value === undefined) {
    return 'undefined (a property the row does not have?)';
  }
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'an array';
  }
  if (value instanceof CollectionQueryBuilder) {
    return 'a collection (a navigation to many rows)';
  }
  if (typeof value === 'function') {
    return 'a function';
  }
  if (typeof value === 'object') {
    return 'a nested object (a whole navigation row, or an object of fields?)';
  }
  return `the constant ${JSON.stringify(value)}`;
}

/**
 * How a value of the declared SQL type `sqlType` travels through a QueryBatch: as its text when the
 * client has to parse it (see needsClientParse) — a grouped query delivers every value as the client does
 * standalone; `undefined` (as it is) for a type JSON carries as the drivers deliver it.
 */
function declaredDelivery(sqlType: unknown, customOids: readonly number[]): BatchFieldDelivery | undefined {
  return needsClientParse(sqlType, customOids) ? RUNTIME_DELIVERY : undefined;
}

/** A value sent as its text when its runtime type needs it (see FutureBatchMeta.runtimeTypedColumns). */
const RUNTIME_DELIVERY: BatchFieldDelivery = Object.freeze({ kind: 'runtime' });

/**
 * The count of the rows a grouped statement reads — its groups, or a grouped join's rows — as
 * `futureCount()` asks for it (the statement built without ORDER BY / LIMIT / OFFSET).
 */
function countStatementOf(sql: string): string {
  return `SELECT COUNT(*) as count FROM (${sql}) AS "grouped_count"`;
}

/**
 * What one build of a grouped select evaluates once and every clause reads: the grouped row, its key,
 * the projection, the HAVING condition over the same group, and each aggregate's argument.
 */
interface GroupedBuildState {
  /** The grouped row: the projection the grouping reads (its keys and the aggregates' arguments). */
  mockOriginalSelection: any;
  mockGroupingKey: any;
  mockResult: any;
  havingCond?: Condition;
  /** Each aggregate's argument — a column or an expression of the grouped row. */
  aggregateArguments: Map<AggregateFieldRef, unknown>;
  /**
   * What the list / distinct aggregates of the group (`g.arrayAgg()`, `g.countDistinct()`) aggregate and
   * order by: columns and expressions of the grouped row, rendered where they are interpolated the way an
   * aggregate's argument is (see GroupedRenderer.argument).
   */
  rowOperands: Set<unknown>;
}

/**
 * How a grouped build reads the grouped row: straight off the joined tables, or — when it groups by an
 * expression — as the columns of the subquery that computes it.
 */
interface GroupedRenderer {
  /** The SQL of an aggregate's argument (or of a column the projection reads outside the key). */
  argument(argument: unknown, aggregate: AggregateFieldRef | undefined): string;
  /** The SQL of a grouping key, or `undefined` when `value` is none (or needs no substitution). */
  key(value: object): string | undefined;
}

/**
 * Grouped query builder - result of calling groupBy()
 * Provides type-safe access to grouping keys and aggregate functions
 */
export class GroupedQueryBuilder<TOriginalRow, TGroupingKey> {
  /** @internal Chain identity of the query this grouping came from — see isForeignChainRef. */
  public chainId?: number;
  private schema: TableSchema;
  private client: DatabaseClient;
  private originalSelector: (row: any) => any;
  private groupingKeySelector: (row: TOriginalRow) => TGroupingKey;
  private whereCond?: Condition;
  private havingSelectors: Array<HavingSelector<TGroupingKey, TOriginalRow>> = [];
  private limitValue?: number;
  private offsetValue?: number;
  private orderByFields: Array<{ field: string; direction: OrderDirection; aliased?: boolean }> = [];
  private executor?: QueryExecutor;
  private manualJoins: ManualJoinDefinition[] = [];
  private joinCounter: number = 0;
  private schemaRegistry?: Map<string, TableSchema>;
  /** The grouped query's set-returning joins (`crossJoinLateral` before `groupBy`). */
  private lateralSets: LateralSetJoin[] = [];

  constructor(
    schema: TableSchema,
    client: DatabaseClient,
    originalSelector: (row: any) => any,
    groupingKeySelector: (row: TOriginalRow) => TGroupingKey,
    whereCond?: Condition,
    executor?: QueryExecutor,
    manualJoins?: ManualJoinDefinition[],
    joinCounter?: number,
    schemaRegistry?: Map<string, TableSchema>,
    chainId?: number,
    lateralSets?: LateralSetJoin[]
  ) {
    this.schema = schema;
    this.client = client;
    this.originalSelector = originalSelector;
    this.groupingKeySelector = groupingKeySelector;
    this.whereCond = whereCond;
    this.executor = executor;
    this.manualJoins = manualJoins || [];
    this.joinCounter = joinCounter || 0;
    this.schemaRegistry = schemaRegistry;
    this.chainId = chainId;
    this.lateralSets = lateralSets || [];
  }

  /**
   * Override the timeout for this single query (ms). Only this query is wrapped
   * (`SET LOCAL statement_timeout`). Overrides the connection-level default; pass
   * `0` to disable. On timeout a `QueryTimeoutError` is thrown.
   */
  withTimeout(timeoutMs: number): this {
    this.executor = this.executor
      ? this.executor.withTimeout(timeoutMs)
      : new QueryExecutor(this.client, undefined, timeoutMs);
    return this;
  }

  /**
   * Mark this query as expected to finish within `expectedMs` (ms). If it runs
   * longer, the context's `onQueryTakingTooLong` callback fires (the query is
   * NOT cancelled). Overrides the context's `longRunningQueryThreshold`.
   */
  expectedExecutionTime(expectedMs: number): this {
    this.executor = this.executor
      ? this.executor.withExpectedExecutionTime(expectedMs)
      : new QueryExecutor(this.client, undefined, undefined, expectedMs);
    return this;
  }

  /**
   * Select from grouped results
   * The selector receives a GroupedItem with key and aggregate functions
   */
  select<TSelection>(
    selector: (group: GroupedItem<TGroupingKey, TOriginalRow>) => TSelection
  ): GroupedSelectQueryBuilder<TSelection, TOriginalRow, TGroupingKey> {
    return new GroupedSelectQueryBuilder(
      this.schema,
      this.client,
      this.originalSelector,
      this.groupingKeySelector,
      selector,
      this.whereCond,
      [...this.havingSelectors],
      this.limitValue,
      this.offsetValue,
      // Each select orders on its own: its orderBy() used to push into ONE list every select of this
      // grouping shared — a sibling not projecting the key failed naming it, one projecting it took its order
      [...this.orderByFields],
      this.executor,
      this.manualJoins,
      this.joinCounter,
      this.schemaRegistry,
      this.chainId,
      this.lateralSets
    );
  }

  /**
   * Add a HAVING condition (filters groups after aggregation). Chained calls are combined with AND.
   * The callback runs when the query is built, over the same group the projection reads: its key
   * and aggregates render exactly as they do in the SELECT.
   */
  having(
    condition: (group: HavingGroupedItem<TGroupingKey, TOriginalRow>) => Condition
  ): this {
    this.havingSelectors.push(condition);
    return this;
  }
}

/**
 * Grouped select query builder - result of calling select() on a GroupedQueryBuilder
 */
export class GroupedSelectQueryBuilder<TSelection, TOriginalRow, TGroupingKey> {
  /** @internal Chain identity inherited from the query this grouping came from. */
  public chainId?: number;
  /**
   * @internal The navigation plan of the build in progress (see {@link withNavigationPlan});
   * `undefined` between builds and for builds it cannot change.
   */
  private navigationPlan?: NavigationAliasPlan;
  private schema: TableSchema;
  private client: DatabaseClient;
  private originalSelector: (row: any) => any;
  private groupingKeySelector: (row: TOriginalRow) => TGroupingKey;
  private resultSelector: (group: GroupedItem<TGroupingKey, TOriginalRow>) => TSelection;
  private whereCond?: Condition;
  private havingSelectors: Array<HavingSelector<TGroupingKey, TOriginalRow>>;
  private limitValue?: number;
  private offsetValue?: number;
  private orderByFields: Array<{ field: string; direction: OrderDirection; aliased?: boolean }> = [];
  private executor?: QueryExecutor;
  private manualJoins: ManualJoinDefinition[] = [];
  private joinCounter: number = 0;
  private schemaRegistry?: Map<string, TableSchema>;
  /** Set-returning functions joined to every row before grouping (`crossJoinLateral`). */
  private lateralSets: LateralSetJoin[] = [];

  constructor(
    schema: TableSchema,
    client: DatabaseClient,
    originalSelector: (row: any) => any,
    groupingKeySelector: (row: TOriginalRow) => TGroupingKey,
    resultSelector: (group: GroupedItem<TGroupingKey, TOriginalRow>) => TSelection,
    whereCond?: Condition,
    havingSelectors?: Array<HavingSelector<TGroupingKey, TOriginalRow>>,
    limit?: number,
    offset?: number,
    orderBy?: Array<{ field: string; direction: OrderDirection; aliased?: boolean }>,
    executor?: QueryExecutor,
    manualJoins?: ManualJoinDefinition[],
    joinCounter?: number,
    schemaRegistry?: Map<string, TableSchema>,
    chainId?: number,
    lateralSets?: LateralSetJoin[]
  ) {
    this.lateralSets = lateralSets || [];
    this.chainId = chainId;
    this.schema = schema;
    this.client = client;
    this.originalSelector = originalSelector;
    this.groupingKeySelector = groupingKeySelector;
    this.resultSelector = selectorProjectingConditions(resultSelector);
    this.whereCond = whereCond;
    this.havingSelectors = havingSelectors ?? [];
    this.limitValue = limit;
    this.offsetValue = offset;
    this.orderByFields = orderBy || [];
    this.executor = executor;
    this.manualJoins = manualJoins || [];
    this.joinCounter = joinCounter || 0;
    this.schemaRegistry = schemaRegistry;
  }

  /**
   * Override the timeout for this single query (ms). Only this query is wrapped
   * (`SET LOCAL statement_timeout`). Overrides the connection-level default; pass
   * `0` to disable. On timeout a `QueryTimeoutError` is thrown.
   */
  withTimeout(timeoutMs: number): this {
    this.executor = this.executor
      ? this.executor.withTimeout(timeoutMs)
      : new QueryExecutor(this.client, undefined, timeoutMs);
    return this;
  }

  /**
   * Mark this query as expected to finish within `expectedMs` (ms). If it runs
   * longer, the context's `onQueryTakingTooLong` callback fires (the query is
   * NOT cancelled). Overrides the context's `longRunningQueryThreshold`.
   */
  expectedExecutionTime(expectedMs: number): this {
    this.executor = this.executor
      ? this.executor.withExpectedExecutionTime(expectedMs)
      : new QueryExecutor(this.client, undefined, undefined, expectedMs);
    return this;
  }

  /**
   * Add a HAVING condition (filters groups after aggregation). Chained calls — and one made before
   * select() — are combined with AND. The callback runs when the query is built, over the same group
   * the projection reads: its key and aggregates render exactly as they do in the SELECT.
   */
  having(
    condition: (group: HavingGroupedItem<TGroupingKey, TOriginalRow>) => Condition
  ): this {
    this.havingSelectors.push(condition);
    return this;
  }

  /**
   * Limit results
   */
  limit(count: number): this {
    this.limitValue = count;
    return this;
  }

  /**
   * Offset results
   */
  offset(count: number): this {
    this.offsetValue = count;
    return this;
  }

  /**
   * Order by field(s) from the selected result
   * @example
   * .orderBy(p => p.colName)
   * .orderBy(p => [p.colName, p.otherCol])
   * .orderBy(p => [[p.colName, 'ASC'], [p.otherCol, 'DESC']])
   */
  orderBy<T>(selector: (row: TSelection) => T): this;
  orderBy<T>(selector: (row: TSelection) => T[]): this;
  orderBy<T>(selector: (row: TSelection) => Array<[T, OrderDirection]>): this;
  orderBy<T>(selector: (row: TSelection) => T | T[] | Array<[T, OrderDirection]>): this {
    const mockGroup = this.createMockGroupedItem();
    const mockResult = this.resultSelector(mockGroup);
    const result = selector(mockResult);
    // An aggregate or `sql` fragment of the projection orders by its output alias
    parseOrderBy(result, this.orderByFields, undefined, undefined, projectedAliasOf(mockResult, { columns: true }));
    return this;
  }

  /**
   * Execute query and return results
   */
  async toList(): Promise<ResolveFieldRefs<TSelection>[]> {
    const { sql, params } = this.buildStatement(this.newQueryContext());

    // Execute using executor if available, otherwise use client directly
    const result = this.executor
      ? await this.executor.query(sql, params)
      : await this.client.query(sql, params);

    // Transform results: convert aggregate string values to numbers
    return this.transformResults(result.rows);
  }

  /** The context one statement of this query is built in — by toList() and by the futures alike. */
  private newQueryContext(): QueryContext {
    return {
      ctes: new Map(),
      cteCounter: 0,
      useJsonArrayAggregation: !this.client.supportsBinaryArrayResults(),
      jsonArrayProjection: !this.client.supportsBinaryArrayResults(),
      paramCounter: 1,
      allParams: [],
    };
  }

  /**
   * Transform database results - convert aggregate values and apply mappers. `readers` may serve several
   * result sets (a future's): they are made for this one first (a type declared immutable shares its mapped
   * values within it, see readersForResultSet).
   */
  private transformResults(rows: any[], readers: ReadonlyMap<string, (value: any) => any> = this.buildFieldReaders()): any[] {
    const reads = readersForResultSet(readers, rows.length);

    return rows.map(row => {
      const transformed: any = {};

      for (const [key, value] of Object.entries(row)) {
        const read = reads.get(key);
        transformed[key] = read ? read(value) : value;
      }

      return transformed;
    });
  }

  /**
   * How each field of this grouped projection reads back from its driver value, keyed by the
   * projection's keys: an aggregate as a number (a MIN / MAX as a value of its type), a mapped
   * column through its mapper; a field without a reader reads as the driver delivers it. Shared by
   * toList() and by a join of this grouped query, whose rows carry the grouped fields as they are —
   * they used to come back raw there (a count as the driver's string, a mapped MIN unmapped).
   * The readers serve any number of result sets: read one through `readersForResultSet()` of them (a
   * reader through a type declared immutable then shares its values within that result set only).
   * @internal
   */
  buildFieldReaders(): Map<string, (value: any) => any> {
    // Get the mock result to identify which fields are aggregates and have mappers
    const mockGroup = this.createMockGroupedItem();
    const mockResult = this.resultSelector(mockGroup);

    // Also get the original selection to track field origins for mapper lookup
    const mockOriginalSelection = this.originalSelection();

    // Build column metadata cache from schema for mapper lookup
    const columnMetadataCache = this.projectionMappers(mockResult as object);

    const readers = new Map<string, (value: any) => any>();

    for (const [key, mockValue] of Object.entries(mockResult as object)) {
      // A constant reads back as itself: its parameter comes back as text (`true` as "true", `42`
      // as "42", a Date as a string)
      if (mockValue === null || mockValue === undefined || typeof mockValue !== 'object' || mockValue instanceof Date) {
        readers.set(key, () => mockValue);
        continue;
      }

      // Check if this field is an aggregate
      if (mockValue && typeof mockValue === 'object' && '__isAggregate' in mockValue && mockValue.__isAggregate) {
        const aggType = (mockValue as AggregateFieldRef).__aggregateType;

        if (aggType === 'MIN' || aggType === 'MAX') {
          // An extreme of a value is a value of its type
          const { mapper, sqlType } = this.extremeTypeOf(mockValue as AggregateFieldRef, mockOriginalSelection);

          readers.set(key, readerThrough(mapper, read => (value: any) => this.readExtremeValue(value, read, sqlType)));
        } else {
          // COUNT, SUM and AVG are numbers (SUM / AVG are cast to double precision)
          readers.set(key, value => (value === null ? null : Number(value)));
        }
      }
      // Check if this field has a mapper
      else if (columnMetadataCache[key]?.hasMapper) {
        readers.set(key, readerThrough(columnMetadataCache[key].mapper, mapper => (value: any) => {
          if (value === null || value === undefined) {
            return null;
          }

          return typeof mapper.fromDriver === 'function' ? mapper.fromDriver(value) : value;
        }));
      }
      // A read-typed fragment (withReadType) reads like a column of its type: numeric text of a
      // numeric type becomes a number, any other type stays as delivered (NULL stays null here)
      else if (typeof (mockValue as any).getReadType === 'function' && coercesNumericText((mockValue as any).getReadType() ?? 'text')) {
        readers.set(key, value => (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value));
      }
      // Non-aggregate field without mapper - keep as is
    }

    return readers;
  }

  /**
   * The mapper each field of the projection reads through, by key: an expression's own (`getMapper`);
   * a column's — a grouping key, also renamed (the `p.key.distinctDay` of `{ distinctDay: p.day }`) —
   * is its SOURCE column's (see {@link columnReadMapperOf}). Read by {@link buildFieldReaders}, by the
   * batch deliveries (which revive a mapper's input as the mapper expects it) and, per column, by
   * {@link getSelectionMetadata}. Each is the object that has `fromDriver` (fromDriverMapper): the builder
   * form of a custom type (`customType()`) as its type — it used to be kept as the builder, which has no
   * `fromDriver`, so the value came back as the driver delivered it.
   */
  private projectionMappers(mockResult: object): Record<string, { hasMapper: boolean; mapper?: any }> {
    const columnMetadataCache: Record<string, { hasMapper: boolean; mapper?: any }> = {};

    for (const [key, mockValue] of Object.entries(mockResult)) {
      // Check if mockValue has getMapper (SqlFragment or aliased field with mapper)
      if (typeof mockValue === 'object' && mockValue !== null && typeof (mockValue as any).getMapper === 'function') {
        const mapper = fromDriverMapper((mockValue as any).getMapper());
        if (mapper) {
          columnMetadataCache[key] = { hasMapper: true, mapper };
        }
      }
      // A column
      else if (typeof mockValue === 'object' && mockValue !== null && '__fieldName' in mockValue) {
        const mapper = fromDriverMapper(this.columnReadMapperOf(mockValue));
        if (mapper) {
          columnMetadataCache[key] = { hasMapper: true, mapper };
        }
      }
    }

    return columnMetadataCache;
  }

  /**
   * The custom mapper a column of the grouped row reads through — its SOURCE column's: a navigation's
   * and a set's column carry theirs, a column of the grouped table or of a manual join has its table's
   * (see {@link columnTypeOf}). `undefined` when that column has none. It used to be looked up by the
   * column's NAME on the grouped table: a navigation's or a joined table's column named like a mapped
   * column of the grouped table read through THAT column's mapper, and a mapped navigation column the
   * grouped table has no column of read through none.
   */
  private columnReadMapperOf(ref: object): any | undefined {
    const { mapper } = this.columnTypeOf(ref);

    return isCustomReadMapper(mapper) ? mapper : undefined;
  }

  /**
   * The MIN / MAX of a value, read the way the value itself reads: through its column's mapper, as a
   * number for a numeric column, as the driver delivers it for any other column (text, dates,
   * timestamps, uuid, …). Every MIN / MAX used to go through Number(): a text extreme came back NaN
   * (null in JSON) and a timestamp one as epoch milliseconds, and mapped columns skipped their mapper.
   * `mapper` / `sqlType`: what the extreme is of (see extremeTypeOf), resolved once for the field.
   */
  private readExtremeValue(value: any, mapper: any, sqlType: string | undefined): any {
    if (value === null || value === undefined) {
      return null;
    }

    if (mapper && typeof mapper.fromDriver === 'function') {
      return mapper.fromDriver(value);
    }

    if (sqlType !== undefined) {
      return NUMERIC_COLUMN_TYPES.has(sqlType) ? Number(value) : value;
    }

    // An expression of unknown type: a numeric-looking string reads as a number, as for any fragment
    return typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
  }

  /**
   * What the MIN / MAX `aggregate` is an extreme of: the mapper and SQL type of its column (or the
   * mapper of its `sql` expression), as far as they are known. The mapper is the object that has
   * `fromDriver` (fromDriverMapper): the builder form of a custom type (`customType()`) as its type.
   */
  private extremeTypeOf(aggregate: AggregateFieldRef, originalSelection: any): { mapper?: any; sqlType?: string; scale?: number } {
    let source: any;
    try {
      source = aggregate.__aggregateSelector?.(originalSelection);
    } catch {
      source = undefined;
    }

    if (source && typeof source === 'object') {
      if (typeof source.getMapper === 'function') {
        return { mapper: fromDriverMapper(source.getMapper()) };
      }

      if ('__fieldName' in source) {
        const type = this.columnTypeOf(source);

        return { ...type, mapper: fromDriverMapper(type.mapper) };
      }
    }

    return {};
  }

  /**
   * The mapper, declared SQL type and scale of the column `ref` reads, as far as they are known. A
   * navigation's column, a manual join's and a set's carry their mapper and type; the scale (and a
   * ref that carries neither) is looked up in the schema of the table the column belongs to.
   */
  private columnTypeOf(ref: any): { mapper?: any; sqlType?: string; scale?: number } {
    let mapper = ref.__mapper;
    let sqlType: string | undefined = ref.__sqlType;
    let scale: number | undefined;

    const alias: string | undefined = ref.__tableAlias;
    const tableSchema = (ref.__sourceTable ? this.schemaRegistry?.get(ref.__sourceTable) : undefined)
      ?? (alias === undefined || alias === this.schema.name ? this.schema : undefined)
      ?? this.manualJoins.find(join => join.alias === alias)?.schema
      ?? this.schemaRegistry?.get(alias!);
    const column = tableSchema?.columns[ref.__fieldName];

    if (column) {
      const config = column.build();
      mapper = mapper ?? config.mapper;
      sqlType = sqlType ?? config.type;
      scale = config.scale;
    }

    return { mapper, sqlType, scale };
  }

  /**
   * Get selection metadata for mapper preservation in CTEs
   * Enhances the selection result with the mapper each column reads through — its source column's
   * @internal
   */
  getSelectionMetadata(): Record<string, any> {
    const mockGroup = this.createMockGroupedItem();
    const mockResult = this.resultSelector(mockGroup);

    // Get original selection to map field names back to schema columns
    const mockOriginalSelection = this.originalSelection();

    // Build enhanced metadata with mappers
    const enhancedMetadata: Record<string, any> = {};

    for (const [key, value] of Object.entries(mockResult as object)) {
      // The MIN / MAX of a column reads as the column: through its mapper, as a value of its SQL type
      if (isAggregateRef(value)) {
        const extreme = value.__aggregateType === 'MIN' || value.__aggregateType === 'MAX'
          ? this.extremeTypeOf(value, mockOriginalSelection)
          : undefined;
        const mapper = extreme?.mapper;
        const sqlType = extreme?.sqlType;

        enhancedMetadata[key] = mapper || sqlType !== undefined
          ? { ...value, ...(sqlType !== undefined ? { __sqlType: sqlType } : {}), ...(mapper ? { getMapper: () => mapper } : {}) }
          : value;
        continue;
      }

      // A column hands its readers its SOURCE column's mapper (see columnReadMapperOf) and SQL type — a
      // text key's digits-only value is no number to them
      if (typeof value === 'object' && value !== null && '__fieldName' in value) {
        const mapper = this.columnReadMapperOf(value);
        const sqlType = (value as any).__sqlType ?? this.columnTypeOf(value).sqlType;

        if (mapper || sqlType !== undefined) {
          enhancedMetadata[key] = {
            ...value,
            ...(sqlType !== undefined ? { __sqlType: sqlType } : {}),
            ...(mapper ? { getMapper: () => mapper } : {}),
          };
          continue;
        }
      }

      // No mapper found, use original value
      enhancedMetadata[key] = value;
    }

    return enhancedMetadata;
  }

  /**
   * Execute query and return first result or null
   */
  async first(): Promise<ResolveFieldRefs<TSelection> | null> {
    const results = await this.limit(1).toList();
    return results.length > 0 ? results[0] : null;
  }

  /**
   * Execute query and return first result or null (alias for first)
   */
  async firstOrDefault(): Promise<ResolveFieldRefs<TSelection> | null> {
    return this.first();
  }

  /**
   * Execute query and return first result or throw
   */
  async firstOrThrow(): Promise<ResolveFieldRefs<TSelection>> {
    const result = await this.first();
    if (!result) {
      throw new Error('No results found');
    }
    return result;
  }

  /**
   * Create a future query of this grouped query's rows — the statement and the reads `toList()` would
   * run, fixed now and executed later: by `execute()`, by `FutureQueryRunner.runAsync()`, or as a
   * member of a `QueryBatch` (`batch.addList(grouped, 'id')`), which reads it in the batch's one round
   * trip exactly as `toList()` reads it.
   *
   * @example
   * const perTeam = db.tasks
   *   .select(t => ({ teamId: t.teamId, points: t.points }))
   *   .groupBy(r => ({ teamId: r.teamId }))
   *   .select(g => ({ teamId: g.key.teamId, tasks: g.count(), points: g.sum(r => r.points) }));
   *
   * const batch = new QueryBatch();
   * const perTeamKey = batch.addList(perTeam, 'perTeam');
   * const teamsKey = batch.addCount(perTeam, 'teams');
   * await batch.executeBatch();
   * batch.getList(perTeamKey); // { teamId: number; tasks: number; points: number }[]
   */
  future(): FutureQuery<ResolveFieldRefs<TSelection>> {
    const { sql, params } = this.buildStatement(this.newQueryContext());
    const readers = this.buildFieldReaders();

    const future = new FutureQuery<ResolveFieldRefs<TSelection>>(
      sql,
      params,
      rows => this.transformResults(rows, readers),
      this.client,
      this.executor
    );
    future._batchMeta = this.buildBatchMeta();

    return future;
  }

  /**
   * Create a future query of this grouped query's first row, or null — `firstOrDefault()` fixed now
   * and executed later (`QueryBatch.addFirstOrDefault()`, `FutureQueryRunner.runAsync()`). LIMIT 1 is
   * applied to the future only: the builder keeps its own paging.
   */
  futureFirstOrDefault(): FutureSingleQuery<ResolveFieldRefs<TSelection>> {
    const originalLimit = this.limitValue;
    this.limitValue = 1;

    let built: { sql: string; params: any[] };
    try {
      built = this.buildStatement(this.newQueryContext());
    } finally {
      this.limitValue = originalLimit;
    }

    const readers = this.buildFieldReaders();
    const future = new FutureSingleQuery<ResolveFieldRefs<TSelection>>(
      built.sql,
      built.params,
      rows => this.transformResults(rows, readers),
      this.client,
      this.executor
    );
    future._batchMeta = this.buildBatchMeta();

    return future;
  }

  /**
   * Create a future query of the number of groups this query reads — the groups its HAVING keeps; its
   * ORDER BY, LIMIT and OFFSET aside, as a plain select's `futureCount()` counts its rows past its
   * paging (`QueryBatch.addCount()`, `FutureQueryRunner.runAsync()`).
   */
  futureCount(): FutureCountQuery {
    const { orderByFields, limitValue, offsetValue } = this;
    this.orderByFields = [];
    this.limitValue = undefined;
    this.offsetValue = undefined;

    let built: { sql: string; params: any[] };
    try {
      built = this.buildStatement(this.newQueryContext());
    } finally {
      this.orderByFields = orderByFields;
      this.limitValue = limitValue;
      this.offsetValue = offsetValue;
    }

    const future = new FutureCountQuery(countStatementOf(built.sql), built.params, this.client, this.executor);
    future._batchMeta = { hasNestedPaths: false };

    return future;
  }

  /** How this query's rows travel through a QueryBatch: each field as {@link buildJsonDeliveries} says. */
  private buildBatchMeta(): FutureBatchMeta {
    return flatRowBatchMeta(this.buildJsonDeliveries());
  }

  /**
   * How each field of this grouped projection travels through a QueryBatch json envelope, in
   * projection order — so that the batch hands the reads ({@link buildFieldReaders}) exactly the value the
   * client delivers standalone. A column — a grouping key, a MIN / MAX of one — of a type JSON carries as
   * the drivers deliver it (integer, text, …) travels as it is, one of any other type (an int8, a numeric,
   * a date / timestamp, bytea, …) as its text too, which the client parses; so does an expression — an
   * expression key, an aggregate fragment, an `sql` over aggregates, a MIN / MAX of an expression — whose
   * runtime type needs it. COUNT (an integer), SUM / AVG (double precision) and constants (read back as
   * themselves) travel as they are: `undefined`. Shared with a join of this query, whose rows carry these
   * fields as they are.
   * @internal
   */
  buildJsonDeliveries(): Array<[string, BatchFieldDelivery | undefined]> {
    const mockResult = this.resultSelector(this.createMockGroupedItem()) as object;
    const mockOriginalSelection = this.originalSelection();
    const customOids = this.client.customParsedTypeOids();

    return Object.entries(mockResult).map(([key, value]): [string, BatchFieldDelivery | undefined] => [
      key,
      this.jsonDeliveryOf(value, mockOriginalSelection, customOids),
    ]);
  }

  /** The batch delivery of one projected value — see {@link buildJsonDeliveries}. */
  private jsonDeliveryOf(value: unknown, originalSelection: any, customOids: readonly number[]): BatchFieldDelivery | undefined {
    // A constant reads back as itself, whatever the batch delivers for it
    if (value === null || typeof value !== 'object' || value instanceof Date) {
      return undefined;
    }

    if (isAggregateRef(value)) {
      // COUNT renders as an integer, SUM / AVG as a double precision: JSON carries them as the driver does
      if (value.__aggregateType !== 'MIN' && value.__aggregateType !== 'MAX') {
        return undefined;
      }

      // An extreme is a value of its argument's type — the column's declared one, else the runtime one
      const { sqlType } = this.extremeTypeOf(value, originalSelection);

      return sqlType !== undefined ? declaredDelivery(sqlType, customOids) : RUNTIME_DELIVERY;
    }

    if (isFieldRefValue(value)) {
      const { sqlType } = this.columnTypeOf(value);

      return sqlType !== undefined ? declaredDelivery(sqlType, customOids) : RUNTIME_DELIVERY;
    }

    // An expression: its type is PostgreSQL's to tell
    return RUNTIME_DELIVERY;
  }

  /**
   * Convert to subquery for use in other queries
   */
  asSubquery<TMode extends 'scalar' | 'array' | 'table' = 'table'>(
    mode: TMode = 'table' as TMode
  ): Subquery<TMode extends 'scalar' ? ResolveFieldRefs<TSelection> : TMode extends 'array' ? ResolveFieldRefs<TSelection>[] : ResolveFieldRefs<TSelection>, TMode> {
    const state = new SharedSelection(() => this.evaluate());
    const sqlBuilder = (outerContext: SqlBuildContext & { tableAlias?: string }): string => {
      const context: QueryContext = {
        ctes: new Map(),
        cteCounter: 0,
        useJsonArrayAggregation: outerContext.useJsonArrayAggregation ?? !this.client.supportsBinaryArrayResults(),
        // Set (by Subquery.buildSql) when this subquery IS a projected value the driver reads directly
        jsonArrayProjection: outerContext.jsonArrayProjection === true,
        paramCounter: outerContext.paramCounter,
        allParams: outerContext.params,
        // See SelectQueryBuilder.asSubquery — the statement-level CTE set must
        // survive the subquery boundary or anything nested re-declares it.
        hoistedCteNames: outerContext.hoistedCteNames,
        // The enclosing query reads the subquery's columns: its constants render typed
        typedLiterals: true,
      };

      const { sql } = this.buildQuery(context, state.take());
      outerContext.paramCounter = context.paramCounter;

      return sql;
    };

    // Get selection metadata with mappers for table subqueries
    const selectionMetadata = mode === 'table' ? once(() => this.getSelectionMetadata()) : undefined;
    // A scalar subquery of one key or aggregate reads like it (see scalarSubqueryRead)
    const scalarRead = mode === 'scalar' ? once(() => scalarSubqueryRead(this.getSelectionMetadata())) : undefined;

    const subquery = new Subquery(sqlBuilder, mode, selectionMetadata, undefined, scalarRead) as any;
    subquery._shapeWriter = (shape: StatementShape): void => {
      const typedConstants = shape.typedConstants;
      shape.typedConstants = true;
      shape.atom(this.client.supportsBinaryArrayResults());
      this._writeShape(shape, state.read());
      shape.typedConstants = typedConstants;
    };

    return subquery;
  }

  /**
   * Build SQL for use in CTEs - public interface for CTE builder
   * @internal
   */
  buildCteQuery(queryContext: QueryContext): { sql: string; params: any[] } {
    return this.buildQuery(queryContext);
  }

  /** {@link buildCteQuery} through `bodySql`, which keeps it (see DbCteBuilder.with). @internal */
  _buildCteBodySql(
    queryContext: QueryContext,
    bodySql: (table: object, writeQuery: (shape: StatementShape) => void, build: () => { sql: string }) => string
  ): string {
    const state = this.evaluate();

    return bodySql(this.schema, shape => this._writeShape(shape, state), () => this.buildQuery(queryContext, state));
  }

  /**
   * Add a LEFT JOIN to the grouped query result
   * This wraps the grouped query as a subquery and joins to it
   *
   * @example
   * const result = await db.orders
   *   .select(o => ({ customerId: o.customerId, total: o.total }))
   *   .groupBy(o => ({ customerId: o.customerId }))
   *   .select(g => ({ customerId: g.key.customerId, totalSum: g.sum(o => o.total) }))
   *   .leftJoin(
   *     customerDetailsCte,
   *     (grouped, details) => eq(grouped.customerId, details.customerId),
   *     (grouped, details) => ({ ...grouped, details: details.items })
   *   )
   *   .toList();
   */
  leftJoin<TRight extends Record<string, any>, TNewSelection>(
    rightSource: Subquery<TRight, 'table'> | DbCte<TRight>,
    condition: (left: ToFieldRefs<TSelection>, right: ToFieldRefs<TRight>) => Condition,
    selector: (left: ToFieldRefs<TSelection>, right: ToFieldRefs<TRight>) => TNewSelection,
    alias?: string
  ): GroupedJoinedQueryBuilder<TNewSelection, ToFieldRefs<TSelection>, ToFieldRefs<TRight>> {
    return this.joinInternal('LEFT', rightSource, condition, selector, alias);
  }

  /**
   * Add an INNER JOIN to the grouped query result
   * This wraps the grouped query as a subquery and joins to it
   */
  innerJoin<TRight extends Record<string, any>, TNewSelection>(
    rightSource: Subquery<TRight, 'table'> | DbCte<TRight>,
    condition: (left: ToFieldRefs<TSelection>, right: ToFieldRefs<TRight>) => Condition,
    selector: (left: ToFieldRefs<TSelection>, right: ToFieldRefs<TRight>) => TNewSelection,
    alias?: string
  ): GroupedJoinedQueryBuilder<TNewSelection, ToFieldRefs<TSelection>, ToFieldRefs<TRight>> {
    return this.joinInternal('INNER', rightSource, condition, selector, alias);
  }

  /**
   * Internal join implementation
   */
  private joinInternal<TRight extends Record<string, any>, TNewSelection>(
    joinType: JoinType,
    rightSource: Subquery<TRight, 'table'> | DbCte<TRight>,
    condition: (left: ToFieldRefs<TSelection>, right: ToFieldRefs<TRight>) => Condition,
    selector: (left: ToFieldRefs<TSelection>, right: ToFieldRefs<TRight>) => TNewSelection,
    alias?: string
  ): GroupedJoinedQueryBuilder<TNewSelection, ToFieldRefs<TSelection>, ToFieldRefs<TRight>> {
    // Wrap this grouped query as a subquery
    const leftSubquery = this.asSubquery('table');
    const leftAlias = 'grouped_0';

    // Determine the right alias and source info
    let rightAlias: string;
    let isCteJoin = false;
    let cte: DbCte<TRight> | undefined;

    if (isCte(rightSource)) {
      rightAlias = rightSource.name;
      isCteJoin = true;
      cte = rightSource;
    } else {
      if (!alias) {
        throw new Error('Alias is required when joining a subquery');
      }
      rightAlias = alias;
    }

    // Create mock for left (the grouped query result)
    const mockLeft = this.createMockForSelection(leftAlias) as unknown as ToFieldRefs<TSelection>;

    // Create mock for right - at runtime these are already FieldRef-like objects
    const mockRight = (isCteJoin
      ? this.createMockForCte(cte!)
      : this.createMockForSubquery<TRight>(rightAlias, rightSource as Subquery<TRight, 'table'>)) as unknown as ToFieldRefs<TRight>;

    // Evaluate the join condition
    const joinCondition = condition(mockLeft, mockRight);

    // Create the result selector
    const createLeftMock = () => this.createMockForSelection(leftAlias) as unknown as ToFieldRefs<TSelection>;
    const createRightMock = () => (isCteJoin
      ? this.createMockForCte(cte!)
      : this.createMockForSubquery<TRight>(rightAlias, rightSource as Subquery<TRight, 'table'>)) as unknown as ToFieldRefs<TRight>;

    return new GroupedJoinedQueryBuilder<TNewSelection, ToFieldRefs<TSelection>, ToFieldRefs<TRight>>(
      this.schema,
      this.client,
      leftSubquery,
      leftAlias,
      rightSource as any,
      rightAlias,
      joinType,
      joinCondition,
      selector,
      createLeftMock,
      createRightMock,
      this.executor,
      isCteJoin ? cte as any : undefined,
      // The grouped fields read back as this grouped query reads them
      this.buildFieldReaders(),
      // ... and travel through a QueryBatch as they do in it (worked out only when a future asks)
      () => new Map(this.buildJsonDeliveries())
    );
  }

  /**
   * Create a mock object for the current selection (for join conditions)
   * The key is the alias used in the SELECT clause, so we use it as __dbColumnName
   */
  private createMockForSelection(alias: string): TSelection {
    const mockGroup = this.createMockGroupedItem();
    const mockResult = this.resultSelector(mockGroup);

    // Wrap with alias - always use the key as the column name since
    // that's what the subquery SELECT clause uses as the alias
    const wrapped: any = {};
    for (const [key, value] of Object.entries(mockResult as object)) {
      // Preserve mapper if present: an expression's, or a column's own (a value compared with the
      // column in the join condition binds through its toDriver)
      const mapper = (typeof value === 'object' && value !== null && typeof (value as any).getMapper === 'function')
        ? { getMapper: () => (value as any).getMapper() }
        : isFieldRefValue(value) && (value as any).__mapper ? { __mapper: (value as any).__mapper } : {};

      wrapped[key] = {
        __fieldName: key,
        __dbColumnName: key,  // Use key as column name (the subquery alias)
        __tableAlias: alias,
        ...mapper,
      };
    }
    return wrapped as TSelection;
  }

  /**
   * Create a mock for a subquery result
   */
  private createMockForSubquery<T>(alias: string, subquery: Subquery<T, 'table'>): T {
    const selectionMetadata = subquery.getSelectionMetadata();

    // Each column's ref carries how it reads — its own mapper, a literal's type, a json_agg
    // column's items (see projectedColumnRef); they used to carry a `mapWith` mapper only
    return new Proxy({} as any, {
      get(_target, prop: string | symbol) {
        if (typeof prop === 'symbol') return undefined;

        return projectedValueRef(prop, alias, selectionMetadata ? selectionMetadata[prop] : undefined);
      },
      has() { return true; },
      ownKeys() { return []; },
      getOwnPropertyDescriptor() {
        return { enumerable: true, configurable: true };
      }
    }) as T;
  }

  /**
   * Create a mock for a CTE
   */
  private createMockForCte<T>(cte: DbCte<T>): T {
    // The refs every CTE mock row mints (see DbCte.columnRef)
    return new Proxy({} as any, {
      get(_target, prop: string | symbol) {
        if (typeof prop === 'symbol') return undefined;

        return cte.columnRef(prop);
      },
      has() { return true; },
      ownKeys() { return []; },
      getOwnPropertyDescriptor() {
        return { enumerable: true, configurable: true };
      }
    }) as T;
  }

  /**
   * Build the SQL query for grouped results
   *
   * Optimization: When grouping by SqlFragment expressions, we wrap the base query
   * in a subquery to avoid repeating complex expressions in both SELECT and GROUP BY.
   * This improves query performance by computing expressions only once.
   *
   * Without optimization:
   *   SELECT complex_expr as "alias" FROM table GROUP BY complex_expr
   *
   * With optimization:
   *   SELECT "alias" FROM (SELECT complex_expr as "alias" FROM table) q1 GROUP BY "alias"
   */
  private buildQuery(context: QueryContext, state: GroupedBuildState = this.evaluate()): { sql: string; params: any[] } {
    const { mockOriginalSelection, mockGroupingKey, havingCond, aggregateArguments, rowOperands } = state;

    // Check if we have SqlFragment expressions in the grouping key
    // If so, we'll use the subquery wrapping optimization
    const hasSqlFragmentInGroupBy = Object.values(mockGroupingKey as object).some(
      value => value instanceof WhereConditionBase
    );

    return this.withNavigationPlan(
      [mockOriginalSelection, mockGroupingKey, ...aggregateArguments.values(), ...rowOperands, ...lateralSetRefs(this.lateralSets)],
      havingCond,
      () => this.buildQueryBody(context, state, hasSqlFragmentInGroupBy)
    );
  }

  /** The statement this query runs, from the kept SQL when a query of the same shape was built before (see StatementCache). */
  private buildStatement(context: QueryContext): { sql: string; params: any[] } {
    if (!StatementCache.isEnabled()) {
      return this.buildQuery(context);
    }

    const state = this.evaluate();

    return StatementCache.statement(this.schema, shape => {
      shape.atom(context.useJsonArrayAggregation);
      shape.atom(context.jsonArrayProjection);
      this._writeShape(shape, state);
    }, () => ({ ...this.buildQuery(context, state), nestedPaths: NO_NESTED_PATHS }));
  }

  /** Writes down what this query renders, see StatementShape. @internal */
  _writeShape(shape: StatementShape, state: GroupedBuildState): void {
    shape.atom(GroupedSelectQueryBuilder);
    shape.atom(this.schema);
    shape.atom(this.schemaRegistry);
    shape.chain(this.chainId);
    shape.atom(this.limitValue);
    shape.atom(this.offsetValue);
    writeManualJoinsShape(shape, this.manualJoins);
    writeLateralSetsShape(shape, this.lateralSets);

    if (this.whereCond) {
      shape.node(this.whereCond);
    } else {
      shape.atom('§all');
    }

    shape.atom(this.orderByFields.length);

    for (const { field, direction, aliased } of this.orderByFields) {
      shape.atom(field);
      shape.atom(direction);
      shape.atom(aliased);
    }

    // The row the groups are made of decides joins only
    if ((this.originalSelector as any)[ROW_ON_DEMAND] !== undefined) {
      shape.atom('§whole row');
    } else {
      shape.unbound(() => writeValueShape(shape, state.mockOriginalSelection));
    }

    const evaluated = new Map<unknown, unknown>();
    const argumentOf = (aggregate: AggregateFieldRef): unknown => {
      if (state.aggregateArguments.has(aggregate)) {
        return state.aggregateArguments.get(aggregate);
      }

      if (!evaluated.has(aggregate)) {
        evaluated.set(aggregate, aggregate.__aggregateSelector?.(state.mockOriginalSelection));
      }

      return evaluated.get(aggregate);
    };

    shape.grouped(argumentOf, () => {
      for (const [key, value] of Object.entries(state.mockGroupingKey as object)) {
        shape.atom(key);
        shape.key(value);
      }

      shape.atom(state.rowOperands.size);

      for (const operand of state.rowOperands) {
        shape.first(operand as object);
      }

      for (const [alias, value] of Object.entries(state.mockResult as object)) {
        shape.atom(alias);
        writeValueShape(shape, value);
      }

      if (state.havingCond) {
        shape.node(state.havingCond);
      } else {
        shape.atom('§all');
      }
    });
  }

  /** The selectors of the query, evaluated for one build. */
  private evaluate(): GroupedBuildState {
    // Create mocks for evaluation
    const mockOriginalSelection = this.originalSelection();
    const mockGroupingKey = this.groupingKeySelector(mockOriginalSelection as TOriginalRow);

    // Create mock grouped item using the SAME grouping key (not a fresh one)
    // This ensures SqlFragment instances are shared between GROUP BY and SELECT
    const rowOperands = new Set<unknown>();
    const mockGroup: GroupedItem<TGroupingKey, TOriginalRow> = {
      key: mockGroupingKey as any,
      count: () => createAggregateFieldRef<number>('COUNT') as any,
      sum: (selector: any) => createAggregateFieldRef<number>('SUM', selector) as any,
      min: (selector: any) => createAggregateFieldRef('MIN', selector) as any,
      max: (selector: any) => createAggregateFieldRef('MAX', selector) as any,
      avg: (selector: any) => createAggregateFieldRef<number>('AVG', selector) as any,
      ...this.listAggregatesOver(mockOriginalSelection, rowOperands),
    };
    const mockResult = this.resultSelector(mockGroup);

    // HAVING over the SAME group: its key and aggregates are the objects the projection reads
    // (at runtime the group's keys and aggregates ARE the column refs the HAVING group types them as)
    const havingCond = this.buildHavingConditionOf(mockGroup as unknown as HavingGroupedItem<TGroupingKey, TOriginalRow>);

    // Every aggregate's argument, evaluated once over the grouped row: the navigation plan, the
    // joins and the rendering all see the same refs
    const aggregateArguments = new Map<AggregateFieldRef, unknown>();
    const collectAggregate = (value: unknown): void => {
      if (isAggregateRef(value) && value.__aggregateSelector && !aggregateArguments.has(value)) {
        aggregateArguments.set(value, value.__aggregateSelector(mockOriginalSelection));
      }
    };
    for (const value of Object.values(mockResult as object)) {
      collectAggregate(value);
    }
    for (const ref of havingCond?.getFieldRefs() ?? []) {
      collectAggregate(ref);
    }

    return { mockOriginalSelection, mockGroupingKey, mockResult, havingCond, aggregateArguments, rowOperands };
  }

  /**
   * The list / distinct aggregates of a group over the grouped row `row` — `g.arrayAgg()`, `g.countDistinct()`:
   * the aggregates of {@link agg} over what the selectors select of the row. A column reads as its SOURCE
   * column declares (see {@link columnTypeOf}): the list's elements go through its mapper. `operands`
   * collects what they aggregate and order by, for the build that renders them (see
   * GroupedBuildState.rowOperands); a read of the projection's shape passes none.
   */
  private listAggregatesOver(row: any, operands?: Set<unknown>): Pick<GroupedItem<TGroupingKey, TOriginalRow>, 'arrayAgg' | 'countDistinct'> {
    // ONE operand object per column and per expression of the row, whichever selector selected it: an
    // argument and its ORDER BY key are then the same expression to the build — one `__arg<n>` column of the
    // subquery that computes expression keys. Two selectors returning `sql\`${r.views} + 1\`` each used to be
    // two operands, `"q1"."__arg0"` and `"q1"."__arg1"`: with DISTINCT, PostgreSQL refused the ORDER BY key as
    // one that is not in the argument list (42P10).
    const typedRefs = new Map<object, object>();
    const expressions = new Map<string, unknown>();
    const expressionOf = (operand: WhereConditionBase): unknown => {
      let key: string;

      try {
        // As it renders on its own: its SQL and what it binds (a fragment over the row's columns needs no
        // more than that; one that cannot render alone stays an operand of its own)
        const probe: SqlBuildContext = { paramCounter: 1, params: [] };

        key = `${operand.buildSql(probe)}\u0000${JSON.stringify(probe.params)}`;
      } catch {
        return operand;
      }

      const known = expressions.get(key);

      if (known !== undefined) {
        return known;
      }

      expressions.set(key, operand);

      return operand;
    };
    const operandOf = (name: string, selector: unknown): unknown => {
      if (typeof selector !== 'function') {
        throw new TypeError(`${name}: expected a selector of the grouped row (r => r.column), got ${describeGroupedValue(selector)}`);
      }

      let operand: unknown = selector(row);

      if (isAggregateRef(operand) || operand instanceof AggregateFragment) {
        throw new Error(`${name}: the selector returned an aggregate — aggregate function calls cannot be nested.`);
      }

      if (isFieldRefValue(operand)) {
        // The column as its table declares it: its mapper reads the elements, its type their transport
        const { mapper, sqlType } = this.columnTypeOf(operand);
        const ref = operand as any;

        if ((mapper != null && ref.__mapper == null) || (sqlType !== undefined && ref.__sqlType === undefined)) {
          const typed: object = typedRefs.get(ref) ?? { ...ref, __mapper: ref.__mapper ?? mapper, __sqlType: ref.__sqlType ?? sqlType };

          typedRefs.set(ref, typed);
          operand = typed;
        }
      } else if (operand instanceof WhereConditionBase) {
        operand = expressionOf(operand);
      } else {
        throw new Error(`${name}: the selector returned ${describeGroupedValue(operand)} — it must return a column or an sql expression of the grouped row.`);
      }

      operands?.add(operand);

      return operand;
    };

    return {
      arrayAgg: (selector: any, options?: GroupedListAggregateOptions<any>) => {
        const orderBy = (options?.orderBy ?? []).map((entry): readonly [any, 'ASC' | 'DESC'] => {
          const [keySelector, direction] = Array.isArray(entry) ? entry : [entry, 'ASC'];

          if (direction !== 'ASC' && direction !== 'DESC') {
            throw new TypeError(`g.arrayAgg(): an ORDER BY direction is 'ASC' or 'DESC', got ${JSON.stringify(direction)}`);
          }

          return [operandOf('g.arrayAgg(): an ORDER BY key', keySelector), direction];
        });

        const argument = operandOf('g.arrayAgg()', selector);
        const distinct = options?.distinct === true;

        // PostgreSQL orders a DISTINCT aggregate by its argument only (42P10 "in an aggregate with DISTINCT,
        // ORDER BY expressions must appear in argument list"): said here, where the call is written
        if (distinct && orderBy.some(([key]) => !sameOperand(key, argument))) {
          throw new Error(
            'g.arrayAgg(): with distinct, the list can be ordered by the aggregated value only — PostgreSQL refuses any other '
            + 'ORDER BY key in a DISTINCT aggregate. Order by the selector that selects the value, or drop distinct.'
          );
        }

        return agg.arrayAgg(argument as any, { distinct, orderBy }) as any;
      },
      countDistinct: (selector: any) => agg.countDistinct(operandOf('g.countDistinct()', selector) as any) as any,
    };
  }

  /** The HAVING condition of `group`: every having() callback's, combined with AND. */
  private buildHavingConditionOf(group: HavingGroupedItem<TGroupingKey, TOriginalRow>): Condition | undefined {
    const conditions = this.havingSelectors.map(selector => selector(group));

    return conditions.length === 0 ? undefined : conditions.length === 1 ? conditions[0] : and(...conditions);
  }

  /**
   * Runs one build under the navigation plan of the grouped selection, its grouping key, its WHERE
   * and its HAVING: every reference-navigation path they traverse is joined on its own parent, and the
   * refs of a path that lost its plain alias to another path ending in the same relation name render
   * under a path alias until `build` returns. See NavigationAliasPlan.
   */
  private withNavigationPlan<T>(values: readonly unknown[], havingCond: Condition | undefined, build: () => T): T {
    const plan = new NavigationAliasPlan(this.schema, this.schema.name, this.schemaRegistry, this.chainId);

    for (const value of values) {
      this.addSelectionToNavigationPlan(value, plan);
    }

    for (const condition of [this.whereCond, havingCond]) {
      if (condition) {
        for (const ref of condition.getFieldRefs()) {
          // An aggregate ref is no column: its argument was added with the values
          if (!isAggregateRef(ref)) {
            plan.addRef(ref);
          }
        }
      }
    }

    const sealed = plan.seal();
    const previous = this.navigationPlan;
    this.navigationPlan = sealed;
    const restore = sealed?.apply();

    try {
      return build();
    } finally {
      restore?.();
      this.navigationPlan = previous;
    }
  }

  /** Records the navigation paths a selection traverses: its field refs and those inside `sql` fragments and nested objects. */
  private addSelectionToNavigationPlan(value: unknown, plan: NavigationAliasPlan): void {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || value instanceof CollectionQueryBuilder) {
      return;
    }

    if ('__dbColumnName' in value) {
      plan.addRef(value);
      return;
    }

    if (value instanceof SqlFragment) {
      for (const ref of value.getFieldRefs()) {
        plan.addRef(ref);
      }
      return;
    }

    for (const key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        this.addSelectionToNavigationPlan((value as any)[key], plan);
      }
    }
  }

  /** The body of {@link buildQuery}, run under its navigation plan. */
  private buildQueryBody(
    context: QueryContext,
    state: GroupedBuildState,
    hasSqlFragmentInGroupBy: boolean
  ): { sql: string; params: any[] } {
    // Detect navigation property references in WHERE and add JOINs
    const navigationJoins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }> = [];

    // Detect joins from the original selection (navigation properties used in select)
    this.detectAndAddJoinsFromSelection(state.mockOriginalSelection, navigationJoins);

    // ... and from the aggregates' arguments, which can reach a navigation the grouped row does not
    // project (an expression written inside g.sum(...), a column of an entity row)
    this.detectAndAddJoinsFromSelection([...state.aggregateArguments.values(), ...state.rowOperands], navigationJoins);

    // ... and from the lateral sets' function arguments (crossJoinLateral before groupBy)
    this.detectAndAddJoinsFromSelection(lateralSetRefs(this.lateralSets), navigationJoins);

    // Detect joins from WHERE condition
    this.detectAndAddJoinsFromCondition(this.whereCond, navigationJoins);

    // Build base FROM clause with JOINs. The root table is named WITH its schema, like every other
    // root read: a bare name resolves through the search_path — `relation … does not exist` for a table
    // outside it, or silently another schema's table of the same name. Columns still reference it by
    // its bare name, which PostgreSQL accepts as the qualified table's implicit alias.
    let baseFromClause = getQualifiedTableName(this.schema);

    // Add navigation property JOINs first
    for (const navJoin of navigationJoins) {
      const joinType = navJoin.isMandatory ? 'INNER JOIN' : 'LEFT JOIN';
      const targetTableName = navJoin.targetSchema
        ? `"${navJoin.targetSchema}"."${navJoin.targetTable}"`
        : `"${navJoin.targetTable}"`;

      // Build join condition: source.foreignKey = target.match
      const sourceAlias = navJoin.sourceAlias || this.schema.name;
      const joinConditions = navJoin.foreignKeys.map((fk, i) => {
        const targetCol = navJoin.matches[i] || 'id';
        return `${formatJoinValue(sourceAlias, fk)} = ${formatJoinValue(navJoin.alias, targetCol)}`;
      });

      baseFromClause += `\n${joinType} ${targetTableName} AS "${navJoin.alias}" ON ${joinConditions.join(' AND ')}`;
    }

    // Add manual JOINs
    for (const manualJoin of this.manualJoins) {
      const joinTypeStr = manualJoin.type === 'INNER' ? 'INNER JOIN' : 'LEFT JOIN';
      const condBuilder = new ConditionBuilder();
      const { sql: condSql, params: condParams } = condBuilder.build(manualJoin.condition, context.paramCounter, undefined, context.hoistedCteNames);
      context.paramCounter += condParams.length;
      context.allParams.push(...condParams);

      // Check if this is a subquery join
      if ((manualJoin as any).isSubquery && (manualJoin as any).subquery) {
        const subqueryBuildContext = {
          paramCounter: context.paramCounter,
          params: context.allParams,
          hoistedCteNames: context.hoistedCteNames,
        };
        const subquerySql = (manualJoin as any).subquery.buildSql(subqueryBuildContext);
        context.paramCounter = subqueryBuildContext.paramCounter;
        baseFromClause += `\n${joinTypeStr} (${subquerySql}) AS "${manualJoin.alias}" ON ${condSql}`;
      } else {
        const joinTableName = manualJoin.schema?.schema
          ? `"${manualJoin.schema.schema}"."${manualJoin.table}"`
          : `"${manualJoin.table}"`;
        baseFromClause += `\n${joinTypeStr} ${joinTableName} AS "${manualJoin.alias}" ON ${condSql}`;
      }
    }

    // Set-returning functions joined to every row before grouping (crossJoinLateral)
    if (this.lateralSets.length > 0) {
      const lateralContext: SqlBuildContext = {
        paramCounter: context.paramCounter,
        params: context.allParams,
        hoistedCteNames: context.hoistedCteNames,
      };
      baseFromClause += lateralSetJoinsSql(this.lateralSets, lateralContext, this.manualJoins);
      context.paramCounter = lateralContext.paramCounter;
    }

    // Build WHERE clause
    let whereClause = '';
    if (this.whereCond) {
      const condBuilder = new ConditionBuilder();
      const { sql, params } = condBuilder.build(
        this.whereCond,
        context.paramCounter,
        undefined,
        context.hoistedCteNames
      );
      whereClause = `WHERE ${sql}`;
      context.paramCounter += params.length;
      context.allParams.push(...params);
    }

    // One build context for the rest of the statement: every part shares its parameter counter
    const buildContext: SqlBuildContext = {
      paramCounter: context.paramCounter,
      params: context.allParams,
      hoistedCteNames: context.hoistedCteNames,
      typedLiterals: context.typedLiterals,
      // Read by the SELECT list only (buildSelectParts): a HAVING never renders a list as JSON
      jsonArrayProjection: context.jsonArrayProjection,
    };

    try {
      return hasSqlFragmentInGroupBy
        // Grouping by an expression: group the rows of a subquery that computes it once
        ? this.buildQueryWithSubqueryWrapping(buildContext, state, baseFromClause, whereClause)
        // Grouping by columns only
        : this.buildSimpleGroupedQuery(buildContext, state, baseFromClause, whereClause);
    } finally {
      context.paramCounter = buildContext.paramCounter;
    }
  }

  /**
   * Build a simple grouped query when GROUP BY only contains column references
   */
  private buildSimpleGroupedQuery(
    buildContext: SqlBuildContext,
    state: GroupedBuildState,
    baseFromClause: string,
    whereClause: string
  ): { sql: string; params: any[] } {
    // Extract GROUP BY fields from the grouping key
    const groupByFields: string[] = [];
    for (const [key, value] of Object.entries(state.mockGroupingKey as object)) {
      groupByFields.push(this.directColumnSql(value, () => `groupBy(): the grouping key "${key}"`));
    }

    // Columns and expressions read straight off the joined rows
    const renderer: GroupedRenderer = {
      argument: (argument, aggregate) => this.directArgumentSql(argument, aggregate, buildContext),
      key: () => undefined,
    };

    // Build SELECT clause from result selector
    const selectParts = this.buildSelectParts(state, renderer, buildContext);

    // Build GROUP BY clause
    const groupByClause = groupByFields.length > 0 ? `GROUP BY ${groupByFields.join(', ')}` : '';

    // Build HAVING clause
    const havingClause = this.buildHavingClause(state, renderer, buildContext);

    // Build ORDER BY clause
    const orderByClause = this.buildGroupedOrderByClause();

    // Build LIMIT/OFFSET
    const limitClause = this.buildLimitClause();

    const finalQuery = `SELECT ${selectParts.join(', ')}\nFROM ${baseFromClause}\n${whereClause}\n${groupByClause}\n${havingClause}\n${orderByClause}\n${limitClause}`.trim();

    return {
      sql: finalQuery,
      params: buildContext.params,
    };
  }

  /**
   * Build a grouped query with subquery wrapping for complex GROUP BY expressions
   * This avoids repeating SqlFragment expressions in both SELECT and GROUP BY
   *
   * The subquery projects each grouping key under its own name and each aggregate's argument under
   * a column of its own (`__arg<n>`); the outer query reads nothing else. Its HAVING and ORDER BY
   * read the same columns: a key by its name, an aggregate over its argument's column.
   */
  private buildQueryWithSubqueryWrapping(
    buildContext: SqlBuildContext,
    state: GroupedBuildState,
    baseFromClause: string,
    whereClause: string
  ): { sql: string; params: any[] } {
    // Step 1: the subquery's columns — grouping keys, then (as the outer query asks for them) the
    // aggregates' arguments
    const innerSelectParts: string[] = [];
    const groupByAliases: string[] = [];
    const keyAliases = new Map<object, string>();
    // Each key as the subquery's column, for the subqueries of the SELECT / HAVING that build in a context of
    // their own (see GroupedKeyColumns)
    const keyColumns = new Map<object, string>();
    const argumentAliases = new Map<unknown, string>();
    // "q1", or past the grouped subqueries of the queries this one is nested in: theirs stay in scope in it
    const subquery = GroupedKeyColumns.subqueryAlias();

    // Renders an expression of the joined rows, never through the outer query's substitutions
    const renderInner = (expression: WhereConditionBase): string => {
      const substitute = buildContext.substitute;
      buildContext.substitute = undefined;

      try {
        return GroupedKeyColumns.renderInsideSubquery(keyColumns, () => expression.buildSql(buildContext));
      } finally {
        buildContext.substitute = substitute;
      }
    };

    for (const [key, value] of Object.entries(state.mockGroupingKey as object)) {
      if (value instanceof WhereConditionBase && !isFieldRefValue(value)) {
        innerSelectParts.push(`${renderInner(value)} as "${key}"`);
      } else {
        innerSelectParts.push(`${this.directColumnSql(value, () => `groupBy(): the grouping key "${key}"`)} as "${key}"`);
      }
      groupByAliases.push(`"${key}"`);
      keyAliases.set(value, key);
      keyColumns.set(value, `"${subquery}"."${key}"`);
    }

    // A grouping key, also when the condition reads it through another ref to the same column of this query's
    // row. Not a column of another query that names the same one: a key of an enclosing grouped query (it is
    // that query's key, see GroupedKeyColumns) or a column of an enclosing query's row (a correlation) — read
    // as this query's key, the condition compared the key with itself and held for every group.
    const keyAliasOf = (value: object): string | undefined => {
      const alias = keyAliases.get(value);

      if (alias !== undefined || !isFieldRefValue(value) || isForeignChainRef(value, this.chainId) || GroupedKeyColumns.isKey(value)) {
        return alias;
      }

      for (const [key, alias] of keyAliases) {
        if (isFieldRefValue(key)
          && key.__dbColumnName === value.__dbColumnName
          && ((key as any).__tableAlias || this.schema.name) === ((value as any).__tableAlias || this.schema.name)) {
          return alias;
        }
      }

      return undefined;
    };

    // A key or an argument renders qualified by the subquery ("q1"."id"): a subquery nested in the
    // SELECT or the HAVING (an aliased scope, a set or CTE-rooted subquery) renders it in its OWN
    // scope, where a bare "id" is its own table's column — the correlation compared a row with itself.
    // A subquery that builds in a context of its own (asSubquery()) reads the keys through keyColumns.
    const renderer: GroupedRenderer = {
      argument: (argument, aggregate) => {
        const keyAlias = typeof argument === 'object' && argument !== null ? keyAliasOf(argument) : undefined;
        if (keyAlias !== undefined) {
          return `"${subquery}"."${keyAlias}"`;
        }

        // The same column or expression is projected once
        const identity = isFieldRefValue(argument)
          ? `${(argument as any).__tableAlias || this.schema.name}.${argument.__dbColumnName}`
          : argument;
        let alias = argumentAliases.get(identity);

        if (alias === undefined) {
          // `__arg<n>`, past a grouping key the caller named like one (the subquery's column list would hold
          // the name twice: 42702 "column reference is ambiguous")
          let index = argumentAliases.size;

          do {
            alias = `__arg${index++}`;
          } while (groupByAliases.includes(`"${alias}"`) || [...argumentAliases.values()].includes(alias));

          const argumentSql = argument instanceof WhereConditionBase && !isFieldRefValue(argument)
            ? renderInner(argument)
            : this.directArgumentSql(argument, aggregate, buildContext);
          innerSelectParts.push(`${argumentSql} as "${alias}"`);
          argumentAliases.set(identity, alias);
        }

        return `"${subquery}"."${alias}"`;
      },
      key: value => {
        const alias = keyAliasOf(value);
        return alias === undefined ? undefined : `"${subquery}"."${alias}"`;
      },
    };

    // Step 2: the outer query over the subquery's columns (its SELECT and HAVING add the aggregate
    // arguments to the subquery as they go, so the subquery is assembled last)
    const outerSelectParts = GroupedKeyColumns.render(keyColumns, () => this.buildSelectParts(state, renderer, buildContext));
    const havingClause = GroupedKeyColumns.render(keyColumns, () => this.buildHavingClause(state, renderer, buildContext));
    const orderByClause = this.buildGroupedOrderByClause();
    const limitClause = this.buildLimitClause();

    const innerQuery = `SELECT ${innerSelectParts.join(', ')}\nFROM ${baseFromClause}\n${whereClause}`.trim();
    const groupByClause = `GROUP BY ${groupByAliases.join(', ')}`;

    const finalQuery = `SELECT ${outerSelectParts.join(', ')}\nFROM (${innerQuery}) "${subquery}"\n${groupByClause}\n${havingClause}\n${orderByClause}\n${limitClause}`.trim();

    return {
      sql: finalQuery,
      params: buildContext.params,
    };
  }

  /**
   * The SELECT list of a grouped query: each field of the projection under its name. An aggregate
   * renders as the aggregate over its argument, a grouping key as the key, an `sql` expression with
   * its aggregates and keys rendered the same way (`sql\`${g.sum(r => r.x)} / ${g.count()}\``), a
   * constant as a parameter. A field that is none of these — a nested object, a collection — is
   * refused; it used to be left out of the SELECT (and the result) without a word.
   */
  private buildSelectParts(state: GroupedBuildState, renderer: GroupedRenderer, buildContext: SqlBuildContext): string[] {
    const selectParts: string[] = [];

    this.withSubstitutions(state, renderer, buildContext, () => {
      for (const [alias, value] of Object.entries(state.mockResult as object)) {
        // The driver reads each field directly: an arrayAgg a field IS renders as JSON where it must
        buildContext.jsonArrayRoot = buildContext.jsonArrayProjection ? projectedValueRoot(value) : undefined;

        try {
          selectParts.push(`${this.projectionSql(alias, value, state, renderer, buildContext)} as "${alias}"`);
        } finally {
          buildContext.jsonArrayRoot = undefined;
        }
      }
    });

    return selectParts;
  }

  /** The SQL of one field of a grouped projection (see {@link buildSelectParts}). */
  private projectionSql(
    alias: string,
    value: unknown,
    state: GroupedBuildState,
    renderer: GroupedRenderer,
    buildContext: SqlBuildContext
  ): string {
    if (isAggregateRef(value)) {
      return this.aggregateSql(value, state, renderer, true);
    }

    if (value === null || value === undefined) {
      return 'NULL';
    }

    if (typeof value === 'object' && (isFieldRefValue(value) || value instanceof WhereConditionBase)) {
      const keySql = renderer.key(value);
      if (keySql !== undefined) {
        return keySql;
      }

      if (isFieldRefValue(value)) {
        return renderer.argument(value, undefined);
      }

      // An expression of keys and aggregates (rendered through the substitutions)
      return (value as WhereConditionBase).buildSql(buildContext);
    }

    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || value instanceof Date) {
      // Typed from its JS type when another query reads the columns (a CTE body, a subquery)
      const literalContext = { paramCounter: buildContext.paramCounter, allParams: buildContext.params, typedLiterals: buildContext.typedLiterals };
      const literalSql = projectionLiteralSql(value, literalContext);
      buildContext.paramCounter = literalContext.paramCounter;

      return literalSql;
    }

    throw new Error(
      `Grouped select(): "${alias}" is ${describeGroupedValue(value)} — a grouped query projects its keys, `
      + 'aggregates (g.count(), g.sum(...), …), sql expressions over them and constants, each as a top-level field.'
    );
  }

  /**
   * The SQL of an aggregate: `COUNT(*)`, or the function over its argument as `renderer` reads it.
   * In the SELECT list, COUNT is an integer and SUM / AVG a double precision, as the result reads them.
   */
  private aggregateSql(aggregate: AggregateFieldRef, state: GroupedBuildState, renderer: GroupedRenderer, inSelectList: boolean): string {
    const type = aggregate.__aggregateType;

    if (type === 'COUNT') {
      return inSelectList ? 'CAST(COUNT(*) AS INTEGER)' : 'COUNT(*)';
    }

    const call = `${type}(${renderer.argument(this.aggregateArgumentOf(aggregate, state), aggregate)})`;

    return inSelectList && (type === 'SUM' || type === 'AVG') ? `CAST(${call} AS DOUBLE PRECISION)` : call;
  }

  /** The argument `aggregate`'s selector returns over the grouped row, evaluated once per build. */
  private aggregateArgumentOf(aggregate: AggregateFieldRef, state: GroupedBuildState): unknown {
    if (!state.aggregateArguments.has(aggregate)) {
      state.aggregateArguments.set(aggregate, aggregate.__aggregateSelector?.(state.mockOriginalSelection));
    }

    return state.aggregateArguments.get(aggregate);
  }

  /**
   * An aggregate's argument read straight off the joined rows: a column (under its navigation's
   * planned alias), or an `sql` expression / condition over the row. Anything else is refused —
   * it used to leave the aggregate out of the SELECT, or render `SUM(*)`.
   */
  private directArgumentSql(argument: unknown, aggregate: AggregateFieldRef | undefined, buildContext: SqlBuildContext): string {
    if (isFieldRefValue(argument)) {
      const tableAlias = this.navigationPlan?.nodeOf(argument)?.alias || (argument as any).__tableAlias || this.schema.name;
      return `"${tableAlias}"."${argument.__dbColumnName}"`;
    }

    if (argument instanceof WhereConditionBase) {
      return argument.buildSql(buildContext);
    }

    const name = aggregate ? `g.${aggregate.__aggregateType.toLowerCase()}()` : 'Grouped select()';
    throw new Error(
      `${name}: the selector returned ${describeGroupedValue(argument)} — it must return a column or an sql expression of the grouped row.`
    );
  }

  /** A grouping key that is a column: `"<alias>"."<column>"`. */
  private directColumnSql(value: unknown, subject: () => string): string {
    if (isFieldRefValue(value)) {
      const tableAlias = (value as any).__tableAlias || this.schema.name;
      return `"${tableAlias}"."${value.__dbColumnName}"`;
    }

    throw new Error(`${subject()} is ${describeGroupedValue(value)} — a grouping key is a column or an sql expression of the row.`);
  }

  /**
   * The HAVING clause: the having() conditions over the SAME group the projection reads, every
   * aggregate in them — at any depth: inside and / or / not, between, in, an `sql` fragment, the
   * right-hand side of a comparison — rendered as in the SELECT, every grouping key as in the GROUP BY.
   * Only a top-level comparison with an aggregate on its left used to render; everything else
   * named the aggregate's function as a column (`"count"`) or rendered `SUM(*)`.
   */
  private buildHavingClause(state: GroupedBuildState, renderer: GroupedRenderer, buildContext: SqlBuildContext): string {
    if (!state.havingCond) {
      return '';
    }

    const havingCond = state.havingCond;
    let sql = '';

    this.withSubstitutions(state, renderer, buildContext, () => {
      sql = havingCond.buildSql(buildContext);
    });

    return `HAVING ${sql}`;
  }

  /** Runs `render` with the grouped substitutions on: aggregate refs render as aggregates, keys as keys. */
  private withSubstitutions(state: GroupedBuildState, renderer: GroupedRenderer, buildContext: SqlBuildContext, render: () => void): void {
    const previous = buildContext.substitute;
    // An operand of a list / distinct aggregate (g.arrayAgg, g.countDistinct) is read where the aggregates'
    // arguments are: off the joined rows, or as a column of the subquery that computes the keys — interpolated
    // as it is, it named a table the outer query does not have (42P01)
    buildContext.substitute = value => isAggregateRef(value)
      ? this.aggregateSql(value, state, renderer, false)
      : renderer.key(value) ?? (state.rowOperands.has(value) ? renderer.argument(value, undefined) : undefined);

    try {
      render();
    } finally {
      buildContext.substitute = previous;
    }
  }

  /** ORDER BY: an output alias as itself, a property of the grouped row as its column. */
  private buildGroupedOrderByClause(): string {
    if (this.orderByFields.length === 0) {
      return '';
    }

    const colNameMap = getColumnNameMapForSchema(this.schema);
    const orderParts = this.orderByFields.map(({ field, direction, aliased }) => {
      const dbColumnName = aliased ? field : colNameMap.get(field) ?? field;
      return `"${dbColumnName}" ${direction}`;
    });

    return `ORDER BY ${orderParts.join(', ')}`;
  }

  /** LIMIT / OFFSET. */
  private buildLimitClause(): string {
    let limitClause = '';
    if (this.limitValue !== undefined) {
      limitClause = `LIMIT ${this.limitValue}`;
    }
    if (this.offsetValue !== undefined) {
      limitClause += ` OFFSET ${this.offsetValue}`;
    }
    return limitClause;
  }

  /**
   * Create mock row for the original table
   */
  private createMockRow(): any {
    return new Proxy({}, new GroupedSourceRow(this.schema, this.schemaRegistry, this.manualJoins));
  }

  /** What the grouped selectors read: the original selection over a fresh row — a select-all row built on demand. */
  private originalSelection(): any {
    const onDemand: ((row: any) => any) | undefined = (this.originalSelector as any)[ROW_ON_DEMAND];

    return (onDemand ?? this.originalSelector)(this.createMockRow());
  }

  /**
   * Create a mock GroupedItem for type inference
   */
  private createMockGroupedItem(): GroupedItem<TGroupingKey, TOriginalRow> {
    const mockOriginalSelection = this.originalSelection();
    const mockKey = this.groupingKeySelector(mockOriginalSelection as TOriginalRow);

    return {
      key: mockKey as any,
      count: () => {
        return createAggregateFieldRef<number>('COUNT') as any;
      },
      sum: (selector: any) => {
        return createAggregateFieldRef<number>('SUM', selector) as any;
      },
      min: (selector: any) => {
        return createAggregateFieldRef('MIN', selector) as any;
      },
      max: (selector: any) => {
        return createAggregateFieldRef('MAX', selector) as any;
      },
      avg: (selector: any) => {
        return createAggregateFieldRef<number>('AVG', selector) as any;
      },
      ...this.listAggregatesOver(mockOriginalSelection),
    };
  }

  /**
   * Detect navigation property references in a WHERE condition and add necessary JOINs
   */
  private detectAndAddJoinsFromCondition(
    condition: Condition | undefined,
    joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>
  ): void {
    if (!condition) {
      return;
    }

    // Get all field references from the condition and collect table aliases
    const allTableAliases = new Set<string>();
    const fieldRefs = condition.getFieldRefs();

    const correlatedAliases = new Set<string>();

    for (const fieldRef of fieldRefs) {
      // A ref from another chain is a correlation to an enclosing query, which already has
      // that table in scope; resolving its alias against OUR relations would join a second
      // copy of it into this grouping. See isForeignChainRef.
      if (isForeignChainRef(fieldRef, this.chainId)) {
        if ('__tableAlias' in fieldRef && fieldRef.__tableAlias) {
          correlatedAliases.add(fieldRef.__tableAlias as string);
        }
        continue;
      }

      // A navigation of the build's plan collects the aliases of its whole path
      if (this.collectPlannedAliases(fieldRef, allTableAliases)) {
        continue;
      }

      if ('__tableAlias' in fieldRef && fieldRef.__tableAlias) {
        const tableAlias = fieldRef.__tableAlias as string;
        if (tableAlias && tableAlias !== this.schema.name) {
          allTableAliases.add(tableAlias);
        }
      }
    }

    // `.groupBy()` must not become a quiet bypass of the refusal the standalone path enforces.
    assertNoCorrelatedAliasShadowing(this.schema.name, correlatedAliases, allTableAliases);

    // Resolve all joins through the schema graph (handles multi-level)
    this.resolveJoinsForTableAliases(allTableAliases, joins);
  }

  /**
   * Detect navigation properties in a selection and add JOINs for them
   */
  private detectAndAddJoinsFromSelection(
    selection: any,
    joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>
  ): void {
    if (!selection || typeof selection !== 'object') {
      return;
    }

    // First pass: collect all table aliases
    const allTableAliases = new Set<string>();
    this.collectTableAliasesFromSelection(selection, allTableAliases);

    // Second pass: resolve all joins through the schema graph
    this.resolveJoinsForTableAliases(allTableAliases, joins);
  }

  /**
   * Collect all table aliases from a selection
   */
  private collectTableAliasesFromSelection(selection: any, allTableAliases: Set<string>): void {
    if (!selection || typeof selection !== 'object') {
      return;
    }

    for (const [, value] of Object.entries(selection)) {
      // Correlations to an enclosing query are not ours to join — see isForeignChainRef.
      if (isForeignChainRef(value, this.chainId)) {
        continue;
      }

      if (value && typeof value === 'object' && '__tableAlias' in value && '__dbColumnName' in value) {
        // A navigation of the build's plan collects the aliases of its own path, in the same order
        if (this.collectPlannedAliases(value, allTableAliases)) {
          continue;
        }

        const tableAlias = value.__tableAlias as string;
        if (tableAlias && tableAlias !== this.schema.name) {
          allTableAliases.add(tableAlias);
        }
        // Also collect intermediate navigation aliases for multi-level navigation
        if ('__navigationAliases' in value && Array.isArray((value as any).__navigationAliases)) {
          for (const navAlias of (value as any).__navigationAliases) {
            if (navAlias && navAlias !== this.schema.name) {
              allTableAliases.add(navAlias);
            }
          }
        }
      } else if (value instanceof SqlFragment) {
        const fieldRefs = value.getFieldRefs();
        for (const fieldRef of fieldRefs) {
          // The top-level check above sees the FRAGMENT, which carries no chain id of its own,
          // so the refs INSIDE it have to be screened here or a correlation written as
          // sql`upper(${l.name})` slips through unguarded. Mirrors the same branch in
          // `SelectQueryBuilder.collectTableAliasesFromSelection`.
          if (isForeignChainRef(fieldRef, this.chainId)) {
            continue;
          }

          if (this.collectPlannedAliases(fieldRef, allTableAliases)) {
            continue;
          }

          if ('__tableAlias' in fieldRef && fieldRef.__tableAlias) {
            const tableAlias = fieldRef.__tableAlias as string;
            if (tableAlias && tableAlias !== this.schema.name) {
              allTableAliases.add(tableAlias);
            }
          }
          if ('__navigationAliases' in fieldRef && Array.isArray((fieldRef as any).__navigationAliases)) {
            for (const navAlias of (fieldRef as any).__navigationAliases) {
              if (navAlias && navAlias !== this.schema.name) {
                allTableAliases.add(navAlias);
              }
            }
          }
        }
      } else if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof CollectionQueryBuilder)) {
        this.collectTableAliasesFromSelection(value, allTableAliases);
      }
    }
  }

  /**
   * Adds the aliases of the path `ref` navigates — its own first, then its ancestors' from the root
   * down, the order `__tableAlias` + `__navigationAliases` have always been collected in — when the
   * build's navigation plan knows the path. False for any other ref.
   */
  private collectPlannedAliases(ref: unknown, allTableAliases: Set<string>): boolean {
    const planned = this.navigationPlan?.nodeOf(ref);

    if (planned === undefined) {
      return false;
    }

    for (const alias of planned.collectOrder) {
      allTableAliases.add(alias);
    }

    return true;
  }

  /**
   * Resolve all navigation joins by finding the correct path through the schema graph.
   * Handles multi-level navigation like task.level.createdBy.
   */
  private resolveJoinsForTableAliases(
    allTableAliases: Set<string>,
    joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>
  ): void {
    if (allTableAliases.size === 0) {
      return;
    }

    const resolved = new Set<string>();
    let maxIterations = allTableAliases.size * 3;

    while (resolved.size < allTableAliases.size && maxIterations-- > 0) {
      // Build a map of already joined schemas for path resolution
      const joinedSchemas = new Map<string, TableSchema>();
      joinedSchemas.set(this.schema.name, this.schema);

      for (const join of joins) {
        let schema: TableSchema | undefined;
        if (this.schemaRegistry) {
          schema = this.schemaRegistry.get(join.targetTable);
        }
        if (schema) {
          joinedSchemas.set(join.alias, schema);
        }
      }

      // Try to resolve each unresolved alias
      for (const alias of allTableAliases) {
        if (resolved.has(alias) || joins.some(j => j.alias === alias)) {
          resolved.add(alias);
          continue;
        }

        // A path of the build's navigation plan hangs off its OWN parent, once that is joined —
        // never off whichever joined table happens to have a relation of the same name
        const planned = this.navigationPlan?.nodeForAlias(alias);
        if (planned !== undefined) {
          if (planned.parent === undefined || joinedSchemas.has(planned.parent.alias)) {
            joins.push(this.navigationPlan!.joinOf(planned));
            resolved.add(alias);
          }
          continue;
        }

        // Look for this alias in any of the already joined schemas
        for (const [sourceAlias, schema] of joinedSchemas) {
          if (schema.relations && schema.relations[alias]) {
            const relation = schema.relations[alias];
            if (relation.type === 'one') {
              let targetSchema: TableSchema | undefined;
              let targetSchemaName: string | undefined;

              if (this.schemaRegistry) {
                targetSchema = this.schemaRegistry.get(relation.targetTable);
                targetSchemaName = targetSchema?.schema;
              }
              if (!targetSchema && relation.targetTableBuilder) {
                targetSchema = relation.targetTableBuilder.build();
                targetSchemaName = targetSchema?.schema;
              }

              joins.push({
                alias,
                targetTable: relation.targetTable,
                targetSchema: targetSchemaName,
                foreignKeys: relation.foreignKeys || [relation.foreignKey || ''],
                matches: relation.matches || ['id'],
                isMandatory: relation.isMandatory ?? false,
                sourceAlias,
              });
              resolved.add(alias);
              break;
            }
          }
        }
      }
    }
  }
}

/**
 * Query builder for grouped queries that have been joined
 * This handles the case where a GroupedSelectQueryBuilder is joined with a CTE or subquery
 */
/**
 * What one field of a grouped join's projection is: a column (of the grouped query or of the joined
 * side), an `sql` expression (a condition arrives as one, see selectorProjectingConditions; a
 * subquery renders as one), a literal, or `undefined` — left out, as a SELECT leaves it out. A
 * nested object or a collection has no column of the join to be read from.
 */
function joinedProjectionKind(value: unknown, key: string): 'column' | 'expression' | 'literal' | 'skip' {
  if (value === undefined) {
    return 'skip';
  }

  if (value === null || typeof value !== 'object') {
    return 'literal';
  }

  if ('__dbColumnName' in value) {
    return 'column';
  }

  if (value instanceof SqlFragment || value instanceof Subquery) {
    return 'expression';
  }

  const isCollection = value instanceof CollectionQueryBuilder || '__collectionResult' in value;

  if (isCollection || Object.getPrototypeOf(value) === Object.prototype) {
    throw new Error(
      `Grouped join projection field "${key}" is a ${isCollection ? 'collection' : 'nested object'}, which a grouped join `
      + 'cannot project — select columns, sql expressions or literals'
    );
  }

  // A value — a Date, an array of values, any class instance. A list of columns has no one value
  assertProjectionArrayOfValues(value, key, 'Grouped join select()');

  return 'literal';
}

/** The read mapper of a projected column or expression (its `mapWith` / column mapper), if any. */
function readMapperOf(value: any): { fromDriver(value: any): any } | undefined {
  let mapper = typeof value?.getMapper === 'function' ? value.getMapper() : value?.__mapper;

  if (mapper && typeof mapper.getType === 'function') {
    mapper = mapper.getType();
  }

  return mapper && typeof mapper.fromDriver === 'function' ? mapper : undefined;
}

export class GroupedJoinedQueryBuilder<TSelection, TLeft, TRight> {
  private schema: TableSchema;
  private client: DatabaseClient;
  private leftSubquery: Subquery<any, 'table'>;
  private leftAlias: string;
  private rightSource: Subquery<TRight, 'table'> | DbCte<TRight>;
  private rightAlias: string;
  private joinType: JoinType;
  private joinCondition: Condition;
  private resultSelector: (left: TLeft, right: TRight) => TSelection;
  private createLeftMock: () => TLeft;
  private createRightMock: () => TRight;
  private executor?: QueryExecutor;
  private cte?: DbCte<TRight>;
  /** How the grouped query's own fields read back (see GroupedSelectQueryBuilder.buildFieldReaders), by field name. */
  private leftReaders: Map<string, (value: any) => any>;
  /**
   * How the grouped query's own fields travel through a QueryBatch (see
   * GroupedSelectQueryBuilder.buildJsonDeliveries), by field name — asked for by the futures only.
   */
  private leftDeliveries?: () => ReadonlyMap<string, BatchFieldDelivery | undefined>;
  private limitValue?: number;
  private offsetValue?: number;
  private orderByFields: Array<{ field: string; direction: OrderDirection; aliased?: boolean }> = [];
  private additionalJoins: Array<{
    type: JoinType;
    source: Subquery<any, 'table'> | DbCte<any>;
    alias: string;
    condition: Condition;
    isCte: boolean;
    cte?: DbCte<any>;
  }> = [];

  constructor(
    schema: TableSchema,
    client: DatabaseClient,
    leftSubquery: Subquery<any, 'table'>,
    leftAlias: string,
    rightSource: Subquery<TRight, 'table'> | DbCte<TRight>,
    rightAlias: string,
    joinType: JoinType,
    joinCondition: Condition,
    resultSelector: (left: TLeft, right: TRight) => TSelection,
    createLeftMock: () => TLeft,
    createRightMock: () => TRight,
    executor?: QueryExecutor,
    cte?: DbCte<TRight>,
    leftReaders?: Map<string, (value: any) => any>,
    leftDeliveries?: () => ReadonlyMap<string, BatchFieldDelivery | undefined>
  ) {
    this.schema = schema;
    this.client = client;
    this.leftSubquery = leftSubquery;
    this.leftAlias = leftAlias;
    this.rightSource = rightSource;
    this.rightAlias = rightAlias;
    this.joinType = joinType;
    this.joinCondition = joinCondition;
    this.resultSelector = selectorProjectingConditions(resultSelector);
    this.createLeftMock = createLeftMock;
    this.createRightMock = createRightMock;
    this.executor = executor;
    this.cte = cte;
    this.leftReaders = leftReaders ?? new Map();
    this.leftDeliveries = leftDeliveries;
  }

  /**
   * Override the timeout for this single query (ms). Only this query is wrapped
   * (`SET LOCAL statement_timeout`). Overrides the connection-level default; pass
   * `0` to disable. On timeout a `QueryTimeoutError` is thrown.
   */
  withTimeout(timeoutMs: number): this {
    this.executor = this.executor
      ? this.executor.withTimeout(timeoutMs)
      : new QueryExecutor(this.client, undefined, timeoutMs);
    return this;
  }

  /**
   * Mark this query as expected to finish within `expectedMs` (ms). If it runs
   * longer, the context's `onQueryTakingTooLong` callback fires (the query is
   * NOT cancelled). Overrides the context's `longRunningQueryThreshold`.
   */
  expectedExecutionTime(expectedMs: number): this {
    this.executor = this.executor
      ? this.executor.withExpectedExecutionTime(expectedMs)
      : new QueryExecutor(this.client, undefined, undefined, expectedMs);
    return this;
  }

  /**
   * Limit results
   */
  limit(count: number): this {
    this.limitValue = count;
    return this;
  }

  /**
   * Offset results
   */
  offset(count: number): this {
    this.offsetValue = count;
    return this;
  }

  /**
   * Order by field(s) from the selected result
   */
  orderBy<T>(selector: (row: TSelection) => T): this;
  orderBy<T>(selector: (row: TSelection) => T[]): this;
  orderBy<T>(selector: (row: TSelection) => Array<[T, OrderDirection]>): this;
  orderBy<T>(selector: (row: TSelection) => T | T[] | Array<[T, OrderDirection]>): this {
    const mockLeft = this.createLeftMock();
    const mockRight = this.createRightMock();
    const mockResult = this.resultSelector(mockLeft, mockRight);
    const result = selector(mockResult);
    // An aggregate or `sql` fragment of the projection orders by its output alias
    parseOrderBy(result, this.orderByFields, getQualifiedFieldName, undefined, projectedAliasOf(mockResult));
    return this;
  }

  /**
   * Execute query and return results
   */
  async toList(): Promise<ResolveFieldRefs<TSelection>[]> {
    const { sql, params } = this.buildQuery(this.newQueryContext());

    const result = this.executor
      ? await this.executor.query(sql, params)
      : await this.client.query(sql, params);

    return this.transformRows(result.rows);
  }

  /** The context one statement of this query is built in — by toList() and by the futures alike. */
  private newQueryContext(): QueryContext {
    return {
      ctes: new Map(),
      cteCounter: 0,
      useJsonArrayAggregation: !this.client.supportsBinaryArrayResults(),
      paramCounter: 1,
      allParams: [],
    };
  }

  /**
   * The joined rows read back field by field: a grouped field as the grouped query reads it (an
   * aggregate as a number, a MIN / MAX of a mapped column through the column's mapper), a joined
   * column or an `sql` expression through its mapper, a literal as itself. The rows used to be
   * returned as the driver delivered them — a count as a string, a mapped MIN as its storage value.
   * The reads are made for this one result set (a type declared immutable shares its mapped values
   * within it, see forResultSet).
   */
  private transformRows(rows: any[]): any[] {
    const mockResult = this.resultSelector(this.createLeftMock(), this.createRightMock()) as Record<string, unknown>;
    const readers: Array<[string, (row: any) => any]> = [];

    for (const [key, value] of Object.entries(mockResult)) {
      const kind = joinedProjectionKind(value, key);

      if (kind === 'skip') {
        continue;
      }

      if (kind === 'literal') {
        // Read back as itself — it rides the statement as a parameter only for SQL reading the query
        readers.push([key, () => value]);
        continue;
      }

      if (kind === 'expression') {
        const mapper = forResultSet(readMapperOf(value), rows.length);
        readers.push([key, row => (mapper ? mapper.fromDriver(row[key]) : row[key])]);
        continue;
      }

      // A column: one of the grouped query's fields, or of the joined side
      const ref = value as any;

      if (ref.__isAggregationArray) {
        // A withAggregation CTE's items, through the aggregated query's own mappers
        const itemReads = aggregatedItemReads(ref.__innerSelectionMetadata, () => valuesAt(rows, [key]));
        readers.push([key, row => (itemReads && Array.isArray(row[key]) ? mapAggregatedItems(row[key], itemReads) : row[key])]);
        continue;
      }

      const readGrouped = ref.__tableAlias === this.leftAlias ? forResultSet(this.leftReaders.get(ref.__fieldName), rows.length) : undefined;
      const mapper = readGrouped === undefined ? forResultSet(readMapperOf(ref), rows.length) : undefined;

      readers.push([key, row => {
        const raw = row[key];

        if (readGrouped) {
          return readGrouped(raw);
        }

        return mapper && raw !== null && raw !== undefined ? mapper.fromDriver(raw) : raw;
      }]);
    }

    return rows.map(row => {
      const out: any = {};

      for (const [key, read] of readers) {
        out[key] = read(row);
      }

      return out;
    });
  }

  /**
   * Execute query and return first result or null
   */
  async first(): Promise<ResolveFieldRefs<TSelection> | null> {
    const results = await this.limit(1).toList();
    return results.length > 0 ? results[0] : null;
  }

  /**
   * Execute query and return first result or null (alias for first)
   */
  async firstOrDefault(): Promise<ResolveFieldRefs<TSelection> | null> {
    return this.first();
  }

  /**
   * Execute query and return first result or throw
   */
  async firstOrThrow(): Promise<ResolveFieldRefs<TSelection>> {
    const result = await this.first();
    if (!result) {
      throw new Error('No results found');
    }
    return result;
  }

  /**
   * Create a future query of this grouped join's rows — the statement and the reads `toList()` would
   * run, fixed now and executed later: by `execute()`, by `FutureQueryRunner.runAsync()`, or as a
   * member of a `QueryBatch`, which reads it in the batch's one round trip exactly as `toList()` does.
   */
  future(): FutureQuery<ResolveFieldRefs<TSelection>> {
    const { sql, params } = this.buildQuery(this.newQueryContext());

    const future = new FutureQuery<ResolveFieldRefs<TSelection>>(sql, params, rows => this.transformRows(rows), this.client, this.executor);
    future._batchMeta = this.buildBatchMeta();

    return future;
  }

  /**
   * Create a future query of this grouped join's first row, or null — `firstOrDefault()` fixed now and
   * executed later. LIMIT 1 is applied to the future only: the builder keeps its own paging.
   */
  futureFirstOrDefault(): FutureSingleQuery<ResolveFieldRefs<TSelection>> {
    const originalLimit = this.limitValue;
    this.limitValue = 1;

    let built: { sql: string; params: any[] };
    try {
      built = this.buildQuery(this.newQueryContext());
    } finally {
      this.limitValue = originalLimit;
    }

    const future = new FutureSingleQuery<ResolveFieldRefs<TSelection>>(built.sql, built.params, rows => this.transformRows(rows), this.client, this.executor);
    future._batchMeta = this.buildBatchMeta();

    return future;
  }

  /**
   * Create a future query of the number of rows this grouped join reads — its ORDER BY, LIMIT and
   * OFFSET aside, as a plain select's `futureCount()` counts its rows past its paging.
   */
  futureCount(): FutureCountQuery {
    const { orderByFields, limitValue, offsetValue } = this;
    this.orderByFields = [];
    this.limitValue = undefined;
    this.offsetValue = undefined;

    let built: { sql: string; params: any[] };
    try {
      built = this.buildQuery(this.newQueryContext());
    } finally {
      this.orderByFields = orderByFields;
      this.limitValue = limitValue;
      this.offsetValue = offsetValue;
    }

    const future = new FutureCountQuery(countStatementOf(built.sql), built.params, this.client, this.executor);
    future._batchMeta = { hasNestedPaths: false };

    return future;
  }

  /**
   * How this join's rows travel through a QueryBatch, field by field (see
   * GroupedSelectQueryBuilder.buildJsonDeliveries): a field of the grouped query as it travels there;
   * a column of the joined side by its declared type when the side declares one (a CTE's or a
   * subquery's column), else — an expression, a literal the side projected — by its runtime type;
   * an expression of the projection by its runtime type; a literal and a withAggregation list as they
   * are. The reads take the row's fields by name, so the row's key order does not matter here.
   */
  private buildBatchMeta(): FutureBatchMeta {
    const mockResult = this.resultSelector(this.createLeftMock(), this.createRightMock()) as Record<string, unknown>;
    const leftDeliveries = this.leftDeliveries?.();
    const fields: Array<[string, BatchFieldDelivery | undefined]> = [];

    for (const [key, value] of Object.entries(mockResult)) {
      const kind = joinedProjectionKind(value, key);

      if (kind === 'skip') {
        // Not in the SELECT (see buildQuery)
        continue;
      }

      if (kind === 'literal') {
        // Read back as itself
        fields.push([key, undefined]);
        continue;
      }

      if (kind === 'expression') {
        fields.push([key, RUNTIME_DELIVERY]);
        continue;
      }

      const ref = value as any;

      if (ref.__isAggregationArray) {
        // A withAggregation CTE's JSON list: the driver parses it as the batch does
        fields.push([key, undefined]);
        continue;
      }

      if (ref.__tableAlias === this.leftAlias && leftDeliveries?.has(ref.__fieldName)) {
        fields.push([key, leftDeliveries.get(ref.__fieldName)]);
        continue;
      }

      const declared = ref.__cteKind === 'column' && typeof ref.__sqlType === 'string';

      fields.push([key, declared ? declaredDelivery(ref.__sqlType, this.client.customParsedTypeOids()) : RUNTIME_DELIVERY]);
    }

    return flatRowBatchMeta(fields);
  }

  /**
   * Convert to subquery for use in other queries
   */
  asSubquery<TMode extends 'scalar' | 'array' | 'table' = 'table'>(
    mode: TMode = 'table' as TMode
  ): Subquery<TMode extends 'scalar' ? ResolveFieldRefs<TSelection> : TMode extends 'array' ? ResolveFieldRefs<TSelection>[] : ResolveFieldRefs<TSelection>, TMode> {
    const sqlBuilder = (outerContext: SqlBuildContext & { tableAlias?: string }): string => {
      // The joined CTE is declared inside the subquery unless the statement declares it: a
      // data-modifying one cannot be
      assertStatementLevelCtes(this.getReferencedCtes(), outerContext.hoistedCteNames);

      const context: QueryContext = {
        ctes: new Map(),
        cteCounter: 0,
        useJsonArrayAggregation: outerContext.useJsonArrayAggregation ?? !this.client.supportsBinaryArrayResults(),
        paramCounter: outerContext.paramCounter,
        allParams: outerContext.params,
        // See SelectQueryBuilder.asSubquery — the statement-level CTE set must
        // survive the subquery boundary or anything nested re-declares it.
        hoistedCteNames: outerContext.hoistedCteNames,
      };

      const { sql } = this.buildQuery(context);
      outerContext.paramCounter = context.paramCounter;

      return sql;
    };

    // Preserve selection metadata for mappers
    const mockLeft = this.createLeftMock();
    const mockRight = this.createRightMock();
    const selectionMetadata = this.resultSelector(mockLeft, mockRight);
    // A scalar subquery of one key, aggregate or joined column reads like it (see scalarSubqueryRead)
    const scalarRead = mode === 'scalar' ? scalarSubqueryRead(selectionMetadata) : undefined;

    return new Subquery(sqlBuilder, mode, selectionMetadata as any, undefined, scalarRead) as any;
  }

  /**
   * Get CTEs used by this query builder
   * @internal
   */
  getReferencedCtes(): DbCte<any>[] {
    return this.cte ? [this.cte] : [];
  }

  /**
   * Get selection metadata for mapper preservation in CTEs
   * Enhances the selection result with mapper info from the left subquery
   * @internal
   */
  getSelectionMetadata(): Record<string, any> {
    const mockLeft = this.createLeftMock();
    const mockRight = this.createRightMock();
    const mockResult = this.resultSelector(mockLeft, mockRight);

    // Get mapper metadata from the left subquery
    const leftMetadata = this.leftSubquery.getSelectionMetadata();

    // Build enhanced metadata with mappers
    const enhancedMetadata: Record<string, any> = {};

    for (const [key, value] of Object.entries(mockResult as object)) {
      // Check if it's a FieldRef from the left side
      if (typeof value === 'object' && value !== null && '__fieldName' in value) {
        const fieldName = (value as any).__fieldName as string;

        // Check if left metadata has mapper for this field
        if (leftMetadata && fieldName in leftMetadata) {
          const leftValue = leftMetadata[fieldName];
          if (typeof leftValue === 'object' && leftValue !== null && typeof (leftValue as any).getMapper === 'function') {
            enhancedMetadata[key] = {
              ...value,
              getMapper: () => (leftValue as any).getMapper(),
            };
            continue;
          }
        }
      }

      // No mapper found, use original value
      enhancedMetadata[key] = value;
    }

    return enhancedMetadata;
  }

  /**
   * Build SQL for use in CTEs - public interface for CTE builder
   * This returns SQL WITHOUT the WITH clause - CTEs should be extracted separately via getReferencedCtes()
   * @internal
   */
  buildCteQuery(queryContext: QueryContext): { sql: string; params: any[] } {
    return this.buildQuery(queryContext, true);
  }

  /**
   * Build the SQL query
   * @param skipCteClause If true, don't include WITH clause (for embedding in outer CTEs)
   */
  private buildQuery(context: QueryContext, skipCteClause: boolean = false): { sql: string; params: any[] } {
    // Build CTE clause if needed (unless we're being embedded in another CTE, or the enclosing statement
    // declares it already): its body renumbered from where its parameters land
    let cteClause = '';
    if (this.cte && !skipCteClause && !isStatementCte(context.hoistedCteNames, this.cte)) {
      // ... after the data-modifying CTEs it reads (see withCteDependencies)
      const declarations = withCteDependencies([this.cte])
        .filter(cte => cte === this.cte || !isStatementCte(context.hoistedCteNames, cte))
        .map(cte => {
          const declaration = cteDeclarationAt(cte, context.paramCounter);
          context.allParams.push(...cte.params);
          context.paramCounter += cte.params.length;

          return declaration;
        });
      cteClause = `WITH ${declarations.join(', ')}\n`;
    }

    // Everything nested in the statement — the projection's subqueries, the grouped subquery, the ON
    // predicate — reads the joined CTE by name: it is declared at statement level (they used to declare
    // it again, and bind its parameters again, inside themselves)
    const hoistedCteNames = this.cte ? declareStatementCtes(context.hoistedCteNames, [this.cte]) : context.hoistedCteNames;

    // Build SELECT clause from result selector
    const mockLeft = this.createLeftMock();
    const mockRight = this.createRightMock();
    const mockResult = this.resultSelector(mockLeft, mockRight);

    const selectParts: string[] = [];
    for (const [alias, value] of Object.entries(mockResult as object)) {
      const kind = joinedProjectionKind(value, alias);

      if (kind === 'column') {
        const field = value as any;
        const tableAlias = field.__tableAlias;
        if (tableAlias) {
          selectParts.push(`"${tableAlias}"."${field.__dbColumnName}" as "${alias}"`);
        } else {
          selectParts.push(`"${field.__dbColumnName}" as "${alias}"`);
        }
      } else if (kind === 'expression') {
        const sqlBuildContext = {
          paramCounter: context.paramCounter,
          params: context.allParams,
          hoistedCteNames,
        };
        // A subquery renders parenthesized, as the fragment interpolating it renders it
        const fragment = value instanceof SqlFragment ? value : new SqlFragment(['', ''], [value]);
        const fragmentSql = fragment.buildSql(sqlBuildContext);
        context.paramCounter = sqlBuildContext.paramCounter;
        selectParts.push(`${fragmentSql} as "${alias}"`);
      } else if (kind === 'literal') {
        // A literal is a parameter (NULL for null); it rendered as a column named like its key
        // ("column "kind" does not exist")
        if (value === null) {
          selectParts.push(`NULL as "${alias}"`);
        } else {
          selectParts.push(`$${context.paramCounter++} as "${alias}"`);
          context.allParams.push(value);
        }
      }
    }

    // Build FROM clause with the left subquery
    const leftSqlContext = {
      paramCounter: context.paramCounter,
      params: context.allParams,
      hoistedCteNames,
    };
    const leftSql = this.leftSubquery.buildSql(leftSqlContext);
    context.paramCounter = leftSqlContext.paramCounter;

    let fromClause = `FROM (${leftSql}) AS "${this.leftAlias}"`;

    // Build JOIN clause
    const joinTypeStr = this.joinType === 'INNER' ? 'INNER JOIN' : 'LEFT JOIN';
    const condBuilder = new ConditionBuilder();
    const { sql: condSql, params: condParams } = condBuilder.build(this.joinCondition, context.paramCounter, undefined, hoistedCteNames);
    context.paramCounter += condParams.length;
    context.allParams.push(...condParams);

    if (this.cte) {
      // Join to CTE
      fromClause += `\n${joinTypeStr} "${this.rightAlias}" ON ${condSql}`;
    } else {
      // Join to subquery
      const rightSqlContext = {
        paramCounter: context.paramCounter,
        params: context.allParams,
        hoistedCteNames,
      };
      const rightSql = (this.rightSource as Subquery<TRight, 'table'>).buildSql(rightSqlContext);
      context.paramCounter = rightSqlContext.paramCounter;
      fromClause += `\n${joinTypeStr} (${rightSql}) AS "${this.rightAlias}" ON ${condSql}`;
    }

    // Build ORDER BY clause
    let orderByClause = '';
    if (this.orderByFields.length > 0) {
      const orderParts = this.orderByFields.map(
        ({ field, direction, aliased }) => `${aliased ? `"${field}"` : field} ${direction}`
      );
      orderByClause = `ORDER BY ${orderParts.join(', ')}`;
    }

    // Build LIMIT/OFFSET
    let limitClause = '';
    if (this.limitValue !== undefined) {
      limitClause = `LIMIT ${this.limitValue}`;
    }
    if (this.offsetValue !== undefined) {
      limitClause += ` OFFSET ${this.offsetValue}`;
    }

    const finalQuery = `${cteClause}SELECT ${selectParts.join(', ')}\n${fromClause}\n${orderByClause}\n${limitClause}`.trim();

    return {
      sql: finalQuery,
      params: context.allParams,
    };
  }
}
