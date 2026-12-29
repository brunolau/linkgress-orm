import { Condition, ConditionBuilder, SqlFragment, SqlBuildContext, FieldRef, UnwrapSelection, and as andCondition, Placeholder, PlaceholderSlots, WhereConditionBase, castTo, ITEM_COLUMN_MAPPER } from './conditions';
import type { EnclosingCollectionScope } from './conditions';
import { pgTypeOfValue, ROW_ON_DEMAND, selectorProjectingConditions, SELECTS_ONLY_COLUMNS } from './sql-functions';
import { holdsAggregateFragment, holdsWindowFragment, isNumberResultMapper, projectedValueRoot, scalarSubqueryRead } from './sql-functions';
import { numericZeroScaleMapper } from '../types/custom-types';
import { collectionMarkerPattern } from './query-utils';
import { PreparedQuery } from './prepared-query';
import { TableSchema } from '../schema/table-builder';
import type { CollectionStrategyType, OrderDirection, OrderByResult, FluentDelete, FluentQueryUpdate } from '../entity/db-context';
import { StatementCache } from './statement-cache';
import type { BuiltStatement } from './statement-cache';
import { isReadOnDemand } from './row-on-demand';
import { NO_NESTED_PATHS, once, SharedSelection } from './statement-shape';
import type { ShapedCollection, StatementShape } from './statement-shape';
import { TimeTracer, QueryExecutor, selectAllSelectorOf } from '../entity/db-context';
import { assertNoCorrelatedAliasShadowing, forEachOrderByKey, getTableAlias, getterOf, hasFieldName, isForeignChainRef, parseOrderBy } from './query-utils';
import type { DatabaseClient, QueryResult } from '../database/database-client.interface';
import { Subquery } from './subquery';
import { GroupedQueryBuilder } from './grouped-query';
import { DbCte, isCte, projectedValueRef } from './cte-builder';
import { CollectionStrategyFactory } from './collection-strategy.factory';
import type { CollectionAggregationConfig, SelectedField, NavigationJoin } from './collection-strategy.interface';
import { UnionQueryBuilder } from './union-builder';
import { FutureQuery, FutureSingleQuery, FutureCountQuery, FutureBatchMeta, canonicalJsonColumnType, isCustomReadMapper, jsonColumnDelivery } from './future-query';
import { JSON_TYPE_OID, needsClientParse } from '../database/typed-text';
import type { ColumnConfig } from '../schema/column-builder';
import { createColumnRow } from '../entity/column-row';
import { MockRowCache } from './mock-row-cache';
import { NavigationPathCache } from './navigation-path-cache';
import { formatJoinValue, isLiteralKeyPart, buildCollectionCorrelationWhere, buildLiteralOnlyPredicates, NavigationAliasPlan, quoteTableReference, renderLateralNavigationJoin } from './join-utils';
import type { NavigationPathNode } from './join-utils';
import {
  assertStatementLevelCtes, attachReturningSelection, attachStatementDependencies, cteDeclarationAt, CteDependencies, declareStatementCtes,
  isStatementCte, NestedDataModifyingCteError, stampChainId, withCteDependencies,
} from './cte-builder';
import { assertExplicitAlias } from './aliased-scope';
import { createSetRow, holdsSetReturningValue, lateralSetJoinsSql, lateralSetRefs, renderProjectedFragment, SetReturningFunction } from './set-returning';
import type { LateralSetJoin, SetRow } from './set-returning';
import { countedOnce, forResultSet, sharesValues, valuesAt } from './shared-values';
import type { ValueCount } from './shared-values';
import { renderJsonBuildObject } from './sql-utils';
import type { JsonObjectEntry } from './sql-utils';

/**
 * Field type categories for optimized result transformation
 * const enum is inlined at compile time for zero runtime overhead
 */
const enum FieldType {
  NAVIGATION = 0,
  COLLECTION_SCALAR = 1,
  COLLECTION_ARRAY = 2,
  COLLECTION_JSON = 3,
  CTE_AGGREGATION = 4,
  SQL_FRAGMENT_MAPPER = 5,
  FIELD_REF_MAPPER = 6,
  FIELD_REF_NO_MAPPER = 7,
  SIMPLE = 8,
  COLLECTION_SINGLE = 9,  // firstOrDefault() - single item or null
  LITERAL = 10,           // a literal of the projection - reads back as itself
  NESTED = 11,            // a nested object or a navigation row - each of its values read its own way
}

/**
 * Whether a projection value is a literal — a string, a number, a boolean, `null`, a Date, a list of
 * values — rather than a column, an expression, a collection or a nested projection.
 */
const isProjectionLiteral = (value: unknown): boolean => {
  if (value === null || typeof value !== 'object') {
    return value !== undefined;
  }

  if (value instanceof Date) {
    return true;
  }

  return Array.isArray(value) && value.length > 0 && value.every(item => item === null || typeof item !== 'object' || item instanceof Date);
};

/**
 * Whether a selector returned ONE literal (`select(() => 'x')`, `select(() => 7)`, a Date, `null`)
 * rather than an object of fields: the query reads as that value on every row. A string used to be
 * walked as an object of its characters (`[{ "0": "x" }]`), a number projected no field at all.
 */
export const isScalarLiteralSelection = (selection: unknown): boolean =>
  selection === null
  || selection instanceof Date
  || (selection !== undefined && typeof selection !== 'object' && typeof selection !== 'function');

/**
 * A plain nested projection object (no markers) — the kind `tryBuildFlatNestedSelect` flattens. A
 * select-all row (the `u` of `where(...).select(u => ({ me: u }))`: its columns own properties, its
 * navigations inherited from a prototype of its own, see createSelectAllRow) is one too: it was
 * flattened into columns and then read back unmapped, or — nested deeper — bound as a parameter.
 */
const isPlainNestedProjection = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const proto = Object.getPrototypeOf(value);

  return (proto === Object.prototype || proto === null || (value as any).constructor === Object)
    && !('__dbColumnName' in value)
    && !('__collectionResult' in value)
    && !('__isAggregationArray' in value);
};

/** How one key of a `withAggregation` CTE's item reads back (see aggregatedItemReads). */
interface AggregatedItemRead {
  /** A column's / an expression's mapper */
  mapper?: { fromDriver(value: any): any };
  /** A literal of the aggregated projection: read back as itself (its JSON form: a Date as text) */
  literal?: boolean;
  value?: unknown;
  /** A nested object (a navigation row): the reads of its own keys */
  nested?: Record<string, AggregatedItemRead>;
}

/** The read of one value of an aggregated projection, `undefined` when it reads as JSON delivers it. */
const aggregatedItemRead = (value: unknown, itemCount: ValueCount): AggregatedItemRead | undefined => {
  if (value === undefined) {
    return undefined;
  }

  if (value === null || typeof value !== 'object' || value instanceof Date || (Array.isArray(value) && !holdsSqlValue(value))) {
    return { literal: true, value };
  }

  const fields = materializeMockSelection(value);

  if (isPlainNestedProjection(fields)) {
    // One nested object per item
    const nested = aggregatedItemReads(fields, itemCount);

    return nested === undefined ? undefined : { nested };
  }

  const meta = value as any;
  const mapper = fromDriverMapper(meta.__mapper)
    ?? (typeof meta.getMapper === 'function' ? fromDriverMapper(meta.getMapper()) : undefined);

  // One result set's read (see aggregatedItemReads): a type declared immutable shares its values there
  return mapper === undefined ? undefined : { mapper: forResultSet(mapper, itemCount) };
};

/**
 * How each key of a `withAggregation` CTE's items reads back: through the aggregated query's OWN
 * mappers — a column's (`__mapper`), an expression's `mapWith` — a literal as itself, a nested
 * object key by key. The mappers used to be looked up by NAME among the columns of the table reading
 * the CTE: another table's mapper, or none at all. `undefined` when every key reads as delivered.
 * Built for ONE result set, whose lists hold `itemCount` items (a mapper declared `immutable` shares its
 * values within it, see forResultSet).
 * @internal
 */
export const aggregatedItemReads = (innerMetadata: Record<string, any> | undefined, itemCount?: ValueCount): Record<string, AggregatedItemRead> | undefined => {
  let reads: Record<string, AggregatedItemRead> | undefined;
  // Counted once, and only when a mapper declared immutable asks
  const itemTotal = countedOnce(itemCount);

  for (const key in innerMetadata) {
    const read = aggregatedItemRead(innerMetadata[key], itemTotal);

    if (read !== undefined) {
      (reads ??= {})[key] = read;
    }
  }

  return reads;
};

/** One aggregated item (or a nested object of one) read as `reads` says. */
const readAggregatedItem = (item: any, reads: Record<string, AggregatedItemRead>): any => {
  if (item === null || typeof item !== 'object') {
    return item;
  }

  const transformedItem: any = {};

  for (const key in item) {
    const read = reads[key];
    const value = item[key];

    // Mappers handle null internally (mapWith wraps user functions)
    transformedItem[key] = read === undefined
      ? value
      : read.literal
        ? read.value
        : read.mapper !== undefined
          ? read.mapper.fromDriver(value)
          : readAggregatedItem(value, read.nested!);
  }

  return transformedItem;
};

/** Reads a `withAggregation` CTE's items (see aggregatedItemReads). @internal */
export const mapAggregatedItems = (items: any[], reads: Record<string, AggregatedItemRead>): any[] => {
  // Transform items using while(i--) loop - decrement and compare to 0 is fastest
  const results: any[] = new Array(items.length);
  let i = items.length;

  while (i--) {
    results[i] = readAggregatedItem(items[i], reads);
  }

  return results;
};

/**
 * Performance utility: Get column name map from schema, using cached version if available
 */
export function getColumnNameMapForSchema(schema: TableSchema): Map<string, string> {
  if (schema.columnNameMap) {
    return schema.columnNameMap;
  }
  // Fallback: build the map (for schemas that weren't built with the new TableBuilder)
  const map = new Map<string, string>();
  for (const [colName, colBuilder] of Object.entries(schema.columns)) {
    map.set(colName, (colBuilder as any).build().name);
  }
  return map;
}

/**
 * Performance utility: Get relation entries array from schema, using cached version if available
 */
export function getRelationEntriesForSchema(schema: TableSchema): Array<[string, any]> {
  if (schema.relationEntries) {
    return schema.relationEntries;
  }
  // Fallback: build the array (for schemas that weren't built with the new TableBuilder)
  return Object.entries(schema.relations);
}

/**
 * Performance utility: per-schema column metadata (mapper + SQL type), computed once per
 * schema object. `_createMockRow` and the collection mock-item builder both used to call
 * `colBuilder.build()` for EVERY column on EVERY query build — pure waste for an immutable
 * schema. WeakMap keyed by schema identity so schemas can be garbage-collected with their
 * DbContext.
 */
const schemaColumnMetaCache = new WeakMap<TableSchema, Map<string, { mapper?: any; type?: string; name?: string; primaryKey?: boolean }>>();

export function getSchemaColumnMeta(schema: TableSchema): Map<string, { mapper?: any; type?: string; name?: string; primaryKey?: boolean }> {
  let meta = schemaColumnMetaCache.get(schema);

  if (meta == null) {
    meta = new Map();

    for (const [colName, colBuilder] of Object.entries(schema.columns)) {
      const config = (colBuilder as any).build();
      meta.set(colName, { mapper: config.mapper, type: config.type, name: config.name, primaryKey: config.primaryKey });
    }

    schemaColumnMetaCache.set(schema, meta);
  }

  return meta;
}

/**
 * Reverse of the column-name map — db column name → property name — cached per schema.
 * An ordered collection needs it on every build to render the alias form of its ORDER BY;
 * rebuilding it walked every column of the schema per build.
 */
const schemaDbToPropertyMapCache = new WeakMap<TableSchema, Map<string, string>>();

export function getDbToPropertyMapForSchema(schema: TableSchema): Map<string, string> {
  let map = schemaDbToPropertyMapCache.get(schema);

  if (map == null) {
    map = new Map();

    for (const [propName, meta] of getSchemaColumnMeta(schema)) {
      map.set(meta.name!, propName);
    }

    schemaDbToPropertyMapCache.set(schema, map);
  }

  return map;
}

/**
 * Mock-row descriptor cache for {@link ReferenceQueryBuilder.createMockTargetRow}.
 *
 * Building a reference mock row costs O(columns + relations) `Object.defineProperty`
 * calls plus fresh closures per row — and deep selectors (cart → items → product →
 * price → …) rebuild that graph from scratch on EVERY query build. All of it is
 * deterministic in (target schema, relation alias, source alias, navigation path, and the
 * navigation's own join keys), so the property descriptors are built once per signature
 * and reused: each new mock row is a bare object + one `Object.defineProperties` call with
 * the shared descriptor map.
 *
 * Per-instance state (the lazy FieldRef cache and the memoized navigation rows)
 * lives in one symbol-keyed object read by the shared getters through `this`, so sharing
 * descriptors across rows is safe. The navigation-path arrays captured at build
 * time are shared by content — nothing downstream mutates them (they are always
 * spread-copied when extended).
 */
const MOCK_ROW_SLOTS = Symbol('linkgressMockSlots');

/** What a mock row holds of its own. */
class MockRowSlots {
  /** The FieldRefs it has handed out, by column. */
  readonly refs: Record<string, any> = {};
  /** The rows of its reference navigations (and the collections of a navigation's row) it has handed out, by relation. */
  navigations: Record<string, any> | undefined = undefined;

  /** @param chainId Which query the row belongs to, see mintMockRow. */
  constructor(public chainId: string | number | undefined) {}
}

/** The slots of the row a getter is called on. */
const slotsOf = (row: any): MockRowSlots => row[MOCK_ROW_SLOTS] ??= new MockRowSlots(undefined);

/**
 * On the prototype of a SelectQueryBuilder's mock rows (non-enumerable): each column name's getter, as the
 * prototype defines it. Reading every column of a mock row (a table's select-all row, see createSelectAllRow)
 * calls these directly: `row[column]` looks each name up through a prototype that — with MockRowCache off —
 * is new for every row, which V8 cannot cache, and was the largest part of building a select-all row.
 * `getter.call(row)` is `row[column]`: the row has no own property of a column's name. @internal
 */
export const MOCK_ROW_COLUMN_GETTERS = Symbol('linkgressMockColumnGetters');

/**
 * What all references to one column of a cached row prototype say, but for the query they belong to: each names it
 * (`__column`), so a query's shape holds the column instead of what it says (see StatementShape.ref). A prototype
 * built for one row has no such column — another query's would be another one.
 */
const sharedColumn = <T extends object>(column: T): T | undefined => (MockRowCache.keeps() ? column : undefined);

/** A navigation hop's own join as a cache-key part: its key columns on both sides, and INNER / LEFT. */
const navigationJoinSignature = (foreignKeys: readonly string[] | undefined, matches: readonly string[] | undefined, isMandatory: boolean | undefined): string =>
  `${(foreignKeys ?? []).join('+')}:${(matches ?? []).join('+')}:${isMandatory ? 1 : 0}`;

const navigationPathSignature = (path: NavigationJoin[]): string => path
  .map(step => `${step.alias}:${step.targetTable}:${navigationJoinSignature(step.foreignKeys, step.matches, step.isMandatory)}:${step.sourceAlias ?? ''}`)
  .join('>');

/**
 * A mock row: `Object.create(prototype)` plus its own state slots.
 *
 * `chainId` is the identity of the query, or of the row a navigation's row hangs off, and it is propagated so the
 * field refs minted from the nav row answer "which query do I belong to?" the same way a plain
 * column ref does. Without it a navigation ref is anonymous, and an outer correlation written
 * THROUGH a navigation (`l.city!.name`) is indistinguishable from the inner table's own
 * navigation of the same name — which is precisely the misbinding isForeignChainRef exists to
 * catch. Undefined stays undefined: a row minted outside any chain stays anonymous and keeps
 * the name-based treatment isForeignChainRef gives such refs.
 */
const mintMockRow = (prototype: object, chainId: string | number | undefined): any => {
  const mock: any = Object.create(prototype);
  mock[MOCK_ROW_SLOTS] = new MockRowSlots(chainId);

  return mock;
};

/**
 * Per-getter memo of the prototype a reference navigation's mock rows share.
 *
 * The per-row navigation slot (MockRowSlots.navigations) makes repeated reads of `p.user` on one row
 * free; the FIRST read on every row still constructed a `ReferenceQueryBuilder`, concatenated
 * its MockRowCache key (navigation-path signature included) and looked the prototype up — a
 * fresh, unhashed string per row. One holder lives in each reference-getter closure, and that
 * closure is itself per (schema, relation, navigation path) — exactly the cache signature — so
 * once filled, minting a row is one property read plus `Object.create`: no builder, no key, no
 * lookup. Filled only while the switch is on and read only while it is on, so switching it off
 * still yields a fresh prototype per row, as before.
 */
type MockPrototypeHolder = { prototype?: object };

/**
 * Whether `value` is a mock row minted by the query builders (`createMockTargetRow`,
 * `SelectQueryBuilder._createMockRow`, `CollectionQueryBuilder.createMockItem`). Every
 * such row INHERITS its column/relation getters from a shared prototype (see MockRowCache),
 * so `Object.getPrototypeOf(row) !== Object.prototype` and own-property APIs (`Object.keys`,
 * `{...row}`) see no columns — the row's own state slots are the reliable marker. Callers
 * must treat a mock row like the plain-object mock it replaced (walk it for revivals,
 * read properties directly) but never enumerate it with own-property APIs.
 */
const isReferenceMockRow = (value: unknown): boolean =>
  value != null && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, MOCK_ROW_SLOTS);

/**
 * Materializes a selector RESULT that is itself a mock row (identity selectors like
 * `.select(p => p)` or `(l, r) => l`): such rows inherit their columns from the shared
 * prototype, so own-property walkers (`Object.entries` / `keys` / `values`) would see
 * NOTHING and silently project zero columns. Reading every enumerable column getter
 * once into a plain object restores exactly what the pre-prototype mocks exposed (their
 * own enumerable getters) — non-enumerable relation getters stay out, as before. No-op
 * for every other result shape (FieldRef, SqlFragment, builder, plain object, array).
 */
export const materializeMockSelection = (result: any): any => {
  if (!isReferenceMockRow(result)) {
    return result;
  }

  const out: any = {};

  for (const key in result) {
    if (getterOf(result, key) !== undefined) {
      out[key] = result[key];
    }
  }

  return out;
};

/**
 * {@link materializeMockSelection} at every depth of a projection: a navigation row projected whole — the result
 * itself, or a value of a plain object of it (`{ id: b.id, author: b.author }`) — read into its columns. A collection's
 * projection renders the plain objects it holds as nested JSON objects of their own properties, and walked a nested
 * navigation row by its own properties (it has none: its columns are inherited getters) — the row read back as `{}`.
 * Every other value (a column, a fragment, a collection, a subquery, a list) is kept as it is; an object without a
 * navigation row in it is the very object.
 */
const materializeNestedMockRows = (value: any): any => {
  if (value === null || typeof value !== 'object' || '__dbColumnName' in value) {
    return value;
  }

  if (isReferenceMockRow(value)) {
    return materializeMockSelection(value);
  }

  const proto = Object.getPrototypeOf(value);

  if (proto !== Object.prototype && proto !== null) {
    return value;
  }

  let materialized: any;

  for (const key in value) {
    const held = value[key];
    const nested = materializeNestedMockRows(held);

    if (nested !== held) {
      materialized ??= { ...value };
      materialized[key] = nested;
    }
  }

  return materialized ?? value;
};

/**
 * One ORDER BY key of a root query (`SelectQueryBuilder` / `QueryBuilder`). `field` names the key
 * the way the projection it was written against named it: an output alias, or a column name.
 */
interface RootOrderByField {
  field: string;
  direction: OrderDirection;
  /**
   * The ordered column's own ref. The key renders as the output alias `field` only while the
   * projection being built still selects this very column under that alias; otherwise — a column
   * read through a navigation row, a nested object's leaf, or a key a later `select()` renamed or
   * dropped — it renders as the qualified column, and a navigation it reads is joined like a
   * projected one. Keys that are not columns (a projected `sql` fragment, a literal) have no ref.
   */
  ref?: FieldRef;
  /** `field` is the flattened output alias of a nested object's leaf: `__nested__<key>__<leaf>`. */
  nestedAlias?: boolean;
  /**
   * A key that is an SQL expression — a `sql` fragment, a condition, a `count()` / `exists()` over a
   * collection — rendered (parenthesized) in the query's parameter sequence; its columns are joined
   * like projected ones. `field` is empty. Such keys used to be dropped from the ORDER BY silently.
   */
  expression?: Condition;
}

/** What {@link SelectQueryBuilder.createOrderByProxy} attaches to the keys it hands out. */
const ORDER_KEY = Symbol('linkgress.orderKey');

interface OrderKeyMeta {
  ref?: FieldRef;
  nested: boolean;
  /** The output alias the key names (a nested leaf's flattened alias). */
  alias: string;
}

/** The ORDER BY key of an `orderBy` selector's result entry (see createOrderByProxy). */
const rootOrderByFieldOf = (key: any, direction: OrderDirection): RootOrderByField => {
  const meta: OrderKeyMeta | undefined = key[ORDER_KEY];

  if (meta === undefined) {
    // A column read through a navigation row IS its ref
    return { field: key.__dbColumnName ?? key.__fieldName, direction, ref: key };
  }

  const entry: RootOrderByField = { field: meta.alias, direction };

  if (meta.ref !== undefined) {
    entry.ref = meta.ref;
  }

  if (meta.nested) {
    entry.nestedAlias = true;
  }

  return entry;
};

/** The column an expression key's ref stands for: a projected column's key (see createOrderByProxy) stands for its column. */
const orderKeyColumnRef = (ref: any): FieldRef => (ref?.[ORDER_KEY] as OrderKeyMeta | undefined)?.ref ?? ref;

/**
 * A projected collection aggregate an `orderBy` key names by its output alias (see createOrderByProxy):
 * MIN, MAX and SUM. COUNT and EXISTS stay expression keys — they render as their own subquery.
 */
const isOrderableCollectionAggregate = (aggregationType: string | undefined): boolean =>
  aggregationType === 'MIN' || aggregationType === 'MAX' || aggregationType === 'SUM';

/** The parenthesized SQL of an ORDER BY expression key, built in `context`'s parameter sequence. */
const buildOrderByExpressionSql = (
  expression: Condition,
  context: { paramCounter: number; allParams: any[]; placeholders?: Map<string, number>; hoistedCteNames?: Set<string> },
  lateralTableAliasMap?: Map<string, string>,
  localParams?: any[],
  collectionScope?: EnclosingCollectionScope
): string => {
  const { sql, params, placeholders, paramCounter } = new ConditionBuilder().build(
    expression,
    context.paramCounter,
    context.placeholders,
    context.hoistedCteNames,
    lateralTableAliasMap,
    collectionScope
  );
  context.paramCounter = paramCounter;
  context.allParams.push(...params);
  localParams?.push(...params);

  if (placeholders) {
    context.placeholders = placeholders;
  }

  return `(${sql})`;
};

/**
 * The value a scalar collection aggregate (`count()`, `min()`, `max()`, `sum()`, `exists()`) reads
 * back as, the way a SELECT reads it (see transformResults): a numeric string (a bigint COUNT / SUM)
 * as a number, NULL as null. A RETURNING that projected one used to hand back the driver's string.
 */
export const scalarCollectionValue = (aggregationType: string | undefined, rawValue: unknown): unknown => {
  if (rawValue === null || rawValue === undefined) {
    return aggregationType === 'COUNT' ? 0 : aggregationType === 'EXISTS' ? false : null;
  }

  return typeof rawValue === 'string' && aggregationType !== 'EXISTS' && NUMERIC_REGEX.test(rawValue) ? +rawValue : rawValue;
};

/** Whether the projected `value` is the column `ref` names: same column, same table alias, same path. */
const isSameColumnRef = (value: any, ref: any): boolean => {
  if (value === ref) {
    return true;
  }

  if (!value || typeof value !== 'object' || !('__dbColumnName' in value) || value.__dbColumnName !== ref.__dbColumnName) {
    return false;
  }

  if ((value.__tableAlias ?? '') !== (ref.__tableAlias ?? '')) {
    return false;
  }

  const left: readonly string[] = Array.isArray(value.__navigationAliases) ? value.__navigationAliases : [];
  const right: readonly string[] = Array.isArray(ref.__navigationAliases) ? ref.__navigationAliases : [];

  return left.length === right.length && left.every((alias, index) => alias === right[index]);
};

/**
 * The alias of a reference navigation reached from a MANUALLY joined table: `<parent alias>__<relation>`
 * (`posts_0__user`, `posts_0__user__profile`). Such a hop cannot render under its relation name — that
 * name is resolved against the ROOT's relations and binds to the root's navigation of the same name.
 * PostgreSQL truncates an identifier past 63 bytes, and two truncated aliases can collide, so a longer
 * one is refused rather than emitted.
 */
export const explicitNavigationAlias = (parentAlias: string, relationName: string): string => {
  const alias = `${parentAlias}__${relationName}`;
  let bytes = 0;

  for (const char of alias) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }

  if (bytes > 63) {
    throw new Error(
      `The navigation "${relationName}" of the joined "${parentAlias}" would render as "${alias}", longer than `
      + `PostgreSQL's 63-byte identifier limit. Join that table explicitly instead of navigating to it.`
    );
  }

  return alias;
};

/**
 * The `joins` entries added from an explicit join path. By-name resolution (resolveJoinsForTableAliases)
 * must never search their schemas: a ROOT chain's next hop (`comment.order.user`) would otherwise bind to
 * whichever joined table's navigation target happens to have a relation of that name.
 */
const explicitJoinEntries = new WeakSet<object>();

/**
 * Appends the hops of an explicit join path (a `__joinPath`, or a collection's navigation path that
 * starts at a manually joined table) to `joins`, parent hop first, skipping hops already there.
 */
const addExplicitJoinPath = (
  path: NavigationJoin[] | undefined,
  joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>
): void => {
  if (!Array.isArray(path)) {
    return;
  }

  for (const hop of path) {
    if (!joins.some(join => join.alias === hop.alias)) {
      const entry = {
        alias: hop.alias,
        targetTable: hop.targetTable,
        targetSchema: hop.targetSchema,
        foreignKeys: hop.foreignKeys,
        matches: hop.matches,
        isMandatory: hop.isMandatory,
        sourceAlias: hop.sourceAlias,
      };
      explicitJoinEntries.add(entry);
      joins.push(entry);
    }
  }
};

/**
 * The mock row of a MANUALLY joined table (`leftJoin` / `innerJoin` on a table), under the join's
 * alias. The table's NAME is not in the FROM clause — only the alias is — so its collections
 * correlate to the alias, and its reference navigations hang off it under explicit aliases whose
 * refs carry their join path (see explicitNavigationAlias). The schema registry is what gives a
 * navigation's target its own relations, so a chain (`orderTask.task.level.createdBy`) can go on.
 *
 * Its columns carry what a navigation's do (see ReferenceQueryBuilder.buildMockRowDescriptors): the
 * table they belong to (`__sourceTable`), their mapper and their SQL type — so they read, and bind
 * condition values, as columns of THEIR table. They used to carry none of it, and every read looked the
 * column up by its NAME on the query's own table: one named like a mapped column of that table read
 * through THAT column's mapper, a mapped one of its own read through none (and a condition bound its
 * value unconverted), a text one of digits read as a number, and a QueryBatch revived one by the type
 * of that table's column of its name — or, when the table had none, not at all.
 */
export const createJoinedTableMockRow = (
  schema: TableSchema,
  alias: string,
  schemaRegistry: Map<string, TableSchema> | undefined
): any => {
  const mock: any = {};

  // Performance: Use pre-computed column name map if available
  const columnNameMap = getColumnNameMapForSchema(schema);
  const columnMeta = getSchemaColumnMeta(schema);
  const sourceTable = schema.name;

  // Performance: Lazy-cache FieldRef objects, and the rows of its reference navigations
  const fieldRefCache: Record<string, any> = {};
  const navCache: Record<string, any> = {};

  // Add columns as FieldRef objects with table alias
  for (const [colName, dbColumnName] of columnNameMap) {
    const meta = columnMeta.get(colName);

    Object.defineProperty(mock, colName, {
      get() {
        let cached = fieldRefCache[colName];
        if (!cached) {
          cached = fieldRefCache[colName] = {
            __fieldName: colName,
            __dbColumnName: dbColumnName,
            __tableAlias: alias,
            __sourceTable: sourceTable,  // The joined table — the read's (and the batch's) type authority
            __mapper: meta?.mapper,  // Its mapper: fromDriver on read, toDriver in conditions
            __sqlType: meta?.type,  // Its SQL type, as a navigation's column carries it
            __manualJoin: true,  // A QueryBatch sends it as the client parses it (see batchTransportOf)
          };
        }
        return cached;
      },
      enumerable: true,
      configurable: true,
    });
  }

  // Add navigation properties (single references and collections)
  for (const [relName, relConfig] of getRelationEntriesForSchema(schema)) {
    const targetSchema = getTargetSchemaForRelation(schema, relName, relConfig);

    if (relConfig.type === 'many') {
      // Non-enumerable to prevent Object.entries triggering getters (avoids stack overflow)
      Object.defineProperty(mock, relName, {
        get: () => new CollectionQueryBuilder(
          relName,
          relConfig.targetTable,
          relConfig.foreignKey || relConfig.foreignKeys?.[0] || '',
          alias,
          targetSchema,
          schemaRegistry,
          undefined,
          relConfig.foreignKeys,  // Propagate composite FK / literal predicates
          relConfig.matches
        ),
        enumerable: false,
        configurable: true,
      });
    } else {
      // Non-enumerable to prevent Object.entries triggering getters (avoids stack overflow)
      Object.defineProperty(mock, relName, {
        get() {
          // One mock target row per row and relation (a selector reading `p.user.*` several
          // times used to mint a builder and a row per access)
          const cachedRow = navCache[relName];
          if (cachedRow !== undefined) {
            return cachedRow;
          }
          const refBuilder = new ReferenceQueryBuilder(
            relName,
            relConfig.targetTable,
            relConfig.foreignKeys || [relConfig.foreignKey || ''],
            relConfig.matches || [],
            relConfig.isMandatory ?? false,
            targetSchema,
            schemaRegistry,
            [],
            alias,
            explicitNavigationAlias(alias, relName)
          );
          return (navCache[relName] = refBuilder.createMockTargetRow());
        },
        enumerable: false,
        configurable: true,
      });
    }
  }

  return mock;
};

/** Whether a value of a projection is a column of a row — not one of a CTE's or an aggregate, which are read their own way. */
const isPlainColumn = (value: any): boolean => typeof value === 'object' && value !== null
  && '__dbColumnName' in value && '__fieldName' in value && !('__cteKind' in value) && !('__isAggregationArray' in value)
  && !('__collectionResult' in value) && typeof value.getMapper !== 'function';

/** Writes down what a constant of a projection renders, see StatementShape. */
const writeConstantShape = (shape: StatementShape, value: unknown): void => {
  const pgType = shape.typedConstants ? pgTypeOfValue(value) : undefined;
  shape.constant(value);

  if (pgType === undefined) {
    shape.atom('§constant');
    shape.bound(value);
  } else {
    shape.node(castTo(value, pgType));
  }
};

/** Writes down what the fields of a projection render, see StatementShape. @internal */
export const writeFieldsShape = (shape: StatementShape, fields: any): void => {
  for (const key in fields) {
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      shape.atom(key);
      writeValueShape(shape, fields[key]);
    }
  }

  shape.atom('§end');
};

/** Writes down what a projected value renders, see StatementShape. @internal */
export const writeValueShape = (shape: StatementShape, value: any): void => {
  if (shape.refusal !== undefined) {
    return;
  }

  if (value === undefined || value === null) {
    shape.atom(value === null ? '§null' : '§undefined');
  } else if (typeof value === 'object' && '__dbColumnName' in value) {
    shape.ref(value);
  } else if (typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol') {
      shape.refuse('a function in the selection');
    } else {
      writeConstantShape(shape, value);
    }
  } else if (value instanceof WhereConditionBase || value instanceof Subquery || value instanceof CollectionQueryBuilder) {
    shape.node(value);
  } else if (Array.isArray(value)) {
    shape.refuse('an array in the selection');
  } else if (isReferenceMockRow(value)) {
    shape.atom('§row');
    writeFieldsShape(shape, materializeMockSelection(value));
  } else if (value instanceof ReferenceQueryBuilder || '__collectionResult' in value || 'buildSql' in value) {
    shape.refuse('a navigation in the selection');
  } else {
    const proto = Object.getPrototypeOf(value);

    if (proto === Object.prototype || proto === null) {
      shape.atom(findFirstGetterKey(value) === undefined ? '§fields' : '§getters');
      writeFieldsShape(shape, value);
    } else if (value.constructor === Object) {
      shape.atom(proto);
      shape.atom(findFirstGetterKey(value) === undefined ? '§fields' : '§getters');
      writeFieldsShape(shape, value);
    } else {
      writeConstantShape(shape, value);
    }
  }
};

/** Writes down a CTE a statement declares — once, however often the statement names it. @internal */
export const writeCteShape = (shape: StatementShape, cte: DbCte<any>): void => {
  if (!shape.first(cte)) {
    return;
  }

  shape.atom(cte.name);
  shape.atom(cte.query);
  shape.atom(cte.paramBase);
  shape.atom(cte.materialized);
  shape.atom(cte.dataModifying);
  shape.dataModifying ||= cte.dataModifying;
  shape.names([...cte.aggregationColumns]);
  shape.atom(cte.dependencies.length);

  for (const dependency of cte.dependencies) {
    writeCteShape(shape, dependency);
  }

  shape.atom(cte.params.length);

  for (const param of cte.params) {
    shape.bound(param);
  }
};

/** Writes down the joins a query adds by hand. @internal */
export const writeManualJoinsShape = (shape: StatementShape, joins: readonly ManualJoinDefinition[]): void => {
  shape.atom(joins.length);

  for (const join of joins) {
    shape.atom(join.type);
    shape.atom(join.table);
    shape.atom(join.alias);
    shape.atom(join.schema);

    if (join.cte) {
      // Named by the join, declared by the statement
      shape.atom('§cte');
      shape.atom(join.cte.name);
      shape.names([...join.cte.aggregationColumns]);
    } else if ((join as any).subquery) {
      shape.atom((join as any).isSubquery);
      shape.node((join as any).subquery);
    } else {
      shape.atom(-1);
    }

    shape.node(join.condition);
  }
};

/** Writes down the sets a query joins laterally. @internal */
export const writeLateralSetsShape = (shape: StatementShape, joins: readonly LateralSetJoin[]): void => {
  shape.atom(joins.length);

  for (const { set, alias } of joins) {
    shape.atom(alias);
    shape.node(set);
  }
};

/**
 * First enumerable key (own or inherited) of an object read through getters — the "is this a mock row" probe
 * shared by the selection resolvers. All mock rows (root, collection-item, reference)
 * inherit their getters from a shared prototype; column getters are enumerable, so the first
 * enumerable key is always a column and `row[key]` yields its FieldRef. An object whose first property is a plain
 * value is a projection the caller wrote: none of the others is looked at.
 */
const findFirstGetterKey = (value: object): string | undefined => {
  for (const key in value) {
    return getterOf(value, key) !== undefined ? key : undefined;
  }

  return undefined;
};

/**
 * Performance utility: Get target schema for a relation, using cached version if available
 */
export function getTargetSchemaForRelation(schema: TableSchema, relName: string, relConfig: { targetTableBuilder?: { build(): TableSchema } }): TableSchema | undefined {
  // Try cached version first
  if (schema.relationSchemaCache) {
    const cached = schema.relationSchemaCache.get(relName);
    if (cached) return cached;
  }
  // Fallback: build the schema
  if (relConfig.targetTableBuilder) {
    return relConfig.targetTableBuilder.build();
  }
  return undefined;
}

// Performance: Cache nested field ref proxies per table alias
const nestedFieldRefProxyCache = new Map<string, any>();

/**
 * Creates a nested proxy that supports accessing properties at any depth.
 * This allows patterns like `p.product.priceMode` to work even without full schema information.
 * Each property access returns an object that is both a FieldRef and can be further accessed.
 *
 * @param tableAlias The table alias to use for the FieldRef
 * @returns A proxy that creates FieldRefs for any property access
 */
export function createNestedFieldRefProxy(tableAlias: string): any {
  // Return cached proxy if available
  const cached = nestedFieldRefProxyCache.get(tableAlias);
  if (cached) return cached;

  const handler: ProxyHandler<any> = {
    get: (_target: any, prop: string | symbol) => {
      // Handle Symbol.toPrimitive for string conversion (used in template literals)
      if (prop === Symbol.toPrimitive || prop === 'toString' || prop === 'valueOf') {
        return () => `[NestedFieldRefProxy:${tableAlias}]`;
      }
      if (typeof prop === 'symbol') return undefined;
      // Return an object that is both a FieldRef AND a proxy for further nesting
      const fieldRef = {
        __fieldName: prop,
        __dbColumnName: prop,
        __tableAlias: tableAlias,
      };
      // Return a proxy that acts as both the FieldRef and allows further property access
      return new Proxy(fieldRef, {
        get: (fieldTarget: any, nestedProp: string | symbol) => {
          // Handle Symbol.toPrimitive for string conversion (used in template literals)
          if (nestedProp === Symbol.toPrimitive || nestedProp === 'toString' || nestedProp === 'valueOf') {
            return () => fieldTarget.__dbColumnName;
          }
          if (typeof nestedProp === 'symbol') return undefined;
          // If accessing FieldRef properties, return them
          if (nestedProp === '__fieldName' || nestedProp === '__dbColumnName' || nestedProp === '__tableAlias') {
            return fieldTarget[nestedProp];
          }
          // Otherwise, treat as nested navigation and create a new nested proxy
          // The nested table alias is the property name (e.g., 'product' for p.product)
          return createNestedFieldRefProxy(prop as string)[nestedProp];
        },
        has: (_fieldTarget, _nestedProp) => true,
      });
    },
    has: (_target, prop) => {
      // The outer proxy doesn't have FieldRef properties - only field names
      if (prop === '__fieldName' || prop === '__dbColumnName' || prop === '__tableAlias') {
        return false;
      }
      return true;
    },
  };
  const proxy = new Proxy({}, handler);
  nestedFieldRefProxyCache.set(tableAlias, proxy);
  return proxy;
}

/**
 * Join type
 */
export type JoinType = 'INNER' | 'LEFT';

/**
 * Manual join definition
 */
export interface ManualJoinDefinition {
  type: JoinType;
  table: string;
  alias: string;
  schema: TableSchema;
  condition: Condition;
  cte?: DbCte<any>;  // Optional CTE reference if joining with a CTE
}

/**
 * Query context for tracking CTEs and aliases
 */
export interface QueryContext {
  ctes: Map<string, { sql: string; params: any[] }>;
  cteCounter: number;
  paramCounter: number;
  allParams: any[];
  collectionStrategy?: CollectionStrategyType;
  executor?: QueryExecutor;
  /** Map of placeholder names to their parameter indices (for prepared statements) */
  placeholders?: Map<string, number>;
  /**
   * Map of original table names to their LATERAL aliases.
   * Used by nested LATERALs to reference parent collection tables correctly.
   * Example: { "posts": "lateral_0_posts" }
   */
  lateralTableAliasMap?: Map<string, string>;
  /** What the collection subqueries enclosing this build expose to it (see EnclosingCollectionScope). */
  collectionScope?: EnclosingCollectionScope;
  /**
   * True when the driver cannot decode native ARRAY result columns
   * (BunClient) — array-producing aggregations must use json_agg.
   */
  useJsonArrayAggregation?: boolean;
  /**
   * The driver reads this select's projected values directly and cannot decode native arrays: each
   * projected value's root is marked (SqlBuildContext.jsonArrayRoot), so an `agg.arrayAgg` that IS
   * the value renders as JSON. Set by the executing entry points (and handed to a UNION ALL leg or
   * a scalar subquery that is such a value) — never inherited by anything nested.
   */
  jsonArrayProjection?: boolean;
  /**
   * Names of CTEs an enclosing builder has already declared at statement level
   * (see {@link SqlBuildContext.hoistedCteNames}). Attached CTEs whose name is
   * listed here contribute neither params nor a `WITH` entry from this builder.
   */
  hoistedCteNames?: Set<string>;
  /**
   * Render the projection's literals typed from their JS type — set for a projection other queries
   * read as columns (a CTE body, a table subquery). See {@link SqlBuildContext.typedLiterals}.
   */
  typedLiterals?: boolean;
}

/**
 * A literal of a projection as SQL, its parameter appended to `context`: `$n`, or — when the
 * projection is read by another query as columns (`context.typedLiterals`) — typed from its JS type
 * (`CAST($n AS boolean)`, a timestamptz for a Date, jsonb for a list of values). `null` is `NULL`.
 * @internal
 */
export function projectionLiteralSql(value: unknown, context: { paramCounter: number; allParams: any[]; typedLiterals?: boolean }): string {
  if (value === null || value === undefined) {
    return 'NULL';
  }

  const pgType = context.typedLiterals ? pgTypeOfValue(value) : undefined;

  if (pgType === undefined) {
    context.allParams.push(value);
    return `$${context.paramCounter++}`;
  }

  const buildContext: SqlBuildContext = { paramCounter: context.paramCounter, params: context.allParams };
  const sqlText = castTo(value, pgType).buildSql(buildContext);
  context.paramCounter = buildContext.paramCounter;

  return sqlText;
}

/**
 * Whether a value holds a column, an expression or a collection anywhere in it (an array, a plain
 * object) — no single SQL value to project for it as a literal. @internal
 */
export function holdsSqlValue(value: unknown, depth: number = 0): boolean {
  if (value === null || typeof value !== 'object' || depth > 16) {
    return false;
  }

  // A row (a navigation row, the root row) is a row of columns
  if ('__dbColumnName' in value || value instanceof WhereConditionBase || value instanceof CollectionQueryBuilder
    || value instanceof Subquery || '__collectionResult' in value || isReferenceMockRow(value)) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.some(item => holdsSqlValue(item, depth + 1));
  }

  // A plain object — a select-all row's own columns included (see isPlainNestedProjection)
  const proto = Object.getPrototypeOf(value);

  return (proto === Object.prototype || proto === null || (value as any).constructor === Object)
    && Object.values(value).some(item => holdsSqlValue(item, depth + 1));
}

/** Refuses a projected array that holds columns or expressions (see {@link holdsSqlValue}). @internal */
export function assertProjectionArrayOfValues(value: unknown, path: string, where: string): void {
  if (Array.isArray(value) && holdsSqlValue(value)) {
    throw new Error(
      `${where}: "${path}" is an array of columns or expressions, which has no single SQL value to select — `
      + 'select them as an object, or build the array in SQL (sql`ARRAY[...]`, jsonbBuildArray(...))'
    );
  }
}

/**
 * A mock row of a CTE's columns: a proxy handing out, for each column, the ref that carries how it
 * reads — its own mapper, a json_agg column's inner metadata, a literal's type, a nested object's
 * flattened columns (see DbCte.columnRef).
 * @internal
 */
export function createCteMockRow<TCteColumns extends Record<string, any>>(cte: DbCte<TCteColumns>, chainId?: number): TCteColumns {
  return new Proxy({} as any, {
    get(_target, prop: string | symbol) {
      if (typeof prop === 'symbol') return undefined;

      // Stamped with the joining query's chain: a query nested in it tells its correlation from its own
      // row of the same CTE (see CteRootQueryBuilder.outerFieldRefs)
      return chainId === undefined ? cte.columnRef(prop) : stampChainId(cte.columnRef(prop), chainId);
    },
    has() {
      return true;
    },
    ownKeys() {
      return cte.columnDefs ? Object.keys(cte.columnDefs) : [];
    },
    getOwnPropertyDescriptor() {
      return {
        enumerable: true,
        configurable: true,
      };
    }
  }) as TCteColumns;
}

/**
 * Selection definition
 */
type SelectionDef = {
  [key: string]: any;
};

/**
 * Cached regex for numeric string detection
 * Used to convert PostgreSQL NUMERIC/BIGINT strings to numbers
 */
const NUMERIC_REGEX = /^-?\d+(\.\d+)?$/;

/** SQL types whose values a numeric string read back for them stands for (a numeric, an int8). */
const NUMERIC_SQL_TYPE_REGEX = /^\s*(smallint|integer|int|int2|int4|int8|bigint|smallserial|serial|serial4|bigserial|serial8|decimal|numeric|real|float4|float8|double precision|money)\b/i;

/**
 * Whether a value read back for a column of `sqlType` turns from a numeric string into a number:
 * for a numeric type, and for a value of unknown type (an expression). Never for a text, uuid, enum
 * or json column: '01234' is a name there, not the number 1234.
 */
export const coercesNumericText = (sqlType: unknown): boolean =>
  typeof sqlType !== 'string' || NUMERIC_SQL_TYPE_REGEX.test(sqlType);

/**
 * How a bigint literal a CTE body (or a subquery) projected reads back through the reading query:
 * the driver may hand its int8 column back as text or as a number — it is the bigint it was.
 * @internal
 */
export const BIGINT_LITERAL_READ = {
  fromDriver: (value: unknown): unknown =>
    value === null || value === undefined || typeof value === 'bigint' ? value : BigInt(value as string | number),
};

/** A column mapper normalized to the object that has `fromDriver` (a custom type builder unwrapped). */
export const fromDriverMapper = (mapper: any): any | undefined => {
  const type = mapper && typeof mapper.getType === 'function' ? mapper.getType() : mapper;

  return type && typeof type.fromDriver === 'function' ? type : undefined;
};

/**
 * How one value of a projection reads back from the column (or JSON value) delivered for it —
 * compiled once per result set by `SelectQueryBuilder.compileFieldRead`, applied per row.
 */
interface FieldRead {
  key: string;
  type: FieldType;
  value: any;
  /** The mapper as this result set reads through it (a type declared `immutable`: its memo, see forResultSet) */
  mapper?: any;
  aggregationType?: string;
  collectionBuilder?: CollectionQueryBuilder<any>;
  /** SIMPLE: a numeric string becomes a number (not for a text column, see coercesNumericText) */
  coerce?: boolean;
  /** SIMPLE: NULL stays null — a nested object's value — instead of reading as undefined */
  keepNull?: boolean;
  /** NESTED: the reads of the nested object's own values */
  children?: FieldRead[];
  /** CTE_AGGREGATION: the mapper of each aggregated item's key */
  itemReads?: Record<string, any>;
  /**
   * COLLECTION_JSON / COLLECTION_SINGLE: how the collection's items read back — set up by the first row
   * that has items, then applied to every row's (a FieldRead lives as long as one result set's read)
   */
  itemsRead?: (items: any[]) => any[];
  /** COLLECTION_JSON / COLLECTION_SINGLE: the collection's items across the result set (see forResultSet) */
  itemCount?: () => number;
}

/**
 * Query builder for a table
 */
/**
 * Monotonic sequence for query-chain identities. Every root builder gets a fresh id and
 * derived builders inherit it, so every field ref can say which query it belongs to — which is
 * what lets a subquery tell its OWN refs from ones leaking in from an OUTER chain (see
 * isForeignChainRef).
 *
 * Navigation rows inherit the id of the row they hang off (`mintMockRow`), so
 * `outer.nav.col` carries the OUTER chain while `inner.nav.col` carries the inner one even
 * when both render under the same alias. That propagation is load-bearing: without it a
 * correlation written through a navigation is anonymous and indistinguishable from the inner
 * table's own navigation of the same name.
 *
 * `CollectionQueryBuilder` carries one too and stamps it on its item rows. It used to stamp
 * nothing, reading "carries an id at all" as the mark of a correlation — which holds only while
 * every enclosing query is a stamped one. Inside another COLLECTION the enclosing item was as
 * anonymous as the inner collection's own rows, so a correlation written through it passed for
 * the inner collection's own navigation.
 */
let chainIdSeq = 0;

/**
 * A fresh chain identity from the same sequence, for the rows minted outside a query builder — an
 * aliased scope's rows, a set's rows, a CTE-rooted query's rows — so a query nested in them reads
 * their refs as correlations (see isForeignChainRef) instead of resolving them by alias NAME. @internal
 */
export function nextChainId(): number {
  return ++chainIdSeq;
}

export class QueryBuilder<TSchema extends TableSchema, TRow = any> {
  /** @internal Chain identity — see chainIdSeq. */
  public chainId: number = ++chainIdSeq;
  private schema: TSchema;
  private client: DatabaseClient;
  private whereCond?: Condition;
  private selection?: (row: any) => SelectionDef;
  private limitValue?: number;
  private offsetValue?: number;
  private orderByFields: RootOrderByField[] = [];
  private executor?: QueryExecutor;
  private manualJoins: ManualJoinDefinition[] = [];
  private joinCounter: number = 0;
  private collectionStrategy?: CollectionStrategyType;
  private schemaRegistry?: Map<string, TableSchema>;
  /** The reference navigations `lateralJoin()` opted in, by relation path (see SelectQueryBuilder.lateralJoin). */
  private lateralNavigations: readonly string[] = [];

  // Performance: Cache the mock row to avoid recreating it
  private _cachedMockRow?: any;

  constructor(schema: TSchema, client: DatabaseClient, whereCond?: Condition, limit?: number, offset?: number, orderBy?: RootOrderByField[], executor?: QueryExecutor, manualJoins?: ManualJoinDefinition[], joinCounter?: number, collectionStrategy?: CollectionStrategyType, schemaRegistry?: Map<string, TableSchema>) {
    this.schema = schema;
    this.client = client;
    this.whereCond = whereCond;
    this.limitValue = limit;
    this.offsetValue = offset;
    this.orderByFields = orderBy || [];
    this.executor = executor;
    this.manualJoins = manualJoins || [];
    this.joinCounter = joinCounter || 0;
    this.collectionStrategy = collectionStrategy;
    this.schemaRegistry = schemaRegistry;
  }

  /**
   * Override the timeout for this single query (in milliseconds). Only this query
   * is wrapped (`SET LOCAL statement_timeout` inside a short transaction) — other
   * queries are unaffected. Overrides the connection-level default; pass `0` to
   * disable the timeout for this query. On timeout a `QueryTimeoutError` is thrown.
   *
   * @example
   * await db.users.where(u => gt(u.id, 0)).withTimeout(5000).select(...).toList();
   */
  withTimeout(timeoutMs: number): this {
    this.executor = this.executor
      ? this.executor.withTimeout(timeoutMs)
      : new QueryExecutor(this.client, undefined, timeoutMs);
    return this;
  }

  /**
   * Mark this query as expected to finish within `expectedMs` (ms). If it runs
   * longer, the context's `onQueryTakingTooLong` callback fires — the query is
   * NOT cancelled (use `.withTimeout()` for that). Overrides the context's
   * `longRunningQueryThreshold` for this query.
   */
  expectedExecutionTime(expectedMs: number): this {
    this.executor = this.executor
      ? this.executor.withExpectedExecutionTime(expectedMs)
      : new QueryExecutor(this.client, undefined, undefined, expectedMs);
    return this;
  }

  /**
   * Run THIS query as a named server-side prepared statement (`true`) or as an unnamed
   * statement (`false`), overriding the context's `preparedStatements` default — the
   * query-builder counterpart of `DbEntityTable.withPreparedStatements`, for code that
   * receives an already-built query (a paginated-grid helper, for instance).
   *
   * An unnamed statement leaves NO parse tree and NO plan in the connection's cache. That is
   * the right choice for statements whose text varies with the request — paging offsets,
   * sort columns, filter combinations — on paths that run a few times a minute: every
   * distinct text of a prepared statement is a cached plan in every pooled connection.
   *
   * @example
   * await db.orders.where(o => eq(o.status, status)).orderBy(o => o.createdAt).limit(25).offset(250)
   *   .withPreparedStatements(false).toList();
   */
  withPreparedStatements(prepare: boolean): this {
    this.executor = this.executor
      ? this.executor.withPreparedStatements(prepare)
      : new QueryExecutor(this.client, undefined, undefined, undefined, prepare);
    return this;
  }

  /**
   * Get qualified table name with schema prefix if specified
   */
  private getQualifiedTableName(tableName: string, schema?: string): string {
    return schema ? `"${schema}"."${tableName}"` : `"${tableName}"`;
  }

  /**
   * Define the selection with support for nested queries
   * UnwrapSelection extracts the value types from SqlFragment<T> expressions
   */
  select<TSelection>(selector: (row: TRow) => TSelection): SelectQueryBuilder<UnwrapSelection<TSelection>> {
    return new SelectQueryBuilder(
      this.schema,
      this.client,
      selector as any,
      this.whereCond,
      this.limitValue,
      this.offsetValue,
      this.orderByFields,
      this.executor,
      this.manualJoins,
      this.joinCounter,
      false,  // isDistinct defaults to false
      this.schemaRegistry,  // Pass schema registry for nested navigation resolution
      [],  // ctes - start with empty array
      this.collectionStrategy,
      this.chainId,
      undefined,  // lateralSets
      this.lateralNavigations
    );
  }

  /**
   * Add WHERE condition
   * Multiple where() calls are chained with AND logic
   */
  where(condition: (row: TRow) => Condition): this {
    const mockRow = this._createMockRow();
    const newCondition = condition(mockRow);
    if (this.whereCond) {
      this.whereCond = andCondition(this.whereCond, newCondition);
    } else {
      this.whereCond = newCondition;
    }
    return this;
  }

  /**
   * Join the reference navigation `navigation` names (`row => row.author`, or `row => row.author.region`
   * through other references) as a LATERAL probe of its target's key instead of a plain join — see
   * {@link SelectQueryBuilder.lateralJoin}.
   */
  lateralJoin(navigation: (row: TRow) => unknown): this {
    this.lateralNavigations = withLateralNavigation(this.lateralNavigations, lateralNavigationPath(this.schema, navigation, this.schemaRegistry));
    return this;
  }

  /**
   * The selector of a query over this table's whole row — after `with()`, and the left row of a subquery join: the
   * select-all row (see createSelectAllRow), its columns the default projection and every navigation still reachable
   * from the next `select()` / `where()` / `orderBy()` / `lateralJoin()`. The row itself (`row => row`) lost them there:
   * every one of those reads the row it is handed through its columns only — `b.author` read `undefined` (a TypeError
   * in a projection, `column "undefined"` in a WHERE, an ORDER BY key silently dropped).
   */
  private selectAllRow(): (row: any) => any {
    return selectAllSelectorOf(this.schema);
  }

  /**
   * Add CTEs (Common Table Expressions) to the query
   */
  with(...ctes: DbCte<any>[]): SelectQueryBuilder<TRow> {
    return new SelectQueryBuilder(
      this.schema,
      this.client,
      this.selectAllRow(),
      this.whereCond,
      this.limitValue,
      this.offsetValue,
      this.orderByFields,
      this.executor,
      this.manualJoins,
      this.joinCounter,
      false,
      this.schemaRegistry,  // Pass schema registry for nested navigation resolution
      ctes,
      this.collectionStrategy,
      this.chainId,
      undefined,  // lateralSets
      this.lateralNavigations
    );
  }

  /**
   * Create mock row for analysis
   * @internal - Also used by DbEntityTable.props() to avoid code duplication
   */
  _createMockRow(): any {
    // Performance: Return cached mock if available
    if (this._cachedMockRow) {
      return this._cachedMockRow;
    }

    // Prototype-level cache — same pattern as ReferenceQueryBuilder.createMockTargetRow
    // (see MockRowCache): every getter of a root mock row is fully determined by the
    // schema object, so every query over the same table can share ONE prebuilt prototype
    // carrying all column/relation getters; a new row is `Object.create` plus its own
    // state slots — O(1) instead of one property definition per column+relation per
    // query (measurable CPU under load: the root-mock walk was the ORM's largest
    // per-query-build item after 0.4.69). Per-query state (`chainId`, the FieldRef
    // cache) lives in symbol-keyed slots read through `this`; relation getters still
    // construct FRESH builders per access (memoizing would fuse repeated
    // `.where()` chains). Opt-in via the same static switch; OFF = fresh prototype
    // per row (the pre-0.4.70 behaviour). Consumers must not probe mock rows with
    // OWN-property APIs (`Object.keys`, `{...row}`) — see `isReferenceMockRow`.
    const prototype = MockRowCache.getOrBuildForSchema(
      'select',
      this.schema,
      this.schemaRegistry,
      () => Object.defineProperties({}, this.buildRootMockDescriptors()),
    );

    // Cache the mock for reuse
    return (this._cachedMockRow = mintMockRow(prototype, this.chainId));
  }

  /**
   * Builds the shared property-descriptor map for {@link _createMockRow}'s cached path.
   * The getters read per-row state through `this`-bound symbol slots, so one descriptor
   * map serves every root mock row of the same schema. Values captured at build time
   * (column mappers/types, target schemas, the registry) are schema-constants identical
   * for every row of the signature.
   */
  private buildRootMockDescriptors(): PropertyDescriptorMap {
    const tableAlias = this.schema.name;

    // Performance: Use pre-computed column name map if available
    const columnNameMap = getColumnNameMapForSchema(this.schema);

    // Build a mapper lookup for columns (only when needed)
    const columnMappers: Record<string, any> = {};
    const columnSqlTypes: Record<string, string> = {};
    // Per-schema mapper/type lookup, computed once — `colBuilder.build()` per column
    // per row was measurable CPU under load (every query build walks every column
    // twice: once here, once in the descriptors). Keyed by schema identity.
    const schemaColumnMeta = getSchemaColumnMeta(this.schema);
    for (const [colName, meta] of schemaColumnMeta) {
      if (meta.mapper) {
        columnMappers[colName] = meta.mapper;
      }

      if (meta.type) {
        columnSqlTypes[colName] = meta.type;
      }
    }

    const descriptors: PropertyDescriptorMap = {};

    // Add columns as FieldRef objects - type-safe with property name and database column name
    for (const [colName, dbColumnName] of columnNameMap) {
      const mapper = columnMappers[colName];
      const sqlType = columnSqlTypes[colName];
      const column = sharedColumn({ __fieldName: colName, __dbColumnName: dbColumnName, __tableAlias: tableAlias, __mapper: mapper, __sqlType: sqlType });
      descriptors[colName] = {
        get(this: any) {
          const { refs, chainId } = slotsOf(this);
          let cached = refs[colName];
          if (!cached) {
            cached = refs[colName] = {
              __fieldName: colName,
              __dbColumnName: dbColumnName,
              __tableAlias: tableAlias,
              __chainId: chainId,
              // Include mapper for toDriver transformation in conditions
              __mapper: mapper,
              // Column SQL type — lets flag* emit width-exact mask casts
              __sqlType: sqlType,
              __column: column,
            };
          }
          return cached;
        },
        enumerable: true,
        configurable: true,
      };
    }

    // Performance: Use pre-computed relation entries and cached schemas
    const relationEntries = getRelationEntriesForSchema(this.schema);

    // Values captured at descriptor-build time — identical for every row of this
    // signature (the registry is the process-wide schema registry).
    const schemaRegistry = this.schemaRegistry;
    const sourceTableName = this.schema.name;

    // Add relations (both collections and single references)
    for (const [relName, relConfig] of relationEntries) {
      // Performance: Use cached target schema, but prefer registry lookup for full relations
      let targetSchema = schemaRegistry?.get(relConfig.targetTable);
      if (!targetSchema) {
        targetSchema = getTargetSchemaForRelation(this.schema, relName, relConfig);
      }

      if (relConfig.type === 'many') {
        // Non-enumerable to prevent Object.entries triggering getters (avoids stack overflow)
        descriptors[relName] = {
          get: () => {
            return new CollectionQueryBuilder(
              relName,
              relConfig.targetTable,
              relConfig.foreignKey || relConfig.foreignKeys?.[0] || '',
              sourceTableName,
              targetSchema,
              schemaRegistry,  // Pass schema registry for nested navigation resolution
              undefined,
              relConfig.foreignKeys,  // Propagate composite FK / literal predicates
              relConfig.matches
            );
          },
          enumerable: false,
          configurable: true,
        };
      } else {
        // Single reference navigation (many-to-one, one-to-one)
        // Non-enumerable to prevent Object.entries triggering getters (avoids stack overflow
        // with circular relations like User->Posts->User)
        const holder: MockPrototypeHolder = {};
        descriptors[relName] = {
          get(this: any) {
            // One mock target row per row and relation (a selector reading `p.user.*` several
            // times used to mint a builder and a row per access)
            const slots = slotsOf(this);
            const navCache = slots.navigations ??= {};
            const cachedRow = navCache[relName];
            if (cachedRow !== undefined) {
              return cachedRow;
            }
            if (holder.prototype !== undefined && MockRowCache.isEnabled()) {
              return (navCache[relName] = mintMockRow(holder.prototype, slots.chainId));
            }
            const refBuilder = new ReferenceQueryBuilder(
              relName,
              relConfig.targetTable,
              relConfig.foreignKeys || [relConfig.foreignKey || ''],
              relConfig.matches || [],
              relConfig.isMandatory ?? false,
              targetSchema,
              schemaRegistry,  // Pass schema registry for nested navigation resolution
              [],  // Empty navigation path for first level navigation
              sourceTableName  // Pass source table name for lateral join correlation
            );
            return (navCache[relName] = refBuilder.createMockTargetRow(holder, slots.chainId));
          },
          enumerable: false,
          configurable: true,
        };
      }
    }

    return descriptors;
  }

  /**
   * Add a LEFT JOIN to the query with a selector (supports both tables and subqueries)
   * UnwrapSelection extracts the value types from SqlFragment<T> expressions
   */
  leftJoin<TRight, TSelection>(
    rightTable: { _getSchema: () => TableSchema } | Subquery<TRight, 'table'> | DbCte<TRight>,
    condition: (left: TRow, right: TRight) => Condition,
    selector: (left: TRow, right: TRight) => TSelection,
    alias?: string
  ): SelectQueryBuilder<UnwrapSelection<TSelection>> {
    // A CTE (the typings of db.<table>.leftJoin offer it; it used to throw "_getSchema is not a function")
    if (isCte(rightTable)) {
      return this.joinCteFromRoot('LEFT', rightTable, condition, selector);
    }

    // Check if rightTable is a Subquery
    if (rightTable instanceof Subquery) {
      if (!alias) {
        throw new Error('Alias is required when joining a subquery');
      }
      // Delegate to SelectQueryBuilder which handles subquery joins
      const qb = new SelectQueryBuilder(
        this.schema,
        this.client,
        this.selectAllRow(),
        this.whereCond,
        this.limitValue,
        this.offsetValue,
        this.orderByFields,
        this.executor,
        this.manualJoins,
        this.joinCounter,
        false,  // isDistinct defaults to false
        this.schemaRegistry,  // a joined table's navigations need its targets' relations
        [],  // ctes
        this.collectionStrategy,
      this.chainId,
      undefined,  // lateralSets
      this.lateralNavigations
    );
      return qb.leftJoinSubquery(rightTable, alias, condition as any, selector as any);
    }

    const rightSchema = rightTable._getSchema();
    // Generate unique alias using join counter
    const rightAlias = `${rightSchema.name}_${this.joinCounter}`;
    const newJoinCounter = this.joinCounter + 1;

    // Create mock rows for condition evaluation
    const mockLeft = this._createMockRow();
    const mockRight = this.createMockRowForTable(rightSchema, rightAlias);
    const joinCondition = condition(mockLeft, mockRight);

    // Add the join to the list
    const updatedJoins = [...this.manualJoins, {
      type: 'LEFT' as JoinType,
      table: rightSchema.name,
      alias: rightAlias,
      schema: rightSchema,
      condition: joinCondition,
    }];

    // Store schemas for creating fresh mocks in the selector
    const leftSchema = this.schema;
    const createLeftMock = () => this._createMockRow();
    const createRightMock = () => this.createMockRowForTable(rightSchema, rightAlias);

    // Create a selector wrapper that generates fresh mocks and calls the user's selector
    const wrappedSelector = (row: any) => {
      // Create fresh mocks for the selector invocation
      const freshMockLeft = createLeftMock();
      const freshMockRight = createRightMock();
      return materializeMockSelection(selector(freshMockLeft as TRow, freshMockRight as TRight));
    };

    return new SelectQueryBuilder(
      this.schema,
      this.client,
      wrappedSelector,
      this.whereCond,
      this.limitValue,
      this.offsetValue,
      this.orderByFields,
      this.executor,
      updatedJoins,
      newJoinCounter,
      false,  // isDistinct defaults to false
      this.schemaRegistry,  // a joined table's navigations need its targets' relations
      [],  // ctes
      this.collectionStrategy,
      this.chainId,
      undefined,  // lateralSets
      this.lateralNavigations
    ) as SelectQueryBuilder<UnwrapSelection<TSelection>>;
  }

  /**
   * A JOIN of a CTE straight off the table: the CTE's columns on the right, the CTE attached to the
   * statement's WITH list (as `.with(cte)` would — see SelectQueryBuilder.joinCte).
   */
  private joinCteFromRoot<TRight, TSelection>(
    type: JoinType,
    cte: DbCte<TRight>,
    condition: (left: TRow, right: TRight) => Condition,
    selector: (left: TRow, right: TRight) => TSelection
  ): SelectQueryBuilder<UnwrapSelection<TSelection>> {
    const joinCondition = condition(this._createMockRow(), createCteMockRow(cte as DbCte<any>, this.chainId) as TRight);
    const updatedJoins = [...this.manualJoins, {
      type,
      table: cte.name,
      alias: cte.name,
      schema: null as any,
      condition: joinCondition,
      cte: cte as DbCte<any>,
    }];

    // Fresh mocks for every selector invocation
    const wrappedSelector = () =>
      materializeMockSelection(selector(this._createMockRow() as TRow, createCteMockRow(cte as DbCte<any>, this.chainId) as TRight));

    return new SelectQueryBuilder(
      this.schema,
      this.client,
      wrappedSelector,
      this.whereCond,
      this.limitValue,
      this.offsetValue,
      this.orderByFields,
      this.executor,
      updatedJoins,
      this.joinCounter + 1,
      false,  // isDistinct defaults to false
      this.schemaRegistry,
      [cte as DbCte<any>],
      this.collectionStrategy,
      this.chainId,
      undefined,  // lateralSets
      this.lateralNavigations
    ) as SelectQueryBuilder<UnwrapSelection<TSelection>>;
  }

  /**
   * Add an INNER JOIN to the query with a selector (supports both tables and subqueries)
   * UnwrapSelection extracts the value types from SqlFragment<T> expressions
   */
  innerJoin<TRight, TSelection>(
    rightTable: { _getSchema: () => TableSchema } | Subquery<TRight, 'table'> | DbCte<TRight>,
    condition: (left: TRow, right: TRight) => Condition,
    selector: (left: TRow, right: TRight) => TSelection,
    alias?: string
  ): SelectQueryBuilder<UnwrapSelection<TSelection>> {
    // A CTE (see leftJoin)
    if (isCte(rightTable)) {
      return this.joinCteFromRoot('INNER', rightTable, condition, selector);
    }

    // Check if rightTable is a Subquery
    if (rightTable instanceof Subquery) {
      if (!alias) {
        throw new Error('Alias is required when joining a subquery');
      }
      // Delegate to SelectQueryBuilder which handles subquery joins
      const qb = new SelectQueryBuilder(
        this.schema,
        this.client,
        this.selectAllRow(),
        this.whereCond,
        this.limitValue,
        this.offsetValue,
        this.orderByFields,
        this.executor,
        this.manualJoins,
        this.joinCounter,
        false,  // isDistinct defaults to false
        this.schemaRegistry,  // a joined table's navigations need its targets' relations
        [],  // ctes
        this.collectionStrategy,
      this.chainId,
      undefined,  // lateralSets
      this.lateralNavigations
    );
      return qb.innerJoinSubquery(rightTable, alias, condition as any, selector as any);
    }

    const rightSchema = rightTable._getSchema();
    // Generate unique alias using join counter
    const rightAlias = `${rightSchema.name}_${this.joinCounter}`;
    const newJoinCounter = this.joinCounter + 1;

    // Create mock rows for condition evaluation
    const mockLeft = this._createMockRow();
    const mockRight = this.createMockRowForTable(rightSchema, rightAlias);
    const joinCondition = condition(mockLeft, mockRight);

    // Add the join to the list
    const updatedJoins = [...this.manualJoins, {
      type: 'INNER' as JoinType,
      table: rightSchema.name,
      alias: rightAlias,
      schema: rightSchema,
      condition: joinCondition,
    }];

    // Store schemas for creating fresh mocks in the selector
    const leftSchema = this.schema;
    const createLeftMock = () => this._createMockRow();
    const createRightMock = () => this.createMockRowForTable(rightSchema, rightAlias);

    // Create a selector wrapper that generates fresh mocks and calls the user's selector
    const wrappedSelector = (row: any) => {
      // Create fresh mocks for the selector invocation
      const freshMockLeft = createLeftMock();
      const freshMockRight = createRightMock();
      return materializeMockSelection(selector(freshMockLeft as TRow, freshMockRight as TRight));
    };

    return new SelectQueryBuilder(
      this.schema,
      this.client,
      wrappedSelector,
      this.whereCond,
      this.limitValue,
      this.offsetValue,
      this.orderByFields,
      this.executor,
      updatedJoins,
      newJoinCounter,
      false,  // isDistinct defaults to false
      this.schemaRegistry,  // a joined table's navigations need its targets' relations
      [],  // ctes
      this.collectionStrategy,
      this.chainId,
      undefined,  // lateralSets
      this.lateralNavigations
    ) as SelectQueryBuilder<UnwrapSelection<TSelection>>;
  }

  /**
   * Create mock row for a specific table/alias (for joins)
   */
  private createMockRowForTable(schema: TableSchema, alias: string): any {
    return createJoinedTableMockRow(schema, alias, this.schemaRegistry);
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
   * Order by field(s)
   * @example
   * .orderBy(p => p.colName)
   * .orderBy(p => [p.colName, p.otherCol])
   * .orderBy(p => [[p.colName, 'ASC'], [p.otherCol, 'DESC']])
   */
  orderBy<T>(selector: (row: TRow) => T): this;
  orderBy<T>(selector: (row: TRow) => T[]): this;
  orderBy<T>(selector: (row: TRow) => Array<[T, OrderDirection]>): this;
  orderBy<T>(selector: (row: TRow) => OrderByResult<T>): this {
    const mockRow = this._createMockRow();
    const result = materializeMockSelection(selector(mockRow));
    // Every key is a column of the row or of one of its navigations: it keeps its ref, so the
    // projection chosen later renders it qualified — and joins the navigation it reads. A key that
    // is an expression over them (`sql` fragment, condition, a collection's count) renders as such.
    forEachOrderByKey(result, (key, direction) => {
      this.orderByFields.push({ field: key.__dbColumnName || key.__fieldName, direction, ref: key });
    }, (expression, direction) => {
      this.orderByFields.push({ field: '', direction, expression });
    });
    return this;
  }
}

/**
 * Select query builder with nested collection support
 */
export class SelectQueryBuilder<TSelection> {
  /** @internal Chain identity — see chainIdSeq. */
  public chainId: number;
  /**
   * @internal Aliases the WHERE correlated on, recorded by `detectAndAddJoinsFromCondition`
   * so the shadow check can be re-run after the SELECT list has contributed its joins.
   */
  private correlatedAliasesFromCondition: Set<string> = new Set();
  /**
   * @internal The navigation plan of the build in progress (see {@link withNavigationPlan}), read by
   * the join collectors and resolvers; `undefined` between builds and for builds it cannot change.
   */
  private navigationPlan?: NavigationAliasPlan;
  private schema: TableSchema;
  private client: DatabaseClient;
  private selector: (row: any) => TSelection;
  private whereCond?: Condition;
  private limitValue?: number;
  private offsetValue?: number;
  private lockClause?: string;
  private orderByFields: RootOrderByField[] = [];
  private executor?: QueryExecutor;
  private manualJoins: ManualJoinDefinition[] = [];
  private joinCounter: number = 0;
  private isDistinct: boolean = false;
  private _includeCountOver: boolean = false;
  private schemaRegistry?: Map<string, TableSchema>;
  private ctes: DbCte<any>[] = [];  // Track CTEs attached to this query
  private collectionStrategy?: CollectionStrategyType;
  /** Set-returning functions joined to every row (`crossJoinLateral`), rendered after the navigation joins. */
  private lateralSets: LateralSetJoin[] = [];
  /**
   * The reference navigations of the root row `lateralJoin()` opted in, by relation path (`author`, `author.region`):
   * their joins render as LATERAL probes of the target's key (see isLateralNavigationJoin). Never mutated in place:
   * derived builders share it.
   */
  private lateralNavigations: readonly string[];

  /**
   * Get qualified table name with schema prefix if specified
   */
  private getQualifiedTableName(tableName: string, schema?: string): string {
    return schema ? `"${schema}"."${tableName}"` : `"${tableName}"`;
  }

  constructor(
    schema: TableSchema,
    client: DatabaseClient,
    selector: (row: any) => TSelection,
    whereCond?: Condition,
    limit?: number,
    offset?: number,
    orderBy?: RootOrderByField[],
    executor?: QueryExecutor,
    manualJoins?: ManualJoinDefinition[],
    joinCounter?: number,
    isDistinct?: boolean,
    schemaRegistry?: Map<string, TableSchema>,
    ctes?: DbCte<any>[],
    collectionStrategy?: CollectionStrategyType,
    chainId?: number,
    lateralSets?: LateralSetJoin[],
    lateralNavigations?: readonly string[]
  ) {
    this.schema = schema;
    this.client = client;
    // A condition value in the projection selects as a boolean column
    this.selector = selectorProjectingConditions(selector);
    this.chainId = chainId ?? ++chainIdSeq;
    this.lateralNavigations = lateralNavigations ?? [];
    this.whereCond = whereCond;
    this.limitValue = limit;
    this.offsetValue = offset;
    this.orderByFields = orderBy || [];
    this.executor = executor;
    this.manualJoins = manualJoins || [];
    this.joinCounter = joinCounter || 0;
    this.isDistinct = isDistinct || false;
    this.schemaRegistry = schemaRegistry;
    // Each attached CTE after the data-modifying CTEs it reads (see withCteDependencies)
    this.ctes = withCteDependencies(ctes || []);
    this.collectionStrategy = collectionStrategy;
    this.lateralSets = lateralSets || [];
  }

  /**
   * Override the timeout for this single query (in milliseconds). Only this query
   * is wrapped (`SET LOCAL statement_timeout` inside a short transaction).
   * Overrides the connection-level default; pass `0` to disable. On timeout a
   * `QueryTimeoutError` is thrown.
   */
  withTimeout(timeoutMs: number): this {
    this.executor = this.executor
      ? this.executor.withTimeout(timeoutMs)
      : new QueryExecutor(this.client, undefined, timeoutMs);
    return this;
  }

  /**
   * Mark this query as expected to finish within `expectedMs` (ms). If it runs
   * longer, the context's `onQueryTakingTooLong` callback fires — the query is
   * NOT cancelled (use `.withTimeout()` for that). Overrides the context's
   * `longRunningQueryThreshold` for this query.
   */
  expectedExecutionTime(expectedMs: number): this {
    this.executor = this.executor
      ? this.executor.withExpectedExecutionTime(expectedMs)
      : new QueryExecutor(this.client, undefined, undefined, expectedMs);
    return this;
  }

  /**
   * Run THIS query as a named prepared statement (`true`) or unnamed (`false`), overriding
   * the context's `preparedStatements` default. See `QueryBuilder.withPreparedStatements`.
   */
  withPreparedStatements(prepare: boolean): this {
    this.executor = this.executor
      ? this.executor.withPreparedStatements(prepare)
      : new QueryExecutor(this.client, undefined, undefined, undefined, prepare);
    return this;
  }

  /**
   * The row a callback over this selection reads: the selection itself — for a table's select-all row, read on
   * demand (see selectAllSelectorOf): a callback reads a few of its columns.
   */
  private selectedRow(mockRow: any): any {
    const onDemand: ((row: any) => any) | undefined = (this.selector as any)[ROW_ON_DEMAND];

    return onDemand !== undefined ? onDemand(mockRow) : materializeMockSelection(this.selector(mockRow));
  }

  /**
   * `selector` applied to {@link selectedRow}. A select-all row it returns as it got it (`b => b`) is the full row,
   * made in one go; one it has looked at as an object is that object by now, with whatever it changed on it.
   */
  private selectFromRow<TNewSelection>(mockRow: any, selector: (row: any) => TNewSelection): TNewSelection {
    const row = this.selectedRow(mockRow);
    const selection = selector(row);
    const isWholeRow = selection === row && (this.selector as any)[ROW_ON_DEMAND] !== undefined && isReadOnDemand(row);

    return isWholeRow ? this.selector(mockRow) as any : selection;
  }

  /**
   * Transform the selection with a new selector
   * UnwrapSelection extracts the value types from SqlFragment<T> expressions
   */
  select<TNewSelection>(selector: (row: TSelection) => TNewSelection): SelectQueryBuilder<UnwrapSelection<TNewSelection>> {
    // Create a composed selector that applies both transformations
    const composedSelector = (row: any) => this.selectFromRow(row, selector);

    return new SelectQueryBuilder(
      this.schema,
      this.client,
      composedSelector,
      this.whereCond,
      this.limitValue,
      this.offsetValue,
      this.orderByFields,
      this.executor,
      this.manualJoins,
      this.joinCounter,
      this.isDistinct,
      this.schemaRegistry,
      this.ctes,
      this.collectionStrategy,
      this.chainId,
      this.lateralSets,
      this.lateralNavigations
    ) as SelectQueryBuilder<UnwrapSelection<TNewSelection>>;
  }

  /**
   * Add WHERE condition
   * Multiple where() calls are chained with AND logic
   * Note: The row parameter represents the selected shape (after select())
   */
  /**
   * INNER JOIN used purely as a row FILTER — the selection shape is preserved
   * (unlike innerJoin, no selector is required and the builder stays chainable
   * as the same entity/selection type). The ON condition receives (left, right)
   * mocks; an optional third callback contributes an extra WHERE predicate with
   * the same (left, right) arguments.
   *
   * Intended for scope-style predicates that hop across an N:1 FK (e.g.
   * loan → borrower_data): a JOIN against the "one" side never
   * duplicates left rows. Joining a 1:N side WILL duplicate rows — callers own
   * that trade-off (use exists()/inSubquery for semi-join semantics instead).
   *
   * Also accepts a {@link DbCte}: the right side then addresses the CTE's
   * columns, and the CTE is auto-attached to the statement's WITH list (as if
   * `.with(cte)` had been called). The canonical candidate-set shape — a
   * MATERIALIZED CTE of ids inner-joined back to the entity — keeps the CTE
   * the driving side of the plan while the selection carries the projection.
   */
  joinFilter<TRight = any>(
    rightTable: { _getSchema: () => TableSchema } | DbCte<TRight>,
    on: (left: any, right: TRight) => Condition,
    filter?: (left: any, right: TRight) => Condition
  ): this {
    return this.addFilterJoin('INNER', rightTable, on, filter);
  }

  /**
   * LEFT JOIN used purely as a row FILTER — see joinFilter. Useful with an
   * IS NULL predicate in the filter callback for anti-join shapes
   * ("rows with NO matching right row"). Accepts a {@link DbCte} like
   * joinFilter does.
   */
  leftJoinFilter<TRight = any>(
    rightTable: { _getSchema: () => TableSchema } | DbCte<TRight>,
    on: (left: any, right: TRight) => Condition,
    filter?: (left: any, right: TRight) => Condition
  ): this {
    return this.addFilterJoin('LEFT', rightTable, on, filter);
  }

  private addFilterJoin<TRight>(
    type: JoinType,
    rightTable: { _getSchema: () => TableSchema } | DbCte<TRight>,
    on: (left: any, right: TRight) => Condition,
    filter?: (left: any, right: TRight) => Condition
  ): this {
    if (isCte(rightTable)) {
      return this.addCteFilterJoin(
        type,
        rightTable,
        on,
        filter
      );
    }

    const rightSchema = rightTable._getSchema();
    const rightAlias = `${rightSchema.name}_${this.joinCounter}`;
    this.joinCounter = this.joinCounter + 1;

    const mockRow = this._createMockRow();
    const leftMock = this.createFieldRefProxy(this.selectedRow(mockRow), true);
    const rightMock = this.createMockRowForTable(rightSchema, rightAlias);

    const onCondition = on(leftMock, rightMock as TRight);
    this.manualJoins = [
      ...this.manualJoins,
      {
        type,
        table: rightSchema.name,
        alias: rightAlias,
        schema: rightSchema,
        condition: onCondition,
      },
    ];

    if (filter) {
      const filterCondition = filter(leftMock, rightMock as TRight);
      this.whereCond = this.whereCond ? andCondition(this.whereCond, filterCondition) : filterCondition;
    }

    return this;
  }

  /**
   * joinFilter / leftJoinFilter against a CTE: identical pure-filter
   * semantics, with the right-side mock addressing the CTE's columns. The CTE
   * is auto-attached to the query's WITH list (deduplicated by name), so the
   * emitted statement always carries its definition even without an explicit
   * `.with(cte)`.
   */
  private addCteFilterJoin<TRight>(
    type: JoinType,
    cte: DbCte<TRight>,
    on: (left: any, right: TRight) => Condition,
    filter?: (left: any, right: TRight) => Condition
  ): this {
    const mockRow = this._createMockRow();
    const leftMock = this.createFieldRefProxy(this.selectedRow(mockRow), true);
    const rightMock = this.createMockRowForCte(cte as DbCte<any>);

    const onCondition = on(leftMock, rightMock as TRight);
    this.manualJoins = [
      ...this.manualJoins,
      {
        type,
        table: cte.name,
        alias: cte.name,
        schema: null as any,
        condition: onCondition,
        cte: cte as DbCte<any>,
      },
    ];

    for (const attached of withCteDependencies([cte as DbCte<any>])) {
      if (!this.ctes.some(existing => existing.name === attached.name)) {
        this.ctes = [...this.ctes, attached];
      }
    }

    if (filter) {
      const filterCondition = filter(leftMock, rightMock as TRight);
      this.whereCond = this.whereCond ? andCondition(this.whereCond, filterCondition) : filterCondition;
    }

    return this;
  }

  where(condition: (row: any) => Condition): this {
    const mockRow = this._createMockRow();
    // The selected shape that the user sees in the WHERE condition
    const selectedMock = this.selectedRow(mockRow);
    // Wrap in proxy - for WHERE, we preserve original column names
    const fieldRefProxy = this.createFieldRefProxy(selectedMock, true);
    const newCondition = condition(fieldRefProxy);
    if (this.whereCond) {
      this.whereCond = andCondition(this.whereCond, newCondition);
    } else {
      this.whereCond = newCondition;
    }
    return this;
  }

  /**
   * Join the reference navigation `navigation` names (`row => row.author`) as a LATERAL probe of its
   * target's key instead of a plain join:
   *
   *   LEFT JOIN LATERAL (SELECT "author__probe".* FROM "authors" "author__probe"
   *                      WHERE "author__probe"."id" = "books"."author_id" OFFSET 0) "author" ON true
   *
   * (INNER JOIN LATERAL for a required navigation). PostgreSQL can only run it as one lookup of the target's
   * key per row of this query — never as a merge join that reads the target's whole key index, which the
   * plain join can turn into when the statistics of the foreign-key column end far below the keys the rows
   * hold. The rows are the ones the plain join reads, and a navigation reached through it
   * (`row.author.region`) joins off the probe's alias as before.
   *
   * A reference reached through other references (`row => row.author.region`) probes the path's LAST hop,
   * off the join of the hop before it — which keeps its plain join unless it is opted in as well:
   *
   *   LEFT JOIN "authors" AS "author" ON "books"."author_id" = "author"."id"
   *   LEFT JOIN LATERAL (SELECT "region__probe".* FROM "regions" "region__probe"
   *                      WHERE "region__probe"."id" = "author"."region_id" OFFSET 0) "region" ON true
   *
   * Every hop of the path must be a reference (many-to-one / one-to-one) navigation. A collection hanging off
   * the probed path (`row.author.region.landmarks`) probes it too, where its subquery joins the path anew from
   * the row (a list's LATERAL, a `count()` / `exists()` subquery).
   *
   * Per navigation and opt-in: for a query whose rows are FEW (one parent's lines, a page) over a target
   * that is LARGE. A navigation the WHERE filters on is the opposite case — the plain join lets PostgreSQL
   * start from the target's matching rows, the probe does not. Call it once per navigation. Refused by
   * `update()`, `delete()` and `groupBy()`.
   *
   * @example
   * await db.books
   *   .where(b => eq(b.shelfId, shelfId))
   *   .lateralJoin(b => b.author)
   *   .select(b => ({ title: b.title, author: b.author.name }))
   *   .toList();
   */
  lateralJoin(navigation: (row: any) => unknown): this {
    this.lateralNavigations = withLateralNavigation(this.lateralNavigations, lateralNavigationPath(this.schema, navigation, this.schemaRegistry));
    return this;
  }

  /**
   * Whether `join` — a navigation join of this query's FROM — is the join of a navigation `lateralJoin()`
   * opted in: the last hop of an opted-in path from the root row, under the alias the build's navigation plan
   * gives it (its relation name, unless the plan renames it), joined from the root table for a reference of
   * the root row itself, else from the hop before it (see lateralNavigationJoinOf).
   */
  private isLateralNavigationJoin(join: { alias: string; sourceAlias?: string }): boolean {
    if (this.lateralNavigations.length === 0) {
      return false;
    }

    const source = join.sourceAlias || this.schema.name;

    return this.lateralNavigations.some((path) => {
      const probed = lateralNavigationJoinOf(path, this.navigationPlan, this.schema.name);

      return probed !== undefined && probed.alias === join.alias && probed.sourceAlias === source;
    });
  }

  /**
   * `update()` / `delete()` refuse `lateralJoin()`: their navigations join as `FROM` / `USING` items, and
   * PostgreSQL lets no LATERAL subquery there read the row the statement writes.
   */
  private assertNoLateralNavigation(verb: 'update' | 'delete'): void {
    if (this.lateralNavigations.length > 0) {
      throw new Error(
        `lateralJoin() cannot be combined with ${verb}(): PostgreSQL lets no LATERAL subquery read the row an UPDATE or DELETE `
        + `writes. Read the value through a correlated scalar subquery instead — db.<target>.where(t => eq(t.<key>, row.<foreignKey>))`
        + `.select(t => t.<column>).asSubquery('scalar')`
      );
    }
  }

  /**
   * Attach one or more CTEs to this query
   *
   * @example
   * const result = await db.users
   *   .where(u => eq(u.id, 1))
   *   .with(activeUsersCte.cte)
   *   .leftJoin(activeUsersCte.cte, ...)
   *   .toList();
   */
  with(...ctes: DbCte<any>[]): this {
    // Add CTEs, avoiding duplicates by name — each after the data-modifying CTEs it reads (see withCteDependencies)
    for (const cte of withCteDependencies(ctes)) {
      if (!this.ctes.some(existing => existing.name === cte.name)) {
        this.ctes.push(cte);
      }
    }
    return this;
  }

  /**
   * The CTEs attached to this query through `.with(...)` (or auto-attached by
   * `joinFilter(cte, ...)`). Read by {@link UnionQueryBuilder.buildSql}, which
   * hoists them to statement level so a CTE declared on one union leg is
   * visible to all of them.
   * @internal
   */
  _getAttachedCtes(): DbCte<any>[] {
    return this.ctes;
  }

  /**
   * This query's correlations to an enclosing query — what {@link asSubquery} reports. Read by
   * {@link UnionQueryBuilder.asSubquery}, whose legs correlate exactly as a single subquery does.
   * @internal
   */
  _getOuterFieldRefs(): FieldRef[] {
    return this.extractOuterFieldRefs();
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
   * Append a row-level lock clause to the final SELECT — `FOR UPDATE` (with the
   * optional `SKIP LOCKED` / `NOWAIT` modifiers). The lock is taken on the rows
   * the statement reads, making a following check+write in the SAME transaction
   * (or a later CTE leg of a fused statement) atomic against every other
   * `forUpdate` reader of those rows — the DB-side replacement for app-level
   * distributed locks around read-then-write sequences (TOCTOU).
   *
   * Always pair with `.orderBy(...)` for a deterministic lock ORDER (lock
   * multi-row sets in a stable order — e.g. ascending id — to avoid deadlocks).
   *
   * Execution paths: toList()/firstOrDefault() emit the clause; UNION builds and
   * nested-collection CTE legs intentionally drop it (a lock on a lateral join
   * leg is meaningless). A query used as a Subquery/CTE leg through
   * `asSubquery()` carries it verbatim — that is the fused-conditional-INSERT
   * pattern's lock leg.
   *
   * @example
   * .orderBy(g => g.id)
   * .forUpdate()
   * .toList()
   */
  forUpdate(options?: { skipLocked?: boolean; noWait?: boolean }): this {
    if (options?.skipLocked && options?.noWait) {
      throw new Error('forUpdate: skipLocked and noWait are mutually exclusive');
    }

    this.lockClause = options?.skipLocked
      ? 'FOR UPDATE SKIP LOCKED'
      : options?.noWait
        ? 'FOR UPDATE NOWAIT'
        : 'FOR UPDATE';

    return this;
  }

  /**
   * Order by field(s)
   * @example
   * .orderBy(p => p.colName)
   * .orderBy(p => [p.colName, p.otherCol])
   * .orderBy(p => [[p.colName, 'ASC'], [p.otherCol, 'DESC']])
   */
  orderBy<T>(selector: (row: TSelection) => T): this;
  orderBy<T>(selector: (row: TSelection) => T[]): this;
  orderBy<T>(selector: (row: TSelection) => Array<[T, OrderDirection]>): this;
  orderBy<T>(selector: (row: TSelection) => T | T[] | Array<[T, OrderDirection]>): this {
    const mockRow = this._createMockRow();
    const result = selector(this.createOrderByProxy(this.selectedRow(mockRow)));

    // Clear previous orderBy - last one takes precedence
    this.orderByFields = [];
    forEachOrderByKey(result, (key, direction) => {
      this.orderByFields.push(rootOrderByFieldOf(key, direction));
    }, (expression, direction) => {
      // An expression reads columns; a projected `sql` fragment or literal has only its output alias
      for (const ref of expression.getFieldRefs()) {
        const meta: OrderKeyMeta | undefined = (ref as any)?.[ORDER_KEY];

        if (meta !== undefined && meta.ref === undefined) {
          throw new Error(
            `orderBy(): an expression cannot read the projected value "${meta.alias}", which is not a column — `
            + 'order by that value itself, or build the expression from the columns it is computed from.'
          );
        }
      }

      this.orderByFields.push({ field: '', direction, expression });
    });

    return this;
  }

  /**
   * The row an `orderBy` selector reads. A top-level value names its output alias (and, for a
   * column, keeps the column's ref — see RootOrderByField); a nested object's leaf names its
   * flattened alias (`__nested__<key>__<leaf>`) and, for a column, its ref; a navigation row — one
   * projected whole, or reached through a select-all row — is handed out as is, so a column read
   * through it IS that column's ref, joined and qualified like a projected one.
   */
  private createOrderByProxy(selectedMock: any, nestedPrefix?: string): any {
    if (!selectedMock || typeof selectedMock !== 'object' || ('__fieldName' in selectedMock && '__dbColumnName' in selectedMock)) {
      return selectedMock;
    }

    // A projected column's key inherits the column's ref: inside an expression
    // (`sql\`lower(${r.name})\``) it renders — and is joined and re-aliased — as that column, which is
    // all an expression can read (an output alias is visible to ORDER BY only standing alone)
    const orderKey = (fieldName: string, alias: string, meta: Omit<OrderKeyMeta, 'alias'>): any => {
      const key: any = meta.ref !== undefined ? Object.create(meta.ref) : { __dbColumnName: alias };
      key.__fieldName = fieldName;
      key[ORDER_KEY] = { ...meta, alias };

      return key;
    };

    return new Proxy(selectedMock, {
      get: (target, prop) => {
        if (typeof prop === 'symbol' || prop === 'constructor' || prop === 'then') {
          return target[prop];
        }

        const value = target[prop];
        const nested = nestedPrefix !== undefined;
        const alias = nested ? `${nestedPrefix}__${prop}` : prop;

        if (value && typeof value === 'object' && '__fieldName' in value && '__dbColumnName' in value) {
          return orderKey(prop, alias, { ref: value, nested });
        }

        // A projected MIN / MAX / SUM of a collection: ordered by its output alias — the value the
        // projection already computes (as an expression it has no SQL of its own: buildSql() renders
        // only EXISTS and COUNT, and would evaluate the aggregate a second time)
        if (value instanceof CollectionQueryBuilder && isOrderableCollectionAggregate(value.getAggregationType())) {
          return orderKey(prop, alias, { nested });
        }

        // Navigation builders pass through untouched (see createFieldRefProxy)
        if (
          value instanceof CollectionQueryBuilder
          || value instanceof ReferenceQueryBuilder
          || value instanceof QueryBuilder
          || value instanceof SelectQueryBuilder
        ) {
          return value;
        }

        // A navigation row: its columns are ordered by their own refs
        if (isReferenceMockRow(value)) {
          return value;
        }

        if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof SqlFragment)) {
          return this.createOrderByProxy(value, nested ? alias : `__nested__${prop}`);
        }

        // A projected `sql` fragment or literal: ordered by its output alias
        return orderKey(prop, alias, { nested });
      },
    });
  }

  /** The refs of the ORDER BY keys' columns (an expression key's included) — joined and planned like the projection's. */
  private orderByRefs(): FieldRef[] {
    const refs: FieldRef[] = [];

    for (const entry of this.orderByFields) {
      if (entry.ref !== undefined) {
        refs.push(entry.ref);
      }

      if (entry.expression !== undefined) {
        for (const ref of entry.expression.getFieldRefs()) {
          refs.push(orderKeyColumnRef(ref));
        }
      }
    }

    return refs;
  }

  /**
   * One ORDER BY key's SQL (without the direction): the output alias while the projection being built
   * still selects the key's column under it, else the qualified column; keys without a column ref keep
   * their previous rendering (an output alias, or a column of the root table).
   */
  private orderByKeySql(entry: RootOrderByField, selection: any, colNameMap: Map<string, string>): string {
    const { field, ref } = entry;
    const projected = selection && typeof selection === 'object' && !Array.isArray(selection) ? selection : undefined;

    if (ref !== undefined) {
      if (!entry.nestedAlias && projected !== undefined && field in projected && isSameColumnRef(projected[field], ref)) {
        return `"${field}"`;
      }

      return `"${(ref as any).__tableAlias || this.schema.name}"."${ref.__dbColumnName}"`;
    }

    if (entry.nestedAlias || (projected !== undefined && field in projected)) {
      // Output alias of the projection (a nested leaf's flattened alias)
      return `"${field}"`;
    }

    // Not in the projection: a column of the root table
    return `"${this.schema.name}"."${colNameMap.get(field) ?? field}"`;
  }

  /**
   * Group by fields - returns a GroupedQueryBuilder for type-safe aggregations
   * @param selector Function that selects the grouping key from the current selection
   * @example
   * db.users
   *   .select(u => ({ id: u.id, street: u.address.street, name: u.name }))
   *   .groupBy(p => ({ street: p.street }))
   *   .select(g => ({ street: g.key.street, count: g.count() }))
   */
  groupBy<TGroupingKey>(
    selector: (row: TSelection) => TGroupingKey
  ): GroupedQueryBuilder<TSelection, TGroupingKey> {
    // A grouped query renders its own joins and has no LATERAL form of them: refused, never dropped
    if (this.lateralNavigations.length > 0) {
      throw new Error(
        `lateralJoin() is not supported on a grouped query (groupBy()): "${this.lateralNavigations.join('", "')}" would join there `
        + 'as a plain join — drop lateralJoin() from this query'
      );
    }

    return new GroupedQueryBuilder(
      this.schema,
      this.client,
      this.selector,
      selector,
      this.whereCond,
      this.executor,
      this.manualJoins,
      this.joinCounter,
      this.schemaRegistry,
      this.chainId,
      this.lateralSets
    );
  }

  /**
   * Add a LEFT JOIN with a subquery
   * @param subquery The subquery to join (must be 'table' mode)
   * @param alias Alias for the subquery in the FROM clause
   * @param condition Join condition
   * @param selector Result selector
   */
  leftJoinSubquery<TSubqueryResult, TNewSelection>(
    subquery: Subquery<TSubqueryResult, 'table'>,
    alias: string,
    condition: (left: TSelection, right: TSubqueryResult) => Condition,
    selector: (left: TSelection, right: TSubqueryResult) => TNewSelection
  ): SelectQueryBuilder<UnwrapSelection<TNewSelection>> {
    const newJoinCounter = this.joinCounter + 1;

    // Create mock for the current selection (left side)
    const mockRow = this._createMockRow();
    const mockLeftSelection = this.selectedRow(mockRow);

    // Create mock for the subquery result (right side)
    // For subqueries, we create a mock based on the result type
    const mockRight = this.createMockRowForSubquery<TSubqueryResult>(alias, subquery);

    // Evaluate the join condition
    const joinCondition = condition(mockLeftSelection as TSelection, mockRight);

    // Store the subquery join info
    const updatedJoins = [...this.manualJoins, {
      type: 'LEFT' as JoinType,
      table: `(${subquery.buildSql({ paramCounter: 0, params: [] })})`, // This will be rebuilt properly
      alias: alias,
      schema: null as any, // Subqueries don't have schema
      condition: joinCondition,
      isSubquery: true,
      subquery: subquery,
    } as any];

    // Create a new selector
    const composedSelector = (row: any) => {
      const leftResult = this.selectedRow(row);
      const freshMockRight = this.createMockRowForSubquery<TSubqueryResult>(alias, subquery);
      return selector(leftResult as TSelection, freshMockRight);
    };

    return new SelectQueryBuilder(
      this.schema,
      this.client,
      composedSelector,
      this.whereCond,
      this.limitValue,
      this.offsetValue,
      this.orderByFields,
      this.executor,
      updatedJoins,
      newJoinCounter,
      this.isDistinct,
      this.schemaRegistry,
      this.ctes,
      this.collectionStrategy,
      this.chainId,
      this.lateralSets,
      this.lateralNavigations
    ) as SelectQueryBuilder<UnwrapSelection<TNewSelection>>;
  }

  /**
   * Add a LEFT JOIN to the query with a selector
   * Note: After select(), the left parameter in the join will be the selected shape (TSelection)
   * UnwrapSelection extracts the value types from SqlFragment<T> expressions
   */
  // Overload for CTE
  leftJoin<TRight extends Record<string, any>, TNewSelection>(
    rightTable: DbCte<TRight>,
    condition: (left: TSelection, right: TRight) => Condition,
    selector: (left: TSelection, right: TRight) => TNewSelection
  ): SelectQueryBuilder<UnwrapSelection<TNewSelection>>;
  // Overload for Subquery
  leftJoin<TRight extends Record<string, any>, TNewSelection>(
    rightTable: Subquery<TRight, 'table'>,
    condition: (left: TSelection, right: TRight) => Condition,
    selector: (left: TSelection, right: TRight) => TNewSelection,
    alias: string
  ): SelectQueryBuilder<UnwrapSelection<TNewSelection>>;
  // Overload for Table
  leftJoin<TRight extends Record<string, any>, TNewSelection>(
    rightTable: { _getSchema: () => TableSchema },
    condition: (left: TSelection, right: TRight) => Condition,
    selector: (left: TSelection, right: TRight) => TNewSelection,
    alias?: string
  ): SelectQueryBuilder<UnwrapSelection<TNewSelection>>;
  // Implementation
  leftJoin<TRight extends Record<string, any>, TNewSelection>(
    rightTable: { _getSchema: () => TableSchema } | Subquery<TRight, 'table'> | DbCte<TRight>,
    condition: (left: TSelection, right: TRight) => Condition,
    selector: (left: TSelection, right: TRight) => TNewSelection,
    alias?: string
  ): SelectQueryBuilder<UnwrapSelection<TNewSelection>> {
    // Check if rightTable is a CTE
    if (isCte(rightTable)) {
      return this.leftJoinCte(rightTable, condition, selector);
    }

    // Check if rightTable is a Subquery
    if (rightTable instanceof Subquery) {
      if (!alias) {
        throw new Error('Alias is required when joining a subquery');
      }
      return this.leftJoinSubquery(rightTable, alias, condition, selector);
    }

    const rightSchema = rightTable._getSchema();
    // Generate unique alias using join counter
    const rightAlias = `${rightSchema.name}_${this.joinCounter}`;
    const newJoinCounter = this.joinCounter + 1;

    // Create mock for the current selection (left side)
    // IMPORTANT: We call the selector with the mock row to get a result that contains FieldRef objects
    const mockRow = this._createMockRow();
    const mockLeftSelection = this.selectedRow(mockRow);

    // The mockLeftSelection now contains FieldRef objects (with __fieldName, __dbColumnName, __tableAlias)
    // These FieldRef objects preserve the table context

    // Create mock for the right table
    const mockRight = this.createMockRowForTable(rightSchema, rightAlias);

    // Evaluate the join condition - the mockLeftSelection has FieldRef objects,
    // so the condition can properly reference table aliases
    const joinCondition = condition(mockLeftSelection as TSelection, mockRight as TRight);

    // Add the join to the list
    const updatedJoins = [...this.manualJoins, {
      type: 'LEFT' as JoinType,
      table: rightSchema.name,
      alias: rightAlias,
      schema: rightSchema,
      condition: joinCondition,
    }];

    // Create a new selector that first applies the current selector, then the new selector
    const composedSelector = (row: any) => {
      const leftResult = this.selectedRow(row);
      const freshMockRight = this.createMockRowForTable(rightSchema, rightAlias);
      return selector(leftResult as TSelection, freshMockRight as TRight);
    };

    return new SelectQueryBuilder(
      this.schema,
      this.client,
      composedSelector,
      this.whereCond,
      this.limitValue,
      this.offsetValue,
      this.orderByFields,
      this.executor,
      updatedJoins,
      newJoinCounter,
      this.isDistinct,
      this.schemaRegistry,
      this.ctes,
      this.collectionStrategy,
      this.chainId,
      this.lateralSets,
      this.lateralNavigations
    ) as SelectQueryBuilder<UnwrapSelection<TNewSelection>>;
  }

  /**
   * Add a LEFT JOIN with a CTE
   */
  private leftJoinCte<TRight extends Record<string, any>, TNewSelection>(
    cte: DbCte<TRight>,
    condition: (left: TSelection, right: TRight) => Condition,
    selector: (left: TSelection, right: TRight) => TNewSelection
  ): SelectQueryBuilder<UnwrapSelection<TNewSelection>> {
    return this.joinCte('LEFT', cte, condition, selector);
  }

  /**
   * Add a JOIN with a CTE. A CTE the query does not carry yet is attached to its WITH list (as
   * `.with(cte)` would), like joinFilter does — an INNER JOIN of a CTE used to throw
   * "rightTable._getSchema is not a function", though the typings offer it.
   * @internal
   */
  joinCte<TRight extends Record<string, any>, TNewSelection>(
    type: JoinType,
    cte: DbCte<TRight>,
    condition: (left: TSelection, right: TRight) => Condition,
    selector: (left: TSelection, right: TRight) => TNewSelection
  ): SelectQueryBuilder<UnwrapSelection<TNewSelection>> {
    const newJoinCounter = this.joinCounter + 1;

    // Create mock for the current selection (left side)
    const mockRow = this._createMockRow();
    const mockLeftSelection = this.selectedRow(mockRow);

    // Create mock for the CTE columns (right side)
    const mockRight = this.createMockRowForCte(cte);

    // Evaluate the join condition
    const joinCondition = condition(mockLeftSelection as TSelection, mockRight as TRight);

    // Add the CTE join
    const updatedJoins = [...this.manualJoins, {
      type,
      table: cte.name,
      alias: cte.name,
      schema: null as any,
      condition: joinCondition,
      cte: cte,
    }];
    const ctes = this.ctes.some(existing => existing.name === cte.name) ? this.ctes : [...this.ctes, cte];

    // Create a new selector
    const composedSelector = (row: any) => {
      const leftResult = this.selectedRow(row);
      const freshMockRight = this.createMockRowForCte(cte);
      return selector(leftResult as TSelection, freshMockRight as TRight);
    };

    return new SelectQueryBuilder(
      this.schema,
      this.client,
      composedSelector,
      this.whereCond,
      this.limitValue,
      this.offsetValue,
      this.orderByFields,
      this.executor,
      updatedJoins,
      newJoinCounter,
      this.isDistinct,
      this.schemaRegistry,
      ctes,
      this.collectionStrategy,
      this.chainId,
      this.lateralSets,
      this.lateralNavigations
    ) as SelectQueryBuilder<UnwrapSelection<TNewSelection>>;
  }

  /**
   * Add an INNER JOIN with a subquery
   * @param subquery The subquery to join (must be 'table' mode)
   * @param alias Alias for the subquery in the FROM clause
   * @param condition Join condition
   * @param selector Result selector
   */
  innerJoinSubquery<TSubqueryResult, TNewSelection>(
    subquery: Subquery<TSubqueryResult, 'table'>,
    alias: string,
    condition: (left: TSelection, right: TSubqueryResult) => Condition,
    selector: (left: TSelection, right: TSubqueryResult) => TNewSelection
  ): SelectQueryBuilder<UnwrapSelection<TNewSelection>> {
    const newJoinCounter = this.joinCounter + 1;

    // Create mock for the current selection (left side)
    const mockRow = this._createMockRow();
    const mockLeftSelection = this.selectedRow(mockRow);

    // Create mock for the subquery result (right side)
    const mockRight = this.createMockRowForSubquery<TSubqueryResult>(alias, subquery);

    // Evaluate the join condition
    const joinCondition = condition(mockLeftSelection as TSelection, mockRight);

    // Store the subquery join info
    const updatedJoins = [...this.manualJoins, {
      type: 'INNER' as JoinType,
      table: `(${subquery.buildSql({ paramCounter: 0, params: [] })})`,
      alias: alias,
      schema: null as any,
      condition: joinCondition,
      isSubquery: true,
      subquery: subquery,
    } as any];

    // Create a new selector
    const composedSelector = (row: any) => {
      const leftResult = this.selectedRow(row);
      const freshMockRight = this.createMockRowForSubquery<TSubqueryResult>(alias, subquery);
      return selector(leftResult as TSelection, freshMockRight);
    };

    return new SelectQueryBuilder(
      this.schema,
      this.client,
      composedSelector,
      this.whereCond,
      this.limitValue,
      this.offsetValue,
      this.orderByFields,
      this.executor,
      updatedJoins,
      newJoinCounter,
      this.isDistinct,
      this.schemaRegistry,
      this.ctes,
      this.collectionStrategy,
      this.chainId,
      this.lateralSets,
      this.lateralNavigations
    ) as SelectQueryBuilder<UnwrapSelection<TNewSelection>>;
  }

  /**
   * Add an INNER JOIN to the query with a selector
   * Note: After select(), the left parameter in the join will be the selected shape (TSelection)
   * UnwrapSelection extracts the value types from SqlFragment<T> expressions
   */
  innerJoin<TRight, TNewSelection>(
    rightTable: { _getSchema: () => TableSchema } | Subquery<TRight, 'table'> | DbCte<TRight>,
    condition: (left: TSelection, right: TRight) => Condition,
    selector: (left: TSelection, right: TRight) => TNewSelection,
    alias?: string
  ): SelectQueryBuilder<UnwrapSelection<TNewSelection>> {
    // A CTE: its columns, as a LEFT JOIN of one reads them
    if (isCte(rightTable)) {
      return this.joinCte('INNER', rightTable as DbCte<any>, condition as any, selector as any);
    }

    // Check if rightTable is a Subquery
    if (rightTable instanceof Subquery) {
      if (!alias) {
        throw new Error('Alias is required when joining a subquery');
      }
      return this.innerJoinSubquery(rightTable, alias, condition, selector);
    }

    const rightSchema = rightTable._getSchema();
    // Generate unique alias using join counter
    const rightAlias = `${rightSchema.name}_${this.joinCounter}`;
    const newJoinCounter = this.joinCounter + 1;

    // Create mock for the current selection (left side)
    const mockRow = this._createMockRow();
    const mockLeftSelection = this.selectedRow(mockRow);

    // Create mock for the right table
    const mockRight = this.createMockRowForTable(rightSchema, rightAlias);

    // Evaluate the join condition
    const joinCondition = condition(mockLeftSelection as TSelection, mockRight as TRight);

    // Add the join to the list
    const updatedJoins = [...this.manualJoins, {
      type: 'INNER' as JoinType,
      table: rightSchema.name,
      alias: rightAlias,
      schema: rightSchema,
      condition: joinCondition,
    }];

    // Create a new selector that first applies the current selector, then the new selector
    const composedSelector = (row: any) => {
      const leftResult = this.selectedRow(row);
      const freshMockRight = this.createMockRowForTable(rightSchema, rightAlias);
      return selector(leftResult as TSelection, freshMockRight as TRight);
    };

    return new SelectQueryBuilder(
      this.schema,
      this.client,
      composedSelector,
      this.whereCond,
      this.limitValue,
      this.offsetValue,
      this.orderByFields,
      this.executor,
      updatedJoins,
      newJoinCounter,
      this.isDistinct,
      this.schemaRegistry,
      this.ctes,
      this.collectionStrategy,
      this.chainId,
      this.lateralSets,
      this.lateralNavigations
    ) as SelectQueryBuilder<UnwrapSelection<TNewSelection>>;
  }

  /**
   * Join a set-returning function to every row — `CROSS JOIN LATERAL <call> AS "<alias>"(<columns>)`,
   * after the FROM table and its navigation joins, before the WHERE — and project the rows it
   * multiplies into. `source` reads the row (a column, a navigation's column: the function's argument
   * is correlated to it); `selector` reads the row and the set's row (`set.value`, `set.key`, …), whose
   * columns read back as the driver delivers them. A row whose set is empty (NULL, `[]`) drops out, as
   * a CROSS JOIN drops it. The query stays a query of this table: `where`, `orderBy`, `groupBy` (a
   * grouping by an expression of the set wraps the joined rows as usual), `count()`, `asSubquery()`.
   *
   * @example
   * db.logs
   *   .where(l => isNotNull(l.breakdown))
   *   .crossJoinLateral(l => jsonbArrayElements(l.breakdown), (l, entry) => ({
   *     slotId: l.slotId,
   *     category: castAsInt(jsonbPathText(entry.value, 'category')),
   *     count: castAsInt(jsonbPathText(entry.value, 'count')),
   *   }), 'entry')
   *   .groupBy(r => ({ slotId: r.slotId, category: r.category }))
   *   .select(g => ({ slotId: g.key.slotId, category: g.key.category, net: castAsInt(g.sum(r => r.count)) }))
   */
  crossJoinLateral<TSetRow extends Record<string, unknown>, TNewSelection>(
    source: (row: TSelection) => SetReturningFunction<TSetRow>,
    selector: (row: TSelection, set: SetRow<TSetRow>) => TNewSelection,
    alias: string
  ): SelectQueryBuilder<UnwrapSelection<TNewSelection>> {
    assertExplicitAlias(alias, 'crossJoinLateral()');

    // The set's columns render under the alias: it must name nothing else of the statement
    if (
      alias === this.schema.name
      || Object.prototype.hasOwnProperty.call(this.schema.relations, alias)
      || this.manualJoins.some(join => join.alias === alias)
      || this.ctes.some(cte => cte.name === alias)
      || this.lateralSets.some(join => join.alias === alias)
    ) {
      throw new Error(
        `crossJoinLateral(): the alias "${alias}" already names the table, a navigation, a join or a CTE of this query — pick another`
      );
    }

    const mockRow = this._createMockRow();
    const set = source(this.selectedRow(mockRow) as TSelection);

    if (!(set instanceof SetReturningFunction)) {
      throw new Error('crossJoinLateral(): the source must return a set-returning function — unnest(…), unnestZip(…), jsonbArrayElements(…), jsonbEachText(…)');
    }

    // The set's row belongs to this query's chain: a query nested in the projection reads it as a correlation
    const setRow = createSetRow(set, alias, this.chainId);
    const composedSelector = (row: any) => selector(this.selectedRow(row) as TSelection, setRow);

    return new SelectQueryBuilder(
      this.schema,
      this.client,
      composedSelector,
      this.whereCond,
      this.limitValue,
      this.offsetValue,
      this.orderByFields,
      this.executor,
      this.manualJoins,
      this.joinCounter,
      this.isDistinct,
      this.schemaRegistry,
      this.ctes,
      this.collectionStrategy,
      this.chainId,
      [...this.lateralSets, { set, alias }],
      this.lateralNavigations
    ) as SelectQueryBuilder<UnwrapSelection<TNewSelection>>;
  }

  /**
   * The refs the lateral sets' functions read from this query's rows (their arguments) — joined and
   * planned like the projection's.
   */
  private lateralSetArgumentRefs(): FieldRef[] {
    return lateralSetRefs(this.lateralSets);
  }

  /**
   * `\nCROSS JOIN LATERAL …` for every lateral set, rendered in the statement's parameter sequence.
   */
  private lateralSetJoinsClause(context: QueryContext): string {
    if (this.lateralSets.length === 0) {
      return '';
    }

    const buildContext: SqlBuildContext = {
      paramCounter: context.paramCounter,
      params: context.allParams,
      placeholders: context.placeholders,
      hoistedCteNames: context.hoistedCteNames,
    };
    // The joins render before the sets: one whose ON reads a set is refused
    const sql = lateralSetJoinsSql(this.lateralSets, buildContext, this.manualJoins);
    context.paramCounter = buildContext.paramCounter;

    if (buildContext.placeholders) {
      context.placeholders = buildContext.placeholders;
    }

    return sql;
  }

  /**
   * Create mock row for a specific table/alias (for joins)
   */
  private createMockRowForTable(schema: TableSchema, alias: string): any {
    return createJoinedTableMockRow(schema, alias, this.schemaRegistry);
  }

  /**
   * Whether a projected value is a row of OURS projected whole — a navigation row (`p.user`), the
   * root row itself — which renders as its columns, flattened like a nested object's, and reads back
   * as the object of them. A row of an enclosing query (a correlation) is not ours to render.
   */
  private isFlattenedNavigationRow(value: unknown): boolean {
    if (!isReferenceMockRow(value)) {
      return false;
    }

    const firstKey = findFirstGetterKey(value as object);

    return firstKey !== undefined && !isForeignChainRef((value as any)[firstKey], this.chainId);
  }

  /**
   * Create mock row for a subquery result (for subquery joins)
   * The subquery result type defines the shape - we create FieldRefs for each property
   */
  private createMockRowForSubquery<TSubqueryResult>(alias: string, subquery?: Subquery<TSubqueryResult, 'table'>): TSubqueryResult {
    const mock: any = {};

    // Get selection metadata from subquery if available
    const selectionMetadata = subquery?.getSelectionMetadata();

    // We need to infer the structure from TSubqueryResult
    // Since we can't iterate over a type at runtime, we create a proxy that
    // returns FieldRefs for any property access — each carrying how its column reads
    // (see projectedColumnRef)
    return new Proxy(mock, {
      get(_target, prop: string | symbol) {
        if (typeof prop === 'symbol') return undefined;

        return projectedValueRef(prop, alias, selectionMetadata ? selectionMetadata[prop] : undefined);
      },
      has() {
        return true; // All properties "exist"
      },
      ownKeys() {
        return []; // We don't know the keys ahead of time
      },
      getOwnPropertyDescriptor() {
        return {
          enumerable: true,
          configurable: true,
        };
      }
    }) as TSubqueryResult;
  }

  /**
   * Create a mock row for CTE columns
   */
  private createMockRowForCte<TCteColumns extends Record<string, any>>(cte: DbCte<TCteColumns>): TCteColumns {
    return createCteMockRow(cte, this.chainId);
  }

  /**
   * Select distinct rows
   */
  selectDistinct<TNewSelection>(selector: (row: TSelection) => TNewSelection): SelectQueryBuilder<TNewSelection> {
    const composedSelector = (row: any) => this.selectFromRow(row, selector);

    return new SelectQueryBuilder(
      this.schema,
      this.client,
      composedSelector,
      this.whereCond,
      this.limitValue,
      this.offsetValue,
      this.orderByFields,
      this.executor,
      this.manualJoins,
      this.joinCounter,
      true,  // Set isDistinct to true
      this.schemaRegistry,
      this.ctes,
      this.collectionStrategy,
      this.chainId,
      this.lateralSets,
      this.lateralNavigations
    );
  }

  /**
   * Get minimum value from the query
   */
  async min<TResult = TSelection>(selector?: (row: TSelection) => TResult): Promise<TResult | null> {
    const context: QueryContext = {
      ctes: new Map(),
      cteCounter: 0,
      useJsonArrayAggregation: !this.client.supportsBinaryArrayResults(),
      paramCounter: 1,
      allParams: [],
      executor: this.executor,
    };

    // If selector is provided, apply it to determine the field
    let fieldToAggregate: any;
    if (selector) {
      const mockRow = this._createMockRow();
      const mockSelection = this.selectedRow(mockRow);
      fieldToAggregate = selector(mockSelection as TSelection);
    } else {
      // No selector - use the current selection
      const mockRow = this._createMockRow();
      fieldToAggregate = materializeMockSelection(this.selector(mockRow));
    }

    // Build aggregation query
    const { sql, params } = this.buildAggregationQuery('MIN', fieldToAggregate, context);

    // Execute
    const result = this.executor
      ? await this.executor.query(sql, params)
      : await this.client.query(sql, params);

    return result.rows[0]?.result ?? null;
  }

  /**
   * Get maximum value from the query
   */
  async max<TResult = TSelection>(selector?: (row: TSelection) => TResult): Promise<TResult | null> {
    const context: QueryContext = {
      ctes: new Map(),
      cteCounter: 0,
      useJsonArrayAggregation: !this.client.supportsBinaryArrayResults(),
      paramCounter: 1,
      allParams: [],
      executor: this.executor,
    };

    // If selector is provided, apply it to determine the field
    let fieldToAggregate: any;
    if (selector) {
      const mockRow = this._createMockRow();
      const mockSelection = this.selectedRow(mockRow);
      fieldToAggregate = selector(mockSelection as TSelection);
    } else {
      // No selector - use the current selection
      const mockRow = this._createMockRow();
      fieldToAggregate = materializeMockSelection(this.selector(mockRow));
    }

    // Build aggregation query
    const { sql, params } = this.buildAggregationQuery('MAX', fieldToAggregate, context);

    // Execute
    const result = this.executor
      ? await this.executor.query(sql, params)
      : await this.client.query(sql, params);

    return result.rows[0]?.result ?? null;
  }

  /**
   * Get sum of values from the query
   */
  async sum<TResult = TSelection>(selector?: (row: TSelection) => TResult): Promise<TResult | null> {
    const context: QueryContext = {
      ctes: new Map(),
      cteCounter: 0,
      useJsonArrayAggregation: !this.client.supportsBinaryArrayResults(),
      paramCounter: 1,
      allParams: [],
      executor: this.executor,
    };

    // If selector is provided, apply it to determine the field
    let fieldToAggregate: any;
    if (selector) {
      const mockRow = this._createMockRow();
      const mockSelection = this.selectedRow(mockRow);
      fieldToAggregate = selector(mockSelection as TSelection);
    } else {
      // No selector - use the current selection
      const mockRow = this._createMockRow();
      fieldToAggregate = materializeMockSelection(this.selector(mockRow));
    }

    // Build aggregation query
    const { sql, params } = this.buildAggregationQuery('SUM', fieldToAggregate, context);

    // Execute
    const result = this.executor
      ? await this.executor.query(sql, params)
      : await this.client.query(sql, params);

    return result.rows[0]?.result ?? null;
  }

  /**
   * Get count of rows from the query
   */
  async count(): Promise<number> {
    const context: QueryContext = {
      ctes: new Map(),
      cteCounter: 0,
      useJsonArrayAggregation: !this.client.supportsBinaryArrayResults(),
      paramCounter: 1,
      allParams: [],
      executor: this.executor,
    };

    const { sql, params } = this.buildAggregateStatement(context, 'count');

    const result = this.executor
      ? await this.executor.query(sql, params)
      : await this.client.query(sql, params);

    return parseInt(result.rows[0]?.count ?? '0', 10);
  }

  /**
   * Execute query and return results with total count using COUNT(*) OVER().
   * Useful for pagination - gets data and total count in a single query.
   */
  async countOver(): Promise<{ data: ResolveCollectionResults<TSelection>[]; totalCount: number }> {
    this._includeCountOver = true;
    try {
      const options = this.executor?.getOptions();
      const tracer = options?.traceTime ? new TimeTracer(true, options.logger) : TimeTracer.OFF;

      tracer.startPhase('queryBuild');

      const context: QueryContext = tracer.trace('createContext', () => ({
        ctes: new Map(),
        cteCounter: 0,
        useJsonArrayAggregation: !this.client.supportsBinaryArrayResults(),
        jsonArrayProjection: !this.client.supportsBinaryArrayResults(),
        paramCounter: 1,
        allParams: [],
        collectionStrategy: this.collectionStrategy,
        executor: this.executor,
      }));

      const mockRow = tracer.trace('createMockRow', () => this._createMockRow());
      const selectionResult = tracer.trace('evaluateSelector', () => materializeMockSelection(this.selector(mockRow)));
      // COUNT(*) OVER() is computed before a set-returning projection value multiplies the rows
      this.assertCountableProjection('countOver', selectionResult);

      const { sql, params, nestedPaths } = tracer.trace('buildQuery', () => this.buildStatement(selectionResult, context));
      tracer.endPhase();

      tracer.startPhase('queryExecution');
      const result = await tracer.traceAsync('executeQuery', async () =>
        this.executor
          ? await this.executor.query(sql, params)
          : await this.client.query(sql, params),
        { rowCount: 'pending' }
      );
      tracer.endPhase();

      // Extract totalCount from first raw row before transformation
      // PostgreSQL COUNT() OVER() returns bigint (string in pg driver)
      const totalCount = result.rows.length > 0 ? parseInt(result.rows[0].__countOver ?? '0', 10) : 0;

      // Strip __countOver from raw rows before processing
      for (const row of result.rows) {
        delete row.__countOver;
      }

      if (this.executor?.getOptions().rawResult) {
        return { data: result.rows, totalCount };
      }

      tracer.startPhase('resultProcessing');
      let rows = result.rows;
      if (nestedPaths.size > 0) {
        rows = tracer.trace('reconstructNestedObjects', () =>
          this.reconstructNestedRows(rows, nestedPaths),
          { rowCount: rows.length }
        );
      }

      const data = tracer.trace('transformResults', () =>
        this.transformResults(rows, selectionResult),
        { rowCount: rows.length }
      );
      tracer.endPhase();

      tracer.logSummary(data.length);

      return { data: data as any, totalCount };
    } finally {
      this._includeCountOver = false;
    }
  }

  /**
   * Check if any rows match the query
   * More efficient than count() > 0 as it can stop after finding one row
   */
  async exists(): Promise<boolean> {
    const context: QueryContext = {
      ctes: new Map(),
      cteCounter: 0,
      useJsonArrayAggregation: !this.client.supportsBinaryArrayResults(),
      paramCounter: 1,
      allParams: [],
      executor: this.executor,
    };

    const { sql, params } = this.buildAggregateStatement(context, 'exists');

    const result = this.executor
      ? await this.executor.query(sql, params)
      : await this.client.query(sql, params);

    return result.rows[0]?.exists === true;
  }

  /**
   * Combine this query with another using UNION (removes duplicates)
   *
   * @param query Another SelectQueryBuilder with compatible selection type
   * @returns A UnionQueryBuilder for further chaining
   *
   * @example
   * ```typescript
   * const result = await db.users
   *   .select(u => ({ id: u.id, name: u.name }))
   *   .union(db.customers.select(c => ({ id: c.id, name: c.name })))
   *   .orderBy(r => r.name)
   *   .toList();
   * ```
   */
  union(query: SelectQueryBuilder<TSelection>): UnionQueryBuilder<TSelection> {
    const unionBuilder = new UnionQueryBuilder<TSelection>(this, this.client, this.executor);
    return unionBuilder.union(query);
  }

  /**
   * Combine this query with another using UNION ALL (keeps all rows including duplicates)
   *
   * @param query Another SelectQueryBuilder with compatible selection type
   * @returns A UnionQueryBuilder for further chaining
   *
   * @example
   * ```typescript
   * // UNION ALL is faster than UNION as it doesn't need to remove duplicates
   * const allLogs = await db.errorLogs
   *   .select(l => ({ timestamp: l.createdAt, message: l.message }))
   *   .unionAll(db.infoLogs.select(l => ({ timestamp: l.createdAt, message: l.message })))
   *   .orderBy(r => r.timestamp)
   *   .toList();
   * ```
   */
  unionAll(query: SelectQueryBuilder<TSelection>): UnionQueryBuilder<TSelection> {
    const unionBuilder = new UnionQueryBuilder<TSelection>(this, this.client, this.executor);
    return unionBuilder.unionAll(query);
  }

  /**
   * Build SQL for use in UNION queries (without ORDER BY, LIMIT, OFFSET)
   * @internal Used by UnionQueryBuilder
   */
  buildUnionSql(context: SqlBuildContext, selection?: () => any): string {
    const queryContext: QueryContext = {
      ctes: new Map(),
      cteCounter: 0,
      useJsonArrayAggregation: context.useJsonArrayAggregation ?? !this.client.supportsBinaryArrayResults(),
      // The union decides: a UNION ALL leg's values reach the driver as they are, a compared leg's do not
      jsonArrayProjection: context.jsonArrayProjection === true,
      paramCounter: context.paramCounter,
      allParams: context.params,
      collectionStrategy: this.collectionStrategy,
      executor: this.executor,
      // CTEs the union already declared ahead of the whole statement — this leg
      // must not re-declare them (nor re-push their params).
      hoistedCteNames: context.hoistedCteNames,
    };

    const selectionResult = selection === undefined ? this._evaluateUnionLeg() : selection();

    // Build query without ORDER BY, LIMIT, OFFSET for union component
    const { sql, nestedPaths } = this.buildQueryCore(selectionResult, queryContext, false);

    // Update context's param counter
    context.paramCounter = queryContext.paramCounter;

    // Stash the rich metadata (nestedPaths + selection) so UnionQueryBuilder
    // can post-process the result rows (reconstructNestedObjects +
    // transformResults for collection projections). buildUnionSql is always
    // called by UnionQueryBuilder synchronously immediately before the union
    // SQL is executed, so this is safe — no concurrency. The fields are
    // refreshed on every call; `_lastUnionMetadata` is the contract.
    this._lastUnionMetadata = {
      nestedPaths,
      selectionResult,
    };

    return sql;
  }

  /** The selection a union builds this leg with. @internal */
  _evaluateUnionLeg(): any {
    return materializeMockSelection(this.selector(this._createMockRow()));
  }

  /** Writes down what this leg of a union renders, see StatementShape. @internal */
  _writeUnionLeg(shape: StatementShape, selection: () => any): void {
    const typedConstants = shape.typedConstants;
    shape.typedConstants = false;
    shape.atom(this.client.supportsBinaryArrayResults());
    this._writeShape(shape, selection);
    shape.typedConstants = typedConstants;
    shape.reads({
      _readPlan: () => this._lastUnionMetadata?.nestedPaths,
      _adoptReadPlan: plan => {
        this._lastUnionMetadata = {
          nestedPaths: plan as Set<string>,
          get selectionResult() {
            return selection();
          },
        };
      },
    });
  }

  /**
   * Metadata captured by the most recent `buildUnionSql` invocation. Used by
   * `UnionQueryBuilder.toList()` to drive `reconstructNestedObjects` and
   * `transformResults` on the union result. Cleared after each consume.
   * @internal
   */
  private _lastUnionMetadata?: {
    nestedPaths: Set<string>;
    selectionResult: any;
  };

  /**
   * Read (and consume) the metadata captured by the most recent
   * `buildUnionSql` call. Internal contract with `UnionQueryBuilder`.
   * @internal
   */
  _consumeUnionMetadata(): { nestedPaths: Set<string>; selectionResult: any } | undefined {
    const meta = this._lastUnionMetadata;
    this._lastUnionMetadata = undefined;
    return meta;
  }

  /**
   * Apply the standard post-fetch result transformation to the raw rows
   * returned by a UNION execution. Combines `reconstructNestedObjects` (for
   * `__nested__<path>` columns produced by nested-object projections) with
   * `transformResults` (for collection projections, scalar mappers, FieldRef
   * mappers, etc.). Used exclusively by `UnionQueryBuilder.toList()`.
   * @internal
   */
  _applyUnionPostProcessing(rows: any[], meta: { nestedPaths: Set<string>; selectionResult: any }): TSelection[] {
    let processed = rows;
    if (meta.nestedPaths.size > 0) {
      processed = this.reconstructNestedRows(rows, meta.nestedPaths);
    }
    // Every leg's rows go through the FIRST leg's selection here: a literal is read from its row,
    // as each leg projects its own
    return this.transformResults(processed, meta.selectionResult, true);
  }

  /**
   * Create a future query that will be executed later.
   * Use with FutureQueryRunner.runAsync() for batch execution.
   *
   * @returns A FutureQuery that can be executed individually or in a batch
   *
   * @example
   * ```typescript
   * const q1 = db.users.select(u => ({ id: u.id, name: u.username })).future();
   * const q2 = db.posts.select(p => ({ title: p.title })).future();
   *
   * // Execute in a single roundtrip
   * const [users, posts] = await FutureQueryRunner.runAsync([q1, q2]);
   * ```
   */
  future(): FutureQuery<ResolveCollectionResults<TSelection>> {
    const context: QueryContext = {
      ctes: new Map(),
      cteCounter: 0,
      useJsonArrayAggregation: !this.client.supportsBinaryArrayResults(),
      jsonArrayProjection: !this.client.supportsBinaryArrayResults(),
      paramCounter: 1,
      allParams: [],
      collectionStrategy: this.collectionStrategy,
      executor: this.executor,
    };

    const mockRow = this._createMockRow();
    const selectionResult = materializeMockSelection(this.selector(mockRow));
    const { sql, params, nestedPaths } = this.buildStatement(selectionResult, context);

    // Create transform function that captures current state
    const transformFn = (rows: any[]): ResolveCollectionResults<TSelection>[] => {
      if (rows.length === 0) return [];

      // Reconstruct nested objects if needed
      let processedRows = rows;
      if (nestedPaths.size > 0) {
        processedRows = this.reconstructNestedRows(rows, nestedPaths);
      }

      return this.transformResults(processedRows, selectionResult) as ResolveCollectionResults<TSelection>[];
    };

    const future = new FutureQuery<ResolveCollectionResults<TSelection>>(
      sql,
      params,
      transformFn,
      this.client,
      this.executor
    );
    future._batchMeta = this.buildBatchMeta(selectionResult, nestedPaths.size > 0);

    return future;
  }

  /**
   * Create a future query that returns a single result or null.
   * Use with FutureQueryRunner.runAsync() for batch execution.
   *
   * @returns A FutureSingleQuery that resolves to a single result or null
   *
   * @example
   * ```typescript
   * const q1 = db.users.where(u => eq(u.id, 1)).select(u => u).futureFirstOrDefault();
   * const q2 = db.posts.where(p => eq(p.id, 5)).select(p => p).futureFirstOrDefault();
   *
   * const [user, post] = await FutureQueryRunner.runAsync([q1, q2]);
   * // user: User | null
   * // post: Post | null
   * ```
   */
  futureFirstOrDefault(): FutureSingleQuery<ResolveCollectionResults<TSelection>> {
    // Apply LIMIT 1 for efficiency
    const originalLimit = this.limitValue;
    this.limitValue = 1;

    const context: QueryContext = {
      ctes: new Map(),
      cteCounter: 0,
      useJsonArrayAggregation: !this.client.supportsBinaryArrayResults(),
      jsonArrayProjection: !this.client.supportsBinaryArrayResults(),
      paramCounter: 1,
      allParams: [],
      collectionStrategy: this.collectionStrategy,
      executor: this.executor,
    };

    const mockRow = this._createMockRow();
    const selectionResult = materializeMockSelection(this.selector(mockRow));
    const { sql, params, nestedPaths } = this.buildStatement(selectionResult, context);

    // Restore original limit
    this.limitValue = originalLimit;

    // Create transform function
    const transformFn = (rows: any[]): ResolveCollectionResults<TSelection>[] => {
      if (rows.length === 0) return [];

      let processedRows = rows;
      if (nestedPaths.size > 0) {
        processedRows = this.reconstructNestedRows(rows, nestedPaths);
      }

      return this.transformResults(processedRows, selectionResult) as ResolveCollectionResults<TSelection>[];
    };

    const future = new FutureSingleQuery<ResolveCollectionResults<TSelection>>(
      sql,
      params,
      transformFn,
      this.client,
      this.executor
    );
    future._batchMeta = this.buildBatchMeta(selectionResult, nestedPaths.size > 0);

    return future;
  }

  /**
   * Create a future query that returns a count.
   * Use with FutureQueryRunner.runAsync() for batch execution.
   *
   * @returns A FutureCountQuery that resolves to a number
   *
   * @example
   * ```typescript
   * const q1 = db.users.futureCount();
   * const q2 = db.posts.futureCount();
   * const q3 = db.comments.where(c => eq(c.isPublished, true)).futureCount();
   *
   * const [userCount, postCount, commentCount] = await FutureQueryRunner.runAsync([q1, q2, q3]);
   * ```
   */
  futureCount(): FutureCountQuery {
    const context: QueryContext = {
      ctes: new Map(),
      cteCounter: 0,
      useJsonArrayAggregation: !this.client.supportsBinaryArrayResults(),
      paramCounter: 1,
      allParams: [],
      executor: this.executor,
    };

    const { sql, params } = this.buildAggregateStatement(context, 'count');

    const future = new FutureCountQuery(sql, params, this.client, this.executor);
    future._batchMeta = { hasNestedPaths: false };

    return future;
  }

  /**
   * How this query's rows travel through a QueryBatch json_agg envelope (see FutureBatchMeta): which
   * values the batch sends as their text alongside the row (always, or when their runtime type needs it)
   * for the client to parse as its driver does, and which declared columns it revives from their JSON
   * form as it always did. Returns metadata without a reviver when no column needs revival.
   * @internal
   */
  private buildBatchMeta(selection: any, hasNestedPaths: boolean, forcedRuntime?: ReadonlySet<string>): FutureBatchMeta {
    const revivals: Array<{ key: string; revive: (value: any) => any }> = [];
    const textColumns: string[] = [];
    const runtimeTyped: string[] = [];
    const scalar = isScalarSelection(selection);
    // A selector returning one column: its row key is the column's name (see transformResults). One
    // returning one expression leaves its column for PostgreSQL to name: the batch names it
    const scalarExpression = scalar && !('__dbColumnName' in selection);
    const revivalSelection = scalar
      ? { [scalarExpression ? BATCH_SINGLE_EXPRESSION_ALIAS : (selection as FieldRef).__dbColumnName]: selection }
      : selection;
    this.collectJsonRowRevivals(revivalSelection, undefined, {
      revivals,
      textColumns,
      runtimeTyped,
      forcedRuntime,
      customOids: this.client.customParsedTypeOids(),
    });

    return {
      hasNestedPaths,
      jsonRevivals: revivals.length === 0 ? undefined : revivals,
      textColumns: textColumns.length > 0 ? textColumns : undefined,
      runtimeTypedColumns: runtimeTyped.length > 0 ? runtimeTyped : undefined,
      // The batch addresses the one expression's column by name when it sends its text
      columnAlias: scalarExpression && (runtimeTyped.length > 0 || textColumns.length > 0) ? BATCH_SINGLE_EXPRESSION_ALIAS : undefined,
    };
  }

  /**
   * How one selected value travels through a QueryBatch — see collectJsonRowRevivals:
   * - `runtime`: sent as its text when its runtime type needs it (see FutureBatchMeta.runtimeTypedColumns)
   *   — an expression that declares no read type (a helper such as `dateTrunc()` / `castAsDate()` /
   *   `castAsBigInt()` / `coalesce()` / `lower()`, a raw `sql`, an `agg.min` / `agg.max`), a mapped
   *   expression (`mapWith()`: its mapper then gets what the client delivers standalone), a scalar
   *   subquery of such a value, a collection's MIN / MAX; and a value of a DECLARED type the batch cannot
   *   carry as the drivers deliver it (see needsClientParse) that is new to the batch — a column of a CTE,
   *   a table subquery, a set or a manually joined table, a read-typed expression (`withReadType`), a
   *   column of a type other than those below;
   * - `text`: sent as its text always — a declared int8 / numeric column (`bigint`, `numeric`, `decimal`);
   * - `declared`: revived from its JSON form as a batch always revived it — a declared `timestamp`,
   *   `timestamptz`, `date` or `bytea` column of this query's table or a navigation (see jsonColumnDelivery);
   * - `plain`: a value of a declared type JSON carries as the drivers deliver it (integer, text, …) — as it is;
   * - `keep`: travels as it always did — a projected condition, a numeric-result helper
   *   (`agg.count` / `sum` / `avg`, `round()`, a numeric `literal()` — read the same from text and from
   *   a JSON number), a collection's COUNT / SUM / EXISTS, a collection, a withAggregation list, a
   *   non-scalar subquery;
   * - `nested`: a nested object (or a navigation row projected whole), whose values are walked;
   * - `undefined`: a value the batch knows nothing of (a literal, a column it cannot resolve) — as it is.
   */
  private batchTransportOf(value: unknown, customOids: readonly number[]): BatchTransport | 'nested' | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Date) {
      return undefined;
    }

    const ref = value as any;
    // A value of a declared type new to the batch: its text when the client has to parse it
    const typed = (sqlType: string): BatchTransport =>
      (needsClientParse(sqlType, customOids) ? { kind: 'runtime', sqlType } : { kind: 'plain', sqlType });

    if ('__cteKind' in ref || ref.__setColumn === true) {
      if (ref.__isAggregationArray) {
        return KEEP_TRANSPORT;
      }

      const mapper = fromDriverMapper(ref.__mapper) ?? (typeof ref.getMapper === 'function' ? fromDriverMapper(ref.getMapper()) : undefined);

      if (ref.__cteKind === 'expression' && isCustomReadMapper(mapper)) {
        // A mapped expression: as a mapped expression of this query travels
        return isNumberResultMapper(mapper) ? KEEP_TRANSPORT : RUNTIME_TRANSPORT;
      }

      if (ref.__jsonList === true) {
        // A collection's toList() the body projected: its json list, as JSON carries it
        return typed('json');
      }

      if (ref.__tableColumn === true) {
        // A declared date / timestamp / bytea column of a table the body reads: revived from its JSON form as
        // that table's own column is — where the revival gives what this client's driver gives
        const declared = declaredColumnTransport(this.client, ref.__sqlType, isCustomReadMapper(mapper), customOids);

        if (declared !== undefined) {
          return declared;
        }
      }

      // A column — or an expression column read as a type (withReadType) — typed by what it declares;
      // anything else only PostgreSQL knows the type of
      return typeof ref.__sqlType === 'string' ? typed(ref.__sqlType) : RUNTIME_TRANSPORT;
    }

    if ('__fieldName' in ref) {
      const config = this.resolveFieldColumnConfig(ref);
      const sqlType = config?.type;

      if (sqlType === undefined) {
        return undefined;
      }

      if (ref.__manualJoin === true) {
        // A manually joined table's column is new to the batch: as the client parses it
        return typed(sqlType);
      }

      // A column of this query's table or a navigation's: as a batch always sent it — a date / timestamp /
      // bytea revived from its JSON form, an int8 / numeric as its text
      switch (sqlType) {
        case 'timestamp':
        case 'timestamptz':
        case 'date':
        case 'bytea':
          return { kind: 'declared', sqlType, hasMapper: isCustomReadMapper(config!.mapper) };
        case 'bigint':
        case 'numeric':
        case 'decimal':
          return { kind: 'text', sqlType };
        default:
          return typed(sqlType);
      }
    }

    if (value instanceof SqlFragment) {
      const mapper = value.getMapper();

      if (isCustomReadMapper(mapper)) {
        return isNumberResultMapper(mapper) ? KEEP_TRANSPORT : RUNTIME_TRANSPORT;
      }

      const readType = value.getReadType();

      if (readType !== undefined) {
        // Read as a column of the type it declares (withReadType)
        return typed(readType);
      }

      const root = projectedValueRoot(value);

      // A condition projected as a value (asBoolean): a boolean, which JSON carries as the driver does
      return root instanceof WhereConditionBase && !(root instanceof SqlFragment) ? KEEP_TRANSPORT : RUNTIME_TRANSPORT;
    }

    if (value instanceof Subquery) {
      if (!value.isScalar()) {
        return KEEP_TRANSPORT;
      }

      const read = value.getScalarRead();

      if (isCustomReadMapper(read?.mapper)) {
        return isNumberResultMapper(read?.mapper) ? KEEP_TRANSPORT : RUNTIME_TRANSPORT;
      }

      return read?.readType !== undefined ? typed(read.readType) : RUNTIME_TRANSPORT;
    }

    if (value instanceof CollectionQueryBuilder) {
      const aggregation = value.isScalarAggregation() ? value.getAggregationType() : undefined;

      return aggregation === 'MIN' || aggregation === 'MAX' ? RUNTIME_TRANSPORT : KEEP_TRANSPORT;
    }

    // Recurse only into plain object literals — the nested-object projections
    // tryBuildFlatNestedSelect flattens. Class instances (collections, SqlFragment,
    // Subquery) and collection-result markers must not be walked. Reference mock rows inherit their
    // getters from a shared prototype (see createMockTargetRow) yet are walked like plain objects.
    const proto = Object.getPrototypeOf(value);

    return (proto === Object.prototype || proto === null || isReferenceMockRow(value)) && !('__collectionResult' in value)
      ? 'nested'
      : undefined;
  }

  /**
   * Walk a selection — including nested-object projections — collecting how each value travels,
   * keyed by the FLAT column alias it is delivered under: top-level keys as-is, nested leaves under the
   * `__nested__<path>__<leaf>` path-encoded alias that tryBuildFlatNestedSelect emits (revival runs
   * BEFORE nested reconstruction, so it must target the flat row shape). A flat alias in `forcedRuntime` —
   * a UNION column whose legs declare different types — is runtime-typed whatever this selection's value
   * is (PostgreSQL resolves the union's type).
   * @internal
   */
  private collectJsonRowRevivals(
    selection: any,
    pathPrefix: string | undefined,
    into: {
      revivals: Array<{ key: string; revive: (value: any) => any }>;
      textColumns: string[];
      runtimeTyped: string[];
      forcedRuntime?: ReadonlySet<string>;
      customOids: readonly number[];
    }
  ): void {
    for (const key in selection) {
      const flatKey = pathPrefix ? `${pathPrefix}__${key}` : key;
      const transport = this.batchTransportOf(selection[key], into.customOids);

      if (transport === 'nested') {
        this.collectJsonRowRevivals(selection[key], pathPrefix ? flatKey : `__nested__${key}`, into);
        continue;
      }

      if (into.forcedRuntime?.has(flatKey) || transport?.kind === 'runtime') {
        into.runtimeTyped.push(flatKey);
      } else if (transport?.kind === 'text') {
        into.textColumns.push(flatKey);
      } else if (transport?.kind === 'declared') {
        const revive = jsonColumnDelivery(transport.sqlType, transport.hasMapper)?.revive;

        if (revive) {
          into.revivals.push({ key: flatKey, revive });
        }
      }
    }
  }

  /**
   * Union-leg hook: builds the full batch metadata (reviver + text-sent column
   * aliases) for a previously consumed union selection so
   * UnionQueryBuilder.future() can attach it. Same mechanics as the standalone
   * future factories. `forcedRuntime`: the flat aliases whose legs declare
   * different types (see _batchTypeSignatures) — typed by the union's type.
   * @internal
   */
  _buildUnionBatchMeta(selectionResult: any, hasNestedPaths: boolean, forcedRuntime?: ReadonlySet<string>): FutureBatchMeta {
    return this.buildBatchMeta(selectionResult, hasNestedPaths, forcedRuntime);
  }

  /**
   * Union-leg hook: what this leg declares for each flat alias of its selection, as a comparable
   * signature — `declared:<type>` (the type as the batch knows it: `date`, `timestamp`, `bigint`,
   * `numeric`, …, the type's name for another type it sends as text, or `plain` for a type JSON carries
   * as the drivers deliver it — integer, text, boolean), `runtime` (only PostgreSQL knows it), `keep` (a
   * value that travels as it is), `value` (a literal). A UNION column whose legs' signatures differ has
   * the type PostgreSQL resolves for the union — which no one leg declares: the batch sends it. Legs that
   * agree leave the union's envelope as it was.
   * @internal
   */
  _batchTypeSignatures(selectionResult: any): Map<string, string> {
    const signatures = new Map<string, string>();
    const scalar = isScalarSelection(selectionResult);
    const selection = scalar
      ? { [!('__dbColumnName' in selectionResult) ? BATCH_SINGLE_EXPRESSION_ALIAS : (selectionResult as FieldRef).__dbColumnName]: selectionResult }
      : selectionResult;
    const customOids = this.client.customParsedTypeOids();

    const walk = (values: any, pathPrefix: string | undefined): void => {
      for (const key in values) {
        const flatKey = pathPrefix ? `${pathPrefix}__${key}` : key;
        const transport = this.batchTransportOf(values[key], customOids);

        if (transport === 'nested') {
          walk(values[key], pathPrefix ? flatKey : `__nested__${key}`);
        } else if (transport === undefined) {
          signatures.set(flatKey, 'value');
        } else if (transport.kind === 'keep') {
          signatures.set(flatKey, 'keep');
        } else if (transport.sqlType === undefined) {
          signatures.set(flatKey, 'runtime');
        } else {
          const name = transport.sqlType.replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
          signatures.set(flatKey, `declared:${canonicalJsonColumnType(name) ?? (transport.kind === 'plain' ? 'plain' : name)}`);
        }
      }
    };

    walk(selection, undefined);

    return signatures;
  }

  /**
   * The declared type and mapper of a selected column, for a QueryBatch. A column of this
   * query's own table: its schema's column config (as the standalone read takes it). A column of
   * another table — a navigation's, a manually joined table's, also one of another context — carries its
   * own type and mapper, which the standalone read takes and which are therefore authoritative here too;
   * that table's schema, when the registry holds it, only fills in what the column does not carry (the
   * registry may not hold it, or map the same table otherwise).
   * @internal
   */
  private resolveFieldColumnConfig(fieldRef: any): { type?: string; mapper?: any } | undefined {
    const sourceTable = fieldRef.__sourceTable;

    if (!sourceTable || sourceTable === this.schema.name) {
      return columnConfigOf(this.schema, fieldRef.__fieldName);
    }

    const registered = columnConfigOf(this.schemaRegistry?.get(sourceTable), fieldRef.__fieldName);
    const type = typeof fieldRef.__sqlType === 'string' ? fieldRef.__sqlType : registered?.type;
    const mapper = '__mapper' in fieldRef ? fieldRef.__mapper : registered?.mapper;

    return type === undefined && mapper === undefined ? undefined : { type, mapper };
  }

  /**
   * Execute query and return results as array
   * Collection results are automatically resolved to arrays
   */
  async toList(): Promise<ResolveCollectionResults<TSelection>[]> {
    const options = this.executor?.getOptions();
    const tracer = options?.traceTime ? new TimeTracer(true, options.logger) : TimeTracer.OFF;

    // Query Build Phase
    tracer.startPhase('queryBuild');

    const context: QueryContext = tracer.trace('createContext', () => ({
      ctes: new Map(),
      cteCounter: 0,
      useJsonArrayAggregation: !this.client.supportsBinaryArrayResults(),
      jsonArrayProjection: !this.client.supportsBinaryArrayResults(),
      paramCounter: 1,
      allParams: [],
      collectionStrategy: this.collectionStrategy,
      executor: this.executor,
    }));

    // Analyze the selector to extract nested queries
    const mockRow = tracer.trace('createMockRow', () => this._createMockRow());
    const selectionResult = tracer.trace('evaluateSelector', () => materializeMockSelection(this.selector(mockRow)));

    // Check if we're using temp table strategy and have collections. A collection reading its
    // parent row beyond the relation key stays in the base query, where it renders as LATERAL
    // (see CollectionQueryBuilder.getOuterFieldRefs): an aggregate over temp-table parent ids
    // cannot see that row.
    const collections = tracer.trace('detectCollections', () => (this.collectionStrategy === 'temptable'
      ? this.detectCollections(selectionResult).filter(collection => !collection.builder.rendersLateral())
      : []));
    const useTempTableStrategy = collections.length > 0;

    tracer.endPhase();

    let results: any[];
    if (useTempTableStrategy) {
      for (const collection of collections) {
        this.assertJoinedCollectionStrategy(collection.builder, context);
      }

      // Its collections run as statements of their own, after the one executing a data-modifying CTE: one
      // that reads such a CTE is refused before anything runs (it used to be refused only once the
      // mutation had committed). Collections that never read it run as they always did
      if (this.ctes.some(cte => cte.dataModifying)) {
        this.assertTempTableCollectionsSkipMutations(collections, context);
      }

      // Two-phase execution for temp table strategy
      results = await this.executeWithTempTables(selectionResult, context, collections, tracer);
    } else {
      // Single-phase execution for JSONB strategy (current behavior)
      results = await this.executeSinglePhase(selectionResult, context, tracer);
    }

    // Log trace summary if tracing is enabled
    tracer.logSummary(results.length);

    return results;
  }

  /**
   * Refuses — before anything runs — a temp-table collection whose statement would read a data-modifying
   * CTE of this query: each collection runs as a statement of its own, after the one that executes the
   * CTE, where a nested read would have to declare (and run) it again. Each collection is built as that
   * statement — no statement-level CTE in scope — in its single-statement form, which builds the same
   * subqueries and runs nothing: a read of a data-modifying CTE shows as the nested declaration the build
   * refuses ({@link NestedDataModifyingCteError}). Any other build error is left to the run, as before.
   */
  private assertTempTableCollectionsSkipMutations(
    collections: Array<{ name: string; path: string[]; builder: CollectionQueryBuilder<any> }>,
    context: QueryContext
  ): void {
    for (const collection of collections) {
      const probe: QueryContext = {
        ctes: new Map(),
        cteCounter: 0,
        paramCounter: 1,
        allParams: [],
        collectionStrategy: context.collectionStrategy,
        executor: context.executor,
        useJsonArrayAggregation: context.useJsonArrayAggregation,
      };

      try {
        // Without parent ids a temp-table collection renders its single-statement (CTE) form
        collection.builder.buildCTE(probe);
      } catch (error) {
        if (!(error instanceof NestedDataModifyingCteError)) {
          continue;
        }

        if (!this.ctes.some(cte => cte.dataModifying && cte.name === error.cteName)) {
          // A data-modifying CTE the collection attaches itself: refused wherever it is nested
          throw error;
        }

        throw new Error(
          `The CTE "${error.cteName}" is data-modifying and the collection "${collection.name}" reads it: the temptable `
          + 'collection strategy runs the collections as statements of their own, after the one that executes it — run '
          + 'this query with the \'cte\' or \'lateral\' collection strategy'
        );
      }
    }
  }

  /**
   * Execute query using single-phase approach (JSONB/CTE strategy)
   */
  private async executeSinglePhase(selectionResult: any, context: QueryContext, tracer: TimeTracer): Promise<any[]> {
    // Build the query
    tracer.startPhase('queryBuild');
    const { sql, params, nestedPaths } = tracer.trace('buildQuery', () => this.buildStatement(selectionResult, context));
    tracer.endPhase();

    // Execute using executor if available, otherwise use client directly
    tracer.startPhase('queryExecution');
    const result = await tracer.traceAsync('executeQuery', async () =>
      this.executor
        ? await this.executor.query(sql, params)
        : await this.client.query(sql, params),
      { rowCount: 'pending' }
    );
    tracer.endPhase();

    // If rawResult is enabled, return raw rows without any processing
    if (this.executor?.getOptions().rawResult) {
      return result.rows;
    }

    // Reconstruct nested objects from flat row data (if any)
    tracer.startPhase('resultProcessing');
    let rows = result.rows;
    if (nestedPaths.size > 0) {
      rows = tracer.trace('reconstructNestedObjects', () =>
        this.reconstructNestedRows(rows, nestedPaths),
        { rowCount: rows.length }
      );
    }

    // Transform results
    const transformed = tracer.trace('transformResults', () =>
      this.transformResults(rows, selectionResult),
      { rowCount: rows.length }
    );
    tracer.endPhase();

    return transformed as any;
  }

  /**
   * Execute query using two-phase approach (temp table strategy)
   */
  private async executeWithTempTables(
    selectionResult: any,
    context: QueryContext,
    collections: Array<{ name: string; path: string[]; builder: CollectionQueryBuilder<any> }>,
    tracer: TimeTracer
  ): Promise<any[]> {
    // Build base selection (excludes collections, includes each collection's parent key)
    tracer.startPhase('queryBuild');
    const parentKeyAliases = new Map<CollectionQueryBuilder<any>, string>();
    const baseSelection = tracer.trace('buildBaseSelection', () =>
      this.buildBaseSelection(selectionResult, collections, parentKeyAliases)
    );
    const { sql: baseSql, params: baseParams, nestedPaths: baseNestedPaths } = tracer.trace('buildBaseQuery', () =>
      this.buildQuery(baseSelection, {
        ...context,
        ctes: new Map(), // Clear CTEs since we're not using them for collections
      })
    );
    tracer.endPhase();

    // The base rows' nested objects (and navigation rows) arrive as flattened path aliases: they are
    // rebuilt before the collections are merged into them. They used to stay flat — a nested object
    // came back without its columns, or not at all
    const rebuildNested = (rows: any[]): any[] =>
      baseNestedPaths.size === 0 ? rows : this.reconstructNestedRows(rows, baseNestedPaths);

    // Check if we can use fully optimized single-query approach
    // Requirements: PostgresClient with querySimpleMulti support AND no parameters in base query
    // AND every collection expressible by the naive per-collection SQL that
    // executeFullyOptimized emits (plain flat list over a single-column `id`
    // correlation). Anything richer — collection .where(), limit/offset, scalar
    // aggregations, firstOrDefault, toNumberList/toStringList, DISTINCT,
    // constant-FK (`__LIT:`) predicates, navigation paths, selectMany joins,
    // nested/fragment/mapped selector fields — must go through the two-phase
    // path, whose strategy builders handle those features. The naive SQL used
    // to silently drop them (e.g. a `.where()` filter on the collection).
    const canUseFullOptimization =
      this.client.supportsMultiStatementQueries() &&
      baseParams.length === 0 &&
      collections.length > 0 &&
      collections.every(c => this.isNaiveCollectionFastPathSafe(c.builder));

    if (canUseFullOptimization) {
      return this.executeFullyOptimized(baseSql, baseSelection, selectionResult, context, collections, tracer, rebuildNested);
    }

    // Legacy two-phase approach: execute base query first
    tracer.startPhase('queryExecution');
    const baseResult = await tracer.traceAsync('executeBaseQuery', async () =>
      this.executor
        ? await this.executor.query(baseSql, baseParams)
        : await this.client.query(baseSql, baseParams)
    );

    // If rawResult is enabled, return raw rows without any processing
    if (this.executor?.getOptions().rawResult) {
      tracer.endPhase();
      return baseResult.rows;
    }

    if (baseResult.rows.length === 0) {
      tracer.endPhase();
      return [];
    }

    // Phase 2: Execute collection aggregations using temp tables
    // For each collection, call buildCTE with the ids of ITS parents: the values of the parent key
    // buildBaseSelection selected for it (the root row's key, or the key of the navigation it hangs off)
    const collectionResults = new Map<string, Map<any, any>>();

    for (const collection of collections) {
      const builder = collection.builder;
      const keyAlias = parentKeyAliases.get(builder) ?? '__pk_id';
      const parentIds = baseResult.rows.map(row => row[keyAlias]);

      // Each aggregation runs as a statement of its own: its parameters are numbered from $1
      const collectionContext: QueryContext = {
        ctes: new Map(),
        cteCounter: context.cteCounter,
        paramCounter: 1,
        allParams: [],
        collectionStrategy: context.collectionStrategy,
        executor: context.executor,
        useJsonArrayAggregation: context.useJsonArrayAggregation,
      };

      // Call buildCTE with parent IDs - this will use the temp table strategy
      const aggResult = await tracer.traceAsync(`buildCTE:${collection.name}`, async () =>
        builder.buildCTE(collectionContext, this.client, parentIds)
      );
      context.cteCounter = collectionContext.cteCounter;

      // aggResult is a Promise<CollectionAggregationResult> for temp table strategy
      const result = await (aggResult as any as Promise<any>);

      // If the result has a tableName, it means temp tables were created and we need to query them
      if (result.tableName && !result.isCTE) {
        // Check if data was already fetched (multi-statement optimization)
        if (result.dataFetched && result.data) {
          // Data already fetched - use it directly
          collectionResults.set(collection.name, result.data);
        } else {
          // Temp table strategy (legacy) - query the aggregation table
          const aggQuery = `SELECT parent_id, data FROM ${result.tableName}`;
          const aggQueryResult = await tracer.traceAsync(`queryCollection:${collection.name}`, async () =>
            this.executor
              ? await this.executor.query(aggQuery, [])
              : await this.client.query(aggQuery, [])
          );

          // Cleanup temp tables if needed
          if (result.cleanupSql) {
            await this.client.query(result.cleanupSql);
          }

          // Index results by parent_id for merging
          const resultMap = new Map<number, any>();
          for (const row of aggQueryResult.rows) {
            resultMap.set(row.parent_id, row.data);
          }
          collectionResults.set(collection.name, resultMap);
        }
      } else {
        // CTE strategy (shouldn't happen in temp table mode, but handle it)
        throw new Error('Expected temp table result but got CTE');
      }
    }
    tracer.endPhase();

    // Phase 3: Merge base results with collection results
    tracer.startPhase('resultProcessing');
    const mergedRows = tracer.trace('mergeResults', () =>
      rebuildNested(baseResult.rows).map(baseRow => {
        const merged = { ...baseRow };
        for (const collection of collections) {
          const resultMap = collectionResults.get(collection.name);
          const parentId = baseRow[parentKeyAliases.get(collection.builder) ?? '__pk_id'];
          const rawData = parentId === null || parentId === undefined ? undefined : resultMap?.get(parentId);

          // Check if this is a single result (firstOrDefault) - return first item or null
          const isSingleResult = collection.builder.isSingleResult();
          let collectionData: any;

          if (isSingleResult) {
            // For single results, rawData might already be an object (from temp table strategy)
            // or might be an array (from other strategies) that we need to extract the first item from
            if (rawData === undefined || rawData === null) {
              collectionData = null;
            } else if (Array.isArray(rawData)) {
              collectionData = rawData.length > 0 ? rawData[0] : null;
            } else {
              // Already a single object
              collectionData = rawData;
            }
          } else {
            // For list results, ensure we return an array. A scalar aggregate of 0 (or false) is a value, not
            // a missing one: `||` read a `min()` / `max()` of 0 as null
            collectionData = rawData ?? this.getDefaultValueForCollection(collection.builder);
          }

          // Handle nested paths
          if (collection.path.length > 0) {
            // Navigate to the nested object and set the collection there
            let current = merged;
            for (let i = 0; i < collection.path.length; i++) {
              const pathPart = collection.path[i];
              if (!(pathPart in current)) {
                current[pathPart] = {};
              }
              current = current[pathPart];
            }
            current[collection.name] = collectionData;
          } else {
            merged[collection.name] = collectionData;
          }
        }
        // Remove the internal parent-key fields before returning
        delete merged.__pk_id;
        for (const keyAlias of parentKeyAliases.values()) {
          delete merged[keyAlias];
        }
        return merged;
      }),
      { rowCount: baseResult.rows.length }
    );

    // Transform results using the original selection
    const transformed = tracer.trace('transformResults', () =>
      this.transformResults(mergedRows, selectionResult),
      { rowCount: mergedRows.length }
    );
    tracer.endPhase();

    return transformed as any;
  }

  /**
   * Execute using fully optimized single-query approach (PostgresClient only)
   * Combines base query + all collections into ONE multi-statement query
   */
  /**
   * Whether a collection can be served by the naive per-collection SQL emitted
   * in {@link executeFullyOptimized} (`SELECT fk AS parent_id, <flat fields>
   * FROM target WHERE fk IN (SELECT __pk_id FROM tmp_base)`). That SQL knows
   * nothing about collection filters, pagination, aggregations, constant-FK
   * predicates, navigation correlation, or mapper transforms — so any of those
   * features disqualifies the fast path and the query falls back to the
   * two-phase execution whose strategy builders implement them correctly.
   */
  private isNaiveCollectionFastPathSafe(builder: CollectionQueryBuilder<any>): boolean {
    const b = builder as any;

    if (b.whereCond) {
      return false;
    }
    if (b.limitValue != null || b.offsetValue != null) {
      return false;
    }
    if (b.aggregationType) {
      return false;
    }
    if (b.flattenResultType) {
      return false;
    }
    if (b.isDistinct) {
      return false;
    }
    if (typeof b.isSingleResult === 'function' && b.isSingleResult()) {
      return false;
    }
    // A flattened collection (selectMany) reads its items through its hops, and filters them there
    if ((b.navigationPath?.length ?? 0) > 0 || (b.hops?.length ?? 0) > 0) {
      return false;
    }

    // The naive SQL names bare columns of the collection's own table: a column read through a
    // navigation — in the projection or the ORDER BY — would silently read the own column of the
    // same name (`ln.edition.id` as the loan's id), or fail
    const ownMarker = `__collection_${b.targetTable}__`;
    if ((b.orderByFields ?? []).some((field: any) => field.fragment !== undefined || (field.table !== undefined && field.table !== ownMarker && field.table !== b.targetTable))) {
      return false;
    }

    // Single-column `fk = parent.id` correlation only; composite keys and
    // `__LIT:` constant predicates (SCD2 is_current etc.) need the strategies.
    const hasLiteralMarker = (arr?: string[]) =>
      (arr ?? []).some(entry => typeof entry === 'string' && entry.startsWith('__LIT:'));
    if (hasLiteralMarker(b.foreignKeys) || hasLiteralMarker(b.matches)) {
      return false;
    }
    if ((b.foreignKeys?.length ?? 0) > 1) {
      return false;
    }
    if ((b.matches?.length ?? 0) > 0 && !(b.matches.length === 1 && b.matches[0] === 'id')) {
      return false;
    }

    // Selector must project only direct, unmapped FieldRef columns — nested
    // objects, SQL fragments, and nested collection builders are silently
    // dropped by the naive field loop, and custom mappers would be skipped.
    // Column types must additionally be "jsonb-stable": the naive path returns
    // DRIVER-native values (numeric => string, timestamp => Date), while every
    // aggregating strategy returns json_agg semantics (numeric => number,
    // timestamp => ISO string). Only allow types where both representations
    // are identical, so all execution paths stay value-equal.
    if (!b.selector || typeof b.createMockItem !== 'function') {
      return false;
    }

    const JSONB_STABLE_TYPES = new Set([
      'smallint',
      'integer',
      'smallserial',
      'serial',
      'real',
      'double precision',
      'boolean',
      'varchar',
      'char',
      'text',
      'uuid',
      'json',
      'jsonb',
    ]);

    try {
      const selected = materializeMockSelection(b.selector(b.createMockItem()));

      // The rows carry the parent key as `parent_id` next to the projection: a projected
      // `parent_id` would collide with it
      if (Object.prototype.hasOwnProperty.call(selected, 'parent_id')) {
        return false;
      }

      for (const value of Object.values(selected)) {
        if (!(value && typeof value === 'object' && '__dbColumnName' in (value as any))) {
          return false;
        }
        if ((value as any).__tableAlias !== ownMarker) {
          return false;
        }
        if ((value as any).__mapper) {
          return false;
        }

        const fieldName = (value as any).__fieldName;
        const meta = b.targetTableSchema?.columnMetadataCache?.get?.(fieldName);

        if (meta?.hasMapper) {
          return false;
        }

        const columnBuilder = b.targetTableSchema?.columns?.[fieldName];
        const columnConfig = typeof columnBuilder?.build === 'function' ? columnBuilder.build() : null;

        if (!columnConfig || !JSONB_STABLE_TYPES.has(columnConfig.type)) {
          return false;
        }
      }
    } catch {
      return false;
    }

    return true;
  }

  private async executeFullyOptimized(
    baseSql: string,
    baseSelection: any,
    selectionResult: any,
    context: QueryContext,
    collections: Array<{ name: string; path: string[]; builder: CollectionQueryBuilder<any> }>,
    tracer: TimeTracer,
    rebuildNested: (rows: any[]) => any[]
  ): Promise<any[]> {
    tracer.startPhase('queryBuild');
    const baseTempTable = `tmp_base_${context.cteCounter++}`;

    // Build SQL for each collection
    const collectionSQLs: string[] = tracer.trace('buildCollectionSQLs', () => {
      const sqls: string[] = [];
      for (const collection of collections) {
        const builderAny = collection.builder as any;
        const targetTable = builderAny.targetTable;
        const foreignKey = builderAny.foreignKey;
        const selector = builderAny.selector;
        const orderByFields = builderAny.orderByFields || [];

        // Build selected fields
        let selectedFieldsSQL = '';
        if (selector) {
          const mockItem = builderAny.createMockItem();
          const selectedFields = selector(mockItem);

          const fieldParts: string[] = [];
          for (const [alias, field] of Object.entries(selectedFields)) {
            if (typeof field === 'object' && field !== null && '__dbColumnName' in field) {
              const dbColumnName = (field as any).__dbColumnName;
              fieldParts.push(`"${dbColumnName}" as "${alias}"`);
            }
          }
          selectedFieldsSQL = fieldParts.join(', ');
        }

        // Build ORDER BY. Every key names its table: a bare name binds to an OUTPUT column first, so
        // `ORDER BY "id"` next to `"book_id" as "id"` ordered by the projected book id.
        let orderBySQL: string;
        const targetSchema = builderAny.targetTableSchema;
        if (orderByFields.length > 0) {
          const colNameMap = targetSchema ? getColumnNameMapForSchema(targetSchema) : null;
          orderBySQL = ` ORDER BY ${orderByFields.map(({ field, direction }: any) => {
            const dbColumnName = colNameMap?.get(field) ?? field;
            return `"${targetTable}"."${dbColumnName}" ${direction}`;
          }).join(', ')}`;
        } else {
          // Find primary key column from schema, fallback to "id" if not found
          let pkColumn: string = null as any;
          if (targetSchema) {
            for (const meta of getSchemaColumnMeta(targetSchema).values()) {
              if (meta.primaryKey && meta.name != null) {
                pkColumn = meta.name;
                break;
              }
            }
          }

          if (pkColumn) {
            orderBySQL = ` ORDER BY "${targetTable}"."${pkColumn}" DESC`;
          } else {
            orderBySQL = ' ';
          }
        }

        const fromTable = quoteTableReference(targetTable, targetSchema?.schema);
        const collectionSQL = `SELECT "${foreignKey}" as parent_id, ${selectedFieldsSQL} FROM ${fromTable} WHERE "${foreignKey}" IN (SELECT "__pk_id" FROM ${baseTempTable})${orderBySQL}`;
        sqls.push(collectionSQL);
      }
      return sqls;
    });

    // Build mega multi-statement SQL
    const multiStatementSQL = tracer.trace('buildMultiStatement', () => {
      const statements = [
        `CREATE TEMP TABLE ${baseTempTable} AS ${baseSql}`,
        `SELECT * FROM ${baseTempTable}`,
        ...collectionSQLs,
        `DROP TABLE IF EXISTS ${baseTempTable}`
      ];
      return statements.join(';\n');
    });
    tracer.endPhase();

    // Execute via querySimpleMulti
    tracer.startPhase('queryExecution');
    const executor = this.executor || this.client;
    let resultSets: QueryResult[];

    if ('querySimpleMulti' in executor && typeof (executor as any).querySimpleMulti === 'function') {
      resultSets = await tracer.traceAsync('executeMultiStatement', async () =>
        (executor as any).querySimpleMulti(multiStatementSQL)
      );
    } else {
      throw new Error('Fully optimized mode requires querySimpleMulti support');
    }
    tracer.endPhase();

    // Parse result sets: [0]=CREATE, [1]=base, [2..N]=collections, [N+1]=DROP
    const baseResult = resultSets[1];

    // If rawResult is enabled, return raw rows without any processing
    if (this.executor?.getOptions().rawResult) {
      return baseResult?.rows || [];
    }

    if (!baseResult || baseResult.rows.length === 0) {
      return [];
    }

    // Result processing phase
    tracer.startPhase('resultProcessing');

    // Group collection results by parent_id
    const collectionResults = tracer.trace('groupCollectionResults', () => {
      const results = new Map<string, Map<number, any>>();
      collections.forEach((collection, idx) => {
        const collectionResultSet = resultSets[2 + idx];
        const dataMap = new Map<number, any>();

        for (const row of collectionResultSet.rows) {
          const parentId = row.parent_id;
          if (!dataMap.has(parentId)) {
            dataMap.set(parentId, []);
          }
          const { parent_id, ...rowData } = row;
          dataMap.get(parentId)!.push(rowData);
        }

        results.set(collection.name, dataMap);
      });
      return results;
    });

    // Merge base results with collection results (the base rows' nested objects rebuilt first)
    const mergedRows = tracer.trace('mergeResults', () =>
      rebuildNested(baseResult.rows).map((baseRow: any) => {
        const merged = { ...baseRow };
        for (const collection of collections) {
          const resultMap = collectionResults.get(collection.name);
          const parentId = baseRow.__pk_id;
          const rawData = resultMap?.get(parentId);

          // Check if this is a single result (firstOrDefault) - return first item or null
          const isSingleResult = collection.builder.isSingleResult();
          let collectionData: any;

          if (isSingleResult) {
            // For single results, rawData might already be an object (from temp table strategy)
            // or might be an array (from other strategies) that we need to extract the first item from
            if (rawData === undefined || rawData === null) {
              collectionData = null;
            } else if (Array.isArray(rawData)) {
              collectionData = rawData.length > 0 ? rawData[0] : null;
            } else {
              // Already a single object
              collectionData = rawData;
            }
          } else {
            // For list results, ensure we return an array
            collectionData = rawData || [];
          }

          // Handle nested paths
          if (collection.path.length > 0) {
            // Navigate to the nested object and set the collection there
            let current = merged;
            for (let i = 0; i < collection.path.length; i++) {
              const pathPart = collection.path[i];
              if (!(pathPart in current)) {
                current[pathPart] = {};
              }
              current = current[pathPart];
            }
            current[collection.name] = collectionData;
          } else {
            merged[collection.name] = collectionData;
          }
        }
        delete merged.__pk_id;
        return merged;
      }),
      { rowCount: baseResult.rows.length }
    );

    const transformed = tracer.trace('transformResults', () =>
      this.transformResults(mergedRows, selectionResult),
      { rowCount: mergedRows.length }
    );
    tracer.endPhase();

    return transformed as any;
  }

  /**
   * Detect collections in the selection result, including nested objects.
   * Returns collections with path information for proper result reconstruction.
   */
  private detectCollections(selection: any): Array<{ name: string; path: string[]; builder: CollectionQueryBuilder<any> }> {
    const collections: Array<{ name: string; path: string[]; builder: CollectionQueryBuilder<any> }> = [];
    this.detectCollectionsRecursive(selection, [], collections);
    return collections;
  }

  /**
   * Recursively detect collections in nested objects
   */
  private detectCollectionsRecursive(
    selection: any,
    currentPath: string[],
    collections: Array<{ name: string; path: string[]; builder: CollectionQueryBuilder<any> }>
  ): void {
    if (typeof selection !== 'object' || selection === null || selection instanceof SqlFragment) {
      return;
    }

    for (const [key, value] of Object.entries(selection)) {
      if (value instanceof CollectionQueryBuilder) {
        collections.push({ name: key, path: [...currentPath], builder: value });
      } else if (value && typeof value === 'object' && '__collectionResult' in value && 'buildCTE' in value) {
        // This is a CollectionResult which wraps a CollectionQueryBuilder
        collections.push({ name: key, path: [...currentPath], builder: value as any as CollectionQueryBuilder<any> });
      } else if (value && typeof value === 'object' && !Array.isArray(value) && !('__dbColumnName' in value)) {
        // Recursively check nested objects (but not FieldRefs or arrays)
        this.detectCollectionsRecursive(value, [...currentPath, key], collections);
      }
    }
  }

  /**
   * Build base selection excluding collections but including necessary foreign keys.
   * Handles nested collections by removing them from nested structures.
   */
  private buildBaseSelection(
    selection: any,
    collections: Array<{ name: string; path: string[]; builder: CollectionQueryBuilder<any> }>,
    parentKeyAliases?: Map<CollectionQueryBuilder<any>, string>
  ): any {
    const baseSelection: any = {};

    // Build a set of top-level collection names (for backward compatibility)
    const topLevelCollectionNames = new Set(
      collections.filter(c => c.path.length === 0).map(c => c.name)
    );

    // Always ensure we have the primary key in the base selection with a known alias
    const mockRow = this._createMockRow();
    baseSelection['__pk_id'] = mockRow.id; // Add primary key with a known alias

    // A collection whose parents are not identified by the root row's `id` — it hangs off a
    // navigation (`ln.edition.book.editions`: the edition's BOOK), or its relation names another
    // principal key — gets a key column of its own
    if (parentKeyAliases !== undefined) {
      for (const [index, collection] of collections.entries()) {
        const path = collection.builder.getNavigationPath();
        const key = collection.builder.getParentKeyColumn();

        if (path.length === 0 && key === 'id') {
          continue;
        }

        const alias = `__pk_${index}`;
        const rootAnchored = path.length === 0 || path[0].sourceAlias !== this.schema.name;
        baseSelection[alias] = rootAnchored
          ? { __fieldName: key, __dbColumnName: key, __tableAlias: this.schema.name, __chainId: this.chainId }
          : {
            // The key column of the path's last hop — joined and aliased like a column read through it
            __fieldName: key,
            __dbColumnName: key,
            __tableAlias: path[path.length - 1].alias,
            __navigationAliases: path.slice(0, -1).map(step => step.alias),
            __chainId: this.chainId,
          };
        parentKeyAliases.set(collection.builder, alias);
      }
    }

    for (const [key, value] of Object.entries(selection)) {
      if (!topLevelCollectionNames.has(key)) {
        // For nested objects, recursively remove collections
        if (value && typeof value === 'object' && !Array.isArray(value) && !('__dbColumnName' in value) && !(value instanceof SqlFragment)) {
          const nestedCollections = collections.filter(c => c.path.length > 0 && c.path[0] === key);
          if (nestedCollections.length > 0) {
            // This nested object contains collections - build it recursively
            baseSelection[key] = this.buildBaseSelectionRecursive(value, nestedCollections, 1);
          } else {
            baseSelection[key] = value;
          }
        } else {
          baseSelection[key] = value;
        }
      }
    }

    return baseSelection;
  }

  /**
   * Recursively build base selection for nested objects, excluding collections
   */
  private buildBaseSelectionRecursive(
    selection: any,
    collections: Array<{ name: string; path: string[]; builder: CollectionQueryBuilder<any> }>,
    depth: number
  ): any {
    const baseSelection: any = {};

    // Build a set of collection names at this depth
    const collectionNamesAtDepth = new Set(
      collections.filter(c => c.path.length === depth).map(c => c.name)
    );

    for (const [key, value] of Object.entries(selection)) {
      if (!collectionNamesAtDepth.has(key)) {
        // For nested objects, continue recursively
        if (value && typeof value === 'object' && !Array.isArray(value) && !('__dbColumnName' in value) && !(value instanceof SqlFragment)) {
          const nestedCollections = collections.filter(c => c.path.length > depth && c.path[depth] === key);
          if (nestedCollections.length > 0) {
            baseSelection[key] = this.buildBaseSelectionRecursive(value, nestedCollections, depth + 1);
          } else {
            baseSelection[key] = value;
          }
        } else {
          baseSelection[key] = value;
        }
      }
    }

    return baseSelection;
  }

  /**
   * Build collection aggregation config from CollectionQueryBuilder
   */
  private buildCollectionConfig(
    builder: CollectionQueryBuilder<any>,
    context: QueryContext,
    parentIds: any[]
  ): CollectionAggregationConfig {
    // This is similar to the logic in CollectionQueryBuilder.buildCTE()
    // but extracts the config instead of building SQL directly

    // We need to access private members - use type assertion
    const builderAny = builder as any;

    const selectedFieldConfigs: Array<{ alias: string; expression: string }> = [];

    // Determine aggregation type
    let aggregationType: 'jsonb' | 'array' | 'count' | 'min' | 'max' | 'sum' | 'exists' = 'jsonb';
    let aggregateField: string | undefined;
    let arrayField: string | undefined;

    if (builderAny.aggregationType) {
      aggregationType = builderAny.aggregationType.toLowerCase() as any;
    } else if (builderAny.flattenResultType) {
      aggregationType = 'array';
    }

    return {
      relationName: builderAny.relationName,
      targetTable: builderAny.targetTable,
      foreignKey: builderAny.foreignKey,
      sourceTable: builderAny.sourceTable,
      parentIds,
      selectedFields: selectedFieldConfigs,
      whereClause: '',  // Will be built from whereCond
      orderByClause: '',  // Will be built from orderByFields
      limitValue: builderAny.limitValue,
      offsetValue: builderAny.offsetValue,
      isDistinct: builderAny.isDistinct,
      aggregationType,
      aggregateField,
      arrayField: builderAny.flattenResultType ? this.extractArrayField(builderAny) : undefined,
      defaultValue: this.getDefaultValueString(aggregationType),
      counter: context.cteCounter++,
    };
  }

  /**
   * Extract array field from collection builder for array aggregations
   */
  private extractArrayField(builder: any): string | undefined {
    // For array aggregations, we need to determine which field to aggregate
    if (builder.selector) {
      const mockItem = builder.createMockItem?.() || {};
      const selectedField = builder.selector(mockItem);

      if (typeof selectedField === 'object' && selectedField !== null && '__dbColumnName' in selectedField) {
        return selectedField.__dbColumnName;
      }
    }

    return undefined;
  }

  /**
   * Get default value string for aggregation type
   */
  private getDefaultValueString(aggregationType: 'jsonb' | 'array' | 'count' | 'min' | 'max' | 'sum' | 'exists'): string {
    switch (aggregationType) {
      case 'jsonb':
        // Use JSON instead of JSONB for better aggregation performance
        return "'[]'::json";
      case 'array':
        return "'{}'";
      case 'count':
        return '0';
      case 'exists':
        return 'false';
      case 'min':
      case 'max':
      case 'sum':
        return 'null';
      default:
        return "'[]'::json";
    }
  }

  /**
   * Get default value for collection based on aggregation type
   */
  private getDefaultValueForCollection(builder: CollectionQueryBuilder<any>): any {
    const builderAny = builder as any;

    if (builderAny.aggregationType) {
      // Scalar aggregation
      if (builderAny.aggregationType === 'COUNT') return 0;
      if (builderAny.aggregationType === 'EXISTS') return false;
      return null;
    } else if (builderAny.flattenResultType) {
      // Array aggregation
      return [];
    } else if (builder.isSingleResult()) {
      // firstOrDefault() - single item
      return null;
    } else {
      // JSONB aggregation (object array)
      return [];
    }
  }

  /**
   * Execute query and return first result or null
   */
  async first(): Promise<ResolveCollectionResults<TSelection> | null> {
    const results = await this.limit(1).toList();
    return results.length > 0 ? results[0] : null;
  }

  /**
   * Execute query and return first result or null (alias for first)
   */
  async firstOrDefault(): Promise<ResolveCollectionResults<TSelection> | null> {
    return this.first();
  }

  /**
   * Execute query and return first result or throw
   */
  async firstOrThrow(): Promise<ResolveCollectionResults<TSelection>> {
    const result = await this.first();
    if (!result) {
      throw new Error('No results found');
    }
    return result;
  }

  /**
   * Create a prepared query for efficient reusable parameterized execution.
   *
   * Prepared queries build the SQL once and allow multiple executions
   * with different parameter values. This is useful for:
   * 1. Query building optimization - Build SQL once, execute many times
   * 2. Type-safe placeholders - Named parameters with validation
   * 3. Developer ergonomics - Cleaner API for reusable queries
   *
   * @param name - A name for the prepared query (for debugging)
   * @returns PreparedQuery that can be executed multiple times with different parameters
   *
   * @example
   * ```typescript
   * // Create a prepared query with a placeholder
   * const getUserById = db.users
   *   .where(u => eq(u.id, sql.placeholder('userId')))
   *   .prepare('getUserById');
   *
   * // Execute multiple times with different values
   * const user1 = await getUserById.execute({ userId: 10 });
   * const user2 = await getUserById.execute({ userId: 20 });
   * ```
   *
   * @example
   * ```typescript
   * // Multiple placeholders
   * const searchUsers = db.users
   *   .where(u => and(
   *     gt(u.age, sql.placeholder('minAge')),
   *     like(u.name, sql.placeholder('namePattern'))
   *   ))
   *   .prepare('searchUsers');
   *
   * await searchUsers.execute({ minAge: 18, namePattern: '%john%' });
   * ```
   */
  prepare<TParams extends Record<string, any> = Record<string, any>>(
    name: string
  ): PreparedQuery<ResolveCollectionResults<TSelection>, TParams> {
    // Build query with placeholder tracking
    const context: QueryContext = {
      ctes: new Map(),
      cteCounter: 0,
      useJsonArrayAggregation: !this.client.supportsBinaryArrayResults(),
      jsonArrayProjection: !this.client.supportsBinaryArrayResults(),
      paramCounter: 1,
      allParams: [],
      placeholders: new PlaceholderSlots(),
      collectionStrategy: this.collectionStrategy,
      executor: this.executor,
    };

    // Analyze the selector to extract nested queries
    const mockRow = this._createMockRow();
    const selectionResult = materializeMockSelection(this.selector(mockRow));

    // Build the query - this populates context.placeholders
    const { sql, nestedPaths } = this.buildQuery(selectionResult, context);

    // Create transform function (closure over schema, selection, nestedPaths)
    const transformFn = (rows: any[]): ResolveCollectionResults<TSelection>[] => {
      // Reconstruct nested objects from flat row data (if any)
      if (nestedPaths.size > 0) {
        rows = this.reconstructNestedRows(rows, nestedPaths);
      }

      // Transform results
      return this.transformResults(rows, selectionResult) as any;
    };

    return new PreparedQuery(
      sql,
      context.placeholders || new Map(),
      context.paramCounter - 1,
      this.client,
      transformFn,
      name,
      // Every value the build bound (literals, param(), CTE parameters) — the placeholders fill the rest
      [...context.allParams],
      { executor: this.executor, batchMeta: () => this.buildBatchMeta(selectionResult, nestedPaths.size > 0) }
    );
  }

  /**
   * Delete records matching the current WHERE condition
   * Returns a fluent builder that can be awaited directly or chained with .returning()
   *
   * @example
   * ```typescript
   * // No returning (default) - returns void
   * await db.users.where(u => eq(u.id, 1)).delete();
   *
   * // With returning() - returns full entities
   * const deleted = await db.users.where(u => eq(u.id, 1)).delete().returning();
   *
   * // With returning(selector) - returns selected columns
   * const results = await db.users.where(u => eq(u.isActive, false)).delete()
   *   .returning(u => ({ id: u.id, username: u.username }));
   * ```
   */
  /** A model-managed VIEW is read-only — refuse a write PostgreSQL might accept on a simple view. */
  private static assertWritable(schema: TableSchema, verb: string): void {
    if (schema.view != null) {
      throw new Error(`Cannot ${verb} "${schema.name}": it is a model-managed view (read-only)`);
    }
  }

  /**
   * The WHERE of an UPDATE / DELETE: the joins of its navigations (rendered as `FROM` / `USING`) and
   * its SQL, built under ONE navigation plan so that both name the same aliases.
   */
  private buildMutationWhere(startParam: number, hoistedCteNames?: Set<string>): {
    whereJoins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>;
    whereSql: string;
    whereParams: any[];
  } {
    // An UPDATE / DELETE has no place for a set-returning function joined to its rows
    if (this.lateralSets.length > 0) {
      throw new Error('crossJoinLateral(): a query over a set-returning join cannot update or delete — filter the table itself (e.g. with exists(fromSet(...)...))');
    }

    return this.withNavigationPlan(undefined, this.whereCond, () => {
      const whereJoins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }> = [];
      this.detectAndAddJoinsFromCondition(this.whereCond, whereJoins);

      const { sql, params } = new ConditionBuilder().build(this.whereCond!, startParam, undefined, hoistedCteNames);

      return { whereJoins, whereSql: sql, whereParams: params };
    });
  }

  delete(): FluentDelete<TSelection> {
    SelectQueryBuilder.assertWritable(this.schema, 'delete from');
    this.assertNoLateralNavigation('delete');
    const queryBuilder = this;

    const executeDelete = async <TResult>(
      returning?: undefined | true | ((row: TSelection, old: any) => TResult) | 'count'
    ): Promise<any> => {
      // Build WHERE clause
      if (!queryBuilder.whereCond) {
        throw new Error('Delete requires a WHERE condition. Use where() before delete().');
      }

      // Detect navigation property joins from WHERE condition (and build it under the same plan)
      const { whereJoins, whereSql, whereParams } = queryBuilder.buildMutationWhere(1);

      const qualifiedTableName = queryBuilder.getQualifiedTableName(queryBuilder.schema.name, queryBuilder.schema.schema);

      // Build USING clause for navigation properties (PostgreSQL syntax for DELETE with JOINs)
      let usingClause = '';
      let joinConditions: string[] = [];
      for (const join of whereJoins) {
        const sourceTable = join.sourceAlias || queryBuilder.schema.name;
        const joinTableName = queryBuilder.getQualifiedTableName(join.targetTable, join.targetSchema);

        if (usingClause) {
          usingClause += `, ${joinTableName} AS "${join.alias}"`;
        } else {
          usingClause = `USING ${joinTableName} AS "${join.alias}"`;
        }

        // Build ON conditions as part of WHERE clause
        for (let i = 0; i < join.foreignKeys.length; i++) {
          const fk = join.foreignKeys[i];
          const match = join.matches[i];
          joinConditions.push(`${formatJoinValue(sourceTable, fk)} = ${formatJoinValue(join.alias, match)}`);
        }
      }

      // Combine join conditions with the original WHERE clause
      const fullWhereClause = joinConditions.length > 0
        ? `${joinConditions.join(' AND ')} AND ${whereSql}`
        : whereSql;

      // Check if RETURNING uses navigation properties
      const navigationInfo = returning && returning !== 'count' && returning !== true
        ? queryBuilder.detectNavigationInReturning(returning)
        : null;

      if (navigationInfo) {
        // Use CTE-based approach for navigation properties in RETURNING
        let deleteSql = `DELETE FROM ${qualifiedTableName}`;
        if (usingClause) {
          deleteSql += ` ${usingClause}`;
        }
        deleteSql += ` WHERE ${fullWhereClause}`;

        const { sql, params, read } = queryBuilder.buildReturningWithNavigation(
          deleteSql,
          whereParams,
          returning as ((row: TSelection, old: any) => TResult),
          navigationInfo
        );

        const result = queryBuilder.executor
          ? await queryBuilder.executor.query(sql, params)
          : await queryBuilder.client.query(sql, params);

        return readReturningRows(result.rows, read, queryBuilder.schemaRegistry);
      }

      // Standard RETURNING (no navigation properties)
      // Qualify columns with table name when using USING clause to avoid ambiguity
      const hasJoins = whereJoins.length > 0;
      const returningClause = returning !== 'count'
        ? queryBuilder.buildUpdateDeleteReturningClause(returning, hasJoins, { paramCounter: whereParams.length + 1, params: whereParams })
        : undefined;

      let sql = `DELETE FROM ${qualifiedTableName}`;
      if (usingClause) {
        sql += ` ${usingClause}`;
      }
      sql += ` WHERE ${fullWhereClause}`;
      if (returningClause) {
        sql += ` RETURNING ${returningClause.sql}`;
      }

      const result = queryBuilder.executor
        ? await queryBuilder.executor.query(sql, whereParams)
        : await queryBuilder.client.query(sql, whereParams);

      // Return affected count
      if (returning === 'count') {
        return result.rowCount ?? 0;
      }

      if (!returningClause) {
        return undefined;
      }

      return queryBuilder.mapDeleteReturningResults(result.rows, returning, returningClause.read);
    };

    /**
     * Compile the DELETE into `{ sql, params }` WITHOUT executing — the
     * standard-path assembly (same WHERE/USING semantics as execution,
     * fragment-capable RETURNING included; navigation RETURNING is not
     * supported here — the execute path's CTE machinery is statement-bound).
     * Used to ride the statement as a data-modifying CTE
     * (`DbCteBuilder.withMutation`), the delete sibling of the update CAS gate.
     */
    const compileDelete = (returning?: undefined | true | ((row: TSelection) => any)): { sql: string; params: any[] } => {
      if (!queryBuilder.whereCond) {
        throw new Error('Delete requires a WHERE condition. Use where() before delete().');
      }

      // A data-modifying CTE the statement reads is declared by the statement executing it (see CteDependencies)
      const dependencies = new CteDependencies();
      const { whereJoins, whereSql, whereParams } = queryBuilder.buildMutationWhere(1, dependencies.scope());

      const qualifiedTableName = queryBuilder.getQualifiedTableName(queryBuilder.schema.name, queryBuilder.schema.schema);

      let usingClause = '';
      const joinConditions: string[] = [];
      for (const join of whereJoins) {
        const sourceTable = join.sourceAlias || queryBuilder.schema.name;
        const joinTableName = queryBuilder.getQualifiedTableName(join.targetTable, join.targetSchema);

        usingClause = usingClause ? `${usingClause}, ${joinTableName} AS "${join.alias}"` : `USING ${joinTableName} AS "${join.alias}"`;

        for (let i = 0; i < join.foreignKeys.length; i++) {
          joinConditions.push(`${formatJoinValue(sourceTable, join.foreignKeys[i])} = ${formatJoinValue(join.alias, join.matches[i])}`);
        }
      }

      const fullWhereClause = joinConditions.length > 0
        ? `${joinConditions.join(' AND ')} AND ${whereSql}`
        : whereSql;

      if (returning && returning !== true && queryBuilder.detectNavigationInReturning(returning)) {
        throw new Error('toStatement(): navigation RETURNING is not supported in compiled DELETE statements — select plain or fragment columns only.');
      }

      // Qualify columns with table name when using USING clause to avoid ambiguity.
      const returningClause = returning
        ? queryBuilder.buildUpdateDeleteReturningClause(returning, whereJoins.length > 0, { paramCounter: whereParams.length + 1, params: whereParams }, true)
        : null;

      let sql = `DELETE FROM ${qualifiedTableName}`;
      if (usingClause) {
        sql += ` ${usingClause}`;
      }
      sql += ` WHERE ${fullWhereClause}`;
      if (returningClause) {
        sql += ` RETURNING ${returningClause.sql}`;
      }

      // How each RETURNING column reads, and what it reads — for a data-modifying CTE over the statement (withMutation)
      return attachStatementDependencies(attachReturningSelection({ sql, params: whereParams }, returningClause?.selection), dependencies);
    };

    return {
      then<TResult1 = void, TResult2 = never>(
        onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
      ): PromiseLike<TResult1 | TResult2> {
        return executeDelete(undefined).then(onfulfilled, onrejected);
      },
      affectedCount() {
        return {
          then<T1 = number, T2 = never>(
            onfulfilled?: ((value: number) => T1 | PromiseLike<T1>) | null,
            onrejected?: ((reason: any) => T2 | PromiseLike<T2>) | null
          ): PromiseLike<T1 | T2> {
            return executeDelete('count').then(onfulfilled, onrejected);
          }
        };
      },
      toStatement(selector?: (row: TSelection) => any) {
        return compileDelete(selector);
      },
      returning<TResult>(selector?: (row: TSelection, old: any) => TResult) {
        const returningConfig = selector ?? true;
        return {
          then<T1 = any, T2 = never>(
            onfulfilled?: ((value: any) => T1 | PromiseLike<T1>) | null,
            onrejected?: ((reason: any) => T2 | PromiseLike<T2>) | null
          ): PromiseLike<T1 | T2> {
            return executeDelete(returningConfig).then(onfulfilled, onrejected);
          }
        };
      }
    };
  }

  /**
   * Update records matching the current WHERE condition
   * Returns a fluent builder that can be awaited directly or chained with .returning()
   *
   * @param data Partial data to update
   *
   * @example
   * ```typescript
   * // No returning (default) - returns void
   * await db.users.where(u => eq(u.id, 1)).update({ age: 30 });
   *
   * // With returning() - returns full entities
   * const updated = await db.users.where(u => eq(u.id, 1)).update({ age: 30 }).returning();
   *
   * // With returning(selector) - returns selected columns
   * const results = await db.users.where(u => eq(u.isActive, true)).update({ lastLogin: new Date() })
   *   .returning(u => ({ id: u.id, lastLogin: u.lastLogin }));
   * ```
   */
  update(data: Partial<Record<string, any>> | ((row: TSelection) => Partial<Record<string, any>>)): FluentQueryUpdate<TSelection> {
    SelectQueryBuilder.assertWritable(this.schema, 'update');
    this.assertNoLateralNavigation('update');
    const queryBuilder = this;

    const executeUpdate = async <TResult>(
      returning?: undefined | true | ((row: TSelection, old: any) => TResult) | 'count'
    ): Promise<any> => {
      // Build WHERE clause
      if (!queryBuilder.whereCond) {
        throw new Error('Update requires a WHERE condition. Use where() before update().');
      }

      // Resolve the data object - if a function, invoke it with the column proxy so that
      // expressions like `update(p => ({ col: sql`... ${p.col} ...` }))` resolve the
      // SqlFragment column references against the actual table.
      const resolvedData = typeof data === 'function'
        ? (data as (row: TSelection) => Partial<Record<string, any>>)(queryBuilder._createMockRow() as TSelection)
        : data;

      // Build SET clause
      const setClauses: string[] = [];
      const values: any[] = [];
      let paramIndex = 1;

      for (const [key, value] of Object.entries(resolvedData)) {
        const column = queryBuilder.schema.columns[key];
        if (column) {
          const config = (column as any).build();

          // If the value is a SqlFragment, inline it as a SQL expression
          // (with its own params merged into our values array). This allows
          // expressions like `update({ jsonbCol: sql\`COALESCE(...) || ${patch}::jsonb\` })`
          // to execute as SQL instead of being JSON-serialised as a literal.
          if (value instanceof SqlFragment) {
            const sqlBuildContext: SqlBuildContext = {
              paramCounter: paramIndex,
              params: values,
            };
            const fragmentSql = value.buildSql(sqlBuildContext);
            paramIndex = sqlBuildContext.paramCounter;
            setClauses.push(`"${config.name}" = ${fragmentSql}`);
            continue;
          }

          setClauses.push(`"${config.name}" = $${paramIndex++}`);
          // Apply toDriver mapper if present
          const mappedValue = config.mapper
            ? config.mapper.toDriver(value)
            : value;
          values.push(mappedValue);
        }
      }

      if (setClauses.length === 0) {
        throw new Error('No valid columns to update');
      }

      // Detect navigation property joins from WHERE condition (and build it under the same plan)
      const { whereJoins, whereSql, whereParams } = queryBuilder.buildMutationWhere(paramIndex);
      values.push(...whereParams);

      const qualifiedTableName = queryBuilder.getQualifiedTableName(queryBuilder.schema.name, queryBuilder.schema.schema);

      // Build FROM clause for navigation properties (PostgreSQL syntax for UPDATE with JOINs)
      let fromClause = '';
      let joinConditions: string[] = [];
      for (const join of whereJoins) {
        const sourceTable = join.sourceAlias || queryBuilder.schema.name;
        const joinTableName = queryBuilder.getQualifiedTableName(join.targetTable, join.targetSchema);

        if (fromClause) {
          fromClause += `, ${joinTableName} AS "${join.alias}"`;
        } else {
          fromClause = `FROM ${joinTableName} AS "${join.alias}"`;
        }

        // Build ON conditions as part of WHERE clause
        for (let i = 0; i < join.foreignKeys.length; i++) {
          const fk = join.foreignKeys[i];
          const match = join.matches[i];
          joinConditions.push(`${formatJoinValue(sourceTable, fk)} = ${formatJoinValue(join.alias, match)}`);
        }
      }

      // Combine join conditions with the original WHERE clause
      const fullWhereClause = joinConditions.length > 0
        ? `${joinConditions.join(' AND ')} AND ${whereSql}`
        : whereSql;

      // Check if RETURNING uses navigation properties
      const navigationInfo = returning && returning !== 'count' && returning !== true
        ? queryBuilder.detectNavigationInReturning(returning)
        : null;

      if (navigationInfo) {
        // Use CTE-based approach for navigation properties in RETURNING
        let updateSql = `UPDATE ${qualifiedTableName} SET ${setClauses.join(', ')}`;
        if (fromClause) {
          updateSql += ` ${fromClause}`;
        }
        updateSql += ` WHERE ${fullWhereClause}`;

        const { sql, params, read } = queryBuilder.buildReturningWithNavigation(
          updateSql,
          values,
          returning as ((row: TSelection, old: any) => TResult),
          navigationInfo
        );

        const result = queryBuilder.executor
          ? await queryBuilder.executor.query(sql, params)
          : await queryBuilder.client.query(sql, params);

        return readReturningRows(result.rows, read, queryBuilder.schemaRegistry);
      }

      // Standard RETURNING (no navigation properties)
      // Qualify columns with table name when using FROM clause to avoid ambiguity
      const hasJoins = whereJoins.length > 0;
      const returningClause = returning !== 'count'
        ? queryBuilder.buildUpdateDeleteReturningClause(returning, hasJoins, { paramCounter: values.length + 1, params: values })
        : undefined;

      let sql = `UPDATE ${qualifiedTableName} SET ${setClauses.join(', ')}`;
      if (fromClause) {
        sql += ` ${fromClause}`;
      }
      sql += ` WHERE ${fullWhereClause}`;
      if (returningClause) {
        sql += ` RETURNING ${returningClause.sql}`;
      }

      const result = queryBuilder.executor
        ? await queryBuilder.executor.query(sql, values)
        : await queryBuilder.client.query(sql, values);

      // Return affected count
      if (returning === 'count') {
        return result.rowCount ?? 0;
      }

      if (!returningClause) {
        return undefined;
      }

      return queryBuilder.mapDeleteReturningResults(result.rows, returning, returningClause.read);
    };

    /**
     * Compile the UPDATE into `{ sql, params }` WITHOUT executing — the
     * standard-path assembly (same SET/WHERE/FROM semantics as execution,
     * SqlFragment values and fragment-capable RETURNING included; navigation
     * RETURNING is not supported here). Used to ride the statement as a
     * data-modifying CTE (`DbCteBuilder.withMutation`).
     */
    const compileUpdate = <TResult>(returning?: (row: TSelection) => TResult): { sql: string; params: any[] } => {
      if (!queryBuilder.whereCond) {
        throw new Error('Update requires a WHERE condition. Use where() before update().');
      }

      const resolvedData = typeof data === 'function'
        ? (data as (row: TSelection) => Partial<Record<string, any>>)(queryBuilder._createMockRow() as TSelection)
        : data;

      // A data-modifying CTE the statement reads is declared by the statement executing it (see CteDependencies)
      const dependencies = new CteDependencies();
      const hoistedCteNames = dependencies.scope();
      const setClauses: string[] = [];
      const values: any[] = [];
      let paramIndex = 1;

      for (const [key, value] of Object.entries(resolvedData)) {
        const column = queryBuilder.schema.columns[key];
        if (column) {
          const config = (column as any).build();

          if (value instanceof SqlFragment) {
            const sqlBuildContext: SqlBuildContext = {
              paramCounter: paramIndex,
              params: values,
              hoistedCteNames,
            };
            const fragmentSql = value.buildSql(sqlBuildContext);
            paramIndex = sqlBuildContext.paramCounter;
            setClauses.push(`"${config.name}" = ${fragmentSql}`);
            continue;
          }

          setClauses.push(`"${config.name}" = $${paramIndex++}`);
          values.push(config.mapper ? config.mapper.toDriver(value) : value);
        }
      }

      if (setClauses.length === 0) {
        throw new Error('No valid columns to update');
      }

      const { whereJoins, whereSql, whereParams } = queryBuilder.buildMutationWhere(paramIndex, hoistedCteNames);
      values.push(...whereParams);

      const qualifiedTableName = queryBuilder.getQualifiedTableName(queryBuilder.schema.name, queryBuilder.schema.schema);

      let fromClause = '';
      const joinConditions: string[] = [];
      for (const join of whereJoins) {
        const sourceTable = join.sourceAlias || queryBuilder.schema.name;
        const joinTableName = queryBuilder.getQualifiedTableName(join.targetTable, join.targetSchema);
        fromClause = fromClause ? `${fromClause}, ${joinTableName} AS "${join.alias}"` : `FROM ${joinTableName} AS "${join.alias}"`;

        for (let i = 0; i < join.foreignKeys.length; i++) {
          joinConditions.push(`${formatJoinValue(sourceTable, join.foreignKeys[i])} = ${formatJoinValue(join.alias, join.matches[i])}`);
        }
      }

      const fullWhereClause = joinConditions.length > 0
        ? `${joinConditions.join(' AND ')} AND ${whereSql}`
        : whereSql;

      // A navigation read renders from the navigation RETURNING's CTE, which a compiled statement
      // does not have — it rendered as the mutated table's column of the same name
      if (returning != null && queryBuilder.detectNavigationInReturning(returning)) {
        throw new Error('toStatement(): navigation RETURNING is not supported in compiled UPDATE statements — select plain or fragment columns only.');
      }

      const returningClause = returning != null
        ? queryBuilder.buildUpdateDeleteReturningClause(returning, whereJoins.length > 0, { paramCounter: values.length + 1, params: values }, true)
        : null;

      let sql = `UPDATE ${qualifiedTableName} SET ${setClauses.join(', ')}`;
      if (fromClause) {
        sql += ` ${fromClause}`;
      }
      sql += ` WHERE ${fullWhereClause}`;
      if (returningClause) {
        sql += ` RETURNING ${returningClause.sql}`;
      }

      // How each RETURNING column reads, and what it reads — for a data-modifying CTE over the statement (withMutation)
      return attachStatementDependencies(attachReturningSelection({ sql, params: values }, returningClause?.selection), dependencies);
    };

    return {
      then<TResult1 = void, TResult2 = never>(
        onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
      ): PromiseLike<TResult1 | TResult2> {
        return executeUpdate(undefined).then(onfulfilled, onrejected);
      },
      affectedCount() {
        return {
          then<T1 = number, T2 = never>(
            onfulfilled?: ((value: number) => T1 | PromiseLike<T1>) | null,
            onrejected?: ((reason: any) => T2 | PromiseLike<T2>) | null
          ): PromiseLike<T1 | T2> {
            return executeUpdate('count').then(onfulfilled, onrejected);
          }
        };
      },
      toStatement<TResult>(selector?: (row: TSelection) => TResult): { sql: string; params: any[] } {
        return compileUpdate(selector);
      },
      returning<TResult>(selector?: (row: TSelection, old: any) => TResult) {
        const returningConfig = selector ?? true;
        return {
          then<T1 = any, T2 = never>(
            onfulfilled?: ((value: any) => T1 | PromiseLike<T1>) | null,
            onrejected?: ((reason: any) => T2 | PromiseLike<T2>) | null
          ): PromiseLike<T1 | T2> {
            return executeUpdate(returningConfig).then(onfulfilled, onrejected);
          }
        };
      }
    };
  }

  /**
   * Build RETURNING clause for delete/update operations
   * @param returning - The returning configuration
   * @param qualifyWithTable - If true, qualify column names with the main table name (needed for DELETE with USING)
   * @param paramContext - Statement parameter state (params array + next $n). Required when the
   *                       selector contains SqlFragments — their parameters append here, which is
   *                       positionally correct because RETURNING is last in the statement text.
   * @internal
   */
  private buildUpdateDeleteReturningClause<TResult>(
    returning: undefined | true | ((row: TSelection, old: any) => TResult),
    qualifyWithTable: boolean = false,
    paramContext?: { paramCounter: number; params: any[] },
    compiled: boolean = false
  ): { sql: string; columns: string[]; read?: ReturningReadPlan; selection?: Record<string, unknown> } | null {
    if (returning === undefined) {
      return null;
    }

    const tablePrefix = qualifyWithTable ? `"${this.schema.name}".` : '';

    if (returning === true) {
      // Return all columns
      const columns = Object.values(this.schema.columns).map(col => (col as any).build().name);
      const sql = columns.map(name => `${tablePrefix}"${name}"`).join(', ');
      return { sql, columns };
    }

    const { selection, scalar } = this.evaluateReturning(returning);

    if (compiled && scalar) {
      throw new Error('toStatement(): the RETURNING selector must return an object — its keys name the columns the compiled statement returns.');
    }

    // Expressions append their parameters to the statement's (RETURNING ends the statement text). A
    // column of the `old` row renders under PostgreSQL 18's `old.` qualifier, which needs no table prefix.
    const rendered = renderPlainReturning(selection, {
      isOwnColumn: ref => this.isMutatedRowColumn(ref),
      columnSql: ref => (SelectQueryBuilder.returningOldRefs.has(ref) ? `old."${ref.__dbColumnName}"` : `${tablePrefix}"${ref.__dbColumnName}"`),
      columnMapper: ref => this.returningColumnMapper(ref),
      context: paramContext ?? { paramCounter: 1, params: [] },
      constantsAsParams: compiled,
    });

    return { sql: rendered.sql, columns: rendered.columns, read: { shape: rendered.shape, scalar }, selection };
  }

  /**
   * The refs of the `old` rows RETURNING selectors received (see createReturningOldRow): a column of the
   * mutated table read BEFORE the mutation — its own column for every purpose but its rendering.
   */
  private static readonly returningOldRefs = new WeakSet<object>();

  /**
   * The `old` row a RETURNING selector receives as its second argument (PostgreSQL 18): the mutated
   * table's own columns, rendered `old."<column>"` (refs qualified `"old"` where a nested build renders
   * them itself — the same relation name) and read through the column's own mapper, as the row's own
   * columns are. Navigations are not in scope. `read()` reports whether the selector touched it.
   */
  private createReturningOldRow(): { row: unknown; read: () => boolean } {
    const row = createColumnRow(this.schema, 'old', 'RETURNING old') as Record<string, unknown>;
    let read = false;

    for (const prop of Object.keys(this.schema.columns)) {
      SelectQueryBuilder.returningOldRefs.add(row[prop] as object);
    }

    const tracked = new Proxy(row, {
      get: (target, prop, receiver) => {
        read = true;

        return Reflect.get(target, prop, receiver);
      },
    });

    return { row: tracked, read: () => read };
  }

  /**
   * A RETURNING selector's selection over the mutated row (see returningSelection) — evaluated over
   * this query's projection when it has one — and whether it read the `old` row (its second argument).
   */
  private evaluateReturning(returning: (row: TSelection, old: any) => unknown): { selection: Record<string, unknown>; scalar: boolean; readsOld: boolean } {
    const mockRow = this._createMockRow();
    const selectedMock = materializeMockSelection(this.selector(mockRow));
    const old = this.createReturningOldRow();
    const selection = returningSelection(returning(selectedMock as TSelection, old.row));

    return { ...selection, readsOld: old.read() };
  }

  /**
   * Whether a ref reads the mutated row itself (not a navigation's table, not another query's row) —
   * the row after the mutation, or the `old` row before it.
   */
  private isMutatedRowColumn(ref: FieldRef): boolean {
    if (SelectQueryBuilder.returningOldRefs.has(ref)) {
      return true;
    }

    const tableAlias = (ref as any).__tableAlias as string | undefined;

    return (!tableAlias || tableAlias === this.schema.name) && !isForeignChainRef(ref, this.chainId);
  }

  /**
   * The mapper a RETURNING column reads back through: a column of the mutated row its own — or,
   * through a client that drops a numeric(p, s) zero's scale, the one restoring it — and a
   * navigation's column the mapper of the table it belongs to.
   */
  private returningColumnMapper(ref: FieldRef): { fromDriver(value: any): any } | undefined {
    const fieldRef = ref as any;

    if (!this.isMutatedRowColumn(ref)) {
      return fieldRef.__mapper;
    }

    const cached = this.schema.columnMetadataCache?.get(fieldRef.__fieldName);

    if (cached === undefined) {
      return fieldRef.__mapper;
    }

    if (cached.hasMapper) {
      return cached.mapper;
    }

    return this.client.losesNumericZeroScale() ? numericZeroScaleMapper(cached.config) : undefined;
  }

  /**
   * Map row results for delete/update RETURNING clause
   * @param read - The read plan the RETURNING rendering built (a selector's rows are read through
   *               it, never by matching their keys against the table's columns).
   * @internal
   */
  private mapDeleteReturningResults<TResult>(
    rows: any[],
    returning: undefined | true | ((row: TSelection, old: any) => TResult),
    read?: ReturningReadPlan
  ): any[] {
    if (returning === true || read === undefined) {
      // Full entity mapping - apply fromDriver mappers (a numeric(p, s) zero gets back the scale a
      // client dropped). Computed once per call, not per row — for this result set (a type declared
      // immutable shares its mapped values across its rows, see forResultSet).
      const restoreZeroScale = this.client.losesNumericZeroScale();
      const columns = [...getSchemaColumnMeta(this.schema)].map(([propName, meta]) => ({
        propName,
        dbName: meta.name!,
        mapper: forResultSet(meta.mapper, rows.length) ?? (restoreZeroScale ? numericZeroScaleMapper(this.schema.columnMetadataCache?.get(propName)?.config ?? {}) : undefined),
      }));

      return rows.map(row => {
        const mapped: any = {};
        for (const { propName, dbName, mapper } of columns) {
          const dbValue = row[dbName];
          mapped[propName] = mapper ? mapper.fromDriver(dbValue) : dbValue;
        }
        return mapped;
      });
    }

    return readReturningRows(rows, read, this.schemaRegistry);
  }

  /**
   * Detect if a RETURNING selector uses navigation properties
   * Returns navigation info if found, null otherwise
   * @internal
   */
  private detectNavigationInReturning<TResult>(
    returning: true | ((row: TSelection, old: any) => TResult)
  ): {
    hasNavigation: boolean;
    selection: any;
    joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>;
    navigationFields: Map<string, { tableAlias: string; dbColumnName: string; schemaTable?: string }>;
    nestedObjects?: Map<string, any>;
    collectionFields?: Map<string, any>;
  } | null {
    if (returning === true) {
      // Full entity returning doesn't need navigation support
      return null;
    }

    // Analyze the returning selector
    const { selection, readsOld } = this.evaluateReturning(returning);

    // Joined under the navigation plan of the selection; buildReturningWithNavigation renders a
    // second evaluation of the same selector under the same (deterministic) plan
    const navigation = this.withNavigationPlan(selection, undefined, () => this.resolveReturningNavigation(selection));

    if (navigation && readsOld) {
      throw new Error(
        'RETURNING old cannot be combined with navigations or collections (nor nested objects) in one RETURNING: '
        + 'that RETURNING runs the mutation as a CTE, where PostgreSQL\'s old row is out of scope — read the old '
        + 'values in a flat RETURNING of the row\'s own columns'
      );
    }

    return navigation;
  }

  /** The body of {@link detectNavigationInReturning}, run under the selection's navigation plan. */
  private resolveReturningNavigation(selection: any): {
    hasNavigation: boolean;
    selection: any;
    joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>;
    navigationFields: Map<string, { tableAlias: string; dbColumnName: string; schemaTable?: string }>;
    nestedObjects?: Map<string, any>;
    collectionFields?: Map<string, any>;
  } | null {
    const navigationFields = new Map<string, { tableAlias: string; dbColumnName: string; schemaTable?: string }>();
    const allTableAliases = new Set<string>();
    const nestedObjects = new Map<string, any>();
    const collectionFields = new Map<string, any>();
    let expressionReadsNavigation = false;

    // A navigation of the mutated row read by a ref (of a collection, of an `sql` expression) is
    // joined like a projected one
    const collectNavigationRef = (ref: FieldRef): boolean => {
      if (this.isMutatedRowColumn(ref) || isForeignChainRef(ref, this.chainId)) {
        return false;
      }

      if (!this.collectPlannedAliases(ref, allTableAliases)) {
        const refAlias = (ref as any).__tableAlias;
        if (refAlias && refAlias !== this.schema.name) {
          allTableAliases.add(refAlias);
        }
        for (const navAlias of (ref as any).__navigationAliases ?? []) {
          if (navAlias && navAlias !== this.schema.name) {
            allTableAliases.add(navAlias);
          }
        }
      }

      return true;
    };

    // Recursively collect field refs and table aliases from selection
    const collectFieldRefs = (obj: any, path: string = '') => {
      for (const [key, field] of Object.entries(obj)) {
        const fieldPath = path ? `${path}.${key}` : key;
        const classified = classifyReturningValue(field, fieldPath);

        if (classified.kind === 'column') {
          // Direct field reference (either main table or navigation)
          const fieldRef = classified.ref as any;
          const tableAlias = fieldRef.__tableAlias as string | undefined;
          // A navigation of the plan collects the aliases of its whole path
          const planned = this.collectPlannedAliases(fieldRef, allTableAliases);
          if (tableAlias && tableAlias !== this.schema.name && !SelectQueryBuilder.returningOldRefs.has(fieldRef)) {
            // Navigation field
            if (!planned) {
              allTableAliases.add(tableAlias);
            }
            navigationFields.set(fieldPath, {
              tableAlias,
              dbColumnName: fieldRef.__dbColumnName,
              schemaTable: fieldRef.__sourceTable,
            });
          }
          // Also collect intermediate navigation aliases for multi-level navigation
          if (!planned && Array.isArray(fieldRef.__navigationAliases)) {
            for (const navAlias of fieldRef.__navigationAliases) {
              if (navAlias && navAlias !== this.schema.name) {
                allTableAliases.add(navAlias);
              }
            }
          }
        } else if (classified.kind === 'collection') {
          // CollectionQueryBuilder (.toList(), .firstOrDefault())
          collectionFields.set(fieldPath, field);
          // Also extract the navigation path from the collection builder
          // so we can add the necessary joins to reach the collection's source table
          const collectionBuilder = field as any;
          if (collectionBuilder.navigationPath && Array.isArray(collectionBuilder.navigationPath)) {
            for (const navJoin of collectionBuilder.navigationPath) {
              if (navJoin.alias && navJoin.alias !== this.schema.name) {
                allTableAliases.add(navJoin.alias);
              }
            }
          }
          // Also add the source table alias
          if (collectionBuilder.sourceTable && collectionBuilder.sourceTable !== this.schema.name) {
            allTableAliases.add(collectionBuilder.sourceTable);
          }
          // A navigation of the mutated row the collection reads (in its WHERE, projection or
          // ORDER BY) is joined here like a projected one
          if (field instanceof CollectionQueryBuilder) {
            for (const ref of field.getOuterFieldRefs()) {
              collectNavigationRef(ref);
            }
          }
        } else if (classified.kind === 'expression') {
          // An `sql` expression (or condition) reading a navigation renders from the navigation
          // RETURNING's CTE — the plain RETURNING has no join for it ("missing FROM-clause entry")
          for (const ref of classified.fragment.getFieldRefs()) {
            expressionReadsNavigation = collectNavigationRef(ref) || expressionReadsNavigation;
          }
        } else if (classified.kind === 'nested') {
          // Nested plain object - recurse into it
          nestedObjects.set(fieldPath, field);
          collectFieldRefs(field, fieldPath);
        }
      }
    };

    collectFieldRefs(selection);

    if (navigationFields.size === 0 && nestedObjects.size === 0 && collectionFields.size === 0 && !expressionReadsNavigation) {
      return null;
    }

    // Resolve navigation joins
    const joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }> = [];
    this.resolveJoinsForTableAliases(allTableAliases, joins);

    return { hasNavigation: true, selection, joins, navigationFields, nestedObjects, collectionFields };
  }

  /**
   * Build RETURNING clause with navigation property support using CTE
   * @internal
   */
  private buildReturningWithNavigation<TResult>(
    mutationSql: string,
    mutationParams: any[],
    returning: true | ((row: TSelection, old: any) => TResult),
    navigationInfo: {
      selection: any;
      joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>;
      navigationFields: Map<string, { tableAlias: string; dbColumnName: string; schemaTable?: string }>;
      nestedObjects?: Map<string, any>;
      collectionFields?: Map<string, any>;
    }
  ): { sql: string; params: any[]; nestedPaths?: Set<string>; read: ReturningReadPlan } {
    const { selection, scalar } = this.evaluateReturning(returning as (row: TSelection, old: any) => TResult);

    // The navigation plan detectNavigationInReturning resolved navigationInfo.joins under — the
    // plan is a function of the selection's shape, so this evaluation gets the same aliases
    return this.withNavigationPlan(selection, undefined, () => this.renderReturningWithNavigation(mutationSql, mutationParams, selection, scalar, navigationInfo));
  }

  /** The body of {@link buildReturningWithNavigation}, run under the selection's navigation plan. */
  private renderReturningWithNavigation(
    mutationSql: string,
    mutationParams: any[],
    selection: any,
    scalar: boolean,
    navigationInfo: {
      selection: any;
      joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>;
      navigationFields: Map<string, { tableAlias: string; dbColumnName: string; schemaTable?: string }>;
      nestedObjects?: Map<string, any>;
      collectionFields?: Map<string, any>;
    }
  ): { sql: string; params: any[]; nestedPaths?: Set<string>; read: ReturningReadPlan } {
    // Build the CTE wrapping the mutation
    // First, collect all columns needed from the main table in the mutation's RETURNING
    const mainTableColumns = new Set<string>();
    const selectParts: string[] = [];
    const nestedPaths = new Set<string>();

    // Helper to get FK db column name from a schema
    const getFkDbColumnName = (sourceSchema: TableSchema, fkPropName: string): string => {
      const colEntry = Object.entries(sourceSchema.columns).find(([propName, _]) => propName === fkPropName);
      if (colEntry) {
        const config = (colEntry[1] as any).build();
        return config.name;
      }
      return fkPropName; // Fallback to property name
    };

    // Build a map of alias -> source table name for FK lookups
    const aliasToSourceTable = new Map<string, string>();
    aliasToSourceTable.set(this.schema.name, this.schema.name);
    for (const join of navigationInfo.joins) {
      aliasToSourceTable.set(join.alias, join.targetTable);
    }

    // Track collection subqueries for LATERAL JOINs
    const collectionSubqueries: Array<{
      fieldPath: string;
      lateralAlias: string;
      joinClause: string;
      selectExpression: string;
    }> = [];
    let lateralCounter = 0;
    // Track all params including those from collection subqueries
    const allParams = [...mutationParams];
    let currentParamCounter = mutationParams.length + 1;

    // Build a QueryContext for collection subquery building. The mutated row is the "__mutation__"
    // CTE: a collection correlates to it under that name, through the lateral alias map every
    // correlation (and the first hop of a path it hangs off) already resolves the root table by. The
    // collection's SQL used to be rewritten afterwards, table name → alias, which also rewrote the
    // tables of subqueries NESTED in it (an exists() over the root table, or over a joined table's)
    // and was ambiguous for two joins to one table.
    const buildCollectionContext = (): QueryContext => ({
      ctes: new Map(),
      cteCounter: lateralCounter,
      paramCounter: currentParamCounter,
      allParams: allParams,
      collectionStrategy: 'lateral',
      lateralTableAliasMap: new Map([[this.schema.name, '__mutation__']]),
    });

    // A column of the mutated row reads off the CTE, which returns it
    const mutationColumnSql = (ref: FieldRef): string => {
      mainTableColumns.add(ref.__dbColumnName);

      return `"__mutation__"."${ref.__dbColumnName}"`;
    };

    // Recursively process selection to build SELECT parts — and the shape the rows are read by
    const processSelection = (obj: any, path: string = ''): ReturningShape => {
      const shape: ReturningShape = [];

      for (const [key, field] of Object.entries(obj)) {
        const fieldPath = path ? `${path}.${key}` : key;
        const classified = classifyReturningValue(field, fieldPath);

        if (classified.kind === 'constant') {
          // A literal reads back as it is — it used to be dropped from the row
          shape.push({ key, read: { kind: 'constant', value: classified.value } });
        } else if (classified.kind === 'expression') {
          // Columns of the mutated row read off the CTE; a navigation's, off its join
          const context: SqlBuildContext = {
            paramCounter: currentParamCounter,
            params: allParams,
            lateralTableAliasMap: new Map([[this.schema.name, '__mutation__']]),
          };
          const expressionSql = renderReturningExpression(classified.fragment, context, ref => this.isMutatedRowColumn(ref), mutationColumnSql);
          currentParamCounter = context.paramCounter;
          selectParts.push(`${expressionSql} AS "${fieldPath}"`);
          shape.push({ key, read: { kind: 'value', column: fieldPath, mapper: fragmentReadMapper(classified.fragment) } });
        } else if (classified.kind === 'column') {
          // Direct field reference
          const tableAlias = (field as any).__tableAlias as string;
          const dbColumnName = (field as any).__dbColumnName as string;

          if (this.isMutatedRowColumn(classified.ref)) {
            selectParts.push(`${mutationColumnSql(classified.ref)} AS "${fieldPath}"`);
          } else {
            selectParts.push(`"${tableAlias}"."${dbColumnName}" AS "${fieldPath}"`);
          }

          shape.push({ key, read: { kind: 'value', column: fieldPath, mapper: this.returningColumnMapper(classified.ref) } });
        } else if (classified.kind === 'collection') {
          if (!(field instanceof CollectionQueryBuilder)) {
            throw new Error(`RETURNING field "${fieldPath}" is a collection result this RETURNING cannot build`);
          }

          // CollectionQueryBuilder (.toList(), .firstOrDefault())
          // Build a correlated subquery that references joined tables from the main query
          const collectionBuilder = field as CollectionQueryBuilder<any>;
          const context = buildCollectionContext();

          // A column of the mutated row the collection reads renders under "__mutation__" as well,
          // for the build — and the CTE returns it
          const mutatedRowRefs = collectionBuilder.getOuterFieldRefs()
            .filter(ref => (ref as any).__tableAlias === this.schema.name && !isForeignChainRef(ref, this.chainId));
          for (const ref of mutatedRowRefs) {
            mainTableColumns.add(ref.__dbColumnName);
            (ref as any).__tableAlias = '__mutation__';
          }

          // Build the CTE/subquery using lateral strategy. A collection hanging off a path the plan
          // renders under a path alias joins that path itself — bound by name, its correlated form
          // would read the other path's join (see buildProjectedCollection)
          let cteResult: ReturnType<CollectionQueryBuilder<any>['buildCTE']>;
          try {
            cteResult = collectionBuilder.buildCTE(
              context,
              undefined,
              undefined,
              CollectionQueryBuilder.pathRenamedIn(collectionBuilder, this.navigationPlan, this.schema.name)
            );
          } finally {
            for (const ref of mutatedRowRefs) {
              (ref as any).__tableAlias = this.schema.name;
            }
          }
          lateralCounter = context.cteCounter;
          currentParamCounter = context.paramCounter; // Track new param index after collection subquery

          // The mapping reads what the build learned about the collection (a collection selecting
          // ONE value unwraps its items) off the builder that was built
          navigationInfo.collectionFields?.set(fieldPath, collectionBuilder);

          // The lateral strategy returns either:
          // 1. A correlated subquery in selectExpression (no join needed)
          // 2. A LATERAL JOIN with joinClause and selectExpression
          if (cteResult.joinClause && cteResult.joinClause.trim()) {
            collectionSubqueries.push({
              fieldPath,
              lateralAlias: cteResult.tableName || `lateral_${lateralCounter - 1}`,
              joinClause: cteResult.joinClause,
              selectExpression: cteResult.selectExpression || `"${cteResult.tableName}".data`,
            });
            selectParts.push(`${cteResult.selectExpression || `"${cteResult.tableName}".data`} AS "${fieldPath}"`);
          } else if (cteResult.selectExpression) {
            // Correlated subquery in SELECT
            selectParts.push(`${cteResult.selectExpression} AS "${fieldPath}"`);
          }

          // Its items read through their columns' mappers, as a SELECT reads them
          shape.push({ key, read: { kind: 'collection', column: fieldPath, collection: collectionBuilder } });
        } else if (classified.kind === 'nested') {
          // Nested plain object - recurse into it and mark as nested path
          nestedPaths.add(fieldPath);
          shape.push({ key, read: { kind: 'nested', shape: processSelection(field, fieldPath) } });
        }
      }

      return shape;
    };

    const shape = processSelection(selection);

    if (selectParts.length === 0) {
      // Only literals: the statement still yields one row per mutated row
      selectParts.push(`NULL AS "${RETURNING_PLACEHOLDER_COLUMN}"`);
    }

    // Include foreign keys needed for joins - only for joins from main table
    for (const join of navigationInfo.joins) {
      // Only add FK to mainTableColumns if the join source is the main table
      if (join.sourceAlias === this.schema.name || !join.sourceAlias) {
        for (const fk of join.foreignKeys) {
          if (isLiteralKeyPart(fk)) continue; // Skip literal values
          const fkDbCol = getFkDbColumnName(this.schema, fk);
          mainTableColumns.add(fkDbCol);
        }
      }
    }

    // Include 'id' column if there are collection subqueries (needed for correlation)
    if (collectionSubqueries.length > 0 || (navigationInfo.collectionFields && navigationInfo.collectionFields.size > 0)) {
      // Find the 'id' column db name
      const idColEntry = Object.entries(this.schema.columns).find(([propName, _]) => propName === 'id');
      if (idColEntry) {
        const idDbCol = (idColEntry[1] as any).build().name;
        mainTableColumns.add(idDbCol);
      } else {
        // Fallback to 'id' if not found in schema
        mainTableColumns.add('id');
      }
    }

    // Build RETURNING clause for CTE with all needed columns from main table. Qualified by the table:
    // a WHERE reading a navigation joins it into the statement (UPDATE … FROM / DELETE … USING), and a
    // bare column that table has too ("id") was ambiguous
    const cteReturningCols = mainTableColumns.size > 0
      ? Array.from(mainTableColumns).map(col => `"${this.schema.name}"."${col}"`).join(', ')
      : `NULL AS "${RETURNING_PLACEHOLDER_COLUMN}"`;

    // Add RETURNING to the mutation SQL for CTE
    const mutationWithReturning = `${mutationSql} RETURNING ${cteReturningCols}`;

    // Build the JOINs for the outer SELECT
    const joinClauses: string[] = [];
    for (const join of navigationInfo.joins) {
      const qualifiedJoinTable = this.getQualifiedTableName(join.targetTable, join.targetSchema);

      // Find the db column names for the foreign keys
      const joinConditions: string[] = [];
      for (let i = 0; i < join.foreignKeys.length; i++) {
        const fk = join.foreignKeys[i];
        const match = join.matches[i] || 'id';

        if (isLiteralKeyPart(fk) || isLiteralKeyPart(match)) {
          // Literal key parts don't need column name resolution
          const fkSide = isLiteralKeyPart(fk)
            ? formatJoinValue('', fk)
            : `"${join.sourceAlias === this.schema.name || !join.sourceAlias ? '__mutation__' : join.sourceAlias}"."${getFkDbColumnName(this.schema, fk)}"`;
          const matchSide = formatJoinValue(join.alias, match);
          joinConditions.push(`${fkSide} = ${matchSide}`);
        } else if (join.sourceAlias === this.schema.name || !join.sourceAlias) {
          // FK is on main table - look up db column name from main schema
          const fkDbCol = getFkDbColumnName(this.schema, fk);
          joinConditions.push(`"__mutation__"."${fkDbCol}" = ${formatJoinValue(join.alias, match)}`);
        } else {
          // FK is on an intermediate joined table - look up from its schema
          const sourceTableName = aliasToSourceTable.get(join.sourceAlias);
          const sourceSchema = sourceTableName && this.schemaRegistry ? this.schemaRegistry.get(sourceTableName) : undefined;
          const fkDbCol = sourceSchema ? getFkDbColumnName(sourceSchema, fk) : fk;
          joinConditions.push(`"${join.sourceAlias}"."${fkDbCol}" = ${formatJoinValue(join.alias, match)}`);
        }
      }

      const joinType = join.isMandatory ? 'INNER JOIN' : 'LEFT JOIN';
      joinClauses.push(`${joinType} ${qualifiedJoinTable} AS "${join.alias}" ON ${joinConditions.join(' AND ')}`);
    }

    // Add LATERAL JOINs for collections
    for (const collection of collectionSubqueries) {
      joinClauses.push(collection.joinClause);
    }

    // Build the final CTE query
    const sql = `WITH "__mutation__" AS (
  ${mutationWithReturning}
)
SELECT ${selectParts.join(', ')}
FROM "__mutation__"
${joinClauses.join('\n')}`;

    return { sql, params: allParams, nestedPaths, read: { shape, scalar } };
  }

  /**
   * Create mock row for analysis
   * @internal
   */
  _createMockRow(): any {
    // Prototype-level cache — same pattern as the SelectQueryBuilder mock (see
    // MockRowCache). The signature includes the manual-join shape because join
    // sub-objects are part of the mock's surface; joined queries carry a per-query
    // alias counter, so their signatures are effectively unique and they degrade to
    // the uncached cost (built and discarded per row), while the far more common
    // join-less `qb|<table>` signature hits the shared prototype. Per-query state
    // (`chainId`, FieldRef cache, join sub-objects) lives in symbol-keyed slots read
    // through `this`. Opt-in via the same static switch; OFF = fresh prototype per row
    // (the pre-0.4.70 behaviour).
    const build = () => Object.defineProperties({}, this.buildRootMockDescriptors());
    const joinSig = this.manualJoins.length === 0
      ? ''
      : this.manualJoins
        .filter(j => !(j as any).isSubquery && j.schema)
        .map(j => `${j.alias}:${j.schema!.name}`)
        .join('+');

    const prototype = joinSig === ''
      ? MockRowCache.getOrBuildForSchema('qb', this.schema, this.schemaRegistry, build)
      : MockRowCache.getOrBuild(`qb|${MockRowCache.modelKey(this.schemaRegistry)}|${this.schema.name}|${joinSig}`, build);

    return mintMockRow(prototype, this.chainId);
  }

  /**
   * Builds the shared property-descriptor map for {@link _createMockRow}'s cached path.
   * The getters read per-row state through `this`-bound symbol slots; values captured at
   * build time are signature-constants identical for every row of the signature.
   */
  private buildRootMockDescriptors(): PropertyDescriptorMap {
    const tableAlias = this.schema.name;

    // Performance: Use pre-computed column name map if available
    const columnNameMap = getColumnNameMapForSchema(this.schema);

    // Build a mapper lookup for columns (only when needed)
    const columnMappers: Record<string, any> = {};
    const columnSqlTypes: Record<string, string> = {};
    for (const [colName, meta] of getSchemaColumnMeta(this.schema)) {
      if (meta.mapper) {
        columnMappers[colName] = meta.mapper;
      }
      if (meta.type) {
        columnSqlTypes[colName] = meta.type;
      }
    }

    const descriptors: PropertyDescriptorMap = {};

    // Add columns as FieldRef objects - type-safe with property name and database column name
    for (const [colName, dbColumnName] of columnNameMap) {
      const mapper = columnMappers[colName];
      const sqlType = columnSqlTypes[colName];
      const column = sharedColumn({ __fieldName: colName, __dbColumnName: dbColumnName, __tableAlias: tableAlias, __mapper: mapper, __sqlType: sqlType });
      descriptors[colName] = {
        get(this: any) {
          const { refs, chainId } = slotsOf(this);
          let cached = refs[colName];
          if (!cached) {
            cached = refs[colName] = {
              __fieldName: colName,
              __dbColumnName: dbColumnName,
              __tableAlias: tableAlias,
              __chainId: chainId,
              // Include mapper for toDriver transformation in conditions
              __mapper: mapper,
              // Column SQL type — lets flag* emit width-exact mask casts
              __sqlType: sqlType,
              __column: column,
            };
          }
          return cached;
        },
        enumerable: true,
        configurable: true,
      };
    }

    // Captured at descriptor-build time — identical for every row of this signature.
    const manualJoins = this.manualJoins;

    // Add columns from manually joined tables
    for (const join of manualJoins) {
      // Skip subquery joins (they don't have a schema)
      if ((join as any).isSubquery || !join.schema) {
        continue;
      }

      // The join sub-object is built lazily per row (its FieldRef cache and identity are
      // row-scoped, exactly as the pre-prototype own-property sub-object was) and
      // memoized in the row's navigation slot so repeated accesses share one object.
      const joinSchema = join.schema;
      const joinAlias = join.alias;
      descriptors[joinAlias] = {
        get(this: any) {
          const navCache = slotsOf(this).navigations ??= {};
          let sub = navCache[joinAlias];
          if (sub === undefined) {
            sub = navCache[joinAlias] = {};
            const joinColumnNameMap = getColumnNameMapForSchema(joinSchema);
            const joinFieldRefCache: Record<string, any> = {};
            for (const [colName, dbColumnName] of joinColumnNameMap) {
              Object.defineProperty(sub, colName, {
                get() {
                  let cached = joinFieldRefCache[colName];
                  if (!cached) {
                    cached = joinFieldRefCache[colName] = {
                      __fieldName: colName,
                      __dbColumnName: dbColumnName,
                      __tableAlias: joinAlias,
                    };
                  }
                  return cached;
                },
                enumerable: true,
                configurable: true,
              });
            }
          }
          return sub;
        },
        enumerable: true,
        configurable: true,
      };
    }

    // Performance: Use pre-computed relation entries
    const relationEntries = getRelationEntriesForSchema(this.schema);

    // Values captured at descriptor-build time — identical for every row of this
    // signature (the registry is the process-wide schema registry).
    const schemaRegistry = this.schemaRegistry;
    const sourceTableName = this.schema.name;

    // Add relations as CollectionQueryBuilder or ReferenceQueryBuilder
    for (const [relName, relConfig] of relationEntries) {
      // Try to get target schema from registry (preferred, has full relations) or cached schema
      let targetSchema: TableSchema | undefined;
      if (schemaRegistry) {
        targetSchema = schemaRegistry.get(relConfig.targetTable);
      }
      if (!targetSchema) {
        // Performance: Use cached target schema
        targetSchema = getTargetSchemaForRelation(this.schema, relName, relConfig);
      }

      if (relConfig.type === 'many') {
        // Non-enumerable to prevent Object.entries triggering getters (avoids stack overflow)
        descriptors[relName] = {
          get: () => {
            return new CollectionQueryBuilder(
              relName,
              relConfig.targetTable,
              relConfig.foreignKey || relConfig.foreignKeys?.[0] || '',
              sourceTableName,
              targetSchema,  // Pass the target schema directly
              schemaRegistry,  // Pass schema registry for nested resolution
              undefined,
              relConfig.foreignKeys,  // Propagate composite FK / literal predicates
              relConfig.matches
            );
          },
          enumerable: false,
          configurable: true,
        };
      } else {
        // For single reference (many-to-one), create a ReferenceQueryBuilder
        // Non-enumerable to prevent Object.entries triggering getters (avoids stack overflow)
        const holder: MockPrototypeHolder = {};
        descriptors[relName] = {
          get(this: any) {
            // One mock target row per row and relation (a selector reading `p.user.*` several
            // times used to mint a builder and a row per access)
            const slots = slotsOf(this);
            const navCache = slots.navigations ??= {};
            const cachedRow = navCache[relName];
            if (cachedRow !== undefined) {
              return cachedRow;
            }
            if (holder.prototype !== undefined && MockRowCache.isEnabled()) {
              return (navCache[relName] = mintMockRow(holder.prototype, slots.chainId));
            }
            const refBuilder = new ReferenceQueryBuilder(
              relName,
              relConfig.targetTable,
              relConfig.foreignKeys || [relConfig.foreignKey || ''],
              relConfig.matches || [],
              relConfig.isMandatory ?? false,
              targetSchema,  // Pass the target schema directly
              schemaRegistry,  // Pass schema registry for nested resolution
              [],  // Empty navigation path for first level navigation
              sourceTableName  // Pass source table name for lateral join correlation
            );
            // Return a mock object that exposes the target table's columns
            return (navCache[relName] = refBuilder.createMockTargetRow(holder, slots.chainId));
          },
          enumerable: false,
          configurable: true,
        };
      }
    }

    // The getter each column name ends up with on the prototype (a join or a relation of the same name
    // wins, as above), for readers of every column (see MOCK_ROW_COLUMN_GETTERS)
    const columnGetters = new Map<string, () => unknown>();
    for (const colName of columnNameMap.keys()) {
      const get = descriptors[colName]?.get;
      if (typeof get === 'function') {
        columnGetters.set(colName, get);
      }
    }
    descriptors[MOCK_ROW_COLUMN_GETTERS] = { value: columnGetters, enumerable: false, configurable: true };

    return descriptors;
  }

  /**
   * Create a proxy that wraps selected values and returns FieldRefs for property access
   * This enables orderBy and other operations to work with chained selects
   * @param preserveOriginal - If true (for WHERE), preserve original column names; if false (for ORDER BY), use alias names
   */
  private createFieldRefProxy(selectedMock: any, preserveOriginal: boolean = false): any {
    if (!selectedMock || typeof selectedMock !== 'object') {
      return selectedMock;
    }

    // If it already has FieldRef properties, return as-is
    if ('__fieldName' in selectedMock && '__dbColumnName' in selectedMock) {
      return selectedMock;
    }

    // Create a proxy that returns FieldRefs for each property access
    return new Proxy(selectedMock, {
      get: (target, prop) => {
        if (typeof prop === 'symbol' || prop === 'constructor' || prop === 'then') {
          return target[prop];
        }

        const value = target[prop];

        // If the value is already a FieldRef
        if (value && typeof value === 'object' && '__fieldName' in value && '__dbColumnName' in value) {
          if (preserveOriginal) {
            // For WHERE: preserve original column name, table alias, mapper, and navigation aliases
            // This ensures WHERE references the actual database column with proper type conversion
            // and can resolve intermediate JOINs for multi-level navigation
            const fieldRef: any = {
              __fieldName: prop as string,
              __dbColumnName: (value as any).__dbColumnName,
              __tableAlias: (value as any).__tableAlias,
              __mapper: (value as any).__mapper,  // Preserve mapper for toDriver in conditions
            };
            if ((value as any).__navigationAliases) {
              fieldRef.__navigationAliases = (value as any).__navigationAliases;
            }
            if ((value as any).__sourceTable) {
              fieldRef.__sourceTable = (value as any).__sourceTable;
            }
            if ((value as any).__joinPath) {
              fieldRef.__joinPath = (value as any).__joinPath;
            }
            // Keep the query identity. Without it a ref that reaches a correlated subquery is
            // anonymous, `isForeignChainRef()` takes it for the subquery's own, and its alias is
            // resolved by NAME against the subquery's relations — joining a same-named hasOne
            // navigation that shadows the outer table and binds the correlation to itself.
            if ((value as any).__chainId != null) {
              fieldRef.__chainId = (value as any).__chainId;
            }
            return fieldRef;
          } else {
            // For ORDER BY: use the alias (property name) as the column name
            // In chained selects, the alias becomes the column name in the subquery
            return {
              __fieldName: prop as string,
              __dbColumnName: prop as string,
              // No table alias - column comes from the selection/subquery
            };
          }
        }

        // If the value is a SqlFragment, treat it as a FieldRef using the property name as the alias
        if (value && typeof value === 'object' && value instanceof SqlFragment) {
          // A condition (a later where(), a join's on / filter) reaches a computed value only by its
          // alias: the query computing it has no such column, or the table has one by that name,
          // which the condition would filter instead. PostgreSQL computes a window after WHERE and the
          // joins, so a window value can never be filtered here — refuse it rather than filter wrong.
          if (preserveOriginal && holdsWindowFragment(value)) {
            throw new TypeError(
              `\`${String(prop)}\` is a window function value: PostgreSQL computes window functions after WHERE and the joins, `
              + 'so it cannot be filtered in the query that computes it — compute it in a CTE (DbCteBuilder.with) and filter '
              + 'where the CTE is read: db.selectFromCte(cte).where(…)'
            );
          }

          return {
            __fieldName: prop as string,
            __dbColumnName: prop as string,
          };
        }

        // Navigation builders (hasMany -> CollectionQueryBuilder, hasOne ->
        // ReferenceQueryBuilder, and nested QueryBuilders surfaced via
        // mock-row getters) must pass through untouched, so callers like
        // `exists(p.children.where(...))` can still reach .where(), .exists(),
        // .select() etc. on the second .where() call (where the row has been
        // wrapped in this proxy via DbEntityTable.where()'s all-columns
        // selector). Wrapping them in another get-trap proxy turned their
        // methods into FieldRef objects and produced
        // "TypeError: p.<navProp>.where is not a function".
        if (
          value instanceof CollectionQueryBuilder
          || value instanceof ReferenceQueryBuilder
          || value instanceof QueryBuilder
          || value instanceof SelectQueryBuilder
        ) {
          return value;
        }

        // If the value is an object (nested selection), recursively wrap it
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          return this.createFieldRefProxy(value, preserveOriginal);
        }

        // For primitive values or arrays, create a FieldRef
        // Use the property name as both fieldName and dbColumnName
        return {
          __fieldName: prop as string,
          __dbColumnName: prop as string,
        };
      }
    });
  }

  /**
   * Detect navigation property references in selection and add necessary JOINs
   * Supports multi-level navigation like task.level.createdBy
   */
  /**
   * Try to build flat SQL SELECT parts for a nested object containing FieldRefs.
   * Uses path-encoded aliases (e.g., __nested__address__street) for JS-side reconstruction.
   * This is more performant than json_build_object() as it avoids JSON serialization overhead.
   *
   * @param obj The nested object from the selector
   * @param context Query context for parameter tracking
   * @param joins Array to add necessary JOINs
   * @param selectParts Array to add SELECT parts to
   * @param pathPrefix Current path prefix for alias encoding (e.g., "__nested__address")
   * @param nestedPaths Set to track all nested paths for reconstruction
   * @returns true if handled as nested object, false if not a valid nested object
   */
  private tryBuildFlatNestedSelect(
    obj: any,
    context: QueryContext,
    joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>,
    selectParts: string[],
    pathPrefix: string,
    nestedPaths: Set<string>
  ): boolean {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return false;
    }

    const entries = Object.entries(obj);
    if (entries.length === 0) {
      return false;
    }

    // A collection at ANY depth takes the caller's collection-aware path — decided before anything
    // is emitted. A collection found half-way used to return false after the siblings' columns were
    // already in the SELECT list.
    if (this.hasNestedCollections(obj)) {
      return false;
    }

    // Track this path as a nested object
    nestedPaths.add(pathPrefix);

    for (const [nestedKey, nestedValue] of entries) {
      this.renderFlatNestedLeaf(nestedValue, `${pathPrefix}__${nestedKey}`, context, joins, selectParts, (inner, innerPath) => {
        // An empty nested object has no column to read (and is left out)
        this.tryBuildFlatNestedSelect(inner, context, joins, selectParts, innerPath, nestedPaths);
      });
    }

    return true;
  }

  /**
   * One value of a flattened nested object: an `sql` expression (a subquery renders as one), a
   * column (its navigation joined), NULL, a nested object flattened further by `recurse` (a
   * navigation row projected whole flattens as its columns), or a value bound as a parameter — a
   * Date or any class instance included. A Date used to be walked as a nested object: with no own
   * keys it made the whole object fall off the flat path after its siblings' columns were emitted,
   * and the object was then bound as ONE parameter, mock column refs and all.
   */
  private renderFlatNestedLeaf(
    nestedValue: unknown,
    fieldPath: string,
    context: QueryContext,
    joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>,
    selectParts: string[],
    recurse: (inner: Record<string, unknown>, fieldPath: string) => void
  ): void {
    if (nestedValue instanceof SqlFragment || nestedValue instanceof Subquery) {
      // SQL Fragment - build the SQL expression
      const sqlBuildContext = {
        paramCounter: context.paramCounter,
        params: context.allParams,
        useJsonArrayAggregation: context.useJsonArrayAggregation,
        hoistedCteNames: context.hoistedCteNames,
        // A nested object's value is a column of its own: the driver reads it directly
        jsonArrayRoot: context.jsonArrayProjection ? projectedValueRoot(nestedValue) : undefined,
      };
      const fragment = nestedValue instanceof SqlFragment ? nestedValue : new SqlFragment(['', ''], [nestedValue]);
      const fragmentSql = fragment.buildSql(sqlBuildContext);
      context.paramCounter = sqlBuildContext.paramCounter;
      selectParts.push(`${fragmentSql} as "${fieldPath}"`);
    } else if (typeof nestedValue === 'object' && nestedValue !== null && '__dbColumnName' in nestedValue) {
      // FieldRef - extract table alias and column name
      const ref = nestedValue as any;
      const tableAlias = ref.__tableAlias ? ref.__tableAlias as string : this.schema.name;
      const columnName = ref.__dbColumnName as string;

      // Add JOIN if needed for navigation fields
      if (tableAlias !== this.schema.name) {
        const relConfig = this.relationForRef(ref, tableAlias);
        if (relConfig && !joins.find(j => j.alias === tableAlias)) {
          let targetSchema: string | undefined;
          if (relConfig.targetTableBuilder) {
            const targetTableSchema = relConfig.targetTableBuilder.build();
            targetSchema = targetTableSchema.schema;
          }
          joins.push({
            alias: tableAlias,
            targetTable: relConfig.targetTable,
            targetSchema,
            foreignKeys: relConfig.foreignKeys || [relConfig.foreignKey || ''],
            matches: relConfig.matches || [],
            isMandatory: relConfig.isMandatory ?? false,
          });
        }
      }

      selectParts.push(`"${tableAlias}"."${columnName}" as "${fieldPath}"`);
    } else if (nestedValue === undefined || nestedValue === null) {
      selectParts.push(`NULL as "${fieldPath}"`);
    } else if (typeof nestedValue === 'object' && isReferenceMockRow(nestedValue)) {
      // A navigation row projected whole: its columns
      recurse(materializeMockSelection(nestedValue), fieldPath);
    } else if (isPlainNestedProjection(nestedValue)) {
      // Recursively handle deeper nested objects
      recurse(nestedValue, fieldPath);
    } else {
      // Literal value (string, number, boolean, Date, a list of values) — a list of columns has no
      // one SQL value: it used to be bound as a parameter, the mock column refs serialized into it
      assertProjectionArrayOfValues(nestedValue, fieldPath.substring('__nested__'.length).split('__').join('.'), 'select()');
      selectParts.push(`${projectionLiteralSql(nestedValue, context)} as "${fieldPath}"`);
    }
  }

  /**
   * The rows of one result set with their nested objects rebuilt (see reconstructNestedObjects). Every row
   * of a statement carries the same aliases, so the fold is compiled once from the first row's (see
   * compileNestedFold) and replayed on every row that has exactly those; any other row — or any set of
   * aliases a compiled fold might fold otherwise — is rebuilt alias by alias, each alias's path split once
   * for the result set. Splitting every alias of every row was most of the time a navigation row projected
   * whole (`{ author: p.user }`, a column per value) took to read.
   */
  private reconstructNestedRows(rows: any[], nestedPaths: Set<string>): any[] {
    const splitPaths = new Map<string, string[]>();
    const first = rows[0];
    const fold = nestedPaths.size > 0 && first !== null && typeof first === 'object' ? compileNestedFold(Object.keys(first)) : undefined;

    return rows.map(row => (fold !== undefined ? foldNestedRow(row, fold) : undefined) ?? this.reconstructNestedObjects(row, nestedPaths, splitPaths));
  }

  /**
   * Reconstruct nested objects from flat row data with path-encoded column names.
   * Transforms { "__nested__address__street": "Main St", "__nested__address__city": "NYC" }
   * into { address: { street: "Main St", city: "NYC" } }
   * Also handles nested collections with paths like "__nested__content__posts"
   * Values are left as the driver read them: each is read through its own field's read by
   * transformResults (a count's numeric string becomes a number there, a text column's '01234' stays
   * text — every nested numeric-looking string used to become a number here).
   */
  private reconstructNestedObjects(row: any, nestedPaths: Set<string>, splitPaths?: Map<string, string[]>): any {
    if (nestedPaths.size === 0) {
      return row;
    }

    const result: any = {};
    const nestedPrefix = '__nested__';

    for (const [key, value] of Object.entries(row)) {
      if (key.startsWith(nestedPrefix)) {
        // This is a nested field - parse the path (once per result set, see reconstructNestedRows) and set the value
        let pathParts = splitPaths?.get(key);
        if (pathParts === undefined) {
          pathParts = key.substring(nestedPrefix.length).split('__');
          splitPaths?.set(key, pathParts);
        }
        let current = result;
        for (let i = 0; i < pathParts.length - 1; i++) {
          const part = pathParts[i];
          if (!(part in current)) {
            current[part] = {};
          }
          current = current[part];
        }
        current[pathParts[pathParts.length - 1]] = value;
      } else {
        // Regular field
        result[key] = value;
      }
    }

    return result;
  }

  /**
   * Check if an object contains any CollectionQueryBuilder instances (recursively)
   */
  private hasNestedCollections(obj: any): boolean {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return false;
    }

    for (const value of Object.values(obj)) {
      if (value instanceof CollectionQueryBuilder) {
        return true;
      }
      if (value && typeof value === 'object' && '__collectionResult' in value) {
        return true;
      }
      if (value && typeof value === 'object' && !Array.isArray(value) && !('__dbColumnName' in value)) {
        if (this.hasNestedCollections(value)) {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Build flat SQL SELECT parts for a nested object, excluding collections.
   * Collections are added to collectionFields for separate handling.
   */
  private tryBuildFlatNestedSelectExcludingCollections(
    obj: any,
    context: QueryContext,
    joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>,
    selectParts: string[],
    pathPrefix: string,
    nestedPaths: Set<string>,
    collectionFields: Array<{ name: string; cteName: string; isCTE: boolean; joinClause?: string; selectExpression?: string; parentKey?: string }>
  ): void {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return;
    }

    // Track this path as a nested object
    nestedPaths.add(pathPrefix);

    for (const [nestedKey, nestedValue] of Object.entries(obj)) {
      const fieldPath = `${pathPrefix}__${nestedKey}`;

      // Check if this is a collection - handle it separately
      if (nestedValue instanceof CollectionQueryBuilder || (nestedValue && typeof nestedValue === 'object' && '__collectionResult' in nestedValue)) {
        // Build CTE for collection and add to collectionFields
        const cteData = this.buildProjectedCollection(nestedValue, context);
        const isCTE = cteData.isCTE !== false;

        collectionFields.push({
          name: fieldPath, // Use full path as the name
          cteName: cteData.tableName || `cte_${context.cteCounter - 1}`,
          isCTE,
          joinClause: cteData.joinClause,
          selectExpression: cteData.selectExpression,
          parentKey: cteData.parentKey,
        });
        continue;
      }

      this.renderFlatNestedLeaf(nestedValue, fieldPath, context, joins, selectParts, (inner, innerPath) => {
        this.tryBuildFlatNestedSelectExcludingCollections(inner, context, joins, selectParts, innerPath, nestedPaths, collectionFields);
      });
    }
  }

  /**
   * Runs one build under the navigation plan of `selection` (the projection, when the build has one),
   * `condition` (its WHERE) and `extraRefs`: every reference-navigation path they traverse is joined
   * on its own parent, and the refs of a path that lost its plain alias to another path ending in the
   * same relation name render under a path alias until `build` returns. See NavigationAliasPlan.
   */
  private withNavigationPlan<T>(
    selection: unknown,
    condition: Condition | undefined,
    build: () => T,
    extraRefs?: readonly unknown[]
  ): T {
    const plan = new NavigationAliasPlan(this.schema, this.schema.name, this.schemaRegistry, this.chainId);
    const collectionPaths: string[][] = [];
    this.addSelectionToNavigationPlan(selection, plan, collectionPaths);

    if (condition) {
      for (const ref of condition.getFieldRefs()) {
        plan.addRef(ref);
      }
    }

    if (extraRefs) {
      for (const ref of extraRefs) {
        plan.addRef(ref);
      }
    }

    // After every ref: at equal depth, a path a field reads keeps the plain alias
    for (const path of collectionPaths) {
      plan.addPath(path);
    }

    const sealed = plan.seal();
    const previous = this.navigationPlan;
    this.navigationPlan = sealed;
    const restore = sealed?.apply();

    try {
      // The collections hanging off a path lateralJoin() opted in probe it where they join it anew
      return withProbedPaths(this.chainId, this.schema.name, this.lateralNavigations, build);
    } finally {
      restore?.();
      this.navigationPlan = previous;
    }
  }

  /**
   * Records the navigation paths a projection traverses: its field refs, the refs inside its `sql`
   * fragments and nested objects, and navigation rows projected whole (which render from the table
   * their first column's ref names). Collections and subqueries plan their own; the path a collection
   * hangs off (when it starts at the root) goes to `collectionPaths`, the refs by which a projected
   * subquery reads our row are recorded with the lowest precedence (NavigationAliasPlan.addSecondaryRef).
   */
  private addSelectionToNavigationPlan(value: unknown, plan: NavigationAliasPlan, collectionPaths: string[][]): void {
    if (value === null || typeof value !== 'object') {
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

    if (value instanceof CollectionQueryBuilder) {
      // The refs by which it reads our row are ours to join (and alias)
      for (const ref of value.getOuterFieldRefs()) {
        plan.addRef(ref);
      }

      const path = value.getNavigationPath();

      if (path.length > 0 && path[0].sourceAlias === this.schema.name) {
        collectionPaths.push(path.map(step => step.alias));
      }
      return;
    }

    if (value instanceof Subquery) {
      // A projected subquery plans its own navigations; the refs by which it reads OUR row are ours —
      // with the lowest precedence for a plain alias: every alias the query's own paths render under
      // (which raw `sql` may name) stays what it is without the subquery, whose path takes a path alias
      // when another path owns the name
      for (const ref of value.getOuterFieldRefs()) {
        plan.addSecondaryRef(ref);
      }
      return;
    }

    if (Array.isArray(value) || value instanceof ReferenceQueryBuilder) {
      return;
    }

    // A navigation row projected whole renders as its columns: each is a ref of its path (a path
    // alias renames them all — naming only the first left the others under the plain alias)
    if (isReferenceMockRow(value)) {
      const columns = materializeMockSelection(value);

      for (const key in columns) {
        plan.addRef(columns[key]);
      }
      return;
    }

    for (const key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        this.addSelectionToNavigationPlan((value as any)[key], plan, collectionPaths);
      }
    }
  }

  /** Adds the joins of a planned navigation hop and of every hop above it, each on its own parent. */
  private addPlannedJoins(
    node: NavigationPathNode,
    joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>
  ): void {
    if (node.parent !== undefined) {
      this.addPlannedJoins(node.parent, joins);
    }

    if (!joins.some(join => join.alias === node.alias)) {
      joins.push(this.navigationPlan!.joinOf(node));
    }
  }

  private detectAndAddJoinsFromSelection(selection: any, joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>): void {
    if (!selection || typeof selection !== 'object') {
      return;
    }

    // A selector returning one column or expression: its navigations are joined like a field's
    // (`e => e.book.name` used to render without the join — "missing FROM-clause entry")
    if (isScalarSelection(selection)) {
      selection = { value: selection };
    }

    // Navigations of a manually joined table name their joins themselves — added first, verbatim
    this.addExplicitJoinPathsFromSelection(selection, joins);

    // First pass: collect all table aliases
    const allTableAliases = new Set<string>();
    this.collectTableAliasesFromSelection(selection, allTableAliases);

    // Second pass: resolve all joins through the schema graph
    this.resolveJoinsForTableAliases(allTableAliases, joins);
  }

  /**
   * Builds a projected collection. When the build's navigation plan renders the last hop of the path
   * the collection hangs off under another alias (another path owns the relation name), the collection
   * must not correlate to the root's join of that name — see CollectionQueryBuilder.buildCTE.
   */
  private buildProjectedCollection(value: any, context: QueryContext): { sql: string; params: any[]; isCTE?: boolean; joinClause?: string; selectExpression?: string; tableName?: string; memoId?: number; parentKey?: string } {
    const joinOwnPath = value instanceof CollectionQueryBuilder
      && CollectionQueryBuilder.pathRenamedIn(value, this.navigationPlan, this.schema.name);
    const built = value.buildCTE(context, undefined, undefined, joinOwnPath);

    return value instanceof CollectionQueryBuilder ? { ...built, parentKey: this.collectionParentKeySql(value) } : built;
  }

  /**
   * The parent key a CTE aggregate of `collection` joins back on: the collection's principal key
   * column (`withPrincipalKey`, `id` by default) of the row it hangs off — the root row, or the last
   * hop of the navigation path it hangs off, under that hop's (planned) alias. The CTE join used to
   * name the root's `id` for every collection, pairing a path's aggregate with the ROOT row's id.
   */
  private collectionParentKeySql(collection: CollectionQueryBuilder<any>): string {
    const qualifiedTableName = this.getQualifiedTableName(this.schema.name, this.schema.schema);
    const key = collection.getParentKeyColumn();
    const path = collection.getNavigationPath();

    if (path.length === 0 || path[0].sourceAlias !== this.schema.name) {
      return key === 'id' ? `${qualifiedTableName}.id` : `${qualifiedTableName}."${key}"`;
    }

    const node = this.navigationPlan?.nodeForPath(path.map(step => step.alias));

    return `"${node?.alias ?? path[path.length - 1].alias}"."${key}"`;
  }

  /**
   * Joins the navigation path of every projected collection whose SQL reads the path's last hop
   * from THIS scope (see CollectionQueryBuilder.correlatesThroughEnclosingPath): a count, flat list
   * or CTE / temp-table aggregate over `ln.edition.book.editions` correlates to `"book"."id"`, which
   * used to be joined only when the projection happened to read `book` too (`missing FROM-clause
   * entry for table "book"`).
   */
  private addCollectionPathJoins(
    selection: any,
    joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>,
    strategy: CollectionStrategyType
  ): void {
    if (!selection || typeof selection !== 'object' || Array.isArray(selection) || selection instanceof SqlFragment || '__dbColumnName' in selection || isReferenceMockRow(selection)) {
      return;
    }

    for (const key in selection) {
      if (!Object.prototype.hasOwnProperty.call(selection, key)) {
        continue;
      }

      const value = selection[key];

      if (value instanceof CollectionQueryBuilder) {
        const path = value.getNavigationPath();

        if (path.length === 0 || path[0].sourceAlias !== this.schema.name || !value.correlatesThroughEnclosingPath(strategy)) {
          continue;
        }

        const node = this.navigationPlan?.nodeForPath(path.map(step => step.alias));

        if (node !== undefined) {
          this.addPlannedJoins(node, joins);
          continue;
        }

        for (const step of path) {
          if (!joins.some(join => join.alias === step.alias)) {
            joins.push({
              alias: step.alias,
              targetTable: step.targetTable,
              targetSchema: step.targetSchema,
              foreignKeys: step.foreignKeys,
              matches: step.matches,
              isMandatory: step.isMandatory,
              sourceAlias: step.sourceAlias,
            });
          }
        }
      } else if (value && typeof value === 'object' && !(value instanceof Subquery)) {
        this.addCollectionPathJoins(value, joins, strategy);
      }
    }
  }

  /**
   * A collection of a MANUALLY joined table — or of a navigation below one — correlates to the
   * join's alias. The LATERAL strategy renders exactly that; the CTE and temp-table strategies
   * attach their aggregate to the ROOT row's id and would pair it with the wrong parent without an
   * error, so they refuse it.
   */
  private assertJoinedCollectionStrategy(value: unknown, context: QueryContext): void {
    const strategy = context.collectionStrategy || 'lateral';

    if (strategy === 'lateral' || !(value instanceof CollectionQueryBuilder)) {
      return;
    }

    const path = value.getNavigationPath();
    const anchor = path.length > 0 ? path[0].sourceAlias : value.getSourceAlias();

    if (this.manualJoins.some(join => join.alias === anchor)) {
      throw new Error(
        `The collection "${value.getRelationName()}" of the joined table "${value.getSourceAlias()}" needs the 'lateral' `
        + `collection strategy: the '${strategy}' strategy attaches a collection to the root row.`
      );
    }
  }

  /**
   * Adds the joins of every navigation hop below a MANUALLY joined table that the selection
   * reaches: the `__joinPath` of a column read through such a navigation, and the navigation
   * path of a collection hanging off one. Those hops render under explicit aliases
   * (explicitNavigationAlias) that the by-name resolution cannot find — and must not: by name,
   * `post.user` would bind to the root's own `user`.
   */
  private addExplicitJoinPathsFromSelection(
    selection: any,
    joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>
  ): void {
    // A navigation row projected whole renders as its columns (own-property walks see none of them)
    for (const value of Object.values(materializeMockSelection(selection))) {
      if (!value || typeof value !== 'object') {
        continue;
      }

      if (value instanceof CollectionQueryBuilder) {
        const path = value.getNavigationPath();

        if (path.length > 0 && this.manualJoins.some(join => join.alias === path[0].sourceAlias)) {
          addExplicitJoinPath(path, joins);
        }
      } else if (value instanceof SqlFragment) {
        for (const fieldRef of value.getFieldRefs()) {
          addExplicitJoinPath((fieldRef as any).__joinPath, joins);
        }
      } else if (value instanceof Subquery) {
        // Only the refs by which a projected subquery reads OUR row — never its own selection's
        for (const fieldRef of value.getOuterFieldRefs()) {
          addExplicitJoinPath((fieldRef as any).__joinPath, joins);
        }
      } else if ('__dbColumnName' in value) {
        addExplicitJoinPath((value as any).__joinPath, joins);
      } else if (!Array.isArray(value)) {
        this.addExplicitJoinPathsFromSelection(value, joins);
      }
    }
  }

  /**
   * Collect all table aliases from a selection
   */
  private collectTableAliasesFromSelection(selection: any, allTableAliases: Set<string>): void {
    if (!selection || typeof selection !== 'object') {
      return;
    }

    // A navigation row projected whole renders as its columns (own-property walks see none of them)
    for (const [_key, value] of Object.entries(materializeMockSelection(selection))) {
      // A ref from another chain is a correlation to an enclosing query, which already has
      // that table in scope — resolving it here would join a second copy of it into this
      // subquery. Same rule as the WHERE path; see isForeignChainRef.
      if (isForeignChainRef(value, this.chainId)) {
        continue;
      }

      if (value && typeof value === 'object' && '__tableAlias' in value && '__dbColumnName' in value) {
        // A navigation of the build's plan collects the aliases of its own path, in the same order
        if (this.collectPlannedAliases(value, allTableAliases)) {
          continue;
        }

        // This is a FieldRef with a table alias
        const tableAlias = value.__tableAlias as string;
        if (tableAlias && tableAlias !== this.schema.name) {
          allTableAliases.add(tableAlias);
        }
        // Also collect intermediate navigation aliases for multi-level navigation (e.g., task.level.name)
        if ('__navigationAliases' in value && Array.isArray((value as any).__navigationAliases)) {
          for (const navAlias of (value as any).__navigationAliases) {
            if (navAlias && navAlias !== this.schema.name) {
              allTableAliases.add(navAlias);
            }
          }
        }
      } else if (value instanceof SqlFragment) {
        // SqlFragment may contain navigation property references
        const fieldRefs = value.getFieldRefs();
        for (const fieldRef of fieldRefs) {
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
          // Also collect intermediate navigation aliases for multi-level navigation
          if ('__navigationAliases' in fieldRef && Array.isArray((fieldRef as any).__navigationAliases)) {
            for (const navAlias of (fieldRef as any).__navigationAliases) {
              if (navAlias && navAlias !== this.schema.name) {
                allTableAliases.add(navAlias);
              }
            }
          }
        }
      } else if (value instanceof CollectionQueryBuilder) {
        // What a projected collection reads from OUR row — a column of a navigation of ours, in its
        // WHERE, projection or ORDER BY — must be in scope for its subquery to bind
        this.collectTableAliasesFromSelection(value.getOuterFieldRefs(), allTableAliases);
      } else if (value instanceof Subquery) {
        // So must what a projected subquery reads from OUR row (its correlation), as for the same
        // subquery in a WHERE exists(): `"user"."age"` used to render with no JOIN of "user"
        this.collectTableAliasesFromSelection(value.getOuterFieldRefs(), allTableAliases);
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        // Recursively check nested objects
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
   * The relation `ref` navigates, or `undefined` when `ref` does not belong to this query.
   *
   * Every inline "field ref -> relation -> JOIN" site routes through here instead of reading
   * `this.schema.relations[alias]` directly, because the alias alone cannot tell a navigation
   * of OURS from a correlation to an enclosing query: a relation name may equal an outer
   * table's alias (a child's `library` navigation against a parent table also called
   * `library`). Joining on that name pulls a second copy of the outer table into this query
   * and rebinds the correlation to it — the predicate then compares the inner row with
   * itself and is true for every row, with no SQL error and no type error to show for it.
   *
   * See isForeignChainRef for how the two are told apart.
   */
  private relationForRef(ref: any, tableAlias: string): any {
    if (isForeignChainRef(ref, this.chainId)) {
      return undefined;
    }

    return this.schema.relations[tableAlias];
  }

  /**
   * Resolve all navigation joins by finding the correct path through the schema graph
   * This handles multi-level navigation like task.level.createdBy
   */
  private resolveJoinsForTableAliases(
    allTableAliases: Set<string>,
    joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>
  ): void {
    if (allTableAliases.size === 0) {
      return;
    }

    // Keep resolving until we've resolved all aliases or can't make progress
    const resolved = new Set<string>();
    let maxIterations = allTableAliases.size * 3; // Prevent infinite loops

    while (resolved.size < allTableAliases.size && maxIterations-- > 0) {
      // Build a map of already joined schemas for path resolution
      const joinedSchemas = new Map<string, TableSchema>();
      joinedSchemas.set(this.schema.name, this.schema);

      for (const join of joins) {
        // A hop below a manually joined table is not a place to look for a root chain's next hop
        if (explicitJoinEntries.has(join)) {
          continue;
        }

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
              // Get target schema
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
                sourceAlias,  // Track where this join comes from
              });
              resolved.add(alias);
              break;
            }
          }
        }
      }
    }
  }

  /**
   * Add a JOIN for a FieldRef if it references a related table
   * @deprecated Use detectAndAddJoinsFromSelection with multi-level resolution instead
   */
  private addJoinForFieldRef(fieldRef: any, joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>): void {
    if (!fieldRef || typeof fieldRef !== 'object' || !('__tableAlias' in fieldRef) || !('__dbColumnName' in fieldRef)) {
      return;
    }

    const tableAlias = fieldRef.__tableAlias as string;
    if (tableAlias && tableAlias !== this.schema.name && !joins.some(j => j.alias === tableAlias)) {
      // This references a related table - find the relation and add a JOIN
      const relation = this.relationForRef(fieldRef, tableAlias);
      if (relation && relation.type === 'one') {
        // Get target schema from targetTableBuilder if available
        let targetSchema: string | undefined;
        if (relation.targetTableBuilder) {
          const targetTableSchema = relation.targetTableBuilder.build();
          targetSchema = targetTableSchema.schema;
        }

        // Add a JOIN for this reference
        joins.push({
          alias: tableAlias,
          targetTable: relation.targetTable,
          targetSchema,
          foreignKeys: relation.foreignKeys || [relation.foreignKey || ''],
          matches: relation.matches || [],
          isMandatory: relation.isMandatory ?? false,
        });
      }
    }
  }

  /**
   * Detect navigation property references in a WHERE condition and add necessary JOINs
   */
  private detectAndAddJoinsFromCondition(condition: Condition | undefined, joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }>): void {
    if (!condition) {
      return;
    }

    // Collect all table aliases from the condition
    const allTableAliases = new Set<string>();
    const correlatedAliases = new Set<string>();
    const fieldRefs = condition.getFieldRefs();

    for (const fieldRef of fieldRefs) {
      // A ref minted by a DIFFERENT chain belongs to an enclosing query: it is a
      // CORRELATION, not one of our navigations, and the outer query already has that
      // table in scope. Joining it here would resolve the alias against OUR relations and
      // pull in a second, inner copy of the outer table — see isForeignChainRef.
      if (isForeignChainRef(fieldRef, this.chainId)) {
        if ('__tableAlias' in fieldRef && fieldRef.__tableAlias) {
          correlatedAliases.add(fieldRef.__tableAlias as string);
        }
        continue;
      }

      // A navigation of the build's plan collects the aliases of its own path
      if (this.collectPlannedAliases(fieldRef, allTableAliases)) {
        continue;
      }

      if ('__tableAlias' in fieldRef && fieldRef.__tableAlias) {
        const tableAlias = fieldRef.__tableAlias as string;
        if (tableAlias !== this.schema.name) {
          allTableAliases.add(tableAlias);
        }
      }
      // Also collect intermediate navigation aliases for multi-level navigation (e.g., task.level.name)
      // The field ref may have __navigationAliases containing all aliases in the path
      if ('__navigationAliases' in fieldRef && Array.isArray((fieldRef as any).__navigationAliases)) {
        for (const navAlias of (fieldRef as any).__navigationAliases) {
          if (navAlias && navAlias !== this.schema.name) {
            allTableAliases.add(navAlias);
          }
        }
      }
      // A navigation of a manually joined table names its joins itself (see explicitNavigationAlias)
      addExplicitJoinPath((fieldRef as any).__joinPath, joins);
    }

    // Kept for the second, wider check once the SELECT list has added its own joins: the
    // colliding navigation can be named ONLY in the projection, which this method never sees.
    this.correlatedAliasesFromCondition = correlatedAliases;

    // Refuse the one shape that cannot be rendered — see assertNoCorrelatedAliasShadowing.
    assertNoCorrelatedAliasShadowing(this.schema.name, correlatedAliases, allTableAliases);

    // Resolve all joins through the schema graph
    this.resolveJoinsForTableAliases(allTableAliases, joins);
  }

  /** Writes down everything this query's SQL depends on, see StatementShape. @internal */
  _writeShape(shape: StatementShape, selection: (() => unknown) | undefined): void {
    shape.atom(this.constructor);
    shape.atom(this.schema);
    shape.atom(this.schemaRegistry);
    shape.chain(this.chainId);
    shape.atom(this.limitValue);
    shape.atom(this.offsetValue);
    shape.atom(this.lockClause);
    shape.atom(this.isDistinct);
    shape.atom(this._includeCountOver);
    shape.atom(this.collectionStrategy);
    shape.names(this.lateralNavigations);
    shape.atom(this.ctes.length);

    for (const cte of this.ctes) {
      writeCteShape(shape, cte);
    }

    writeManualJoinsShape(shape, this.manualJoins);

    if (this.whereCond) {
      shape.node(this.whereCond);
    } else {
      shape.atom('§all');
    }

    shape.atom(this.orderByFields.length);

    for (const entry of this.orderByFields) {
      shape.atom(entry.field);
      shape.atom(entry.direction);
      shape.atom(entry.nestedAlias);

      if (entry.ref !== undefined) {
        shape.ref(entry.ref);
      } else {
        shape.atom(-1);
      }

      if (entry.expression !== undefined) {
        shape.node(entry.expression);
      } else {
        shape.atom(-1);
      }
    }

    writeLateralSetsShape(shape, this.lateralSets);

    if (selection === undefined) {
      shape.atom('§rows');
    } else if ((this.selector as any)[ROW_ON_DEMAND] !== undefined) {
      // The whole row of the schema, which is written above
      shape.atom('§whole row');
    } else {
      writeValueShape(shape, selection());
    }
  }

  /** The statement of this query: built, or the kept one of an equal query with this one's values (see StatementCache). */
  private buildStatement(selection: any, context: QueryContext): BuiltStatement {
    if (!StatementCache.isEnabled()) {
      return this.buildQuery(selection, context);
    }

    return StatementCache.statement(this.schema, shape => {
      shape.atom(context.useJsonArrayAggregation);
      shape.atom(context.jsonArrayProjection);
      this._writeShape(shape, () => selection);
    }, () => this.buildQuery(selection, context));
  }

  /**
   * Build SQL query — under the navigation plan of the projection and the WHERE (see withNavigationPlan)
   */
  private buildQuery(selection: any, context: QueryContext): { sql: string; params: any[]; nestedPaths: Set<string> } {
    return this.withNavigationPlan(
      selection,
      this.whereCond,
      () => this.withStatementCtes(context, inherited => this.buildQueryBody(selection, context, inherited)),
      [...this.orderByRefs(), ...this.lateralSetArgumentRefs()]
    );
  }

  /**
   * Runs one build with this query's own `.with()` CTEs added to the set of CTEs declared at
   * statement level (`context.hoistedCteNames`), so every nested build of the statement — its WHERE,
   * projected subqueries and fragments, ORDER BY expressions, collections — reads them by name instead
   * of re-declaring them inside itself (and re-binding their parameters): a `db.selectFromCte(cte)…
   * asSubquery()` nested in the query that carries `cte` used to emit its own `WITH` — which, for a
   * data-modifying CTE, is invalid SQL that would run the statement once per occurrence. `build`
   * receives the set as it was before: the CTEs an ENCLOSING builder declared, which this one must
   * neither declare again nor bind the parameters of.
   */
  private withStatementCtes<T>(context: QueryContext, build: (inherited: Set<string> | undefined) => T): T {
    const inherited = context.hoistedCteNames;

    if (this.ctes.length === 0) {
      return build(inherited);
    }

    // The set carries the CTEs' definitions: a nested query attaching a different CTE of a declared
    // name is refused (see isStatementCte)
    context.hoistedCteNames = declareStatementCtes(inherited, this.ctes);

    try {
      return build(inherited);
    } finally {
      context.hoistedCteNames = inherited;
    }
  }

  /**
   * This query's own CTEs — those an enclosing builder does not declare already (`inheritedCtes`, read
   * by name) — as WITH entries, their parameters appended to `context`: each body renumbered from
   * where ITS parameters land (see cteBodyAt), nested in a statement or not.
   */
  private declareOwnCtes(context: QueryContext, inheritedCtes: Set<string> | undefined): string[] {
    const entries: string[] = [];

    for (const cte of this.ctes) {
      if (isStatementCte(inheritedCtes, cte)) {
        continue;
      }

      entries.push(cteDeclarationAt(cte, context.paramCounter));
      context.allParams.push(...cte.params);
      context.paramCounter += cte.params.length;
    }

    return entries;
  }

  /** The body of {@link buildQuery}. `inheritedCtes`: see {@link withStatementCtes}. */
  private buildQueryBody(selection: any, context: QueryContext, inheritedCtes?: Set<string>): { sql: string; params: any[]; nestedPaths: Set<string> } {
    // Handle user-defined CTEs first - their params need to come before main query params. One an
    // enclosing builder already declared is read from there (no params, no WITH entry here)
    const ownCteEntries = this.declareOwnCtes(context, inheritedCtes);

    const selectParts: string[] = [];
    const collectionFields: Array<{ name: string; cteName: string; isCTE: boolean; joinClause?: string; selectExpression?: string; parentKey?: string }> = [];
    const joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }> = [];
    const nestedPaths: Set<string> = new Set(); // Track nested object paths for JS-side reconstruction

    // Scan selection for navigation property references and add JOINs
    this.detectAndAddJoinsFromSelection(selection, joins);

    // Scan WHERE condition for navigation property references and add JOINs
    this.detectAndAddJoinsFromCondition(this.whereCond, joins);

    // ORDER BY keys read through a navigation the projection does not select are joined too
    const orderByRefs = this.orderByRefs();
    if (orderByRefs.length > 0) {
      this.detectAndAddJoinsFromSelection(orderByRefs, joins);
    }

    // So are the navigations a lateral set's function reads (crossJoinLateral)
    const lateralRefs = this.lateralSetArgumentRefs();
    if (lateralRefs.length > 0) {
      this.detectAndAddJoinsFromSelection(lateralRefs, joins);
    }

    // So is the path a projected collection correlates through
    this.addCollectionPathJoins(selection, joins, context.collectionStrategy || 'lateral');

    // Repeat the shadow check now that the SELECT list has contributed its joins: the colliding
    // navigation can be named ONLY in the projection, where the WHERE-time check cannot see it.
    // EXISTS ignores the select list, so nothing else would catch that shape.
    assertNoCorrelatedAliasShadowing(
      this.schema.name,
      this.correlatedAliasesFromCondition,
      new Set(joins.map(join => join.alias))
    );

    // Handle case where selection is a single value (not an object with properties)
    if (selection instanceof SqlFragment) {
      // Single SQL fragment - just build it directly (a set-returning function as its call)
      const sqlBuildContext = {
        paramCounter: context.paramCounter,
        params: context.allParams,
        useJsonArrayAggregation: context.useJsonArrayAggregation,
        hoistedCteNames: context.hoistedCteNames,
        jsonArrayRoot: context.jsonArrayProjection ? projectedValueRoot(selection) : undefined,
      };
      const fragmentSql = renderProjectedFragment(selection, sqlBuildContext);
      context.paramCounter = sqlBuildContext.paramCounter;
      selectParts.push(fragmentSql);
    } else if (isScalarLiteralSelection(selection)) {
      // A selector returning ONE literal (`() => 'x'`): one column holding it. A string used to be
      // walked as an object of its characters, a number projected no column at all
      selectParts.push(`${projectionLiteralSql(selection, context)} as "value"`);
    } else if (typeof selection === 'object' && selection !== null && '__dbColumnName' in selection) {
      // Single FieldRef
      const tableAlias = ('__tableAlias' in selection && selection.__tableAlias) ? selection.__tableAlias as string : this.schema.name;
      selectParts.push(`"${tableAlias}"."${selection.__dbColumnName}"`);
    } else if (selection instanceof CollectionQueryBuilder) {
      // This shouldn't happen in normal flow, but handle it
      throw new Error('select(): a collection cannot be the whole selection — project it as a field: select(row => ({ count: row.items.count() }))');
    } else {
      // Process selection object properties
      for (const key in selection) {
        if (!Object.prototype.hasOwnProperty.call(selection, key)) {
          continue;
        }
        const value = selection[key];
        if (value instanceof CollectionQueryBuilder || (value && typeof value === 'object' && '__collectionResult' in value)) {
          // Handle collection - delegate to strategy pattern via buildCTE
          // The strategy handles CTE/LATERAL specifics and returns necessary info
          this.assertJoinedCollectionStrategy(value, context);
          const cteData = this.buildProjectedCollection(value, context);
          const isCTE = cteData.isCTE !== false; // Default to CTE if not specified

          // Note: For CTE strategy, context.ctes is already populated by the strategy
          // We don't need to add it again - the strategy has already done this

          collectionFields.push({
            name: key,
            cteName: cteData.tableName || `cte_${context.cteCounter - 1}`, // Use tableName from result or infer from counter
            isCTE,
            joinClause: cteData.joinClause,
            selectExpression: cteData.selectExpression,
            parentKey: cteData.parentKey,
          });
        } else if (value instanceof Subquery || (value && typeof value === 'object' && 'buildSql' in value && typeof (value as any).buildSql === 'function' && '__mode' in value)) {
          // Handle Subquery - build SQL and wrap in parentheses
          // Check both instanceof and duck typing for Subquery
          const sqlBuildContext = {
            paramCounter: context.paramCounter,
            params: context.allParams,
            useJsonArrayAggregation: context.useJsonArrayAggregation,
            hoistedCteNames: context.hoistedCteNames,
            jsonArrayRoot: context.jsonArrayProjection ? value : undefined,
          };
          const subquerySql = (value as Subquery).buildSql(sqlBuildContext);
          context.paramCounter = sqlBuildContext.paramCounter;
          selectParts.push(`(${subquerySql}) as "${key}"`);
        } else if (value instanceof SqlFragment) {
          // SQL Fragment - build the SQL expression (a set-returning function as its call)
          const sqlBuildContext = {
            paramCounter: context.paramCounter,
            params: context.allParams,
            useJsonArrayAggregation: context.useJsonArrayAggregation,
            hoistedCteNames: context.hoistedCteNames,
            jsonArrayRoot: context.jsonArrayProjection ? projectedValueRoot(value) : undefined,
          };
          const fragmentSql = renderProjectedFragment(value, sqlBuildContext);
          context.paramCounter = sqlBuildContext.paramCounter;
          selectParts.push(`${fragmentSql} as "${key}"`);
        } else if (typeof value === 'object' && value !== null && '__dbColumnName' in value) {
          // FieldRef object - check if it has a table alias (from navigation)
          if ('__tableAlias' in value && value.__tableAlias && typeof value.__tableAlias === 'string') {
            // This is a field from a joined table
            const tableAlias = value.__tableAlias as string;
            const columnName = value.__dbColumnName as string;

            // Find the relation config for this navigation
            const relConfig = this.relationForRef(value, tableAlias);
            if (relConfig) {
              // Add JOIN if not already added
              if (!joins.find(j => j.alias === tableAlias)) {
                // Get target schema from targetTableBuilder if available
                let targetSchema: string | undefined;
                if (relConfig.targetTableBuilder) {
                  const targetTableSchema = relConfig.targetTableBuilder.build();
                  targetSchema = targetTableSchema.schema;
                }

                joins.push({
                  alias: tableAlias,
                  targetTable: relConfig.targetTable,
                  targetSchema,
                  foreignKeys: relConfig.foreignKeys || [relConfig.foreignKey || ''],
                  matches: relConfig.matches || [],
                  isMandatory: relConfig.isMandatory ?? false,
                });
              }
            }

            // Check if this is a CTE aggregation column that needs COALESCE
            const cteJoin = this.manualJoins.find(j => j.cte && j.cte.name === tableAlias);
            if (cteJoin && cteJoin.cte && cteJoin.cte.isAggregationColumn(columnName)) {
              // CTE aggregation column - wrap with COALESCE to return empty array instead of null
              selectParts.push(`COALESCE("${tableAlias}"."${columnName}", '[]'::json) as "${key}"`);
            } else {
              selectParts.push(`"${tableAlias}"."${columnName}" as "${key}"`);
            }
          } else {
            // Regular field from the main table
            selectParts.push(`"${this.schema.name}"."${value.__dbColumnName}" as "${key}"`);
          }
        } else if (typeof value === 'string') {
          // A string is a value, as its type says (`kind: 'loan'`) — a parameter like any other
          // literal. It used to render as a column of that NAME: an error, or another column's data
          // (`kind: 'name'` read the name column)
          selectParts.push(`${projectionLiteralSql(value, context)} as "${key}"`);
        } else if (typeof value === 'object' && value !== null) {
          // Check if this is a navigation property mock or placeholder
          if (!('__dbColumnName' in value)) {
            // This is not a FieldRef - check if it's a navigation property mock or array
            if (Array.isArray(value)) {
              // A list of columns has no one SQL value (it used to vanish from the result)
              assertProjectionArrayOfValues(value, key, 'select()');

              // A list of values reads back as itself; a projection read as columns (a CTE body)
              // carries it as a jsonb column
              if (context.typedLiterals) {
                selectParts.push(`${projectionLiteralSql(value, context)} as "${key}"`);
              }
              continue;
            }

            // A navigation row projected whole: its columns, flattened like a nested object's, so
            // each reads back typed and through its own mapper. It used to render as ONE
            // json_build_object — timestamps came back as strings, mappers never ran, and a
            // DISTINCT or UNION over it failed (json has no equality operator)
            if (this.isFlattenedNavigationRow(value)
              && this.tryBuildFlatNestedSelect(materializeMockSelection(value), context, joins, selectParts, `__nested__${key}`, nestedPaths)) {
              continue;
            }
            // Check if it's a CollectionQueryBuilder or ReferenceQueryBuilder instance
            if (value instanceof CollectionQueryBuilder) {
              // Skip collection query builders that haven't been resolved
              continue;
            } else if (value instanceof ReferenceQueryBuilder) {
              // Handle ReferenceQueryBuilder - select all fields from the target table
              const targetSchema = value.getTargetTableSchema();
              const alias = value.getAlias();

              if (targetSchema) {
                // Add JOIN if not already added
                if (!joins.find(j => j.alias === alias)) {
                  // Get target schema name from targetSchema
                  let targetTableSchema: string | undefined;
                  if (targetSchema.schema) {
                    targetTableSchema = targetSchema.schema;
                  }

                  joins.push({
                    alias,
                    targetTable: value.getTargetTable(),
                    targetSchema: targetTableSchema,
                    foreignKeys: value.getForeignKeys(),
                    matches: value.getMatches(),
                    isMandatory: value.getIsMandatory(),
                  });
                }

                // Select all columns from the target table and group them
                // We'll need to use JSON object building in SQL
                const fieldParts: JsonObjectEntry[] = [];
                // Performance: Use cached column name map
                const targetColMap = getColumnNameMapForSchema(targetSchema);
                for (const [colKey, dbColName] of targetColMap) {
                  fieldParts.push({ key: colKey, value: `"${alias}"."${dbColName}"` });
                }

                selectParts.push(`${renderJsonBuildObject(fieldParts)} as "${key}"`);
              } else {
                // No target schema available, skip
                continue;
              }
            }
            // Check if it's a mock object with getter-backed properties (navigation property
            // mock). The getters may be OWN (root mocks) or INHERITED from the shared
            // prototype (reference mocks) — findFirstGetterKey walks both.
            {
              const tableAlias = findFirstGetterKey(value);
              if (tableAlias) {
                // This object has getter properties - likely a navigation mock
                // Try to determine if this is a reference navigation by checking the schema relations

                {
                  // Try to get the first property to check if it has __tableAlias
                  try {
                    const firstValue = (value as any)[tableAlias];
                    if (firstValue && typeof firstValue === 'object' && '__tableAlias' in firstValue) {
                      const alias = firstValue.__tableAlias as string;

                      // A navigation row below the root, or one whose relation name another path
                      // owns: the plan joins it on its own path (a relation of OURS by that name
                      // would be a different row)
                      const planned = this.navigationPlan?.nodeOf(firstValue);

                      if (planned !== undefined && planned.targetSchema && (planned.parent !== undefined || planned.alias !== planned.relationName)) {
                        this.addPlannedJoins(planned, joins);

                        const plannedParts: JsonObjectEntry[] = [];
                        for (const [colKey, dbColName] of getColumnNameMapForSchema(planned.targetSchema)) {
                          plannedParts.push({ key: colKey, value: `"${planned.alias}"."${dbColName}"` });
                        }

                        selectParts.push(`${renderJsonBuildObject(plannedParts)} as "${key}"`);
                        continue;
                      }

                      // A navigation of a manually joined table: no relation of OURS names it, its
                      // hops carry their joins (see explicitNavigationAlias)
                      const joinPath: NavigationJoin[] | undefined = (firstValue as any).__joinPath;
                      const explicitTarget = Array.isArray(joinPath) && joinPath.length > 0
                        ? this.schemaRegistry?.get(joinPath[joinPath.length - 1].targetTable)
                        : undefined;

                      if (explicitTarget) {
                        addExplicitJoinPath(joinPath, joins);

                        const explicitParts: JsonObjectEntry[] = [];
                        for (const [colKey, dbColName] of getColumnNameMapForSchema(explicitTarget)) {
                          explicitParts.push({ key: colKey, value: `"${alias}"."${dbColName}"` });
                        }

                        selectParts.push(`${renderJsonBuildObject(explicitParts)} as "${key}"`);
                        continue;
                      }

                      const relConfig = this.relationForRef(firstValue, alias);

                      if (relConfig && relConfig.type === 'one') {
                        // This is a reference navigation - select all fields from the target table
                        // Performance: Use cached target schema
                        const targetSchema = getTargetSchemaForRelation(this.schema, alias, relConfig);

                        if (targetSchema) {
                          // Add JOIN if not already added
                          if (!joins.find(j => j.alias === alias)) {
                            let targetTableSchema: string | undefined;
                            if (targetSchema.schema) {
                              targetTableSchema = targetSchema.schema;
                            }

                            joins.push({
                              alias,
                              targetTable: relConfig.targetTable,
                              targetSchema: targetTableSchema,
                              foreignKeys: relConfig.foreignKeys || [relConfig.foreignKey || ''],
                              matches: relConfig.matches || [],
                              isMandatory: relConfig.isMandatory ?? false,
                            });
                          }

                          // Select all columns from the target table and group them into a JSON object
                          const fieldParts: JsonObjectEntry[] = [];
                          // Performance: Use cached column name map
                          const targetColMap = getColumnNameMapForSchema(targetSchema);
                          for (const [colKey, dbColName] of targetColMap) {
                            fieldParts.push({ key: colKey, value: `"${alias}"."${dbColName}"` });
                          }

                          selectParts.push(`${renderJsonBuildObject(fieldParts)} as "${key}"`);
                          continue;
                        }
                      }
                    }
                  } catch (e) {
                    // If accessing the property fails, just skip this navigation
                  }
                }

                // Default: skip this navigation mock
                continue;
              }
            }

            // Check if this is a plain nested object containing FieldRefs
            // e.g., address: { street: p.street, city: p.city }
            // Use flat select with path-encoded aliases for better performance
            const handled = this.tryBuildFlatNestedSelect(value, context, joins, selectParts, `__nested__${key}`, nestedPaths);
            if (handled) {
              continue;
            }

            // Check if this is a nested object with collections inside
            // e.g., content: { posts: u.posts!.toList() }
            // In this case, we need to handle it specially:
            // - Build the non-collection parts with flat select
            // - Let collections be handled by the collection handler
            if (this.hasNestedCollections(value)) {
              // Build flat select for non-collection parts of the nested object
              this.tryBuildFlatNestedSelectExcludingCollections(value, context, joins, selectParts, `__nested__${key}`, nestedPaths, collectionFields);
              continue;
            }
          }
          // Otherwise, treat as literal value (a Date, a class instance)
          selectParts.push(`${projectionLiteralSql(value, context)} as "${key}"`);
        } else if (value === undefined) {
          // Skip undefined values (navigation property placeholders)
          continue;
        } else {
          // Literal value (a number, a boolean, a bigint, null)
          selectParts.push(`${projectionLiteralSql(value, context)} as "${key}"`);
        }
      } // End of for loop
    } // End of else block

    // Add collection fields as JSON/array aggregations joined from CTEs or LATERAL joins
    for (const { name, cteName, selectExpression } of collectionFields) {
      // If selectExpression is provided (from strategy), use it directly
      if (selectExpression) {
        selectParts.push(`${selectExpression} as "${name}"`);
        continue;
      }

      // Fallback to old logic for backward compatibility
      // Get the collection value - handle both top-level and nested paths
      // For nested paths like "__nested__activity__postCount", we need to navigate the selection object
      let collectionValue: any;
      if (name.startsWith('__nested__')) {
        // Parse the nested path and navigate to the collection
        const pathParts = name.substring('__nested__'.length).split('__');
        collectionValue = selection;
        for (const part of pathParts) {
          if (collectionValue && typeof collectionValue === 'object') {
            collectionValue = collectionValue[part];
          } else {
            collectionValue = undefined;
            break;
          }
        }
      } else {
        collectionValue = selection[name];
      }

      // Check if this is an array aggregation (from toNumberList/toStringList)
      const isArrayAgg = collectionValue && typeof collectionValue === 'object' && 'isArrayAggregation' in collectionValue && collectionValue.isArrayAggregation();

      // Check if this is a scalar aggregation (count, sum, max, min)
      const isScalarAgg = collectionValue instanceof CollectionQueryBuilder &&
        collectionValue.isScalarAggregation();

      if (isScalarAgg) {
        // For scalar aggregations, handle COUNT vs other aggregations differently
        // COUNT should default to 0, while MAX/MIN/SUM should remain NULL
        const aggregationType = collectionValue.getAggregationType();
        if (aggregationType === 'COUNT') {
          selectParts.push(`COALESCE("${cteName}".data, 0) as "${name}"`);
        } else if (aggregationType === 'EXISTS') {
          selectParts.push(`COALESCE("${cteName}".data, false) as "${name}"`);
        } else {
          // For MAX/MIN/SUM, keep NULL as-is
          selectParts.push(`"${cteName}".data as "${name}"`);
        }
      } else if (isArrayAgg) {
        // For array aggregation, determine the array type from flattenResultType
        const flattenType = (collectionValue as any).getFlattenResultType?.() || 'string';
        const arrayType = flattenType === 'number' ? 'integer[]' : 'text[]';
        selectParts.push(`COALESCE("${cteName}".data, ARRAY[]::${arrayType}) as "${name}"`);
      } else {
        // For JSON aggregation, use json type for better performance
        selectParts.push(`COALESCE("${cteName}".data, '[]'::json) as "${name}"`);
      }
    }

    // Build WHERE clause
    let whereClause = '';
    if (this.whereCond) {
      const condBuilder = new ConditionBuilder();
      const { sql, params, placeholders, paramCounter: newParamCounter } = condBuilder.build(this.whereCond, context.paramCounter, context.placeholders, context.hoistedCteNames);
      whereClause = `WHERE ${sql}`;
      context.paramCounter = newParamCounter;  // Use returned counter (handles both params and placeholders)
      context.allParams.push(...params);
      // Update placeholders from the condition builder (for prepared statements)
      if (placeholders) {
        context.placeholders = placeholders;
      }
    }

    // Build ORDER BY clause
    let orderByClause = '';
    if (this.orderByFields.length > 0) {
      // Performance: Pre-compute column name map for ORDER BY lookups
      const colNameMap = getColumnNameMapForSchema(this.schema);
      const orderParts = this.orderByFields.map(entry => `${entry.expression !== undefined
        ? buildOrderByExpressionSql(entry.expression, context)
        : this.orderByKeySql(entry, selection, colNameMap)} ${entry.direction}`);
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

    // Build final query with CTEs
    let finalQuery = '';

    const allCtes: string[] = [];

    // Add user-defined CTEs (from .with() method)
    // Note: CTE params were already added to context.allParams at the start of buildQuery
    allCtes.push(...ownCteEntries);

    // Add generated CTEs (from collection queries)
    if (context.ctes.size > 0) {
      for (const [cteName, { sql }] of context.ctes.entries()) {
        allCtes.push(`"${cteName}" AS (${sql})`);
      }
    }

    if (allCtes.length > 0) {
      finalQuery = `WITH ${allCtes.join(', ')}\n`;
    }

    // Build main query
    const qualifiedTableName = this.getQualifiedTableName(this.schema.name, this.schema.schema);
    let fromClause = `FROM ${qualifiedTableName}`;

    // Add manual JOINs (from leftJoin/innerJoin methods)
    for (const manualJoin of this.manualJoins) {
      const joinTypeStr = manualJoin.type === 'INNER' ? 'INNER JOIN' : 'LEFT JOIN';

      // Build ON condition
      const condBuilder = new ConditionBuilder();
      const { sql: condSql, params: condParams, placeholders: joinPlaceholders, paramCounter: newParamCounter } = condBuilder.build(manualJoin.condition, context.paramCounter, context.placeholders, context.hoistedCteNames);
      context.paramCounter = newParamCounter;  // Use returned counter (handles both params and placeholders)
      context.allParams.push(...condParams);
      if (joinPlaceholders) {
        context.placeholders = joinPlaceholders;
      }

      // Check if this is a CTE join
      if (manualJoin.cte) {
        // Join with CTE - use CTE name directly
        fromClause += `\n${joinTypeStr} "${manualJoin.cte.name}" ON ${condSql}`;
      } else if ((manualJoin as any).isSubquery && (manualJoin as any).subquery) {
        // Build the subquery SQL
        const subqueryBuildContext = {
          paramCounter: context.paramCounter,
          params: context.allParams,
          hoistedCteNames: context.hoistedCteNames,
        };
        const subquerySql = (manualJoin as any).subquery.buildSql(subqueryBuildContext);
        context.paramCounter = subqueryBuildContext.paramCounter;

        fromClause += `\n${joinTypeStr} (${subquerySql}) AS "${manualJoin.alias}" ON ${condSql}`;
      } else {
        // Regular table join
        fromClause += `\n${joinTypeStr} ${this.getQualifiedTableName(manualJoin.table, manualJoin.schema?.schema)} AS "${manualJoin.alias}" ON ${condSql}`;
      }
    }

    // Add JOINs for single navigation (references)
    for (const join of joins) {
      // A navigation lateralJoin() opted in: a LATERAL probe of its target's key
      if (this.isLateralNavigationJoin(join)) {
        fromClause += `\n${renderLateralNavigationJoin(join, join.sourceAlias || this.schema.name)}`;
        continue;
      }
      const joinType = join.isMandatory ? 'INNER JOIN' : 'LEFT JOIN';
      // Build ON clause for the join
      // For multi-level navigation, use the sourceAlias (the intermediate table)
      // For direct navigation, use the main table name
      const sourceTable = join.sourceAlias || this.schema.name;
      const onConditions: string[] = [];
      for (let i = 0; i < join.foreignKeys.length; i++) {
        const fk = join.foreignKeys[i];
        const match = join.matches[i];
        onConditions.push(`${formatJoinValue(sourceTable, fk)} = ${formatJoinValue(join.alias, match)}`);
      }
      // Use schema-qualified table name if schema is specified
      const joinTableName = this.getQualifiedTableName(join.targetTable, join.targetSchema);
      fromClause += `\n${joinType} ${joinTableName} AS "${join.alias}" ON ${onConditions.join(' AND ')}`;
    }

    // Set-returning functions joined to every row (crossJoinLateral): after the navigation joins
    // their arguments may read
    fromClause += this.lateralSetJoinsClause(context);

    // Join CTEs and LATERAL subqueries for collections
    for (const { cteName, isCTE, joinClause, parentKey } of collectionFields) {
      if (isCTE) {
        // CTE strategy - join by parent_id
        fromClause += `\nLEFT JOIN "${cteName}" ON "${cteName}".parent_id = ${parentKey ?? `${qualifiedTableName}.id`}`;
      } else if (joinClause) {
        // LATERAL strategy - use the provided join clause (contains full LATERAL subquery)
        fromClause += `\n${joinClause}`;
      }
    }

    // Add COUNT(*) OVER() for countOver() support
    if (this._includeCountOver) {
      selectParts.push('COUNT(*) OVER() as "__countOver"');
    }

    // Add DISTINCT if needed
    const distinctClause = this.isDistinct ? 'DISTINCT ' : '';
    // Row-level lock clause (forUpdate) — emitted only on the TOP-LEVEL statement:
    // nested-collection CTE legs run as lateral joins where a lock is meaningless
    // (and would be a syntax error inside some leg shapes), so the flag is read
    // ONLY here at the final assembly point.
    const lockClause = this.lockClause ? `\n${this.lockClause}` : '';
    finalQuery += `SELECT ${distinctClause}${selectParts.join(', ')}\n${fromClause}\n${whereClause}\n${orderByClause}\n${limitClause}${lockClause}`.trim();

    return {
      sql: finalQuery,
      params: context.allParams,
      nestedPaths,
    };
  }

  /**
   * Build the core SQL query, optionally excluding ORDER BY, LIMIT, and OFFSET
   * Used by buildUnionSql to build component queries for UNION
   * @internal
   */
  private buildQueryCore(selection: any, context: QueryContext, includeOrderLimitOffset: boolean = true): { sql: string; params: any[]; nestedPaths: Set<string> } {
    return this.withNavigationPlan(
      selection,
      this.whereCond,
      () => this.withStatementCtes(context, inherited => this.buildQueryCoreBody(selection, context, includeOrderLimitOffset, inherited)),
      [...(includeOrderLimitOffset ? this.orderByRefs() : []), ...this.lateralSetArgumentRefs()]
    );
  }

  /** The body of {@link buildQueryCore}, run under its navigation plan. `inheritedCtes`: see {@link withStatementCtes}. */
  private buildQueryCoreBody(selection: any, context: QueryContext, includeOrderLimitOffset: boolean, inheritedCtes?: Set<string>): { sql: string; params: any[]; nestedPaths: Set<string> } {
    // Handle user-defined CTEs first - their params need to come before main query params.
    // A CTE the enclosing builder already hoisted to statement level (UNION) has had both
    // its params and its WITH entry contributed there; pushing them again would duplicate
    // the params and shift every placeholder in this leg.
    const ownCteEntries = this.declareOwnCtes(context, inheritedCtes);

    const selectParts: string[] = [];
    const collectionFields: Array<{ name: string; cteName: string; isCTE: boolean; joinClause?: string; selectExpression?: string; parentKey?: string }> = [];
    const joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }> = [];
    const nestedPaths: Set<string> = new Set();

    // Scan selection for navigation property references and add JOINs
    this.detectAndAddJoinsFromSelection(selection, joins);

    // Scan WHERE condition for navigation property references and add JOINs
    this.detectAndAddJoinsFromCondition(this.whereCond, joins);

    // ORDER BY keys read through a navigation the projection does not select are joined too
    if (includeOrderLimitOffset) {
      const orderByRefs = this.orderByRefs();
      if (orderByRefs.length > 0) {
        this.detectAndAddJoinsFromSelection(orderByRefs, joins);
      }
    }

    // So are the navigations a lateral set's function reads (crossJoinLateral)
    const lateralRefs = this.lateralSetArgumentRefs();
    if (lateralRefs.length > 0) {
      this.detectAndAddJoinsFromSelection(lateralRefs, joins);
    }

    // So is the path a projected collection correlates through
    this.addCollectionPathJoins(selection, joins, context.collectionStrategy || 'lateral');

    // Repeat the shadow check now that the SELECT list has contributed its joins: the colliding
    // navigation can be named ONLY in the projection, where the WHERE-time check cannot see it.
    // EXISTS ignores the select list, so nothing else would catch that shape.
    assertNoCorrelatedAliasShadowing(
      this.schema.name,
      this.correlatedAliasesFromCondition,
      new Set(joins.map(join => join.alias))
    );

    // Handle case where selection is a single value (not an object with properties)
    if (selection instanceof SqlFragment) {
      const sqlBuildContext = {
        paramCounter: context.paramCounter,
        params: context.allParams,
        useJsonArrayAggregation: context.useJsonArrayAggregation,
        hoistedCteNames: context.hoistedCteNames,
        jsonArrayRoot: context.jsonArrayProjection ? projectedValueRoot(selection) : undefined,
      };
      const fragmentSql = renderProjectedFragment(selection, sqlBuildContext);
      context.paramCounter = sqlBuildContext.paramCounter;
      selectParts.push(fragmentSql);
    } else if (isScalarLiteralSelection(selection)) {
      // One literal (`() => 'x'`): one column holding it (see buildQueryBody)
      selectParts.push(`${projectionLiteralSql(selection, context)} as "value"`);
    } else if (typeof selection === 'object' && selection !== null && '__dbColumnName' in selection) {
      const tableAlias = ('__tableAlias' in selection && selection.__tableAlias) ? selection.__tableAlias as string : this.schema.name;
      selectParts.push(`"${tableAlias}"."${selection.__dbColumnName}"`);
    } else if (selection instanceof CollectionQueryBuilder) {
      throw new Error('select(): a collection cannot be the whole selection — project it as a field: select(row => ({ count: row.items.count() }))');
    } else {
      // Process selection object properties
      //
      // Parity with buildQuery (the non-UNION path): UNION legs must support
      // nested-object projections (`{ address: { street, city } }`) AND
      // collection projections (`{ cards: u.cards.toList(...) }`) so that the
      // same selector shape can be reused across UNION legs and stand-alone
      // queries. The legacy buildQueryCore silently dropped both:
      //   - nested objects fell through to the literal-param branch and
      //     arrived as a stringified blob,
      //   - collections hit an explicit `continue` and were never emitted.
      // Both regressions are now covered by union-nested-select.test.ts and
      // union-collection-nav.test.ts.
      for (const key in selection) {
        if (!Object.prototype.hasOwnProperty.call(selection, key)) {
          continue;
        }
        const value = selection[key];
        if (value instanceof CollectionQueryBuilder || (value && typeof value === 'object' && '__collectionResult' in value)) {
          // Collection projection inside a UNION leg — delegate to the
          // collection strategy (LATERAL by default) and emit per-row
          // correlated subquery. Same flow as buildQuery (line ~4266):
          //   buildCTE() registers the CTE / produces the joinClause +
          //   selectExpression. We push the selectExpression as the SELECT
          //   slot for this leg and add the joinClause to FROM later.
          this.assertJoinedCollectionStrategy(value, context);
          const cteData = this.buildProjectedCollection(value, context);
          const isCTE = cteData.isCTE !== false;

          collectionFields.push({
            name: key,
            cteName: cteData.tableName || `cte_${context.cteCounter - 1}`,
            isCTE,
            joinClause: cteData.joinClause,
            selectExpression: cteData.selectExpression,
            parentKey: cteData.parentKey,
          });
        } else if (value instanceof Subquery || (value && typeof value === 'object' && 'buildSql' in value && typeof (value as any).buildSql === 'function' && '__mode' in value)) {
          const sqlBuildContext = {
            paramCounter: context.paramCounter,
            params: context.allParams,
            useJsonArrayAggregation: context.useJsonArrayAggregation,
            hoistedCteNames: context.hoistedCteNames,
            jsonArrayRoot: context.jsonArrayProjection ? value : undefined,
          };
          const subquerySql = (value as Subquery).buildSql(sqlBuildContext);
          context.paramCounter = sqlBuildContext.paramCounter;
          selectParts.push(`(${subquerySql}) as "${key}"`);
        } else if (value instanceof SqlFragment) {
          const sqlBuildContext = {
            paramCounter: context.paramCounter,
            params: context.allParams,
            useJsonArrayAggregation: context.useJsonArrayAggregation,
            hoistedCteNames: context.hoistedCteNames,
            jsonArrayRoot: context.jsonArrayProjection ? projectedValueRoot(value) : undefined,
          };
          const fragmentSql = renderProjectedFragment(value, sqlBuildContext);
          context.paramCounter = sqlBuildContext.paramCounter;
          selectParts.push(`${fragmentSql} as "${key}"`);
        } else if (typeof value === 'object' && value !== null && '__dbColumnName' in value) {
          if ('__tableAlias' in value && value.__tableAlias && typeof value.__tableAlias === 'string') {
            const tableAlias = value.__tableAlias as string;
            const columnName = value.__dbColumnName as string;

            const relConfig = this.relationForRef(value, tableAlias);
            if (relConfig && !joins.find(j => j.alias === tableAlias)) {
              let targetSchema: string | undefined;
              if (relConfig.targetTableBuilder) {
                const targetTableSchema = relConfig.targetTableBuilder.build();
                targetSchema = targetTableSchema.schema;
              }
              joins.push({
                alias: tableAlias,
                targetTable: relConfig.targetTable,
                targetSchema,
                foreignKeys: relConfig.foreignKeys || [relConfig.foreignKey || ''],
                matches: relConfig.matches || [],
                isMandatory: relConfig.isMandatory ?? false,
              });
            }

            const cteJoin = this.manualJoins.find(j => j.cte && j.cte.name === tableAlias);
            if (cteJoin && cteJoin.cte && cteJoin.cte.isAggregationColumn(columnName)) {
              selectParts.push(`COALESCE("${tableAlias}"."${columnName}", '[]'::json) as "${key}"`);
            } else {
              selectParts.push(`"${tableAlias}"."${columnName}" as "${key}"`);
            }
          } else {
            selectParts.push(`"${this.schema.name}"."${value.__dbColumnName}" as "${key}"`);
          }
        } else if (typeof value === 'string') {
          // A string is a value (see buildQuery), not a column name
          selectParts.push(`${projectionLiteralSql(value, context)} as "${key}"`);
        } else if (typeof value === 'object' && value !== null) {
          if (!('__dbColumnName' in value)) {
            if (Array.isArray(value)) {
              // A list of columns has no one SQL value; a list of values reads back as itself
              assertProjectionArrayOfValues(value, key, 'select()');

              if (context.typedLiterals) {
                selectParts.push(`${projectionLiteralSql(value, context)} as "${key}"`);
              }
              continue;
            }
            if (value instanceof CollectionQueryBuilder) {
              continue;
            } else if (value instanceof ReferenceQueryBuilder) {
              continue; // Skip ReferenceQueryBuilder in union queries
            }

            // A navigation row projected whole: its columns, flattened (see buildQueryBody). A leg
            // used to bind the row object itself as a parameter: every leg read back "{}"
            if (this.isFlattenedNavigationRow(value)
              && this.tryBuildFlatNestedSelect(materializeMockSelection(value), context, joins, selectParts, `__nested__${key}`, nestedPaths)) {
              continue;
            }

            // Plain nested object containing FieldRefs / SqlFragments /
            // primitives (e.g. `address: { street: p.street, city: p.city }`).
            // Same flat-flattening pass as buildQuery: produces flat
            // `__nested__<path>__<leaf>` columns with deterministic ordering
            // across UNION legs. The UnionQueryBuilder reconstructs them
            // post-fetch via reconstructNestedObjects().
            const handled = this.tryBuildFlatNestedSelect(value, context, joins, selectParts, `__nested__${key}`, nestedPaths);
            if (handled) {
              continue;
            }

            // Nested object that ALSO contains a collection inside it
            // (e.g. `content: { posts: u.posts.toList() }`). Build the
            // non-collection leaves flat, register the collection in
            // collectionFields so it gets the LATERAL / CTE treatment.
            if (this.hasNestedCollections(value)) {
              this.tryBuildFlatNestedSelectExcludingCollections(value, context, joins, selectParts, `__nested__${key}`, nestedPaths, collectionFields);
              continue;
            }
          }
          selectParts.push(`${projectionLiteralSql(value, context)} as "${key}"`);
        } else if (value === undefined) {
          continue;
        } else {
          selectParts.push(`${projectionLiteralSql(value, context)} as "${key}"`);
        }
      }

      // Add collection fields as JSON / array aggregations joined from CTEs or
      // LATERAL joins. Mirrors the buildQuery flow at line ~4498 — collections
      // must contribute a SELECT slot (or every UNION leg's column count
      // diverges) and a FROM-side join clause.
      for (const { name, cteName, selectExpression } of collectionFields) {
        if (selectExpression) {
          selectParts.push(`${selectExpression} as "${name}"`);
          continue;
        }

        // Fallback path mirrors buildQuery for the CTE strategy (when no
        // pre-built selectExpression was produced by buildCTE).
        let collectionValue: any;
        if (name.startsWith('__nested__')) {
          const pathParts = name.substring('__nested__'.length).split('__');
          collectionValue = selection;
          for (const part of pathParts) {
            if (collectionValue && typeof collectionValue === 'object') {
              collectionValue = collectionValue[part];
            } else {
              collectionValue = undefined;
              break;
            }
          }
        } else {
          collectionValue = (selection as any)[name];
        }

        const isArrayAgg = collectionValue && typeof collectionValue === 'object' && 'isArrayAggregation' in collectionValue && collectionValue.isArrayAggregation();
        const isScalarAgg = collectionValue instanceof CollectionQueryBuilder && collectionValue.isScalarAggregation();

        if (isScalarAgg) {
          const aggregationType = collectionValue.getAggregationType();
          if (aggregationType === 'COUNT') {
            selectParts.push(`COALESCE("${cteName}".data, 0) as "${name}"`);
          } else if (aggregationType === 'EXISTS') {
            selectParts.push(`COALESCE("${cteName}".data, false) as "${name}"`);
          } else {
            selectParts.push(`"${cteName}".data as "${name}"`);
          }
        } else if (isArrayAgg) {
          const flattenType = (collectionValue as any).getFlattenResultType?.() || 'string';
          const arrayType = flattenType === 'number' ? 'integer[]' : 'text[]';
          selectParts.push(`COALESCE("${cteName}".data, ARRAY[]::${arrayType}) as "${name}"`);
        } else {
          selectParts.push(`COALESCE("${cteName}".data, '[]'::json) as "${name}"`);
        }
      }
    }

    // Build WHERE clause
    let whereClause = '';
    if (this.whereCond) {
      const condBuilder = new ConditionBuilder();
      const { sql, params, placeholders, paramCounter: newParamCounter } = condBuilder.build(this.whereCond, context.paramCounter, context.placeholders, context.hoistedCteNames);
      whereClause = `WHERE ${sql}`;
      context.paramCounter = newParamCounter;
      context.allParams.push(...params);
      if (placeholders) {
        context.placeholders = placeholders;
      }
    }

    // Build ORDER BY clause (only if includeOrderLimitOffset is true)
    let orderByClause = '';
    if (includeOrderLimitOffset && this.orderByFields.length > 0) {
      const colNameMap = getColumnNameMapForSchema(this.schema);
      const orderParts = this.orderByFields.map(entry => `${entry.expression !== undefined
        ? buildOrderByExpressionSql(entry.expression, context)
        : this.orderByKeySql(entry, selection, colNameMap)} ${entry.direction}`);
      orderByClause = `ORDER BY ${orderParts.join(', ')}`;
    }

    // Build LIMIT/OFFSET (only if includeOrderLimitOffset is true)
    let limitClause = '';
    if (includeOrderLimitOffset) {
      if (this.limitValue !== undefined) {
        limitClause = `LIMIT ${this.limitValue}`;
      }
      if (this.offsetValue !== undefined) {
        limitClause += ` OFFSET ${this.offsetValue}`;
      }
    }

    // Build final query with CTEs
    let finalQuery = '';

    // Hoisted to statement level by the enclosing UNION - declared there, not here.
    const allCtes: string[] = [...ownCteEntries];

    if (context.ctes.size > 0) {
      for (const [cteName, { sql }] of context.ctes.entries()) {
        allCtes.push(`"${cteName}" AS (${sql})`);
      }
    }

    if (allCtes.length > 0) {
      finalQuery = `WITH ${allCtes.join(', ')}\n`;
    }

    // Build main query
    const qualifiedTableName = this.getQualifiedTableName(this.schema.name, this.schema.schema);
    let fromClause = `FROM ${qualifiedTableName}`;

    // Add manual JOINs
    for (const manualJoin of this.manualJoins) {
      const joinTypeStr = manualJoin.type === 'INNER' ? 'INNER JOIN' : 'LEFT JOIN';
      const condBuilder = new ConditionBuilder();
      const { sql: condSql, params: condParams, placeholders: joinPlaceholders, paramCounter: newParamCounter } = condBuilder.build(manualJoin.condition, context.paramCounter, context.placeholders, context.hoistedCteNames);
      context.paramCounter = newParamCounter;
      context.allParams.push(...condParams);
      if (joinPlaceholders) {
        context.placeholders = joinPlaceholders;
      }

      if (manualJoin.cte) {
        fromClause += `\n${joinTypeStr} "${manualJoin.cte.name}" ON ${condSql}`;
      } else if ((manualJoin as any).isSubquery && (manualJoin as any).subquery) {
        const subqueryBuildContext = {
          paramCounter: context.paramCounter,
          params: context.allParams,
          hoistedCteNames: context.hoistedCteNames,
        };
        const subquerySql = (manualJoin as any).subquery.buildSql(subqueryBuildContext);
        context.paramCounter = subqueryBuildContext.paramCounter;
        fromClause += `\n${joinTypeStr} (${subquerySql}) AS "${manualJoin.alias}" ON ${condSql}`;
      } else {
        fromClause += `\n${joinTypeStr} ${this.getQualifiedTableName(manualJoin.table, manualJoin.schema?.schema)} AS "${manualJoin.alias}" ON ${condSql}`;
      }
    }

    // Add JOINs for single navigation
    for (const join of joins) {
      // A navigation lateralJoin() opted in: a LATERAL probe of its target's key
      if (this.isLateralNavigationJoin(join)) {
        fromClause += `\n${renderLateralNavigationJoin(join, join.sourceAlias || this.schema.name)}`;
        continue;
      }
      const joinType = join.isMandatory ? 'INNER JOIN' : 'LEFT JOIN';
      const sourceTable = join.sourceAlias || this.schema.name;
      const onConditions: string[] = [];
      for (let i = 0; i < join.foreignKeys.length; i++) {
        const fk = join.foreignKeys[i];
        const match = join.matches[i];
        onConditions.push(`${formatJoinValue(sourceTable, fk)} = ${formatJoinValue(join.alias, match)}`);
      }
      const joinTableName = this.getQualifiedTableName(join.targetTable, join.targetSchema);
      fromClause += `\n${joinType} ${joinTableName} AS "${join.alias}" ON ${onConditions.join(' AND ')}`;
    }

    // Set-returning functions joined to every row (crossJoinLateral), as in buildQueryBody
    fromClause += this.lateralSetJoinsClause(context);

    // Join CTEs / LATERAL subqueries for collection projections inside the UNION
    // leg. Mirror the buildQuery flow at line ~4678. CTE legs join by parent_id;
    // LATERAL legs splice in the pre-built `LEFT JOIN LATERAL (...)` clause.
    for (const { cteName, isCTE, joinClause, parentKey } of collectionFields) {
      if (isCTE) {
        fromClause += `\nLEFT JOIN "${cteName}" ON "${cteName}".parent_id = ${parentKey ?? `${qualifiedTableName}.id`}`;
      } else if (joinClause) {
        fromClause += `\n${joinClause}`;
      }
    }

    // Add DISTINCT if needed
    const distinctClause = this.isDistinct ? 'DISTINCT ' : '';

    // Build final SQL
    const queryParts = [`SELECT ${distinctClause}${selectParts.join(', ')}`, fromClause];
    if (whereClause) queryParts.push(whereClause);
    if (orderByClause) queryParts.push(orderByClause);
    if (limitClause) queryParts.push(limitClause);

    finalQuery += queryParts.join('\n').trim();

    return {
      sql: finalQuery,
      params: context.allParams,
      nestedPaths,
    };
  }


  /**
   * Transform database results
   * @param literalsFromRows - Read the projection's literals from the rows instead of from
   *   `selection`: a UNION reads every leg's rows through its FIRST leg's selection, while each leg
   *   may project its own literal (a discriminator).
   */
  private transformResults(rows: any[], selection: any, literalsFromRows: boolean = false): TSelection[] {
    if (rows.length === 0) {
      return [];
    }

    // A selector returning ONE column or expression reads as its values (see isScalarSelection):
    // each row is transformed as the one-field projection it is, then unwrapped
    if (isScalarSelection(selection)) {
      const column = '__dbColumnName' in selection ? (selection as FieldRef).__dbColumnName : undefined;
      const key = column !== undefined && column in rows[0] ? column : Object.keys(rows[0])[0];

      return this.transformResults(rows, { [key]: selection }).map(row => (row as any)[key]);
    }

    // A selector returning one literal (`select(() => 'x')`) reads as that literal on every row
    if (isScalarLiteralSelection(selection)) {
      if (!literalsFromRows) {
        return rows.map(() => selection);
      }

      const valueKey = Object.keys(rows[0])[0];
      const read: FieldRead = { key: valueKey, type: FieldType.SIMPLE, value: selection, coerce: true };

      return rows.map(row => this.readField(read, row[valueKey], literalsFromRows));
    }

    // Check if mappers are disabled for performance
    const disableMappers = this.executor?.getOptions().disableMappers ?? false;

    // Pre-analyze selection structure ONCE: how each field reads back
    // This moves all type checks out of the per-row loop
    const reads: FieldRead[] = [];

    for (const key in selection) {
      reads.push(this.compileFieldRead(key, selection[key], disableMappers, literalsFromRows, false, rows, []));
    }

    // Transform each row using the compiled reads
    // Using while(i--) for maximum performance - decrement and compare to 0 is faster
    const results: TSelection[] = new Array(rows.length);
    const readCount = reads.length;
    let rowIdx = rows.length;

    while (rowIdx--) {
      const row = rows[rowIdx];
      const result: any = {};
      let i = readCount;

      while (i--) {
        const read = reads[i];
        const type = read.type;

        // A column as the driver read it, or through its mapper — most values of most rows — read here
        // rather than through readField() (the same reads: see its FIELD_REF_* / SQL_FRAGMENT_MAPPER cases)
        if (type === FieldType.FIELD_REF_NO_MAPPER) {
          result[read.key] = row[read.key];
        } else if (type === FieldType.FIELD_REF_MAPPER || type === FieldType.SQL_FRAGMENT_MAPPER) {
          result[read.key] = read.mapper.fromDriver(row[read.key]);
        } else {
          result[read.key] = this.readField(read, row[read.key], literalsFromRows);
        }
      }

      results[rowIdx] = result as TSelection;
    }

    return results;
  }

  /**
   * How one value of a projection reads back — decided once per result set (see FieldRead). A value of a
   * nested object (`nested`) keeps NULL as null, as nested values always did; at the top level a
   * value that is not a column of the table reads NULL as undefined. A value read through a mapper
   * declared `immutable` shares its mapped values within the result set (forResultSet): a FieldRead
   * never serves another result set. `rows` / `parents`: the result set's rows and the keys down to the object
   * that holds this value in each of them — how many values a memo reads (a collection's items counted when one asks).
   */
  private compileFieldRead(
    key: string,
    value: any,
    disableMappers: boolean,
    literalsFromRows: boolean,
    nested: boolean,
    rows: readonly any[],
    parents: readonly string[]
  ): FieldRead {
    // Check for navigation placeholders first (most common early exit)
    if (value === undefined) {
      // A nested undefined renders as NULL (see renderFlatNestedLeaf)
      return nested ? { key, type: FieldType.FIELD_REF_NO_MAPPER, value } : { key, type: FieldType.NAVIGATION, value };
    }

    // A column: none of what follows asks for one
    if (isPlainColumn(value)) {
      return this.compileColumnRead(key, value, disableMappers, nested, rows.length);
    }

    // A literal reads back as itself — it rides the statement as a parameter, which the database
    // hands back as text (`true` came back "true", a Date as a string, `null` as undefined). A list
    // of values (empty ones included) is its own value everywhere: a UNION leg does not select it.
    if (Array.isArray(value) ? !holdsSqlValue(value) : !literalsFromRows && isProjectionLiteral(value)) {
      return { key, type: FieldType.LITERAL, value };
    }

    // A navigation row projected whole reads as the object of its columns, each through its own
    // mapper — it renders as those columns (see buildQueryBody); a plain nested object as its values
    const navigationRow = this.isFlattenedNavigationRow(value);

    if (navigationRow || (isPlainNestedProjection(value) && findFirstGetterKey(value) == null)) {
      const fields = navigationRow ? materializeMockSelection(value) : value;
      const children: FieldRead[] = [];
      const path = [...parents, key];

      for (const childKey in fields) {
        children.push(this.compileFieldRead(childKey, fields[childKey], disableMappers, literalsFromRows, true, rows, path));
      }

      return { key, type: FieldType.NESTED, value, children };
    }

    // Getter-backed rows of another kind: their data comes from the row as it is
    if (value !== null && typeof value === 'object' && !('__dbColumnName' in value) && !('__fieldName' in value)
      && !('__collectionResult' in value) && !('__isAggregationArray' in value) && findFirstGetterKey(value) != null) {
      return { key, type: FieldType.SIMPLE, value, coerce: true, keepNull: nested };
    }

    // Collection types
    if (value instanceof CollectionQueryBuilder || (value && typeof value === 'object' && '__collectionResult' in value)) {
      if (value instanceof CollectionQueryBuilder && value.isScalarAggregation()) {
        // A min() / max() of a mapped column reads through that column's mapper (see getAggregateReadMapper)
        const aggregateMapper = disableMappers ? undefined : value.getAggregateReadMapper();

        return {
          key,
          type: FieldType.COLLECTION_SCALAR,
          value,
          aggregationType: value.getAggregationType(),
          mapper: aggregateMapper === undefined ? undefined : forResultSet(aggregateMapper, rows.length),
        };
      }

      if ('isArrayAggregation' in value && value.isArrayAggregation()) {
        return { key, type: FieldType.COLLECTION_ARRAY, value };
      }

      // The items across the result set, counted when a memo asks (see collectionItemsRead)
      const itemCount = () => valuesAt(rows, [...parents, key]);

      if (value instanceof CollectionQueryBuilder && value.isSingleResult()) {
        return { key, type: FieldType.COLLECTION_SINGLE, value, collectionBuilder: value, itemCount };
      }

      return { key, type: FieldType.COLLECTION_JSON, value, collectionBuilder: value instanceof CollectionQueryBuilder ? value : undefined, itemCount };
    }

    // CTE aggregation array: its items read through the aggregated query's own mappers
    if (typeof value === 'object' && value !== null && '__isAggregationArray' in value && (value as any).__isAggregationArray) {
      return {
        key,
        type: FieldType.CTE_AGGREGATION,
        value,
        itemReads: disableMappers ? undefined : aggregatedItemReads((value as any).__innerSelectionMetadata, () => valuesAt(rows, [...parents, key])),
      };
    }

    // A column of a CTE or a table subquery reads the way the projection that made it says (see
    // projectedColumnRef) — never through the mapper of a column of OUR table sharing its name
    if (typeof value === 'object' && value !== null && '__cteKind' in value) {
      // A literal column (typed from its value, see projectionLiteralSql) reads as the driver hands
      // its type back, NULL kept — as the literal reads in the body's own result
      const literal = (value as any).__cteKind === 'literal';
      const mapper = literal
        ? ((value as any).__bigintLiteral ? BIGINT_LITERAL_READ : undefined)
        : disableMappers
          ? undefined
          : fromDriverMapper((value as any).__mapper) ?? (typeof (value as any).getMapper === 'function' ? fromDriverMapper((value as any).getMapper()) : undefined);

      return mapper
        ? { key, type: FieldType.FIELD_REF_MAPPER, value, mapper: forResultSet(mapper, rows.length) }
        : { key, type: FieldType.SIMPLE, value, coerce: coercesNumericText((value as any).__sqlType), keepNull: nested || literal };
    }

    // SqlFragment with mapper
    if (typeof value === 'object' && value !== null && typeof (value as any).getMapper === 'function') {
      const mapper = disableMappers ? undefined : fromDriverMapper((value as any).getMapper());

      // Without a mapper: read like a column of the fragment's read type (withReadType), if any
      return mapper
        ? { key, type: FieldType.SQL_FRAGMENT_MAPPER, value, mapper: forResultSet(mapper, rows.length) }
        : { key, type: FieldType.SIMPLE, value, coerce: coercesNumericText((value as any).getReadType?.()), keepNull: nested };
    }

    // FieldRef with potential mapper
    if (typeof value === 'object' && value !== null && '__fieldName' in value) {
      return this.compileColumnRead(key, value, disableMappers, nested, rows.length);
    }

    // A scalar subquery of ONE aggregate or read-typed fragment reads like that value (asSubquery('scalar'))
    const scalarRead = value instanceof Subquery ? value.getScalarRead() : undefined;

    if (scalarRead !== undefined) {
      const mapper = disableMappers ? undefined : fromDriverMapper(scalarRead.mapper);

      return mapper
        ? { key, type: FieldType.SQL_FRAGMENT_MAPPER, value, mapper: forResultSet(mapper, rows.length) }
        : { key, type: FieldType.SIMPLE, value, coerce: coercesNumericText(scalarRead.readType), keepNull: nested };
    }

    // Default: simple value
    return { key, type: FieldType.SIMPLE, value, coerce: true, keepNull: nested };
  }

  /** How a column reads back, see {@link compileFieldRead}. */
  private compileColumnRead(key: string, value: any, disableMappers: boolean, nested: boolean, rowCount: number): FieldRead {
    if (disableMappers) {
      return { key, type: FieldType.FIELD_REF_NO_MAPPER, value };
    }

    const cached = this.schema.columnMetadataCache?.get(value.__fieldName as string);
    // A navigation's column — and a manually joined table's (see createJoinedTableMockRow) — reads
    // through ITS mapper, also when the root has a column of the same name (whose mapper — or lack
    // of one — it used to get)
    const ownTable = value.__sourceTable === undefined || value.__sourceTable === this.schema.name;
    const cachedMapper = ownTable ? (cached?.hasMapper ? cached.mapper : undefined) : value.__mapper;

    if (cached && cachedMapper && typeof cachedMapper.fromDriver === 'function') {
      return { key, type: FieldType.FIELD_REF_MAPPER, value, mapper: forResultSet(cachedMapper, rowCount) };
    }

    if (cached) {
      // A numeric(p, s) zero read through a client that drops its scale gets it back
      const zeroScale = ownTable && this.client.losesNumericZeroScale() ? numericZeroScaleMapper(cached.config) : undefined;

      return zeroScale
        ? { key, type: FieldType.FIELD_REF_MAPPER, value, mapper: zeroScale }
        : { key, type: FieldType.FIELD_REF_NO_MAPPER, value };
    }

    // Not in root schema cache — check FieldRef's own mapper (a navigation's, a joined table's)
    const fieldMapper = (value as any).__mapper;

    if (fieldMapper && typeof fieldMapper.fromDriver === 'function') {
      return { key, type: FieldType.FIELD_REF_MAPPER, value, mapper: forResultSet(fieldMapper, rowCount) };
    }

    // A navigation's (or joined table's) text column keeps its text: '01234' used to read back as the number 1234
    return { key, type: FieldType.SIMPLE, value, coerce: coercesNumericText((value as any).__sqlType), keepNull: nested };
  }

  /** Reads one value of a row as `read` says (see compileFieldRead). */
  private readField(read: FieldRead, rawValue: any, literalsFromRows: boolean): any {
    switch (read.type) {
      case FieldType.NAVIGATION:
      case FieldType.LITERAL:
        return read.value;
      case FieldType.NESTED: {
        // The object reconstructed from the nested object's flattened columns — a fresh one per row
        if (rawValue === null || typeof rawValue !== 'object') {
          return rawValue;
        }

        const children = read.children!;

        for (let i = 0; i < children.length; i++) {
          const child = children[i];
          const type = child.type;

          // A column — the values of a navigation row projected whole — read here (see transformResults)
          if (type === FieldType.FIELD_REF_NO_MAPPER) {
            rawValue[child.key] = rawValue[child.key];
          } else if (type === FieldType.FIELD_REF_MAPPER || type === FieldType.SQL_FRAGMENT_MAPPER) {
            rawValue[child.key] = child.mapper.fromDriver(rawValue[child.key]);
          } else {
            rawValue[child.key] = this.readField(child, rawValue[child.key], literalsFromRows);
          }
        }

        return rawValue;
      }
      case FieldType.COLLECTION_SCALAR:
        if (read.aggregationType === 'COUNT') {
          return this.convertValue(rawValue);
        }

        // MIN / MAX of a mapped column: the column's value, read as the column reads; NULL (no items) kept
        if (read.mapper !== undefined) {
          return rawValue === null || rawValue === undefined ? rawValue : read.mapper.fromDriver(rawValue);
        }

        // MAX/MIN/SUM: preserve NULL, convert numeric strings
        return typeof rawValue === 'string' && NUMERIC_REGEX.test(rawValue) ? +rawValue : rawValue;
      case FieldType.COLLECTION_ARRAY:
        return rawValue || [];
      case FieldType.COLLECTION_JSON: {
        const items = rawValue || [];

        if (!read.collectionBuilder) {
          return items;
        }

        const transformed = (read.itemsRead ??= this.collectionItemsRead(read.collectionBuilder, literalsFromRows, read.itemCount))(items);
        const scalarAlias = read.collectionBuilder.getScalarSelectionAlias();

        return scalarAlias !== undefined ? unwrapScalarItems(transformed, scalarAlias) : transformed;
      }
      case FieldType.COLLECTION_SINGLE: {
        // firstOrDefault() - return single object or null
        // With CTE/LATERAL single result, rawValue is already a single object (not array)
        if (rawValue === null || rawValue === undefined) {
          return null;
        }

        if (!read.collectionBuilder) {
          return rawValue;
        }

        // Transform the single item using collection mapper if available
        const transformedItems = (read.itemsRead ??= this.collectionItemsRead(read.collectionBuilder, literalsFromRows, read.itemCount))([rawValue]);
        const scalarAlias = read.collectionBuilder.getScalarSelectionAlias();
        const item = scalarAlias !== undefined ? unwrapScalarItems(transformedItems, scalarAlias) : transformedItems;

        return item[0] ?? null;
      }
      case FieldType.CTE_AGGREGATION: {
        const items = rawValue || [];

        return read.itemReads ? mapAggregatedItems(items, read.itemReads) : items;
      }
      case FieldType.SQL_FRAGMENT_MAPPER:
        // mapWith wraps user functions to handle null
        return read.mapper.fromDriver(rawValue);
      case FieldType.FIELD_REF_MAPPER:
        // Column mappers (customType) - null check done here
        return read.mapper.fromDriver(rawValue);
      case FieldType.FIELD_REF_NO_MAPPER:
        return rawValue;
      case FieldType.SIMPLE:
      default:
        if (rawValue === null) {
          return read.keepNull ? null : undefined;
        }

        // A numeric string (a NUMERIC / BIGINT value — also of an aggregate subquery, AVG, SUM)
        // becomes a number; the regex validates the format, so `+` always yields a valid number
        return read.coerce && typeof rawValue === 'string' && NUMERIC_REGEX.test(rawValue) ? +rawValue : rawValue;
    }
  }

  /**
   * Convert database values: null to undefined, numeric strings to numbers
   */
  private convertValue(value: any): any {
    if (value === null) {
      return undefined;
    }
    // Check if it's a numeric string (PostgreSQL NUMERIC type)
    // This handles scalar subqueries with aggregates like AVG, SUM, etc.
    // The regex validates format, so Number() is guaranteed to produce a valid number
    if (typeof value === 'string' && NUMERIC_REGEX.test(value)) {
      return +value; // Faster than Number(value)
    }
    return value;
  }

  /**
   * How a collection's items read back — through the fromDriver mappers of their fields (see
   * collectionItemsReader) — set up once for a result set's rows (see FieldRead.itemsRead), whose
   * items number `itemCount`.
   */
  private collectionItemsRead(collectionBuilder: CollectionQueryBuilder<any>, literalsFromRows: boolean = false, itemCount?: ValueCount): (items: any[]) => any[] {
    // Check if mappers are disabled for performance
    if (this.executor?.getOptions().disableMappers ?? false) {
      // Skip mapper transformation for performance - return items as-is
      return items => items;
    }

    return collectionItemsReader(collectionBuilder, this.schemaRegistry, !literalsFromRows, itemCount);
  }

  /**
   * Build aggregation query (MIN, MAX, SUM)
   */
  private buildAggregationQuery(aggregation: 'MIN' | 'MAX' | 'SUM', fieldToAggregate: any, context: QueryContext): { sql: string; params: any[] } {
    return this.withNavigationPlan(
      undefined,
      this.whereCond,
      // Its `.with()` CTEs are declared too, at statement level (they used to be dropped: a join or a
      // raw read of a CTE met `relation "<cte>" does not exist`)
      () => this.withStatementCtes(context, inherited => this.buildAggregationQueryBody(aggregation, fieldToAggregate, context, inherited)),
      [fieldToAggregate, ...this.lateralSetArgumentRefs()]
    );
  }

  /** The body of {@link buildAggregationQuery}, run under its navigation plan. `inheritedCtes`: see {@link withStatementCtes}. */
  private buildAggregationQueryBody(aggregation: 'MIN' | 'MAX' | 'SUM', fieldToAggregate: any, context: QueryContext, inheritedCtes?: Set<string>): { sql: string; params: any[] } {
    const ownCteEntries = this.declareOwnCtes(context, inheritedCtes);

    // Extract the field name from FieldRef object
    let fieldName: string;
    let tableAlias: string = this.schema.name;

    if (typeof fieldToAggregate === 'object' && fieldToAggregate !== null && '__dbColumnName' in fieldToAggregate) {
      fieldName = fieldToAggregate.__dbColumnName as string;
      if ('__tableAlias' in fieldToAggregate && fieldToAggregate.__tableAlias) {
        tableAlias = fieldToAggregate.__tableAlias as string;
      }
    } else if (typeof fieldToAggregate === 'string') {
      fieldName = fieldToAggregate;
    } else {
      throw new Error('Aggregation selector must return a field reference');
    }

    // Detect navigation property joins from WHERE condition (same as buildAggregateQuery)
    const navJoins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }> = [];
    this.detectAndAddJoinsFromCondition(this.whereCond, navJoins);

    // ...and from the aggregated column itself: a column read through a navigation (`max(r => r.author)` of
    // `select(b => ({ author: b.author.name }))`) rendered without its join — "missing FROM-clause entry"
    this.detectAndAddJoinsFromSelection(fieldToAggregate, navJoins);

    // ...and from the lateral sets' function arguments (crossJoinLateral)
    const lateralRefs = this.lateralSetArgumentRefs();
    if (lateralRefs.length > 0) {
      this.detectAndAddJoinsFromSelection(lateralRefs, navJoins);
    }

    // Build WHERE clause
    let whereClause = '';
    if (this.whereCond) {
      const condBuilder = new ConditionBuilder();
      const { sql, params, placeholders, paramCounter: newParamCounter } = condBuilder.build(this.whereCond, context.paramCounter, context.placeholders, context.hoistedCteNames);
      whereClause = `WHERE ${sql}`;
      context.paramCounter = newParamCounter;  // Use returned counter (handles both params and placeholders)
      context.allParams.push(...params);
      if (placeholders) {
        context.placeholders = placeholders;
      }
    }

    // Build FROM clause with JOINs — the root table WITH its schema, as every other root read names it
    let fromClause = `FROM ${this.getQualifiedTableName(this.schema.name, this.schema.schema)}`;

    // Add manual JOINs
    for (const manualJoin of this.manualJoins) {
      const joinTypeStr = manualJoin.type === 'INNER' ? 'INNER JOIN' : 'LEFT JOIN';
      const condBuilder = new ConditionBuilder();
      const { sql: condSql, params: condParams, placeholders: joinPlaceholders, paramCounter: newJoinParamCounter } = condBuilder.build(manualJoin.condition, context.paramCounter, context.placeholders, context.hoistedCteNames);
      context.paramCounter = newJoinParamCounter;  // Use returned counter (handles both params and placeholders)
      context.allParams.push(...condParams);
      if (joinPlaceholders) {
        context.placeholders = joinPlaceholders;
      }

      // Check if this is a subquery join
      if ((manualJoin as any).isSubquery && (manualJoin as any).subquery) {
        const subqueryBuildContext = {
          paramCounter: context.paramCounter,
          params: context.allParams,
          hoistedCteNames: context.hoistedCteNames,
        };
        const subquerySql = (manualJoin as any).subquery.buildSql(subqueryBuildContext);
        context.paramCounter = subqueryBuildContext.paramCounter;
        fromClause += `\n${joinTypeStr} (${subquerySql}) AS "${manualJoin.alias}" ON ${condSql}`;
      } else {
        fromClause += `\n${joinTypeStr} ${this.getQualifiedTableName(manualJoin.table, manualJoin.schema?.schema)} AS "${manualJoin.alias}" ON ${condSql}`;
      }
    }

    // Add JOINs for navigation properties referenced in WHERE clause
    for (const join of navJoins) {
      // A navigation lateralJoin() opted in: a LATERAL probe of its target's key
      if (this.isLateralNavigationJoin(join)) {
        fromClause += `\n${renderLateralNavigationJoin(join, join.sourceAlias || this.schema.name)}`;
        continue;
      }
      const joinType = join.isMandatory ? 'INNER JOIN' : 'LEFT JOIN';
      const sourceTable = join.sourceAlias || this.schema.name;
      const onConditions: string[] = [];
      for (let i = 0; i < join.foreignKeys.length; i++) {
        const fk = join.foreignKeys[i];
        const match = join.matches[i];
        onConditions.push(`${formatJoinValue(sourceTable, fk)} = ${formatJoinValue(join.alias, match)}`);
      }
      const joinTableName = this.getQualifiedTableName(join.targetTable, join.targetSchema);
      fromClause += `\n${joinType} ${joinTableName} AS "${join.alias}" ON ${onConditions.join(' AND ')}`;
    }

    // Set-returning functions joined to every row (crossJoinLateral)
    fromClause += this.lateralSetJoinsClause(context);

    const withClause = ownCteEntries.length > 0 ? `WITH ${ownCteEntries.join(', ')}\n` : '';
    const sql = `${withClause}SELECT ${aggregation}("${tableAlias}"."${fieldName}") as result\n${fromClause}\n${whereClause}`.trim();

    return {
      sql,
      params: context.allParams,
    };
  }

  /**
   * Build aggregate query (count or exists)
   */
  private buildAggregateStatement(context: QueryContext, type: 'count' | 'exists'): { sql: string; params: any[] } {
    this.assertCountable(type);

    if (!StatementCache.isEnabled()) {
      return this.buildAggregateQuery(context, type);
    }

    return StatementCache.statement(this.schema, shape => {
      shape.atom(type);
      shape.atom(context.useJsonArrayAggregation);
      this._writeShape(shape, undefined);
    }, () => ({ ...this.buildAggregateQuery(context, type), nestedPaths: NO_NESTED_PATHS }));
  }

  /** Refuses a projection whose rows a count does not count. */
  private assertCountable(type: 'count' | 'exists'): void {
    // The statement never renders the projection: it is evaluated — once — for the two guards only. A
    // selector that cannot run on the mock row (count() / exists() never evaluated it before 1.0.9) holds
    // neither a set-returning value nor an aggregate that could be seen, and counts as it always did
    let selection: unknown;
    let projected: unknown;
    let evaluated = false;

    // A table's select-all projection holds neither (only its columns — see SELECTS_ONLY_COLUMNS): nothing
    // to evaluate it for
    if ((this.selector as any)[SELECTS_ONLY_COLUMNS] !== true) {
      try {
        selection = this.selector(this._createMockRow());
        projected = materializeMockSelection(selection);
        evaluated = true;
      } catch {
        // no projection to check
      }
    }

    if (evaluated) {
      this.assertCountableProjection(type, projected);

      // A select of aggregates without groupBy() is ONE row — COUNT(*) over the base rows would not say so
      if (type === 'count' && holdsAggregateFragment(selection)) {
        throw new Error(
          'count(): this select projects aggregates (agg.*) without groupBy() — a whole-set aggregate, always ONE row. '
          + 'Count the rows of a select without them.'
        );
      }
    }
  }

  private buildAggregateQuery(context: QueryContext, type: 'count' | 'exists'): { sql: string; params: any[] } {
    return this.withNavigationPlan(
      undefined,
      this.whereCond,
      () => this.withStatementCtes(context, inherited => this.buildAggregateQueryBody(context, type, inherited)),
      this.lateralSetArgumentRefs()
    );
  }

  /**
   * `count()`, `exists()` and `countOver()` count the rows of the FROM (and its joins, lateral sets
   * included): a set-returning function projected as a value multiplies the rows AFTER that — or drops
   * a row whose set is empty — so they would answer for other rows than `toList()` reads. Refused.
   */
  private assertCountableProjection(method: string, projected: unknown): void {
    if (holdsSetReturningValue(projected)) {
      throw new Error(
        `${method}(): the projection holds a set-returning function (unnest(…), jsonbArrayElements(…), …), which multiplies `
        + `the rows after ${method === 'exists' ? 'EXISTS' : 'COUNT(*)'} sees them — join the set with crossJoinLateral(…) to `
        + `${method === 'exists' ? 'test' : 'count'} its rows`
      );
    }
  }

  /** The body of {@link buildAggregateQuery}, run under its navigation plan. `inheritedCtes`: see {@link withStatementCtes}. */
  private buildAggregateQueryBody(context: QueryContext, type: 'count' | 'exists', inheritedCtes?: Set<string>): { sql: string; params: any[] } {
    // User-defined CTEs first, exactly as buildQuery does: their params occupy the
    // opening slots of the statement. Without this, `.with(cte).count()` / `.exists()`
    // dropped the WITH clause entirely and PostgreSQL answered `relation "<cte>" does not
    // exist` (42P01) for any query whose WHERE referenced the CTE.
    const ownCteEntries = this.declareOwnCtes(context, inheritedCtes);

    // Detect navigation property joins from WHERE condition
    const joins: Array<{ alias: string; targetTable: string; targetSchema?: string; foreignKeys: string[]; matches: string[]; isMandatory: boolean; sourceAlias?: string }> = [];
    this.detectAndAddJoinsFromCondition(this.whereCond, joins);

    // ...and from the lateral sets' function arguments (crossJoinLateral): a count counts the rows
    // the sets multiply into
    const lateralRefs = this.lateralSetArgumentRefs();
    if (lateralRefs.length > 0) {
      this.detectAndAddJoinsFromSelection(lateralRefs, joins);
    }

    // Build WHERE clause
    let whereClause = '';
    if (this.whereCond) {
      const condBuilder = new ConditionBuilder();
      const { sql, params, placeholders, paramCounter: newParamCounter } = condBuilder.build(this.whereCond, context.paramCounter, context.placeholders, context.hoistedCteNames);
      whereClause = `WHERE ${sql}`;
      context.paramCounter = newParamCounter;  // Use returned counter (handles both params and placeholders)
      context.allParams.push(...params);
      if (placeholders) {
        context.placeholders = placeholders;
      }
    }

    // Build FROM clause with JOINs
    const qualifiedTableName = this.getQualifiedTableName(this.schema.name, this.schema.schema);
    let fromClause = `FROM ${qualifiedTableName}`;

    // Add manual JOINs
    for (const manualJoin of this.manualJoins) {
      const joinTypeStr = manualJoin.type === 'INNER' ? 'INNER JOIN' : 'LEFT JOIN';
      const condBuilder = new ConditionBuilder();
      const { sql: condSql, params: condParams, placeholders: joinPlaceholders, paramCounter: newJoinParamCounter } = condBuilder.build(manualJoin.condition, context.paramCounter, context.placeholders, context.hoistedCteNames);
      context.paramCounter = newJoinParamCounter;  // Use returned counter (handles both params and placeholders)
      context.allParams.push(...condParams);
      if (joinPlaceholders) {
        context.placeholders = joinPlaceholders;
      }

      // Check if this is a subquery join
      if ((manualJoin as any).isSubquery && (manualJoin as any).subquery) {
        const subqueryBuildContext = {
          paramCounter: context.paramCounter,
          params: context.allParams,
          hoistedCteNames: context.hoistedCteNames,
        };
        const subquerySql = (manualJoin as any).subquery.buildSql(subqueryBuildContext);
        context.paramCounter = subqueryBuildContext.paramCounter;
        fromClause += `\n${joinTypeStr} (${subquerySql}) AS "${manualJoin.alias}" ON ${condSql}`;
      } else {
        fromClause += `\n${joinTypeStr} ${this.getQualifiedTableName(manualJoin.table, manualJoin.schema?.schema)} AS "${manualJoin.alias}" ON ${condSql}`;
      }
    }

    // Add JOINs for navigation properties referenced in WHERE clause
    for (const join of joins) {
      // A navigation lateralJoin() opted in: a LATERAL probe of its target's key
      if (this.isLateralNavigationJoin(join)) {
        fromClause += `\n${renderLateralNavigationJoin(join, join.sourceAlias || this.schema.name)}`;
        continue;
      }
      const joinType = join.isMandatory ? 'INNER JOIN' : 'LEFT JOIN';
      // Build ON clause for the join
      // For multi-level navigation, use the sourceAlias (the intermediate table)
      // For direct navigation, use the main table name
      const sourceTable = join.sourceAlias || this.schema.name;
      const onConditions: string[] = [];
      for (let i = 0; i < join.foreignKeys.length; i++) {
        const fk = join.foreignKeys[i];
        const match = join.matches[i];
        onConditions.push(`${formatJoinValue(sourceTable, fk)} = ${formatJoinValue(join.alias, match)}`);
      }
      // Use schema-qualified table name if schema is specified
      const joinTableName = this.getQualifiedTableName(join.targetTable, join.targetSchema);
      fromClause += `\n${joinType} ${joinTableName} AS "${join.alias}" ON ${onConditions.join(' AND ')}`;
    }

    // Set-returning functions joined to every row (crossJoinLateral)
    fromClause += this.lateralSetJoinsClause(context);

    // Build SELECT clause based on type
    const selectClause = type === 'count'
      ? 'SELECT COUNT(*) as count'
      : 'SELECT EXISTS(SELECT 1';

    // WITH clause - same assembly as buildQuery, so an aggregate can reference the
    // CTEs attached to the query it is aggregating.
    const allCtes: string[] = [...ownCteEntries];

    if (context.ctes.size > 0) {
      for (const [cteName, { sql: cteSql }] of context.ctes.entries()) {
        allCtes.push(`"${cteName}" AS (${cteSql})`);
      }
    }

    const withClause = allCtes.length > 0 ? `WITH ${allCtes.join(', ')}\n` : '';

    const sql = type === 'count'
      ? `${withClause}${selectClause}\n${fromClause}\n${whereClause}`.trim()
      : `${withClause}${selectClause}\n${fromClause}\n${whereClause})`.trim();

    return {
      sql,
      params: context.allParams,
    };
  }

  /**
   * Convert this query to a subquery that can be used in WHERE, SELECT, JOIN, or FROM clauses
   *
   * @template TMode - 'scalar' for single value, 'array' for column list, 'table' for full rows
   * @returns Subquery that maintains type safety
   *
   * @example
   * // Scalar subquery (returns single value)
   * const avgAge = db.users.select(u => u.age).asSubquery('scalar');
   *
   * // Array subquery (returns list of values for IN clause)
   * const activeUserIds = db.users
   *   .where(u => eq(u.isActive, true))
   *   .select(u => u.id)
   *   .asSubquery('array');
   *
   * // Table subquery (returns rows for FROM or JOIN)
   * const activeUsers = db.users
   *   .where(u => eq(u.isActive, true))
   *   .select(u => ({ id: u.id, name: u.username }))
   *   .asSubquery('table');
   */
  asSubquery<TMode extends 'scalar' | 'array' | 'table' = 'table'>(
    mode: TMode = 'table' as TMode
  ): Subquery<TMode extends 'scalar' ? ResolveFieldRefs<TSelection> : TMode extends 'array' ? ResolveFieldRefs<TSelection>[] : ResolveCollectionResults<TSelection>, TMode> {
    const selection = new SharedSelection(() => materializeMockSelection(this.selector(this._createMockRow())));

    // Create a function that builds the subquery SQL when called
    const sqlBuilder = (outerContext: SqlBuildContext & { tableAlias?: string }): string => {
      // A CTE this subquery carries that the enclosing statement does not declare is declared inside
      // the subquery — which a data-modifying CTE cannot be
      assertStatementLevelCtes(this.ctes, outerContext.hoistedCteNames);

      // Create a fresh context for this subquery, inheriting placeholders from outer context
      const context: QueryContext = {
        ctes: new Map(),
        cteCounter: 0,
        useJsonArrayAggregation: outerContext.useJsonArrayAggregation ?? !this.client.supportsBinaryArrayResults(),
        // Set (by Subquery.buildSql) when this subquery IS a projected value the driver reads directly
        jsonArrayProjection: outerContext.jsonArrayProjection === true,
        paramCounter: outerContext.paramCounter,
        allParams: outerContext.params,
        placeholders: outerContext.placeholders,  // Pass placeholders through for prepared statements
        // CTEs an enclosing builder already declared at statement level stay
        // declared for anything NESTED in this subquery too. Without this the
        // signal dies at the subquery boundary and a CTE-rooted subquery one
        // level deeper re-declares (and re-materializes) a CTE it was handed.
        hoistedCteNames: outerContext.hoistedCteNames,
        executor: this.executor,
        // The enclosing query reads the subquery's columns (or its value): its literals render
        // typed — untyped, a `true` reached it as the text 'true'
        typedLiterals: true,
      };

      // Analyze the selector to extract nested queries
      const selectionResult = selection.take();

      // Build the query
      const { sql } = this.buildQuery(selectionResult, context);

      // Update the outer context's param counter
      outerContext.paramCounter = context.paramCounter;

      return sql;
    };

    // For table subqueries, preserve the selection metadata (includes SqlFragments with mappers)
    const selectionMetadata = mode === 'table'
      ? once((): Record<string, any> => materializeMockSelection(this.selector(this._createMockRow())))
      : undefined;

    // A scalar subquery of ONE aggregate (or read-typed fragment) reads like it (see compileFieldRead)
    const scalarRead = mode === 'scalar' ? () => scalarSubqueryRead(selection.peek()) : undefined;

    // Extract outer field refs from the WHERE condition
    // These are field refs that reference tables other than this subquery's table
    // and need to be propagated to the outer query for JOIN detection
    const outerFieldRefs = this.extractOuterFieldRefs();

    const subquery = new Subquery(sqlBuilder, mode, selectionMetadata, outerFieldRefs, scalarRead) as any;
    subquery._shapeWriter = (shape: StatementShape): void => {
      const typedConstants = shape.typedConstants;
      shape.typedConstants = true;
      this._writeShape(shape, () => selection.read());
      shape.typedConstants = typedConstants;
    };

    return subquery;
  }

  /**
   * Extract field refs from the WHERE condition that reference outer queries.
   * These are field refs with a __tableAlias that doesn't match this query's schema.
   */
  private extractOuterFieldRefs(): FieldRef[] {
    // The lateral sets' function arguments may correlate to an enclosing query too
    const lateralRefs = this.lateralSetArgumentRefs();

    if (!this.whereCond && lateralRefs.length === 0) {
      return [];
    }

    const allRefs = [...(this.whereCond ? this.whereCond.getFieldRefs() : []), ...lateralRefs];
    const outerRefs: FieldRef[] = [];
    const currentTableName = this.schema.name;

    for (const ref of allRefs) {
      // A column of one of our own lateral sets (crossJoinLateral) is no correlation
      if (this.lateralSets.some(join => join.alias === (ref as any).__tableAlias)) {
        continue;
      }

      // Check if this ref is from an outer query (different table alias)
      if ('__tableAlias' in ref && ref.__tableAlias) {
        const tableAlias = ref.__tableAlias as string;
        // If the table alias doesn't match our current schema, it's from an outer query
        // Also check if it's not a navigation property of this table (which would be in schema.relations)
        // and not one of our own manual-join aliases (filter-joins qualify refs by join alias).
        //
        // Chain identity outranks both name checks: a ref stamped by another chain is a
        // correlation whatever it is called, and reading it as our own navigation (because a
        // relation happens to carry the same name) is what silently misbinds the predicate.
        // See isForeignChainRef.
        if (tableAlias !== currentTableName && isForeignChainRef(ref, this.chainId)) {
          outerRefs.push(ref);
        } else if (tableAlias !== currentTableName && !this.schema.relations[tableAlias]) {
          if (!this.manualJoins.some(j => j.alias === tableAlias)) {
            outerRefs.push(ref);
          }
        } else if (
          tableAlias === currentTableName
          && (ref as any).__chainId != null
          && this.chainId != null
          && (ref as any).__chainId !== this.chainId
        ) {
          // A ref over OUR table name that was created by a DIFFERENT query chain:
          // this is a same-table correlated standalone subquery. Inner and outer
          // FROM would share the alias, so the "correlation" would silently bind
          // to the INNER row and return wrong results — refuse loudly instead.
          throw new Error(
            `Correlated standalone subquery over table "${currentTableName}" references the same table from the outer query. `
            + `Both sides would share the alias "${currentTableName}" and the correlation would silently compare the inner row with itself. `
            + `Correlate through a different table or key column, or materialize the outer value before building the subquery.`
          );
        }
      }
    }

    return outerRefs;
  }
}

/**
 * Marker interface for collection results - signals that this will be an array at runtime
 */
export interface CollectionResult<TItem> {
  readonly __collectionResult: true;
  readonly __itemType: TItem;
}

/**
 * Type helper to extract the value type from FieldRef
 * FieldRef<"id", number> becomes number
 */
type ExtractFieldValue<T> = T extends FieldRef<any, infer V>
  ? V
  : T;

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
 * Type helper to resolve all FieldRef and SqlFragment types to their value types
 * Recursively processes nested objects and arrays
 * Preserves class instances (Date, Map, Set, Temporal, etc.) as-is
 */
export type ResolveFieldRefs<T> = T extends FieldRef<any, infer V>
  ? V
  : T extends SqlFragment<infer V>
  ? V
  : T extends CollectionResult<any>
  ? T  // Preserve CollectionResult for ResolveCollectionResults to handle
  : T extends Array<infer U>
  ? Array<ResolveFieldRefs<U>>
  : T extends (...args: any[]) => any
  ? T  // Preserve functions as-is
  : T extends object
  ? IsValueType<T> extends true
  ? T  // Preserve class instances (Date, Map, Set, Temporal, etc.) as-is
  : { [K in keyof T]: ResolveFieldRefs<T[K]> }
  : T;

/**
 * Whether a selector returned ONE column or expression (`b => b.name`, `b => b.book.name`,
 * `b => sql\`upper(${b.name})\``) instead of an object of fields. Such a query — a root query or a
 * collection — reads as the list of that value, as its type (`string[]`) says. Its rows came back as
 * objects: empty ones for a root query (the value's own ref keys were read as the projection's
 * fields) or an expression, `{ <column>: value }` in a collection.
 */
export function isScalarSelection(selection: unknown): selection is FieldRef | WhereConditionBase {
  return typeof selection === 'object'
    && selection !== null
    && !(selection instanceof CollectionQueryBuilder)
    && (selection instanceof WhereConditionBase || ('__dbColumnName' in selection && '__fieldName' in selection));
}

/** The field an expression a collection selects on its own (`e => sql\`...\``) is projected under. */
const SCALAR_SELECTION_ALIAS = '__value';

/**
 * The name a QueryBatch gives the one column of a select whose selector returns one expression
 * (PostgreSQL names that column itself) when the batch types, casts or revives it — see
 * `FutureBatchMeta.columnAlias`.
 */
const BATCH_SINGLE_EXPRESSION_ALIAS = '__batch_value';

/** How one selected value travels through a QueryBatch — see SelectQueryBuilder.batchTransportOf. */
type BatchTransport =
  | { readonly kind: 'runtime'; readonly sqlType?: string }
  | { readonly kind: 'text'; readonly sqlType: string }
  | { readonly kind: 'declared'; readonly sqlType: string; readonly hasMapper: boolean }
  | { readonly kind: 'plain'; readonly sqlType: string }
  | { readonly kind: 'keep'; readonly sqlType?: undefined };

const KEEP_TRANSPORT: BatchTransport = Object.freeze({ kind: 'keep' });
const RUNTIME_TRANSPORT: BatchTransport = Object.freeze({ kind: 'runtime' });

/**
 * One value of each type a declared column is revived from its JSON form for (see jsonColumnDelivery): its
 * type's OID, its text as the server sends it and its `row_to_json` form.
 */
const DECLARED_REVIVAL_PROBES: Readonly<Record<string, { readonly oid: number; readonly text: string; readonly json: string }>> = {
  timestamp: { oid: 1114, text: '2024-03-01 06:00:00.123456', json: '2024-03-01T06:00:00.123456' },
  timestamptz: { oid: 1184, text: '2024-03-01 06:00:00.123456+01', json: '2024-03-01T06:00:00.123456+01:00' },
  date: { oid: 1082, text: '2024-03-01', json: '2024-03-01' },
  bytea: { oid: 17, text: '\\x00ff', json: '\\x00ff' },
};

/** Whether two values a driver delivers are the same value of the same JS type (a Date by its time, bytes by their content). */
function sameDriverValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }

  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    return a instanceof Uint8Array && b instanceof Uint8Array && a.constructor === b.constructor
      && a.length === b.length && a.every((byte, ix) => byte === b[ix]);
  }

  return a === b;
}

/**
 * How a QueryBatch carries a declared column of a table read through a CTE or a table subquery: as that table's
 * own column travels (`declared`, revived from its JSON form — see jsonColumnDelivery) when it is a date /
 * timestamp / timestamptz / bytea column and the revival gives what `client`'s driver gives for it — its value
 * and JS type, for a mapped column (`hasMapper`) the driver value its mapper reads. `undefined` otherwise: a
 * client that parses the type (or json) with parsers of its own, or otherwise than the default drivers (a Date
 * at UTC midnight, `datesAsStrings`), a mapped column on a client that hands its mapper something other than the
 * driver's text — it then travels as a value new to the batch, its text parsed by the client.
 */
function declaredColumnTransport(
  client: DatabaseClient,
  sqlType: unknown,
  hasMapper: boolean,
  customOids: readonly number[]
): BatchTransport | undefined {
  const type = canonicalJsonColumnType(sqlType);
  const probe = type === undefined ? undefined : DECLARED_REVIVAL_PROBES[type];

  if (probe === undefined || customOids.includes(JSON_TYPE_OID)) {
    return undefined;
  }

  const revive = jsonColumnDelivery(type, hasMapper)?.revive ?? ((value: unknown) => value);
  const revived = revive(probe.json);

  try {
    const revivesAsParsed = [false, true].every(parameterized =>
      sameDriverValue(client.typedTextParser(probe.oid, { parameterized })(probe.text), revived));

    return revivesAsParsed ? { kind: 'declared', sqlType: type!, hasMapper } : undefined;
  } catch {
    return undefined;
  }
}

/** The config of the column `fieldName` of `schema` (its metadata cache first), if the schema has it. */
function columnConfigOf(schema: TableSchema | undefined, fieldName: string): ColumnConfig | undefined {
  if (!schema) {
    return undefined;
  }

  const cached = schema.columnMetadataCache?.get(fieldName);

  if (cached?.config) {
    return cached.config;
  }

  const column = schema.columns?.[fieldName] as { build?: () => ColumnConfig } | undefined;

  return column && typeof column.build === 'function' ? column.build() : undefined;
}

/** Unwraps each item of a scalar collection selection (`{ <alias>: value }` → value). */
export function unwrapScalarItems(items: any[], alias: string): any[] {
  return items.map(item => (item !== null && typeof item === 'object' ? item[alias] : item));
}

/** One column of a row as a {@link NestedFold} writes it. */
interface NestedFoldStep {
  /** The row's key */
  readonly key: string;
  /** The object it is written to (0: the row's own) and under which name */
  readonly target: number;
  readonly name: string;
  /** The objects this column is the first to need, outermost first: each `{}` set under `name` of `parent` */
  readonly creates: ReadonlyArray<{ readonly parent: number; readonly name: string; readonly slot: number }>;
}

/** How rows with exactly the keys `keys` (in that order) fold into nested objects — see compileNestedFold. */
interface NestedFold {
  readonly keys: readonly string[];
  readonly steps: readonly NestedFoldStep[];
  /** Objects per row, the row's own included */
  readonly slots: number;
}

/** A node of the tree of paths a NestedFold writes: an object (`slot`) or a written value (`value`). */
interface NestedFoldNode {
  readonly slot?: number;
  readonly value?: true;
  readonly children?: Map<string, NestedFoldNode>;
}

/** An object as the fold creates it: a name `in` it is one every object inherits (`constructor`, `__proto__`, …). */
const FRESH_OBJECT: object = {};

/**
 * What SelectQueryBuilder.reconstructNestedObjects does to a row whose keys are `keys`, as a plan: its
 * top-level keys copied, each `__nested__<a>__<b>…` value written into the objects of its path, every
 * object created by the first key that needs it — in key order, so every object keeps the key order the
 * rebuild gives it. `undefined` where a plan could do otherwise than that rebuild — which then folds the
 * row itself: a path segment every object has (`part in {}`: `constructor`, `__proto__`, …), a value
 * written where a path goes through (or the other way round), two keys written to one place.
 */
function compileNestedFold(keys: readonly string[]): NestedFold | undefined {
  const root: NestedFoldNode = { slot: 0, children: new Map() };
  const steps: NestedFoldStep[] = [];
  let slots = 1;

  for (const key of keys) {
    const parts = key.startsWith('__nested__') ? key.substring('__nested__'.length).split('__') : [key];

    if (parts.some(part => part in FRESH_OBJECT)) {
      return undefined;
    }

    const creates: Array<{ parent: number; name: string; slot: number }> = [];
    let node = root;

    for (let i = 0; i < parts.length - 1; i++) {
      let child = node.children!.get(parts[i]);

      if (child === undefined) {
        child = { slot: slots++, children: new Map() };
        node.children!.set(parts[i], child);
        creates.push({ parent: node.slot!, name: parts[i], slot: child.slot! });
      } else if (child.value) {
        return undefined;
      }

      node = child;
    }

    const name = parts[parts.length - 1];

    if (node.children!.has(name)) {
      return undefined;
    }

    node.children!.set(name, { value: true });
    steps.push({ key, target: node.slot!, name, creates });
  }

  return { keys, steps, slots };
}

/**
 * `row` folded by `fold` — when it carries exactly the fold's keys, in the fold's order (every row of the
 * statement the fold was compiled for does); else `undefined`.
 */
function foldNestedRow(row: any, fold: NestedFold): any {
  if (row === null || typeof row !== 'object') {
    return undefined;
  }

  const keys = fold.keys;
  let count = 0;

  // Own enumerable keys in order — and any inherited one, which no fold has: such a row is folded otherwise
  for (const key in row) {
    if (key !== keys[count]) {
      return undefined;
    }

    count++;
  }

  if (count !== keys.length) {
    return undefined;
  }

  const result: any = {};
  const objects: any[] = new Array(fold.slots);
  objects[0] = result;

  const steps = fold.steps;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const creates = step.creates;

    for (let c = 0; c < creates.length; c++) {
      const create = creates[c];
      const object = {};
      objects[create.parent][create.name] = object;
      objects[create.slot] = object;
    }

    objects[step.target][step.name] = row[step.key];
  }

  return result;
}

/**
 * Collection items read back through the mappers of the columns they carry (an aliased column, a
 * navigation's column, a nested collection's items) — how a SELECT reads a collection's items, and
 * a mutation RETURNING too: it used to hand them back as the driver sent them, a mapped column as
 * its raw storage value. @internal
 * @param applyLiterals - Read the projection's literals from its field configs (false: from the items,
 *   see SelectQueryBuilder.transformResults' literalsFromRows)
 */
export function transformCollectionItemsOf(
  items: any[],
  collectionBuilder: CollectionQueryBuilder<any>,
  fallbackRegistry: Map<string, TableSchema> | undefined,
  applyLiterals: boolean = true
): any[] {
  return collectionItemsReader(collectionBuilder, fallbackRegistry, applyLiterals, items.length)(items);
}

/**
 * {@link transformCollectionItemsOf} for one collection of a query: its read setup — the mappers of its fields,
 * its nested collections' reads — built once, then applied to every parent row's items (it used to be built
 * again for each of them, and for each item's nested collection). A reader serves ONE result set, whose rows hold
 * `itemCount` items of the collection: a mapper declared `immutable` shares its values across them
 * (forResultSet). A nested collection's reader gets no count: its items across the result set are not known.
 * @internal
 */
export function collectionItemsReader(
  collectionBuilder: CollectionQueryBuilder<any>,
  fallbackRegistry: Map<string, TableSchema> | undefined,
  applyLiterals: boolean = true,
  itemCount?: ValueCount
): (items: any[]) => any[] {
  const targetSchema = collectionBuilder.getTargetTableSchema();
  const selectedFieldConfigs = collectionBuilder.getSelectedFieldConfigs();
  const schemaRegistryForItems = collectionBuilder.getSchemaRegistry() || fallbackRegistry;
  // Counted once, and only when a mapper declared immutable asks
  const itemTotal = countedOnce(itemCount);

  if (!targetSchema) {
    // No schema to read mappers from — the projection's own reads (literals, expressions) still apply
    const fieldMappers: FieldMappers = { byField: new Map(), itemCount: itemTotal };

    return hasFieldReads(selectedFieldConfigs, applyLiterals)
      ? items => items.map(item => applyFieldReads({ ...item }, selectedFieldConfigs, undefined, schemaRegistryForItems, fieldMappers, false, applyLiterals))
      : items => items;
  }

  const readItem = itemReader(selectedFieldConfigs, targetSchema.columnMetadataCache, schemaRegistryForItems, applyLiterals, itemTotal);

  return (items: any[]): any[] => {
    const results: any[] = new Array(items.length);
    let i = items.length;
    while (i--) {
      results[i] = readItem(items[i]);
    }
    return results;
  };
}

/** A property of a collection's items that is a collection of its own. */
type NestedCollection = NonNullable<SelectedField['nestedCollectionInfo']>;

/** What a collection's projection says about reading its items — the same for every result set. */
interface ItemFields {
  /** The mapper a property reads through, where it has one. */
  readonly mappers: ReadonlyMap<string, any>;
  /** Whether one of them shares its values within a result set (see forResultSet). */
  readonly shares: boolean;
  /** The properties that are collections. */
  readonly collections: ReadonlyMap<string, NestedCollection> | undefined;
  /** Whether literals and nested objects of the projection read through their own field configs. */
  readonly readsFields: boolean;
}

/**
 * {@link ItemFields} by the projection they were made of. A statement the StatementCache keeps hands the same
 * projection to every query it serves (see CollectionQueryBuilder._readPlan); any other one is gone with its query.
 */
const itemFieldsOfKept = new WeakMap<readonly SelectedField[], {
  readonly columnCache: TableSchema['columnMetadataCache'];
  readonly schemaRegistry: Map<string, TableSchema> | undefined;
  readonly applyLiterals: boolean;
  readonly fields: ItemFields;
}>();

function itemFieldsOf(
  projection: SelectedField[] | undefined,
  columnCache: TableSchema['columnMetadataCache'],
  schemaRegistry: Map<string, TableSchema> | undefined,
  applyLiterals: boolean
): ItemFields {
  const known = projection === undefined ? undefined : itemFieldsOfKept.get(projection);

  if (known !== undefined && known.columnCache === columnCache && known.schemaRegistry === schemaRegistry && known.applyLiterals === applyLiterals) {
    return known.fields;
  }

  // By alias: a column under another name (`reservationExpiry: i.expiresAt`), a navigation's column
  // (`customerBirthdate: i.member.birthdate`), an expression with a mapper of its own (`sql\`…\`.mapWith(...)`)
  const mappers = new Map<string, any>();
  const described = new Set<string>();
  let collections: Map<string, NestedCollection> | undefined;

  for (const field of projection ?? []) {
    const mapper = field.mapper ?? selectedFieldMapper(field, columnCache, schemaRegistry);
    described.add(field.alias);

    if (mapper) {
      mappers.set(field.alias, mapper);
    }

    if (field.nestedCollectionInfo) {
      (collections ??= new Map()).set(field.alias, field.nestedCollectionInfo);
    }
  }

  // Also the columns of the target table by their own name — never for a field the projection describes as
  // something else (an expression, a literal, a nested object): under a mapped column's NAME it used to go
  // through that column's mapper
  for (const [propertyName, cached] of columnCache ?? []) {
    if (cached.hasMapper && !described.has(propertyName)) {
      mappers.set(propertyName, cached.mapper);
    }
  }

  const fields: ItemFields = {
    mappers,
    shares: [...mappers.values()].some(sharesValues),
    collections,
    readsFields: hasFieldReads(projection, applyLiterals),
  };

  if (projection !== undefined && StatementCache.isEnabled()) {
    itemFieldsOfKept.set(projection, { columnCache, schemaRegistry, applyLiterals, fields });
  }

  return fields;
}

/** Reads one item of a collection into an object of its own, for ONE result set with `itemCount` items (see forResultSet). */
function itemReader(
  projection: SelectedField[] | undefined,
  columnCache: TableSchema['columnMetadataCache'],
  schemaRegistry: Map<string, TableSchema> | undefined,
  applyLiterals: boolean,
  itemCount: ValueCount
): (item: any) => any {
  const { mappers: declared, shares, collections, readsFields } = itemFieldsOf(projection, columnCache, schemaRegistry, applyLiterals);
  // Each field's mapper as this reader's result set reads through it (a type declared immutable: its memo)
  const mappers = shares ? new Map([...declared].map(([alias, mapper]) => [alias, forResultSet(mapper, itemCount)] as const)) : declared;
  const fieldMappers: FieldMappers | undefined = readsFields ? { byField: new Map(), itemCount } : undefined;
  // The read of each nested collection's values, built the first time one is read
  let collectionReads: Map<string, (value: any) => any> | undefined;

  return (item: any): any => {
    const read: any = {};

    for (const key in item) {
      const value = item[key];
      const mapper = mappers.get(key);

      if (mapper !== undefined) {
        read[key] = mapper.fromDriver(value);
        continue;
      }

      const collection = collections === undefined || value === null || value === undefined ? undefined : collections.get(key);

      if (collection === undefined || schemaRegistry === undefined) {
        read[key] = value;
        continue;
      }

      let readCollection = collectionReads?.get(key);

      if (readCollection === undefined) {
        readCollection = nestedCollectionValueReader(collection, schemaRegistry, applyLiterals);
        (collectionReads ??= new Map()).set(key, readCollection);
      }

      read[key] = readCollection(value);
    }

    return fieldMappers !== undefined ? applyFieldReads(read, projection, columnCache, schemaRegistry, fieldMappers, true, applyLiterals) : read;
  };
}

/**
 * The mappers the fields of a collection projection read through in {@link applyFieldReads}, for one reader: each
 * resolved the first time an item needs it, as the reader's result set reads through it (forResultSet) — `null`:
 * none — over the reader's items (one nested object per item).
 */
interface FieldMappers {
  readonly byField: Map<SelectedField, { fromDriver(value: any): any } | null>;
  readonly itemCount: ValueCount;
}

/** The mapper `field` of a collection projection reads through, for the reader `fieldMappers` belong to. */
function fieldMapperOf(
  field: SelectedField,
  fieldMappers: FieldMappers,
  columnCache: TableSchema['columnMetadataCache'],
  schemaRegistry: Map<string, TableSchema> | undefined
): { fromDriver(value: any): any } | null {
  const known = fieldMappers.byField.get(field);

  if (known !== undefined) {
    return known;
  }

  const declared = field.mapper ?? selectedFieldMapper(field, columnCache, schemaRegistry);
  const mapper: { fromDriver(value: any): any } | null = declared && typeof declared.fromDriver === 'function'
    ? forResultSet(declared, fieldMappers.itemCount)
    : null;

  fieldMappers.byField.set(field, mapper);

  return mapper;
}

/** The mapper of a collection field reading a column (of the item's table, or of a navigation's). */
function selectedFieldMapper(
  field: { propertyName?: string; sourceTable?: string },
  columnCache: TableSchema['columnMetadataCache'],
  schemaRegistry: Map<string, TableSchema> | undefined
): any {
  if (!field.propertyName) {
    return undefined;
  }

  const cached = field.sourceTable
    ? schemaRegistry?.get(field.sourceTable)?.columnMetadataCache?.get(field.propertyName)
    : columnCache?.get(field.propertyName);

  return cached?.hasMapper ? cached.mapper : undefined;
}

/**
 * The fields of a kept collection as another query of its shape reads them: with its own mappers and constants where
 * they are not the same objects. A field nothing changes for stays the same object. @internal
 */
const substitutedReads = (fields: SelectedField[], substitutes: ReadonlyMap<unknown, unknown>): SelectedField[] => {
  let copies: SelectedField[] | undefined;

  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const copy = substitutedRead(field, substitutes);

    if (copy !== field) {
      copies ??= fields.slice();
      copies[i] = copy;
    }
  }

  return copies ?? fields;
};

/** One field of {@link substitutedReads}. */
const substitutedRead = (field: SelectedField, substitutes: ReadonlyMap<unknown, unknown>): SelectedField => {
  if (field.literal !== undefined) {
    return substitutes.has(field.literal.value) ? { ...field, literal: { value: substitutes.get(field.literal.value) } } : field;
  }

  if (field.mapper !== undefined) {
    return substitutes.has(field.mapper) ? { ...field, mapper: substitutes.get(field.mapper) as SelectedField['mapper'] } : field;
  }

  if (field.nested !== undefined) {
    const nested = substitutedReads(field.nested, substitutes);

    return nested === field.nested ? field : { ...field, nested };
  }

  const collection = field.nestedCollectionInfo;

  if (collection?.selectedFieldConfigs === undefined) {
    return field;
  }

  const items = substitutedReads(collection.selectedFieldConfigs, substitutes);

  return items === collection.selectedFieldConfigs ? field : { ...field, nestedCollectionInfo: { ...collection, selectedFieldConfigs: items } };
};

/** Whether a collection projection has fields the item mapping reads by their configs (literals, nested objects). */
function hasFieldReads(fields: SelectedField[] | undefined, applyLiterals: boolean = true): boolean {
  return fields !== undefined && fields.some(field => (applyLiterals && field.literal !== undefined) || (field.nested !== undefined && field.nested.length > 0));
}

/**
 * Applies what a collection projection's field configs say about an item's fields: a literal reads
 * back as its value (the database returns an untyped parameter as text — `42` came back "42",
 * `true` "true"), and a nested object's fields read like top-level ones — a literal as itself, a
 * column through its mapper, an expression through its own. `topLevelDone` skips the top level's
 * columns and expressions, which the caller already mapped. `fieldMappers`: the mappers of the reader
 * the item is read by (see fieldMapperOf).
 */
function applyFieldReads(
  item: any,
  fields: SelectedField[] | undefined,
  columnCache: TableSchema['columnMetadataCache'],
  schemaRegistry: Map<string, TableSchema> | undefined,
  fieldMappers: FieldMappers,
  topLevelDone: boolean = false,
  applyLiterals: boolean = true
): any {
  if (fields === undefined || item === null || typeof item !== 'object') {
    return item;
  }

  for (const field of fields) {
    if (field.literal !== undefined) {
      if (applyLiterals) {
        item[field.alias] = field.literal.value;
      }
    } else if (field.nested !== undefined) {
      const nested = item[field.alias];

      if (nested !== null && typeof nested === 'object') {
        item[field.alias] = applyFieldReads({ ...nested }, field.nested, columnCache, schemaRegistry, fieldMappers, false, applyLiterals);
      }
    } else if (!topLevelDone && field.alias in item) {
      const mapper = fieldMapperOf(field, fieldMappers, columnCache, schemaRegistry);

      if (mapper !== null) {
        item[field.alias] = mapper.fromDriver(item[field.alias]);
      }
    }
  }

  return item;
}

/**
 * How a nested collection value (from firstOrDefault or toList inside another collection) reads back:
 * custom mappers applied to fields within the nested collection result. The read is set up once per
 * nested collection of a query and applied to each of its values (see collectionItemsReader) — of ONE
 * result set: a mapper declared `immutable` shares its values across them (forResultSet).
 */
function nestedCollectionValueReader(
  nestedInfo: NestedCollection,
  schemaRegistry: Map<string, TableSchema>,
  applyLiterals: boolean = true
): (value: any) => any {
  // Flattened lists (toNumberList/toStringList) return a primitive array directly
  // from the driver — no per-element object transformation applies. Iterating with
  // `for (const key in item)` on a number/string would yield an empty object, so
  // short-circuit here before touching any elements.
  if (nestedInfo.flattenResultType) {
    return value => value;
  }

  // A collection selecting ONE value reads as its values (see isScalarSelection): its items are
  // transformed as the one-field objects they arrive as, then unwrapped
  if (nestedInfo.scalarAlias !== undefined) {
    const { scalarAlias, ...objectInfo } = nestedInfo;
    const objectRead = nestedCollectionValueReader(objectInfo, schemaRegistry, applyLiterals);

    return value => {
      const transformed = objectRead(value);

      if (Array.isArray(transformed)) {
        return unwrapScalarItems(transformed, scalarAlias);
      }

      return transformed !== null && typeof transformed === 'object' ? transformed[scalarAlias] : transformed;
    };
  }

  const nestedSchema = schemaRegistry.get(nestedInfo.targetTable);
  if (!nestedSchema?.columnMetadataCache) {
    return value => value;  // No schema info, return as-is
  }

  // How many items there are across the result set is not known
  const readItem = itemReader(nestedInfo.selectedFieldConfigs, nestedSchema.columnMetadataCache, schemaRegistry, applyLiterals, undefined);
  const transformItem = (item: any): any => (item === null || item === undefined ? item : readItem(item));

  if (nestedInfo.isSingleResult) {
    // Single item (firstOrDefault)
    return value => transformItem(value);
  }

  // Array of items (toList); a single object is treated as a single result
  return value => (Array.isArray(value) ? value.map(transformItem) : transformItem(value));
}

/**
 * How one value of a mutation's RETURNING selection reads back — a column or an `sql` expression
 * (through its own mapper), a literal, a collection, a nested object — keyed by its result key, in
 * selection order. It is built while the RETURNING renders, and the rows are read through it: they
 * used to be mapped by their result KEYS, so an aliased column (`when: ln.dueAt`) lost its mapper
 * and a value under a column's name (a fragment, another column) got that column's. @internal
 */
export type ReturningRead =
  | { kind: 'value'; column: string; mapper?: { fromDriver(value: any): any } }
  | { kind: 'constant'; value: unknown }
  | { kind: 'collection'; column: string; collection: any }
  | { kind: 'nested'; shape: ReturningShape };

/** The fields of a RETURNING row (or of a nested object in it), in selection order. @internal */
export type ReturningShape = Array<{ key: string; read: ReturningRead }>;

/**
 * The read plan of a mutation's RETURNING: the shape of its rows, and whether its selector returned
 * ONE value (`ln => ln.note`) — each row then reads as that value, as `.returning()`'s type says.
 * @internal
 */
export interface ReturningReadPlan {
  shape: ReturningShape;
  scalar: boolean;
}

/**
 * The column a RETURNING returns when its selection has no SQL value at all (only literals), so the
 * statement still yields one row per mutated row. @internal
 */
export const RETURNING_PLACEHOLDER_COLUMN = '__returning__';

/** A nested projection — a plain object literal of fields, not a column, an expression, a collection or a value. */
const isNestedProjection = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || '__dbColumnName' in value || '__collectionResult' in value) {
    return false;
  }

  const proto = Object.getPrototypeOf(value);

  return proto === Object.prototype || proto === null;
};

/**
 * A value of a mutation's RETURNING selection, prepared for the walkers: a navigation row projected
 * whole (`printed: ln.edition.book`) becomes an object of its columns — the walkers read with
 * `Object.entries`, which sees nothing of a mock row (its columns are inherited getters), so such a
 * field vanished from the result; a SELECT returns the same object — and a condition or a subquery
 * becomes the `sql` expression it renders, a fragment interpolating it (which parenthesizes it and
 * reports its refs). A condition used to be walked as a nested object and came back as its own
 * internals (`{ field: 7 }`).
 */
const prepareReturningValue = (value: any): any => {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || '__dbColumnName' in value
    || value instanceof CollectionQueryBuilder || value instanceof SqlFragment) {
    return value;
  }

  if (value instanceof WhereConditionBase || value instanceof Subquery) {
    return new SqlFragment(['', ''], [value]);
  }

  const row = materializeMockSelection(value);

  if (row !== value) {
    return row;
  }

  if (!isNestedProjection(value)) {
    // A value (a Date, any class instance) stays as it is
    return value;
  }

  let changed = false;
  const out: Record<string, any> = {};

  for (const [key, field] of Object.entries(value)) {
    out[key] = prepareReturningValue(field);
    changed = changed || out[key] !== field;
  }

  return changed ? out : value;
};

/**
 * What a mutation's RETURNING selector returned, ready to render (see prepareReturningValue). A
 * selector returning ONE value — a column, a navigation's column, an `sql` expression, a condition,
 * a collection — renders as `{ __value: <value> }`, each row reading as that value (`scalar`): its
 * RETURNING list used to render empty, the value's own ref keys read as the projection's fields.
 * @internal
 */
export function returningSelection(result: unknown): { selection: Record<string, unknown>; scalar: boolean } {
  const prepared = prepareReturningValue(result);

  return isNestedProjection(prepared)
    ? { selection: prepared, scalar: false }
    : { selection: { [SCALAR_SELECTION_ALIAS]: prepared }, scalar: true };
}

/**
 * One value of a (prepared, see returningSelection) mutation RETURNING selection. An `undefined`
 * field is left out, as a SELECT leaves it out; a literal — a string, a number, a Date, `null`, an
 * array of values — reads back as it is. @internal
 */
export type ReturningValue =
  | { kind: 'column'; ref: FieldRef }
  | { kind: 'expression'; fragment: SqlFragment }
  | { kind: 'collection'; collection: any }
  | { kind: 'nested'; value: Record<string, unknown> }
  | { kind: 'constant'; value: unknown }
  | { kind: 'skip' };

/** Classifies one value of a mutation's RETURNING selection; `path` names it in errors. @internal */
export function classifyReturningValue(value: unknown, path: string): ReturningValue {
  if (value === undefined) {
    return { kind: 'skip' };
  }

  if (value === null || typeof value !== 'object') {
    return { kind: 'constant', value };
  }

  if (value instanceof CollectionQueryBuilder || '__collectionResult' in value) {
    return { kind: 'collection', collection: value };
  }

  if ('__dbColumnName' in value) {
    return { kind: 'column', ref: value as FieldRef };
  }

  if (value instanceof SqlFragment) {
    return { kind: 'expression', fragment: value };
  }

  if (value instanceof WhereConditionBase || value instanceof Subquery) {
    return { kind: 'expression', fragment: new SqlFragment(['', ''], [value]) };
  }

  if (isNestedProjection(value)) {
    return { kind: 'nested', value };
  }

  if (Array.isArray(value) && value.some((item, i) => item !== null && typeof item === 'object' && classifyReturningValue(item, `${path}[${i}]`).kind !== 'constant')) {
    throw new Error(
      `RETURNING field "${path}" is an array of columns or expressions, which has no single SQL value to return — `
      + 'select them as an object, or build the array in SQL (sql`ARRAY[...]`)'
    );
  }

  return { kind: 'constant', value };
}

/** The `mapWith` mapper of an `sql` expression, resolved the way a SELECT resolves it. @internal */
export function fragmentReadMapper(fragment: SqlFragment): { fromDriver(value: any): any } | undefined {
  let mapper: any = fragment.getMapper();

  if (mapper && typeof mapper.getType === 'function') {
    mapper = mapper.getType();
  }

  return mapper && typeof mapper.fromDriver === 'function' ? mapper : undefined;
}

/**
 * Renders an `sql` expression of a mutation's RETURNING. The columns of the mutated row it reads
 * render as `columnSql` gives them — a column qualified by the table's alias (MERGE, bulkUpdate), a
 * column of the navigation RETURNING's CTE: their plain `"table"."col"` is not in scope there. Only
 * the expression's own refs render so (a subquery's inner columns keep their table). Its parameters
 * append to `context`. @internal
 */
export function renderReturningExpression(
  fragment: SqlFragment,
  context: SqlBuildContext,
  isOwnColumn: (ref: FieldRef) => boolean,
  columnSql: (ref: FieldRef) => string
): string {
  const ownRefs = new Set<object>(fragment.getFieldRefs().filter(isOwnColumn));
  const previous = context.substitute;
  context.substitute = (value, ctx) => (ownRefs.has(value) ? columnSql(value as FieldRef) : previous?.(value, ctx));

  try {
    return fragment.buildSql(context);
  } finally {
    context.substitute = previous;
  }
}

/**
 * What differs between the mutations in a plain (single-statement) RETURNING: how a column of the
 * mutated row renders — bare, qualified by the table, or by its alias — and reads back. @internal
 */
export interface PlainReturningHooks {
  isOwnColumn(ref: FieldRef): boolean;
  columnSql(ref: FieldRef): string;
  columnMapper(ref: FieldRef): { fromDriver(value: any): any } | undefined;
  /** The statement's parameters: an expression's append here (RETURNING ends the statement). */
  context: SqlBuildContext;
  /**
   * Bind the selection's literals as parameters instead of reading them from the plan: a compiled
   * statement (`toStatement()`) is read by SQL, which sees only what the statement returns.
   */
  constantsAsParams?: boolean;
}

/**
 * Renders a mutation's plain RETURNING list — the mutated row's own columns, `sql` expressions over
 * them, literals — and its read plan. A selection reading anything else (a navigation, a collection,
 * a nested object) takes the navigation RETURNING. @internal
 */
export function renderPlainReturning(
  selection: Record<string, unknown>,
  hooks: PlainReturningHooks
): { sql: string; columns: string[]; shape: ReturningShape } {
  const parts: string[] = [];
  const columns: string[] = [];
  const shape: ReturningShape = [];

  for (const [key, value] of Object.entries(selection)) {
    const classified = classifyReturningValue(value, key);

    switch (classified.kind) {
      case 'skip':
        break;
      case 'column':
        if (!hooks.isOwnColumn(classified.ref)) {
          throw new Error(`RETURNING field "${key}" reads a column of another table, which this RETURNING cannot join`);
        }

        parts.push(`${hooks.columnSql(classified.ref)} AS "${key}"`);
        columns.push(key);
        shape.push({ key, read: { kind: 'value', column: key, mapper: hooks.columnMapper(classified.ref) } });
        break;
      case 'expression':
        parts.push(`${renderReturningExpression(classified.fragment, hooks.context, hooks.isOwnColumn, hooks.columnSql)} AS "${key}"`);
        columns.push(key);
        shape.push({ key, read: { kind: 'value', column: key, mapper: fragmentReadMapper(classified.fragment) } });
        break;
      case 'constant':
        if (hooks.constantsAsParams) {
          parts.push(`$${hooks.context.paramCounter++} AS "${key}"`);
          hooks.context.params.push(classified.value);
          columns.push(key);
        }

        shape.push({ key, read: { kind: 'constant', value: classified.value } });
        break;
      default:
        throw new Error(`RETURNING field "${key}" reads a ${classified.kind === 'nested' ? 'nested object' : 'collection'}, which this RETURNING cannot render`);
    }
  }

  if (parts.length === 0) {
    parts.push(`NULL AS "${RETURNING_PLACEHOLDER_COLUMN}"`);
  }

  return { sql: parts.join(', '), columns, shape };
}

/**
 * A collection a mutation's RETURNING projects, read the way a SELECT reads it: an aggregate as its
 * number, a list's items (and a `firstOrDefault()`'s item) through their columns' mappers, and a
 * collection selecting ONE value as its values. `readItems`: how its items read (see
 * collectionItemsReader) — the reader of the result set the value belongs to. @internal
 */
export function readCollectionResult(
  collection: any,
  raw: any,
  registry: Map<string, TableSchema> | undefined,
  readItems: (items: any[]) => any[] = items => transformCollectionItemsOf(items, collection, registry)
): any {
  if (!(collection instanceof CollectionQueryBuilder)) {
    return raw;
  }

  if (collection.isScalarAggregation()) {
    // A min() / max() of a mapped column reads through that column's mapper (see getAggregateReadMapper)
    const aggregateMapper = raw === null || raw === undefined ? undefined : collection.getAggregateReadMapper();

    return aggregateMapper !== undefined ? aggregateMapper.fromDriver(raw) : scalarCollectionValue(collection.getAggregationType(), raw);
  }

  if (typeof (collection as any).isArrayAggregation === 'function' && (collection as any).isArrayAggregation()) {
    return raw ?? [];
  }

  const scalarAlias = collection.getScalarSelectionAlias();

  if (collection.isSingleResult()) {
    if (raw === null || raw === undefined) {
      return null;
    }

    const items = readItems([raw]);

    return (scalarAlias !== undefined ? unwrapScalarItems(items, scalarAlias) : items)[0] ?? null;
  }

  const items = readItems(raw ?? []);

  return scalarAlias !== undefined ? unwrapScalarItems(items, scalarAlias) : items;
}

/**
 * A RETURNING shape as ONE result set of `rowCount` rows reads it: a value whose mapper shares its values within
 * a result set (a type declared `immutable`) through a memo of its own (forResultSet); the shape itself when it
 * has none — a plan serves every execution of its statement.
 */
function shapeForResultSet(shape: ReturningShape, rowCount: number): ReturningShape {
  let fresh: ReturningShape | undefined;

  for (let i = 0; i < shape.length; i++) {
    const { key, read } = shape[i];
    let freshRead: ReturningRead = read;

    if (read.kind === 'value' && sharesValues(read.mapper)) {
      freshRead = { ...read, mapper: forResultSet(read.mapper, rowCount) };
    } else if (read.kind === 'nested') {
      const nested = shapeForResultSet(read.shape, rowCount);

      freshRead = nested === read.shape ? read : { kind: 'nested', shape: nested };
    }

    if (freshRead !== read) {
      fresh ??= shape.slice();
      fresh[i] = { key, read: freshRead };
    }
  }

  return fresh ?? shape;
}

/**
 * A mutation's RETURNING rows, read through the plan its rendering built (see ReturningRead) — as one result set:
 * a type declared `immutable` shares its mapped values across the rows, and each collection value of the shape
 * reads its items through one reader of its own (see collectionItemsReader) — also when a selector returns one
 * collection under two keys: each key is a column, with a memo of its own, as in a SELECT. @internal
 */
export function readReturningRows(rows: any[], plan: ReturningReadPlan, registry: Map<string, TableSchema> | undefined): any[] {
  // By the shape entry's read: one per key, whichever collection instance it reads
  const itemReads = new Map<ReturningRead, (items: any[]) => any[]>();
  const itemsReadOf = (read: Extract<ReturningRead, { kind: 'collection' }>): ((items: any[]) => any[]) => {
    let readItems = itemReads.get(read);

    if (readItems === undefined) {
      let reader: ((items: any[]) => any[]) | undefined;

      readItems = items => (reader ??= collectionItemsReader(read.collection, registry, true, () => valuesAt(rows, [read.column])))(items);
      itemReads.set(read, readItems);
    }

    return readItems;
  };

  const readShape = (row: any, shape: ReturningShape): any => {
    const out: any = {};

    for (const { key, read } of shape) {
      switch (read.kind) {
        case 'value': {
          const raw = row[read.column];
          out[key] = read.mapper ? read.mapper.fromDriver(raw) : raw;
          break;
        }
        case 'constant':
          out[key] = read.value;
          break;
        case 'collection':
          out[key] = readCollectionResult(read.collection, row[read.column], registry, itemsReadOf(read));
          break;
        case 'nested':
          out[key] = readShape(row, read.shape);
          break;
      }
    }

    return out;
  };

  const shape = shapeForResultSet(plan.shape, rows.length);

  return rows.map(row => {
    const out = readShape(row, shape);

    return plan.scalar ? out[SCALAR_SELECTION_ALIAS] : out;
  });
}

/**
 * Type helper to resolve collection results to arrays
 * Transforms CollectionResult<T> to T[] and resolves FieldRef to their value types
 */
export type ResolveCollectionResults<T> = {
  [K in keyof T]: T[K] extends CollectionResult<infer TItem>
  ? ResolveFieldRefs<TItem>[]
  : ResolveFieldRefs<T[K]>;
};

/**
 * Reference query builder for single navigation (many-to-one, one-to-one)
 */
export class ReferenceQueryBuilder<TItem = any> {
  private relationName: string;
  private targetTable: string;
  private targetTableSchema?: TableSchema;
  private foreignKeys: string[];  // Column(s) in source table
  private matches: string[];      // Column(s) in target table
  private isMandatory: boolean;
  private schemaRegistry?: Map<string, TableSchema>;
  // Navigation path leading to this reference (for nested collections)
  private navigationPath: NavigationJoin[];
  // Source alias for this reference (the table containing the FK)
  private sourceAlias: string;
  // Set for a navigation reached from a MANUALLY joined table (and for every hop below it): the
  // alias this hop renders under. The relation name cannot be the alias there — it is resolved by
  // name against the root's relations and would bind to the root's navigation of the same name.
  private explicitAlias?: string;

  constructor(
    relationName: string,
    targetTable: string,
    foreignKeys: string[],
    matches: string[],
    isMandatory: boolean,
    targetTableSchema?: TableSchema,
    schemaRegistry?: Map<string, TableSchema>,
    navigationPath?: NavigationJoin[],
    sourceAlias?: string,
    explicitAlias?: string
  ) {
    this.relationName = relationName;
    this.targetTable = targetTable;
    this.foreignKeys = foreignKeys;
    this.matches = matches;
    this.isMandatory = isMandatory;
    this.schemaRegistry = schemaRegistry;
    this.navigationPath = navigationPath || [];
    this.sourceAlias = sourceAlias || '';
    this.explicitAlias = explicitAlias;

    // Prefer registry lookup (has full relations) over passed schema
    if (this.schemaRegistry) {
      this.targetTableSchema = this.schemaRegistry.get(targetTable);
    }
    // Fallback to passed schema if registry lookup failed
    if (!this.targetTableSchema) {
      this.targetTableSchema = targetTableSchema;
    }
  }

  /**
   * Get the alias to use for this reference in the query
   */
  getAlias(): string {
    return this.explicitAlias ?? this.relationName;
  }

  /**
   * Get target table name
   */
  getTargetTable(): string {
    return this.targetTable;
  }

  /**
   * Get foreign keys
   */
  getForeignKeys(): string[] {
    return this.foreignKeys;
  }

  /**
   * Get matches
   */
  getMatches(): string[] {
    return this.matches;
  }

  /**
   * Is this a mandatory relation (INNER JOIN vs LEFT JOIN)
   */
  getIsMandatory(): boolean {
    return this.isMandatory;
  }

  /**
   * Get target table schema
   */
  getTargetTableSchema(): TableSchema | undefined {
    return this.targetTableSchema;
  }

  /**
   * Create a mock object that exposes the target table's columns
   * This allows accessing related fields like: p.user.username
   */
  createMockTargetRow(holder?: MockPrototypeHolder, chainId?: string | number): any {
    if (this.targetTableSchema) {
      // Prototype-level cache — see MockRowCache's doc. Everything the getters close over
      // is fully determined by (target schema object identity, relationName, sourceAlias,
      // navigation-path content, and this navigation's OWN join: foreign keys, principal keys,
      // INNER / LEFT), so rows with the same signature can share one prebuilt
      // PROTOTYPE carrying every column/relation getter; a new row is then `Object.create`
      // plus its two own state slots — O(1) instead of one property definition per column.
      // The own join is in the key because the getters carry it — it is the last hop of the
      // path every collection and deeper navigation of the row records — and the source alias
      // does not always name the source table: a table-level RETURNING anchors EVERY table's
      // first hop on "__mutation__", where `a.user` and `b.user` (different keys) used to share
      // one prototype, and with it the key of whichever table minted it first.
      // The cross-row cache is OPT-IN via the static switch (MockRowCache.setEnabled — the
      // host app flips it from its own config): with it off, each row gets a FRESH
      // prototype (the pre-0.4.66 memory profile — nothing retained beyond the row's
      // lifetime), while the per-row FieldRef and navigation slots stay row-scoped either
      // way (the shared getters read them through `this`).
      //
      // Consumers must not probe these rows with OWN-property APIs (`Object.keys`,
      // `getOwnPropertyNames`, `getOwnPropertyDescriptor` on the row itself) — the getters
      // are inherited. Use `isReferenceMockRow` / `findFirstGetterKey` instead.
      //
      // The getter that minted this builder may hand in its MockPrototypeHolder: a filled holder
      // short-circuits the key build and the lookup, and a miss fills it (switch on only).
      const enabled = MockRowCache.isEnabled();
      let prototype = enabled ? holder?.prototype : undefined;

      if (prototype === undefined) {
        prototype = MockRowCache.getOrBuild(
          enabled
            ? `${MockRowCache.modelKey(this.schemaRegistry)}|${this.targetTable}|${this.relationName}|${this.sourceAlias ?? ''}|${navigationPathSignature(this.navigationPath)}`
              + `|${navigationJoinSignature(this.foreignKeys, this.matches, this.isMandatory)}`
              + (this.explicitAlias !== undefined ? `|@${this.explicitAlias}` : '')
            : '',
          () => Object.defineProperties({}, this.buildMockRowDescriptors()),
        );

        if (enabled && holder !== undefined) {
          holder.prototype = prototype;
        }
      }

      return mintMockRow(prototype, chainId);
    } else {
      // Fallback: use the shared nested proxy that supports deep property access
      return createNestedFieldRefProxy(this.getAlias());
    }
  }

  /**
   * Builds the shared property-descriptor map for {@link createMockTargetRow}'s cached path.
   * The getters read per-row state through `this`-bound symbol slots, so one descriptor
   * map serves every row of the same signature.
   */
  private buildMockRowDescriptors(): PropertyDescriptorMap {
    // Add columns - use pre-computed column name map if available
    const columnNameMap = getColumnNameMapForSchema(this.targetTableSchema!);
    const tableAlias = this.getAlias();

    // Build a mapper lookup for columns (only when needed)
    const columnMappers: Record<string, any> = {};
    const columnSqlTypes: Record<string, string> = {};
    for (const [colName, meta] of getSchemaColumnMeta(this.targetTableSchema!)) {
      if (meta.mapper) {
        columnMappers[colName] = meta.mapper;
      }
      if (meta.type) {
        columnSqlTypes[colName] = meta.type;
      }
      }

    const sourceTable = this.targetTable;  // Actual table name for schema lookup
    // Collect all navigation aliases from the path leading to this reference
    // This is needed for WHERE conditions that use multi-level navigation (e.g., task.level.name)
    const navigationAliases = this.navigationPath.map(nav => nav.alias);

    // Build extended navigation path for nested collections
    // Only build navigation path if we have a sourceAlias (meaning we're inside a collection's selector)
    // If sourceAlias is empty, we're in the main query and references are joined in the FROM clause
    let extendedNavPath: NavigationJoin[] = [];
    if (this.sourceAlias) {
      // Build the current navigation step to include in path for nested collections
      // This represents the join from sourceAlias to this.relationName (this.targetTable)
      const currentNavStep: NavigationJoin = {
        alias: tableAlias,
        targetTable: this.targetTable,
        foreignKeys: this.foreignKeys,
        matches: this.matches.length > 0 ? this.matches : ['id'],  // Default to 'id' if not specified
        // Below a manually joined table every hop is a LEFT JOIN: the join may be a LEFT one
        // whose row is missing, and a required hop's INNER JOIN would then drop the row it kept.
        // From a present parent a required hop always matches, so LEFT loses nothing there.
        isMandatory: this.explicitAlias !== undefined ? false : this.isMandatory,
        sourceAlias: this.sourceAlias,
      };
      if (this.targetTableSchema?.schema) {
        currentNavStep.targetSchema = this.targetTableSchema.schema;
      }
      extendedNavPath = [...this.navigationPath, currentNavStep];
    }

    // A hop below a manually joined table cannot be found by its name (see explicitAlias), so its
    // columns carry the whole path from the join; the query emits exactly those joins.
    const joinPath = this.explicitAlias !== undefined ? extendedNavPath : undefined;

    const descriptors: PropertyDescriptorMap = {};

    for (const [colName, dbColumnName] of columnNameMap) {
      const mapper = columnMappers[colName];
      const sqlType = columnSqlTypes[colName];
      const column = sharedColumn({
        __fieldName: colName,
        __dbColumnName: dbColumnName,
        __tableAlias: tableAlias,
        __sourceTable: sourceTable,
        __mapper: mapper,
        __sqlType: sqlType,
        __navigationAliases: navigationAliases,
        __joinPath: joinPath,
      });
      descriptors[colName] = {
        get(this: any) {
          const { refs, chainId } = slotsOf(this);
          let cached = refs[colName];
          if (!cached) {
            cached = refs[colName] = {
              __fieldName: colName,
              __dbColumnName: dbColumnName,
              __tableAlias: tableAlias,  // Alias for SQL generation
              // Identity of the query this navigation hangs off — see mintMockRow.
              __chainId: chainId,
              __sourceTable: sourceTable,  // Actual table name for mapper lookup
              __mapper: mapper,  // Include mapper for toDriver transformation in conditions
              __sqlType: sqlType,  // Column SQL type — lets flag* emit width-exact mask casts
              __navigationAliases: navigationAliases,  // All intermediate navigation aliases for JOIN resolution
              __column: column,
            };
            if (joinPath !== undefined) {
              cached.__joinPath = joinPath;
            }
          }
          return cached;
        },
        enumerable: true,
        configurable: true,
      };
    }

    // Values captured at descriptor-build time — identical for every row of this
    // signature (the registry is the process-wide schema registry; `sourceAlias`
    // determines whether nested references track their join path).
    const schemaRegistry = this.schemaRegistry;
    const parentSourceAlias = this.sourceAlias;
    const explicitParent = this.explicitAlias !== undefined;

    // Add navigation properties (both collections and references)
    if (this.targetTableSchema!.relations) {
      for (const [relName, relConfig] of Object.entries(this.targetTableSchema!.relations)) {
        // Try to get target schema from registry (preferred, has full relations) or targetTableBuilder
        let nestedTargetSchema: TableSchema | undefined;
        if (this.schemaRegistry) {
          nestedTargetSchema = this.schemaRegistry.get(relConfig.targetTable);
        }
        if (!nestedTargetSchema && relConfig.targetTableBuilder) {
          nestedTargetSchema = relConfig.targetTableBuilder.build();
        }

        if (relConfig.type === 'many') {
          // Collection navigation
          // Non-enumerable to prevent Object.entries triggering getters (avoids stack overflow)
          descriptors[relName] = {
            get(this: any) {
              const slots = slotsOf(this);
              const navCache = slots.navigations ??= {};
              // Memoize per row: selectors revisit the same navigation repeatedly
              // (aggregates, predicates), and each fresh visit used to rebuild the
              // whole sub-graph. BUT never hand a builder out again once an in-place
              // op (`.where()` / `.orderBy()` / `.limit()` / `.offset()`) has written
              // to it: that instance is a query root some already-captured condition
              // owns, and sharing it fuses independent predicates — the two-leg gate
              // `or(notExists(row.nav), exists(row.nav.where(P)))` used to compile
              // both legs from ONE object and emit `NOT EXISTS(P) OR EXISTS(P)`
              // ≡ TRUE (valid SQL, silently wrong rows). Re-minting restores the
              // invariant the root mock's relation getters keep by never memoizing
              // at all (see _createMockRow: "memoizing would fuse repeated .where()
              // chains"); repeated PURE reads still share one builder.
              let cached = navCache[relName];
              if (cached === undefined || cached.hasInPlaceWrites()) {
                const fk = relConfig.foreignKey || relConfig.foreignKeys?.[0] || '';
                cached = navCache[relName] = new CollectionQueryBuilder(
                  relName,
                  relConfig.targetTable,
                  fk,
                  tableAlias,  // Use alias (relationName) for correlation in lateral joins
                  nestedTargetSchema,  // Pass the target schema directly
                  schemaRegistry,  // Pass schema registry for nested resolution
                  extendedNavPath,  // Pass navigation path for intermediate joins (empty if main query)
                  relConfig.foreignKeys,  // Propagate composite FK / literal predicates
                  relConfig.matches
                );
                // The row that minted it (see CollectionQueryBuilder.mintedBy)
                cached.mintedBy = this;
              }
              return cached;
            },
            enumerable: false,
            configurable: true,
          };
        } else {
          // Reference navigation
          // Non-enumerable to prevent Object.entries triggering getters (avoids stack overflow
          // with circular relations like User->Posts->User)
          const holder: MockPrototypeHolder = {};
          descriptors[relName] = {
            get(this: any) {
              const slots = slotsOf(this);
              const navCache = slots.navigations ??= {};
              let cached = navCache[relName];
              if (cached === undefined) {
                if (holder.prototype !== undefined && MockRowCache.isEnabled()) {
                  cached = navCache[relName] = mintMockRow(holder.prototype, slots.chainId);
                } else {
                  const refBuilder = new ReferenceQueryBuilder(
                    relName,
                    relConfig.targetTable,
                    relConfig.foreignKeys || [relConfig.foreignKey || ''],
                    relConfig.matches || [],
                    relConfig.isMandatory ?? false,
                    nestedTargetSchema,  // Pass the target schema directly
                    schemaRegistry,  // Pass schema registry for nested resolution
                    extendedNavPath,  // Pass navigation path for nested collections
                    parentSourceAlias ? tableAlias : '',  // Only set source if tracking path
                    explicitParent ? explicitNavigationAlias(tableAlias, relName) : undefined
                  );
                  cached = navCache[relName] = refBuilder.createMockTargetRow(holder, slots.chainId);
                }
              }
              return cached;
            },
            enumerable: false,
            configurable: true,
          };
        }
      }
    }

    return descriptors;
  }
}

/** An ORDER BY key of a collection, as `orderBy()` records it (see CollectionQueryBuilder.orderByFields). */
type CollectionOrderKey = { field: string; direction: OrderDirection; table?: string; ref?: FieldRef; fragment?: Condition };

/**
 * A `limit()` / `offset()` on one LEVEL of a flattened collection — a hop, or the flattened items. The
 * level's rows are ranked within each row of the level `partition` (`-1`: the collection's parent), in
 * `orderBy` order (ties: the level's primary key), and the ones ranked in (offset, offset + limit] are
 * kept. A limit written before `selectMany()` ranks within the parent; one written on the collection
 * a selector returns ranks within the row it was returned for (see CollectionQueryBuilder.selectMany).
 */
interface LevelRank {
  readonly partition: number;
  readonly orderBy: readonly CollectionOrderKey[];
  readonly limit?: number;
  readonly offset?: number;
  /** The collection the limit was written on, for messages. */
  readonly relationName: string;
}

/** One constraint of a level of a flattened collection — a filter, or a limit — in the order they apply. */
type LevelConstraint = { readonly where: Condition; readonly rank?: undefined } | { readonly rank: LevelRank; readonly where?: undefined };

/**
 * One collection a `selectMany()` flattened through — a HOP between the flattened collection's parent
 * and its items. `l.shelves.where(s => …).selectMany(s => s.books)` has one hop, the shelves; every
 * further `selectMany()` adds the collection it flattens as the next hop (and a selector returning a
 * flattened collection brings that collection's hops along). The hop keeps what was written on its
 * items — filters and limits, in the order they apply — and the mock item its refs were minted from:
 * a build renders those refs under the hop's alias (see CollectionQueryBuilder.renderHops).
 */
interface SelectManyHop {
  /** The hop's table. */
  readonly table: string;
  /** Its schema, when it lives outside the default one. */
  readonly schema?: string;
  /** Its table schema: where the navigations of the hop's items are looked up. */
  readonly tableSchema?: TableSchema;
  /** The relation the hop's items were reached through; it names the hop's alias. */
  readonly relationName: string;
  /**
   * The keys the next level in — the next hop, or the flattened items — joins on: foreign-key columns
   * of that level's table, principal-key columns of the last step of `path` (or of the hop itself).
   */
  readonly foreignKeys: string[];
  readonly matches: string[];
  /**
   * The reference navigations from the hop's item to the row the next level's relation hangs off
   * (`s => s.curator.shelves`: the curator); empty when it hangs off the hop's item itself.
   */
  readonly path: readonly NavigationJoin[];
  /** What was written on the hop's items: filters and limits, in the order they apply. */
  readonly constraints: readonly LevelConstraint[];
  /** The mock item the hop's refs were minted from. */
  readonly item?: object;
}

/** The hops of a flattened collection as ONE build renders them (see CollectionQueryBuilder.renderHops). */
interface HopRendering {
  /** Each hop's alias, parent side first. */
  readonly aliases: readonly string[];
  /** Per hop: the joins from the next level in to the hop (through its path), in FROM order. */
  readonly joinsByHop: readonly (readonly NavigationJoin[])[];
  /** Per hop: the aliases of the steps of its navigation path, from the hop on (none without a path). */
  readonly pathAliases: readonly (readonly string[])[];
  /** The navigations of the hops' items, joined after every other join: `hop` is the hop they start at. */
  readonly navigationJoins: ReadonlyArray<{ readonly hop: number; readonly join: NavigationJoin }>;
}

/** How one build renders the constraints of a flattened collection's levels (see CollectionQueryBuilder.levelPredicates). */
interface LevelScope {
  /** The alias the flattened items render under in this build. */
  readonly itemAlias: string;
  /** The joins of the navigations of the items (a filter or an order key of theirs may read through them). */
  readonly itemNavigationJoins: readonly NavigationJoin[];
  /**
   * The row the collection correlates to, as this build renders it — set where the build IS correlated
   * to it (a correlated subquery, a LATERAL). A ranking is then tied to the row it ranks within and
   * reads that row's rows alone, through its foreign key; without it (the set-based CTE / temp-table
   * aggregations) the ranking ranks every parent's rows at once (see CollectionQueryBuilder.rankPredicate).
   */
  readonly parentAlias?: string;
  /** A filter of a level (a hop index, or the hop count for the items) in the build's parameter sequence. */
  condition(condition: Condition, level: number): string;
  /** An ORDER BY key in the build's parameter sequence, the items' columns under `itemAlias`. */
  orderKey(key: CollectionOrderKey): string;
  /** The joins of the items' navigations that ORDER BY keys read through. */
  orderKeyNavigationJoins(keys: readonly CollectionOrderKey[]): NavigationJoin[];
}

/**
 * What a relation of `lateralJoin()`'s row reads as (see lateralNavigationPath): its relation path from
 * that row, dot-joined (`author`, `author.region`) — the key a NavigationPathNode carries.
 */
const LATERAL_NAVIGATION = Symbol('linkgressLateralNavigation');

/** The schema of a relation's target table: from the registry, else from the relation's own builder. */
const lateralNavigationTarget = (relation: any, registry: Map<string, TableSchema> | undefined): TableSchema | undefined =>
  registry?.get(relation.targetTable) ?? relation.targetTableBuilder?.build();

/** What the rows of one table have in common (see lateralNavigationRow), with the registry its relations are looked up in. */
const lateralNavigationPrototypes = new WeakMap<TableSchema, { registry: Map<string, TableSchema> | undefined; prototype: object }>();

/** One getter per relation of `schema`. */
const lateralNavigationPrototype = (schema: TableSchema, registry: Map<string, TableSchema> | undefined): object => {
  const known = lateralNavigationPrototypes.get(schema);

  if (known !== undefined && known.registry === registry) {
    return known.prototype;
  }

  const prototype = {};

  for (const name of Object.keys(schema.relations ?? {})) {
    Object.defineProperty(prototype, name, {
      enumerable: true,
      get(this: Record<symbol, unknown>) {
        const path = this[LATERAL_NAVIGATION];

        return lateralNavigationRow(lateralNavigationTarget(schema.relations[name], registry), path === undefined ? name : `${path}.${name}`, registry);
      },
    });
  }

  lateralNavigationPrototypes.set(schema, { registry, prototype });

  return prototype;
};

/**
 * The row `lateralJoin()`'s selector runs on: one property per relation of `schema` (nothing else), each
 * reading as that relation's path (`[LATERAL_NAVIGATION]`) and as a row of the same kind for the relation's
 * target — built when the selector reads it, so a table that reaches itself is walked no further than the
 * selector goes.
 */
const lateralNavigationRow = (
  schema: TableSchema | undefined,
  path: string | undefined,
  registry: Map<string, TableSchema> | undefined,
): Record<string | symbol, unknown> => {
  const row = schema === undefined ? {} : Object.create(lateralNavigationPrototype(schema, registry));
  row[LATERAL_NAVIGATION] = path;

  return row;
};

/**
 * The navigation `lateralJoin(navigation)` names, as its relation path from the row (`author`,
 * `author.region`). The selector runs on a row whose properties are the relations of `schema` (nothing
 * else), and must return one of them as it is — a reference (many-to-one / one-to-one) navigation of the
 * row itself — or a reference reached through references only (`row => row.author.region`): the probe
 * replaces the join of the path's LAST hop, off the join of the hop before it. A column, a collection, or a
 * path through a collection has no reference join to probe — refused, never ignored.
 */
const lateralNavigationPath = (
  schema: TableSchema,
  navigation: (row: any) => unknown,
  registry: Map<string, TableSchema> | undefined,
): string => {
  const picked = navigation(lateralNavigationRow(schema, undefined, registry));
  const path = picked != null && typeof picked === 'object' ? (picked as Record<symbol, unknown>)[LATERAL_NAVIGATION] : undefined;

  if (typeof path !== 'string') {
    throw new Error(
      `lateralJoin() takes a reference navigation of the "${schema.name}" row (row => row.<relation>, a many-to-one or `
      + 'one-to-one relation of that table), or one reached through such navigations (row => row.<relation>.<relation>) — not a column'
    );
  }

  const names = path.split('.');
  let owner: TableSchema | undefined = schema;

  for (let i = 0; i < names.length; i++) {
    // Defined: the selector's rows have no other properties than the relations of their table
    const relation = owner!.relations[names[i]];

    if (relation.type !== 'one') {
      throw new Error(
        `lateralJoin(): "${names.slice(0, i + 1).join('.')}" is a collection of "${owner!.name}" — a LATERAL probe joins a reference `
        + '(many-to-one / one-to-one) navigation' + (i < names.length - 1 ? ', reached through reference navigations only' : '')
      );
    }

    owner = lateralNavigationTarget(relation, registry);
  }

  return path;
};

/**
 * The join the path `lateralJoin()` opted in renders as, in a build whose anchor table renders under `anchor`
 * and whose navigation plan is `plan`: the alias of the path's last hop (the plan's, which renames a hop
 * another path owns the name of), and the alias it joins from — the anchor for a reference of the row itself,
 * the hop before it for a deeper one. `undefined` when the build's plan does not join the path at all.
 */
const lateralNavigationJoinOf = (
  path: string,
  plan: NavigationAliasPlan | undefined,
  anchor: string,
): { alias: string; sourceAlias: string } | undefined => {
  const names = path.split('.');

  if (names.length === 1) {
    return { alias: plan?.nodeForPath(names)?.alias ?? path, sourceAlias: anchor };
  }

  // A path two hops deep or more is always planned (see NavigationAliasPlan.seal); without a plan its joins
  // carry their relation names
  if (plan === undefined) {
    return { alias: names[names.length - 1], sourceAlias: names[names.length - 2] };
  }

  const node = plan.nodeForPath(names);

  return node === undefined ? undefined : { alias: node.alias, sourceAlias: plan.parentAliasOf(node) };
};

/**
 * The paths `lateralJoin()` opted in, of each query whose statement is being built, by the chain of its row
 * (the chain in its slots — a root query's, or a collection's for its items), with the name that row's navigations
 * join from (`anchor`: the root's table, the collection's item table). A collection reached through such a
 * path joins it anew in its own subquery, and probes there the hops the query probes (see
 * CollectionQueryBuilder.probedNavigationPath). An entry lives while its query is built (see withProbedPaths):
 * a build is synchronous, and a nested collection is built inside the build of the query whose row it hangs off.
 */
const probedPathsInBuild = new Map<number | string, { readonly anchor: string; readonly paths: readonly string[] }>();

/** Runs `build` with `paths` registered as the probes of the query of chain `chain` (see probedPathsInBuild). */
const withProbedPaths = <T>(chain: number, anchor: string, paths: readonly string[], build: () => T): T => {
  if (paths.length === 0) {
    return build();
  }

  const previous = probedPathsInBuild.get(chain);
  probedPathsInBuild.set(chain, { anchor, paths });

  try {
    return build();
  } finally {
    if (previous === undefined) {
      probedPathsInBuild.delete(chain);
    } else {
      probedPathsInBuild.set(chain, previous);
    }
  }
};

/** `names` with `name` added (once): a new array — the lists are shared by derived builders. */
const withLateralNavigation = (names: readonly string[], name: string): readonly string[] =>
  (names.includes(name) ? names : [...names, name]);

/** A join on every key pair of its relation (a constant key part included), its source mapped by `source`. */
const renderNavigationJoin = (join: NavigationJoin, source: (alias: string) => string): string =>
  `${join.isMandatory ? 'INNER JOIN' : 'LEFT JOIN'} ${quoteTableReference(join.targetTable, join.targetSchema)} "${join.alias}" ON ${join.foreignKeys
    .map((fk, index) => `${formatJoinValue(source(join.sourceAlias), fk)} = ${formatJoinValue(join.alias, join.matches[index] || 'id')}`)
    .join(' AND ')}`;

/**
 * The plain join of a navigation in an inline `count()` / `exists()` subquery (see CollectionQueryBuilder.buildSqlBody) —
 * a hop of the path the collection hangs off, or a navigation its WHERE reads — under `alias`, its foreign key read off
 * `source`: on EVERY key pair of its relation, the second column of a composite key and a constant key part included.
 * It joined on the first pair only, and the subquery read rows the query's own join of the navigation does not:
 * `withForeignKey(b => [b.authorId, true])` / `withPrincipalKey(a => [a.id, a.active])` counted an inactive author's
 * books for a book whose active author is missing, a composite key matched every row sharing its first column. A key
 * of one column renders the text it always rendered.
 */
const renderInlineNavigationJoin = (join: NavigationJoin, source: string, alias: string): string =>
  `${join.isMandatory ? 'JOIN' : 'LEFT JOIN'} ${quoteTableReference(join.targetTable, join.targetSchema)} "${alias}" ON ${join.foreignKeys
    .map((fk, index) => `${formatJoinValue(source, fk)} = ${formatJoinValue(alias, join.matches?.[index] || 'id')}`)
    .join(' AND ')}`;

/**
 * Stamps a mock row a flattened collection adopts (see CollectionQueryBuilder.selectMany) — and every ref
 * and reference row minted from it — with `chainId`: the collection a selector returns was built on rows
 * of a chain of its own, and the flattened collection owns them now.
 */
const adoptMockRow = (row: unknown, chainId: number, seen: Set<object> = new Set()): void => {
  if (row === null || typeof row !== 'object' || seen.has(row)) {
    return;
  }

  seen.add(row);
  const slots: MockRowSlots | undefined = (row as any)[MOCK_ROW_SLOTS];

  if (slots === undefined) {
    return;
  }

  slots.chainId = chainId;

  for (const key in slots.refs) {
    slots.refs[key].__chainId = chainId;
  }

  for (const key in slots.navigations) {
    // A collection of a reference row keeps the chain it was built with
    if (!(slots.navigations[key] instanceof CollectionQueryBuilder)) {
      adoptMockRow(slots.navigations[key], chainId, seen);
    }
  }
};

/**
 * Maps `row` and every reference row reached from it (never a collection) to `alias`: the rows of a
 * selectMany() hop, for the collections they mint (see EnclosingCollectionScope.hopRows).
 */
const mapRowTree = (row: unknown, alias: string, into: Map<object, string>): void => {
  if (row === null || typeof row !== 'object' || into.has(row)) {
    return;
  }

  into.set(row, alias);
  const navigations = ((row as any)[MOCK_ROW_SLOTS] as MockRowSlots | undefined)?.navigations;

  for (const key in navigations) {
    if (!(navigations[key] instanceof CollectionQueryBuilder)) {
      mapRowTree(navigations[key], alias, into);
    }
  }
};

/** A table's primary-key columns, as their database names; empty when it has none (or no schema is known). */
const primaryKeyColumns = (schema: TableSchema | undefined): string[] => {
  if (schema === undefined) {
    return [];
  }

  const columns: string[] = [];

  for (const [propName, meta] of getSchemaColumnMeta(schema)) {
    if (meta.primaryKey) {
      columns.push(meta.name ?? propName);
    }
  }

  return columns;
};

/** An alias's length as PostgreSQL counts it: UTF-8 bytes (it truncates identifiers past 63). @internal */
export const utf8ByteLength = (identifier: string): number => {
  let bytes = 0;

  // By UTF-16 code unit (a string iterator made a string of every character): a surrogate pair is one code
  // point of 4 bytes, a lone surrogate 3 bytes — as iterating the code points counted them
  for (let i = 0; i < identifier.length; i++) {
    const code = identifier.charCodeAt(i);

    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < identifier.length
      && identifier.charCodeAt(i + 1) >= 0xdc00 && identifier.charCodeAt(i + 1) <= 0xdfff) {
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }

  return bytes;
};

/**
 * Whether a projected value is an object of fields — a projection, or a nested object in one — rather than
 * a column, an expression, a builder, a navigation row or a list.
 */
const isFieldsObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || hasFieldName(value) || isReferenceMockRow(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
};

/**
 * The row a collection's `orderBy()` reads after a projection (see CollectionQueryBuilder.orderByRow): a field
 * of `projection` reads as the value it projects — a nested object of fields as a row of its own — and every
 * other name reads `item`, the collection's item (its columns and navigations). The item's getters run on the
 * item itself: they read its state slots through `this`, and a collection they mint records the row that
 * minted it (see CollectionQueryBuilder.mintedBy).
 */
const projectionOrderRow = (projection: Record<string, unknown>, item?: object): any =>
  new Proxy(item ?? projection, {
    get: (_target, prop) => {
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(projection, prop)) {
        const value = projection[prop];

        return isFieldsObject(value) ? projectionOrderRow(value) : value;
      }

      return item === undefined ? undefined : Reflect.get(item, prop, item);
    },
  });

/**
 * Collection query builder for nested queries
 */
export class CollectionQueryBuilder<TItem = any> {
  private relationName: string;
  private targetTable: string;
  private targetTableSchema?: TableSchema;  // Optional schema for type-safe operations
  private foreignKey: string;
  // Full composite FK column list on the target (child) side. May contain
  // `__LIT:<value>` markers for constant FK predicates (e.g. SCD2 `is_current = TRUE`).
  // When present (length > 0), all strategies must build the parent-correlation
  // WHERE by iterating this in lock-step with `matches`, not via the legacy
  // single-column `foreignKey = sourceTable.id` form. The latter silently drops
  // every literal predicate past index 0.
  private foreignKeys: string[];
  // Match-key columns on the source (parent) side. Paired index-for-index with
  // `foreignKeys`. May also contain `__LIT:<value>` markers. Defaults to `['id']`.
  private matches: string[];
  private sourceTable: string;
  private selector?: (item: any) => any;
  // The selector is the projection of the collection a selectMany() selector returned (see selectMany):
  // a count() / exists() of the flattened items drops it — it cannot change either
  private innerProjection: boolean = false;
  private whereCond?: Condition;
  private limitValue?: number;
  private offsetValue?: number;
  // `table` is the alias the ordered column rendered under: the collection marker for an own
  // column, a relation name for a navigation column; `ref` is the column's own ref, which the
  // build renders qualified (under its planned alias) and joins like a projected navigation.
  // `fragment` is a key that is an SQL expression (a `sql` fragment, a condition, a nested
  // collection's count / exists), rendered in the collection's parameter sequence; `field` is empty.
  private orderByFields: CollectionOrderKey[] = [];
  private asName?: string;
  private isMarkedAsList: boolean = false;
  private isDistinct: boolean = false;
  private aggregationType?: 'MIN' | 'MAX' | 'SUM' | 'COUNT' | 'EXISTS';
  private flattenResultType?: 'number' | 'string';
  /** Set by a build whose selector returned ONE value (see isScalarSelection): the field its items are unwrapped from. */
  private scalarSelectionAlias?: string;
  private schemaRegistry?: Map<string, TableSchema>;
  // Navigation path leading to this collection (for intermediate joins in lateral subqueries)
  private navigationPath: NavigationJoin[];
  // The collections selectMany() flattened this one through, parent side first (see SelectManyHop).
  // Never mutated in place: selectMany() builds new arrays, so derived builders share them safely.
  private hops: SelectManyHop[] = [];
  // The relation this collection's items were reached through: the last selectMany()'s inner
  // relation; `relationName` (kept for the aggregation's naming) when the collection is not flattened
  private itemRelationName?: string;
  // What the selectMany() that produced these items wrote on them before this builder's own where():
  // the filters and limits of the collection its selector returned (see selectMany)
  private itemConstraints: LevelConstraint[] = [];
  // The order the flattened items come in before this builder's own orderBy(): the order of the rows
  // they were flattened through, then the order of the collection the selector returned (see selectMany)
  private itemBaseOrder: CollectionOrderKey[] = [];
  // The hops as the build in progress renders them (see withRenderedHops); undefined between builds.
  // Never copied to derived builders
  private renderedHops?: HopRendering;
  // The reference navigations of our item lateralJoin() opted in, by relation path (`author`, `author.region`):
  // their joins render as LATERAL probes of the target's key (see markLateralJoins). Never mutated in place:
  // derived builders share it
  private lateralNavigations: readonly string[] = [];

  /**
   * @internal The mock row whose navigation getter minted this collection — a collection's item, or a
   * reference row reached from one — when a row did (a root query's rows do not stamp theirs). A
   * correlated subquery correlates to that row (see enclosingRow), and selectMany() accepts only
   * a collection of the item it hands its selector (see selectMany).
   */
  public mintedBy?: object;

  /**
   * @internal The chain of the row that minted this collection (see mintedBy), read from the row: a
   * flattening adopts the rows of the collection its selector returns (see adoptMockRow), and a
   * collection memoized on one of them used to keep the chain it was minted with — a valid second
   * flattening through it was refused as a collection "of another row".
   */
  get mintedChainId(): number | string | undefined {
    return ((this.mintedBy as any)?.[MOCK_ROW_SLOTS] as MockRowSlots | undefined)?.chainId;
  }

  // Performance: Cache the mock item to avoid recreating it
  private _cachedMockItem?: any;
  // The selector's result on the mock item (see evaluateSelector); never copied to derived builders
  private evaluatedSelection?: { result: any };
  // Cache selected field configs for mapper lookup during transformation
  private _selectedFieldConfigs?: SelectedField[];

  /**
   * @internal Chain identity — see chainIdSeq. Stamped on every row this collection mints (its
   * item rows and the navigation rows reached through them), so a ref can be told apart from one
   * minted by an ENCLOSING query — including an enclosing COLLECTION, whose rows used to carry no
   * identity at all and therefore looked exactly like this collection's own. Every builder derived
   * from this one (`select`, `selectMany`) keeps the id: a `where` built before the `select`
   * must stay this collection's own.
   */
  public chainId: number = ++chainIdSeq;

  /**
   * True once an in-place chainable op (`where`, `orderBy`, `limit`, `offset`) has written
   * state into this instance. Read through {@link hasInPlaceWrites} by the memoized
   * collection-navigation getter (ReferenceQueryBuilder.buildMockRowDescriptors), which
   * re-mints instead of handing a written builder out again — a written instance is a query
   * root some captured condition already owns, and sharing it would fuse independent
   * predicates. Terminal reads (`exists()`, `count()`, `min()`/`max()`/`sum()`, the
   * `toList()` family) do NOT set this: they snapshot instead of writing
   * (see {@link captureSnapshot}).
   */
  private writtenInPlace: boolean = false;

  /**
   * @internal The navigation plan of the build in progress (see {@link withNavigationPlan});
   * `undefined` between builds and for builds it cannot change. Never copied to derived builders.
   */
  private navigationPlan?: NavigationAliasPlan;

  constructor(
    relationName: string,
    targetTable: string,
    foreignKey: string,
    sourceTable: string,
    targetTableSchema?: TableSchema,
    schemaRegistry?: Map<string, TableSchema>,
    navigationPath?: NavigationJoin[],
    foreignKeys?: string[],
    matches?: string[]
  ) {
    this.relationName = relationName;
    this.targetTable = targetTable;
    this.targetTableSchema = targetTableSchema;
    this.foreignKey = foreignKey;
    // Default `foreignKeys` to the single-column form so every strategy can
    // iterate uniformly. Constant FK predicates ([col, literal] + [id, true])
    // arrive via the explicit `foreignKeys`/`matches` arrays passed from the
    // navigation metadata.
    this.foreignKeys = (foreignKeys && foreignKeys.length > 0) ? foreignKeys : (foreignKey ? [foreignKey] : []);
    this.matches = (matches && matches.length > 0) ? matches : ['id'];
    this.sourceTable = sourceTable;
    this.schemaRegistry = schemaRegistry;
    this.navigationPath = navigationPath || [];

    // Prefer registry lookup (has full relations) over passed schema
    if (this.schemaRegistry) {
      const registrySchema = this.schemaRegistry.get(targetTable);
      if (registrySchema) {
        this.targetTableSchema = registrySchema;
      }
    }
    // Fallback to passed schema if registry lookup failed
    if (!this.targetTableSchema) {
      this.targetTableSchema = targetTableSchema;
    }
  }

  /**
   * Select specific fields from collection items
   */
  select<TSelection>(selector: (item: TItem) => TSelection): CollectionQueryBuilder<TSelection> {
    const newBuilder = new CollectionQueryBuilder<TSelection>(
      this.relationName,
      this.targetTable,
      this.foreignKey,
      this.sourceTable,
      this.targetTableSchema,
      this.schemaRegistry,  // Pass schema registry for nested navigation resolution
      this.navigationPath,  // Pass navigation path for intermediate joins
      this.foreignKeys,      // Propagate composite/literal FK metadata
      this.matches
    );
    newBuilder.selector = selectorProjectingConditions(selector as any);
    newBuilder.whereCond = this.whereCond;
    newBuilder.limitValue = this.limitValue;
    newBuilder.offsetValue = this.offsetValue;
    // Copy, not alias: `orderBy()` PUSHES into this array, so sharing it would let an
    // orderBy on the derived builder write through into this one (or vice versa) — this
    // instance may be the per-row memoized navigation node other conditions still read.
    newBuilder.orderByFields = [...this.orderByFields];
    newBuilder.asName = this.asName;
    newBuilder.isDistinct = this.isDistinct;
    newBuilder.hops = this.hops;
    newBuilder.itemRelationName = this.itemRelationName;
    newBuilder.itemConstraints = this.itemConstraints;
    newBuilder.itemBaseOrder = this.itemBaseOrder;
    newBuilder.lateralNavigations = this.lateralNavigations;
    newBuilder.mintedBy = this.mintedBy;
    newBuilder.chainId = this.chainId;
    // The item the filter and the order keys were written on is the item the projection reads (as a
    // snapshot shares it, see captureSnapshot): a selectMany() flattening the projected collection
    // adopts that one row
    newBuilder._cachedMockItem = this._cachedMockItem;
    return newBuilder;
  }

  /**
   * Full-state copy of this builder onto a fresh instance (same chain identity).
   *
   * Terminal reads — `exists()`, `count()`, `min()`/`max()`/`sum()`, `toList()` and its
   * variants, `firstOrDefault()` — return this snapshot instead of writing their result
   * shape into `this`. The instance they are called on may be the per-row MEMOIZED
   * navigation node (see ReferenceQueryBuilder.buildMockRowDescriptors), which every
   * access of `row.nav` inside one lambda hands out again, or a node the caller captured
   * in a variable and reuses. A terminal that mutated `this` made the captured
   * condition share live state with every later use of the node:
   * `or(notExists(row.nav), exists(row.nav.where(P)))` compiled both legs from ONE
   * object and emitted `NOT EXISTS(P) OR EXISTS(P)` ≡ TRUE — valid SQL, silently wrong
   * rows. Snapshotting at capture time makes every captured leg independent, for the
   * re-retrieved and the variable-captured form alike, and keeps condition resolution
   * (ExistsConditionBase calling `.exists()`) a true read that persists nothing.
   *
   * `chainId` is carried over so conditions built against this builder's item rows stay
   * "own" refs of the snapshot; `_cachedMockItem` is shared deliberately — its FieldRefs
   * are stamped with that same chainId, so the snapshot answers identity questions
   * identically. `_selectedFieldConfigs` stays behind: it is resolution-phase output
   * written to the CAPTURED object after the build, not carried-forward build state.
   * `writtenInPlace` intentionally resets: the snapshot is unshared until it is written.
   */
  private captureSnapshot(): CollectionQueryBuilder<TItem> {
    // A terminal read runs once per selector/condition evaluation, so this stays lean:
    // `new` keeps the hidden class identical to every other builder (downstream reads
    // stay monomorphic), while passing `undefined` for the registry skips the
    // constructor's Map lookup — this instance already carries the resolved schema and
    // normalized foreignKeys/matches, so they copy through unchanged.
    const snapshot = new CollectionQueryBuilder<TItem>(
      this.relationName,
      this.targetTable,
      this.foreignKey,
      this.sourceTable,
      this.targetTableSchema,
      undefined,  // registry set below — skips the constructor's lookup
      this.navigationPath,
      this.foreignKeys,
      this.matches
    );
    snapshot.schemaRegistry = this.schemaRegistry;
    snapshot.selector = this.selector;
    snapshot.whereCond = this.whereCond;
    snapshot.limitValue = this.limitValue;
    snapshot.offsetValue = this.offsetValue;
    snapshot.orderByFields = this.orderByFields.length > 0 ? [...this.orderByFields] : [];
    snapshot.asName = this.asName;
    snapshot.isMarkedAsList = this.isMarkedAsList;
    snapshot.isDistinct = this.isDistinct;
    snapshot.aggregationType = this.aggregationType;
    snapshot.flattenResultType = this.flattenResultType;
    snapshot.hops = this.hops;
    snapshot.itemRelationName = this.itemRelationName;
    snapshot.itemConstraints = this.itemConstraints;
    snapshot.itemBaseOrder = this.itemBaseOrder;
    snapshot.lateralNavigations = this.lateralNavigations;
    snapshot.innerProjection = this.innerProjection;
    snapshot.mintedBy = this.mintedBy;
    snapshot.chainId = this.chainId;
    snapshot._cachedMockItem = this._cachedMockItem;

    return snapshot;
  }

  /** @internal See {@link writtenInPlace} — read by the memoized collection-navigation getter. */
  hasInPlaceWrites(): boolean {
    return this.writtenInPlace;
  }

  /**
   * Select distinct fields from collection items
   */
  selectDistinct<TSelection>(selector: (item: TItem) => TSelection): CollectionQueryBuilder<TSelection> {
    const newBuilder = this.select(selector);
    newBuilder.isDistinct = true;
    // A distinct list has no order of its own: the order a flattening's items inherit from the rows
    // they were flattened through (see itemBaseOrder) is dropped — one distinct value can come from
    // several of those rows — as LINQ providers drop an ordering under Distinct(). A limit ranked in
    // that order still picks its rows (see LevelRank)
    newBuilder.itemBaseOrder = [];
    return newBuilder;
  }

  /**
   * Filter collection items
   * Multiple where() calls are chained with AND logic
   */
  where(condition: (item: TItem) => Condition): this {
    // In place by contract (statement-style accumulation, documented AND chaining) — but
    // flagged, so the memoized navigation getter never hands this instance out again
    // (see writtenInPlace).
    this.writtenInPlace = true;
    // Create mock item with proper schema if available
    const mockItem = this.createMockItem();
    const newCondition = condition(mockItem);
    if (this.whereCond) {
      this.whereCond = andCondition(this.whereCond, newCondition);
    } else {
      this.whereCond = newCondition;
    }
    return this;
  }

  /**
   * Join the reference navigation of the collection's item that `navigation` names (`it => it.author`) as a
   * LATERAL probe of its target's key instead of a plain join — see {@link SelectQueryBuilder.lateralJoin}.
   * The collection's rows (one parent's) drive; under every strategy (lateral, cte, temptable) the probe
   * reads the foreign key of the row the strategy renders the item as. A reference reached through other
   * references (`it => it.author.region`) probes the path's last hop, off the join of the hop before it. A
   * collection of the item hanging off the probed path (`it.author.region.landmarks`) probes it too, where its
   * subquery joins the path anew from the item.
   *
   * @example
   * db.shelves.select(s => ({
   *   books: s.books.lateralJoin(b => b.author).select(b => ({ title: b.title, author: b.author.name })).toList(),
   * }))
   */
  lateralJoin(navigation: (item: TItem) => unknown): this {
    // In place, like where() — and flagged likewise (see writtenInPlace)
    this.writtenInPlace = true;

    if (this.hops.length > 0) {
      throw CollectionQueryBuilder.flattenedLateralError(this.relationName);
    }

    const schema = this.targetTableSchema ?? this.schemaRegistry?.get(this.targetTable);

    if (schema === undefined) {
      throw new Error(`lateralJoin(): the schema of "${this.targetTable}" is unknown — its relations cannot be read`);
    }

    this.lateralNavigations = withLateralNavigation(
      this.lateralNavigations,
      lateralNavigationPath(schema, navigation as (item: any) => unknown, this.schemaRegistry),
    );
    return this;
  }

  /**
   * `lateralJoin()` and `selectMany()` do not combine, in either order: the flattened items join from their
   * hops, which have no LATERAL form — the opt-in would be dropped.
   */
  private static flattenedLateralError(relation: string): Error {
    return new Error(`lateralJoin() is not supported on a collection flattened by selectMany() ("${relation}") — join the navigation plainly there`);
  }

  /**
   * Create a mock item for the target table with proper typing
   */
  private createMockItem(): any {
    // Performance: Return cached mock if available
    if (this._cachedMockItem) {
      return this._cachedMockItem;
    }

    if (this.targetTableSchema) {
      // Prototype-level cache — same pattern as the root mock and
      // ReferenceQueryBuilder.createMockTargetRow (see MockRowCache): the getters are
      // fully determined by the target schema, so every collection item mock of the same
      // table shares one prebuilt prototype and a new item is `Object.create` plus its
      // FieldRef slot — O(1) instead of one property definition per column+relation per
      // `.where()`/`.select()`/`.orderBy()` call. Opt-in via the same static switch; OFF
      // = fresh prototype per item (the pre-0.4.70 behaviour).
      const prototype = MockRowCache.getOrBuild(
        `citem|${MockRowCache.modelKey(this.schemaRegistry)}|${this.targetTable}`,
        () => Object.defineProperties({}, this.buildMockItemDescriptors()),
      );

      // Cache the mock for reuse
      return (this._cachedMockItem = mintMockRow(prototype, this.chainId));
    } else {
      // Fallback: use the shared nested proxy that supports deep property access
      return createNestedFieldRefProxy(this.targetTable);
    }
  }

  /**
   * Builds the shared property-descriptor map for {@link createMockItem}'s cached path.
   * The getters read per-row state through `this`-bound symbol slots; values captured at
   * build time are signature-constants identical for every item mock of the table.
   */
  private buildMockItemDescriptors(): PropertyDescriptorMap {
    // Performance: Use pre-computed column name map if available
    const columnNameMap = getColumnNameMapForSchema(this.targetTableSchema!);

    // Add columns - include tableAlias for unambiguous column references in WHERE clauses
    // Use a special marker alias for the collection's own table that can be rewritten later
    // This allows distinguishing between outer table references and inner collection references
    // when both target the same table (e.g., post.user.posts where both are "posts" table)
    const tableAlias = `__collection_${this.targetTable}__`;

    // A mapped column's ref carries its mapper under ITEM_COLUMN_MAPPER — NOT under `__mapper`, which the
    // root's and a reference navigation's refs carry: every expression helper inherits `__mapper` from its
    // operand (coalesce, arithmetic, GREATEST / LEAST / NULLIF, CASE, …), binding its plain operands through
    // `toDriver` and reading its result through `fromDriver`, and an expression over an item column binds
    // and reads as it always did. Only two things read the marker: a value compared DIRECTLY with the column
    // in the collection's filter is bound through `toDriver` (getComparisonMapper) — it used to be bound as
    // it was written — and a min() / max() of the bare column reads back through `fromDriver`
    // (getAggregateReadMapper). An unmapped column's ref is as it always was.
    const columnMeta = getSchemaColumnMeta(this.targetTableSchema!);

    const descriptors: PropertyDescriptorMap = {};
    for (const [colName, dbColumnName] of columnNameMap) {
      const mapper = columnMeta.get(colName)?.mapper;
      const column = sharedColumn({ __fieldName: colName, __dbColumnName: dbColumnName, __tableAlias: tableAlias, [ITEM_COLUMN_MAPPER]: mapper });
      descriptors[colName] = {
        get(this: any) {
          const { refs, chainId } = slotsOf(this);
          let cached = refs[colName];
          if (!cached) {
            cached = refs[colName] = {
              __fieldName: colName,
              __dbColumnName: dbColumnName,
              __tableAlias: tableAlias,  // Include table alias for unambiguous references
              __chainId: chainId,  // This collection's identity — see chainId
              __column: column,
            };
            if (mapper) {
              cached[ITEM_COLUMN_MAPPER] = mapper;  // read by a direct comparison and by min() / max() only
            }
          }
          return cached;
        },
        enumerable: true,
        configurable: true,
      };
    }

    // Values captured at descriptor-build time — identical for every item of this
    // signature (the registry is the process-wide schema registry).
    const targetTable = this.targetTable;
    const schemaRegistry = this.schemaRegistry;

    // Add navigation properties (both collections and references)
    if (this.targetTableSchema!.relations) {
      for (const [relName, relConfig] of Object.entries(this.targetTableSchema!.relations)) {
        if (relConfig.type === 'many') {
          // Collection navigation
          // Non-enumerable to prevent Object.entries triggering getters (avoids stack overflow)
          descriptors[relName] = {
            get(this: any) {
              // Don't call build() - it returns schema without relations
              const fk = relConfig.foreignKey || relConfig.foreignKeys?.[0] || '';
              const collection = new CollectionQueryBuilder(
                relName,
                relConfig.targetTable,
                fk,
                targetTable,
                undefined,  // Don't pass schema, force registry lookup
                schemaRegistry,  // Pass schema registry for nested resolution
                // No navigation path needed here - direct collection access from parent
                undefined,
                relConfig.foreignKeys,  // Propagate composite FK / literal predicates
                relConfig.matches
              );
              // The item that minted it (see mintedBy)
              collection.mintedBy = this;
              return collection;
            },
            enumerable: false,
            configurable: true,
          };
        } else {
          // Reference navigation
          // Non-enumerable to prevent Object.entries triggering getters (avoids stack overflow)
          const holder: MockPrototypeHolder = {};
          descriptors[relName] = {
            get(this: any) {
              // Don't call build() - it returns schema without relations
              // Instead, pass undefined and let ReferenceQueryBuilder look it up from registry
              // One mock target row per ITEM row and relation: a selector that reads
              // `it.product.*` fifteen times used to mint fifteen builders and rows.
              const slots = slotsOf(this);
              const navCache = slots.navigations ??= {};
              const cachedRow = navCache[relName];
              if (cachedRow !== undefined) {
                return cachedRow;
              }
              if (holder.prototype !== undefined && MockRowCache.isEnabled()) {
                return (navCache[relName] = mintMockRow(holder.prototype, slots.chainId));
              }
              const refBuilder = new ReferenceQueryBuilder(
                relName,
                relConfig.targetTable,
                relConfig.foreignKeys || [relConfig.foreignKey || ''],
                relConfig.matches || [],
                relConfig.isMandatory ?? false,
                undefined,  // Don't pass schema, force registry lookup
                schemaRegistry,  // Pass schema registry for nested resolution
                [],  // Empty navigation path - this is the first reference in the chain
                targetTable  // Source alias is this collection's target table
              );
              return (navCache[relName] = refBuilder.createMockTargetRow(holder, slots.chainId));
            },
            enumerable: false,
            configurable: true,
          };
        }
      }
    }

    return descriptors;
  }

  /**
   * Limit collection items
   */
  limit(count: number): this {
    this.writtenInPlace = true;
    this.limitValue = count;
    return this;
  }

  /**
   * Offset collection items
   */
  offset(count: number): this {
    this.writtenInPlace = true;
    this.offsetValue = count;
    return this;
  }

  /**
   * Order collection items. After `select()`, the selector reads the projection (see {@link orderByRow}).
   * @example
   * .orderBy(p => p.colName)
   * .orderBy(p => [p.colName, p.otherCol])
   * .orderBy(p => [[p.colName, 'ASC'], [p.otherCol, 'DESC']])
   */
  orderBy<T>(selector: (item: TItem) => T): this;
  orderBy<T>(selector: (item: TItem) => T[]): this;
  orderBy<T>(selector: (item: TItem) => Array<[T, OrderDirection]>): this;
  orderBy<T>(selector: (item: TItem) => T | T[] | Array<[T, OrderDirection]>): this {
    this.writtenInPlace = true;
    const result = selector(this.orderByRow());
    forEachOrderByKey(result, (key, direction) => {
      this.orderByFields.push({ field: key.__dbColumnName || key.__fieldName, direction, table: getTableAlias(key), ref: key });
    }, (fragment, direction) => {
      // Used to be dropped from the ORDER BY silently
      this.orderByFields.push({ field: '', direction, fragment });
    });
    return this;
  }

  /**
   * The row an `orderBy()` selector reads: the item — and after `select()` / `selectDistinct()`, or a
   * `selectMany()` whose collection projects its items, the projection over it, as the selector's type
   * says. A projected field reads as the value it projects: a column (a navigation's too) as that column,
   * an expression as that expression. It used to read the ITEM's column of that name: none for a field the
   * projection renames (the key was dropped from the ORDER BY without a word), another column for a field
   * named like one, a navigation row (refused) for a field named like a navigation. A name the projection
   * does not select still reads the item's column or navigation, as a key written before `select()` does.
   * A projection of one value (`ed => ed.label`) has no fields: the selector reads the item.
   */
  private orderByRow(): any {
    const item = this.createMockItem();
    const projection = this.evaluateSelector();

    return isFieldsObject(projection) ? projectionOrderRow(projection, item) : item;
  }

  /**
   * The refs of this collection's ORDER BY keys (the columns an expression key reads included) — its
   * own, then the ones a flattening orders its items by before them (see itemBaseOrder).
   */
  private orderByRefs(): FieldRef[] {
    return CollectionQueryBuilder.orderKeyRefs(this.itemBaseOrder.length === 0 ? this.orderByFields : [...this.orderByFields, ...this.itemBaseOrder]);
  }

  /** The refs of ORDER BY keys: a key's column, and the columns an expression key reads. */
  private static orderKeyRefs(keys: readonly CollectionOrderKey[]): FieldRef[] {
    const refs: FieldRef[] = [];

    for (const entry of keys) {
      if (entry.ref !== undefined) {
        refs.push(entry.ref);
      }

      if (entry.fragment !== undefined) {
        refs.push(...entry.fragment.getFieldRefs());
      }
    }

    return refs;
  }

  /**
   * The filter of the collection's items: what the selectMany() that produced them wrote on them (the
   * filters of the collection its selector returned), and this builder's own where().
   */
  private itemWhereCondition(): Condition | undefined {
    if (this.itemConstraints.length === 0) {
      return this.whereCond;
    }

    const conditions: Condition[] = [];

    for (const constraint of this.itemConstraints) {
      if (constraint.where !== undefined) {
        conditions.push(constraint.where);
      }
    }

    if (this.whereCond) {
      conditions.push(this.whereCond);
    }

    return conditions.length === 0 ? undefined : conditions.length === 1 ? conditions[0] : andCondition(...conditions);
  }

  /**
   * One ORDER BY key as a qualified expression over the collection's FROM: an own column under the
   * collection marker (every strategy rewrites the marker to its alias for the target table), any
   * other column under the alias its ref renders under — a navigation of ours under its planned
   * alias (joined like a projected one), an enclosing row's column under that row's alias.
   */
  private orderByKeyExpression(entry: { field: string; table?: string; ref?: FieldRef }): string {
    const alias = ((entry.ref as any)?.__tableAlias as string | undefined) ?? entry.table;
    const marker = `__collection_${this.targetTable}__`;

    if (!alias || alias === this.targetTable || alias === marker) {
      return `"${marker}"."${entry.field}"`;
    }

    return `"${alias}"."${entry.field}"`;
  }

  /**
   * Get minimum value (supports magic SQL in selector)
   * Returns SqlFragment for automatic type resolution in selectors: the value of the column or expression the
   * selector returns, as its mapper reads it (`min(p => p.publishedAt)` is the column's date or time type, a
   * text column's minimum its string) — or null for no item. It used to be typed `number | null` whatever it read.
   * A terminal READ: captures a snapshot, persists nothing on this builder
   * (see {@link captureSnapshot}).
   */
  min<TSelection = number>(selector?: (item: TItem) => TSelection): SqlFragment<ResolveFieldRefs<TSelection> | null> {
    const snapshot = this.captureSnapshot();
    snapshot.aggregateOver(selector);
    snapshot.aggregationType = 'MIN';
    return snapshot as unknown as SqlFragment<ResolveFieldRefs<TSelection> | null>;
  }

  /**
   * Get maximum value (supports magic SQL in selector)
   * Returns SqlFragment for automatic type resolution in selectors: the value of the column or expression the
   * selector returns, as its mapper reads it (see {@link min}) — or null for no item.
   * A terminal READ: captures a snapshot, persists nothing on this builder
   * (see {@link captureSnapshot}).
   */
  max<TSelection = number>(selector?: (item: TItem) => TSelection): SqlFragment<ResolveFieldRefs<TSelection> | null> {
    const snapshot = this.captureSnapshot();
    snapshot.aggregateOver(selector);
    snapshot.aggregationType = 'MAX';
    return snapshot as unknown as SqlFragment<ResolveFieldRefs<TSelection> | null>;
  }

  /**
   * Get sum value (supports magic SQL in selector)
   * Returns SqlFragment for automatic type resolution in selectors.
   * A terminal READ: captures a snapshot, persists nothing on this builder
   * (see {@link captureSnapshot}).
   */
  sum<TSelection>(selector?: (item: TItem) => TSelection): SqlFragment<number | null> {
    const snapshot = this.captureSnapshot();
    snapshot.aggregateOver(selector);
    snapshot.aggregationType = 'SUM';
    return snapshot as unknown as SqlFragment<number | null>;
  }

  /**
   * Get count of items
   * Returns SqlFragment for automatic type resolution in selectors.
   * A terminal READ: captures a snapshot, persists nothing on this builder
   * (see {@link captureSnapshot}).
   */
  count(): SqlFragment<number> {
    const snapshot = this.captureSnapshot();
    snapshot.aggregationType = 'COUNT';
    snapshot.dropInnerProjection();
    return snapshot as unknown as SqlFragment<number>;
  }

  /**
   * The value `min()` / `max()` / `sum()` aggregate: `selector`'s over the item — over the projection
   * the flattened items carry (see innerProjection) when they carry one: `selectMany(s => s.books.select(b
   * => ({ p: b.pages }))).max(x => x.p)` aggregates the pages; the selector used to be dropped, and the
   * aggregate read the whole projection (`MAX requires an aggregate field`). Without a selector the
   * aggregate reads the projection itself, as it always did.
   */
  private aggregateOver(selector: ((item: any) => any) | undefined): void {
    if (selector === undefined) {
      return;
    }

    if (this.innerProjection && this.selector !== undefined) {
      const projection = this.selector;
      this.selector = (item: any) => selector(projection(item));
      this.innerProjection = false;
      return;
    }

    if (!this.selector) {
      this.selector = selector;
    }
  }

  /** A count / an existence of flattened items does not read the projection they carry (see innerProjection). */
  private dropInnerProjection(): void {
    if (this.innerProjection) {
      this.selector = undefined;
      this.innerProjection = false;
    }
  }

  /**
   * Check if any items exist in the collection
   * Returns SqlFragment<boolean> for automatic type resolution in selectors.
   *
   * A terminal READ: captures a snapshot, persists nothing on this builder. This is what
   * `exists(...)`/`notExists(...)` resolve a collection source through
   * (ExistsConditionBase), so a condition leg owns its predicate state from the moment it
   * is written — a later `.where()` on the same navigation node can no longer rewrite an
   * already-captured leg (see {@link captureSnapshot} for the two-leg gate this fixes).
   */
  exists(): SqlFragment<boolean> {
    const snapshot = this.captureSnapshot();
    snapshot.aggregationType = 'EXISTS';
    snapshot.dropInnerProjection();
    return snapshot as unknown as SqlFragment<boolean>;
  }

  /**
   * Flatten a nested collection through this collection.
   * Similar to LINQ's SelectMany - projects each item to a collection and flattens.
   *
   * Example: library.shelves!.where(s => eq(s.archived, false)).selectMany(s => s.books!).count()
   * SQL: SELECT COUNT(*) FROM books JOIN shelves "shelves__bridge1" ON books.shelf_id = "shelves__bridge1".id
   *      WHERE "shelves__bridge1".library_id = library.id AND "shelves__bridge1".archived = false
   *
   * This collection becomes a HOP of the flattened one (see SelectManyHop), joined from the inner
   * table on the INNER relation's own keys (its foreign key(s) on the inner table, this table's
   * principal key(s)) under an alias of its own. A flattened collection flattened again keeps its hops
   * and adds this one. What was written on each side keeps its meaning (LINQ's):
   *
   * - this collection's `where()` filters the hop; its `orderBy()` orders the flattened items (the
   *   items of an earlier row come first), and its `limit()` / `offset()` keep the first rows of each
   *   parent — ranked in that order — before they are flattened;
   * - the collection the selector returns may be filtered, ordered and limited too: its `where()`
   *   filters the items (it may read the item it was returned for), its `orderBy()` orders the items
   *   of each row, and its `limit()` / `offset()` keep the first items of each row;
   * - the selector may return a flattened collection (its hops become hops here) or a collection of a
   *   navigation of its item (`s => s.curator.shelves`);
   * - the collection it returns may project its items (`s => s.books.select(b => b.title)`): the
   *   flattened items are that projection;
   * - after `select()`, the selector is handed the projection and flattens the collection it holds
   *   (`l.shelves.select(s => ({ books: s.books })).selectMany(x => x.books)`).
   *
   * A limit / offset that ranks rows before they are flattened (see LevelRank) takes a non-negative
   * integer. Refused, with an error: a `selectDistinct()` or a terminal (`count()`, `toList()`, …)
   * on either side, a selector returning anything but a collection of its item, and a limit whose
   * rows cannot be told apart (a table without a primary key, or rows reached through a navigation).
   */
  selectMany<TInner>(selector: (item: TItem) => CollectionQueryBuilder<TInner>): CollectionQueryBuilder<TInner> {
    const relation = this.itemRelationName ?? this.relationName;
    this.assertFlattenable(relation);

    if (this.lateralNavigations.length > 0) {
      throw CollectionQueryBuilder.flattenedLateralError(relation);
    }

    const item = this.createMockItem();
    // After select(), the selector is handed the projection: the collection it returns is one the
    // projection holds (base handed it the item itself — right only for a field named like the navigation)
    const projected = this.selector !== undefined;
    const inner = this.flattenedCollectionOf(selector(projected ? this.selector!(item) : item), relation, projected);

    if (inner.lateralNavigations.length > 0) {
      throw CollectionQueryBuilder.flattenedLateralError(inner.itemRelationName ?? inner.relationName);
    }

    // The inner collection's rows — and those of its own hops — were minted with a chain of their own;
    // the flattened collection owns them now (they are its items and its hops)
    adoptMockRow(inner._cachedMockItem, this.chainId);
    for (const innerHop of inner.hops) {
      adoptMockRow(innerHop.item, this.chainId);
    }

    // This collection's own constraints: what produced its items, its where(), and its limit — the
    // first rows of each parent, in the order its items come in
    const index = this.hops.length;
    const order = [...this.orderByFields, ...this.itemBaseOrder];
    const constraints: LevelConstraint[] = [...this.itemConstraints];
    if (this.whereCond) {
      constraints.push({ where: this.whereCond });
    }
    if (this.limitValue !== undefined || this.offsetValue !== undefined) {
      constraints.push({
        rank: {
          partition: -1,
          orderBy: order,
          limit: CollectionQueryBuilder.rankBound(this.limitValue, 'LIMIT', `"${relation}", before selectMany()`),
          offset: CollectionQueryBuilder.rankBound(this.offsetValue, 'OFFSET', `"${relation}", before selectMany()`),
          relationName: relation,
        },
      });
    }

    const hop: SelectManyHop = {
      table: this.targetTable,
      schema: this.targetTableSchema?.schema,
      tableSchema: this.targetTableSchema,
      relationName: relation,
      foreignKeys: inner.foreignKeys,       // FK on the inner table pointing to this one (or to the path's end)
      matches: inner.matches,               // Principal key of this table (`id` by default)
      path: inner.navigationPath,
      constraints,
      item,
    };

    // The inner collection's levels hang off this hop: a limit of its written per ITS parent ranks per
    // row of this hop, and one ranked per one of its hops ranks per that hop, now further down
    const rebase = (constraint: LevelConstraint): LevelConstraint => (constraint.rank === undefined
      ? constraint
      : { rank: { ...constraint.rank, partition: constraint.rank.partition < 0 ? index : constraint.rank.partition + index + 1 } });
    const innerRelation = inner.itemRelationName ?? inner.relationName;
    const itemConstraints: LevelConstraint[] = inner.itemConstraints.map(rebase);
    if (inner.whereCond) {
      itemConstraints.push({ where: inner.whereCond });
    }
    if (inner.limitValue !== undefined || inner.offsetValue !== undefined) {
      itemConstraints.push({
        rank: {
          partition: index,
          orderBy: [...inner.orderByFields, ...inner.itemBaseOrder],
          limit: CollectionQueryBuilder.rankBound(inner.limitValue, 'LIMIT', `"${innerRelation}", returned by the selector of selectMany()`),
          offset: CollectionQueryBuilder.rankBound(inner.offsetValue, 'OFFSET', `"${innerRelation}", returned by the selector of selectMany()`),
          relationName: innerRelation,
        },
      });
    }

    // Create new builder targeting the inner table but with outer's FK for parent correlation — and
    // the outer relation's principal key: a relation keyed on another column than `id`
    // (`withPrincipalKey(c => c.code)`) used to correlate `fk = parent.id`. The correlation reads
    // the FIRST hop, which holds that key (see renderHops)
    const newBuilder = new CollectionQueryBuilder<TInner>(
      this.relationName,            // Keep outer relation name for CTE naming
      inner.targetTable,            // Target is the inner collection's table
      this.foreignKey,              // FK is the outer collection's FK (e.g., product_id)
      this.sourceTable,             // Source is the outer collection's source (e.g., products)
      inner.targetTableSchema,
      this.schemaRegistry,
      this.navigationPath,
      this.foreignKeys,
      this.matches
    );

    newBuilder.hops = [...this.hops, hop, ...inner.hops.map(innerHop => ({ ...innerHop, constraints: innerHop.constraints.map(rebase) }))];
    newBuilder.itemRelationName = innerRelation;
    newBuilder.itemConstraints = itemConstraints;
    // Each row's items come after those of the rows before it, and in the inner collection's order
    newBuilder.itemBaseOrder = [...order, ...inner.orderByFields, ...inner.itemBaseOrder];
    // The inner collection's items are the flattened items: the refs its filter holds are theirs
    newBuilder._cachedMockItem = inner._cachedMockItem;
    // A projection of the collection the selector returned projects the flattened items (it may read
    // the row they were flattened through: its refs render under that hop, see renderHops)
    if (inner.selector !== undefined) {
      newBuilder.selector = inner.selector;
      newBuilder.innerProjection = true;
    }
    newBuilder.mintedBy = this.mintedBy;
    newBuilder.chainId = this.chainId;
    newBuilder.assertRanksIdentifiable();

    return newBuilder;
  }

  /**
   * Refuses to flatten a distinct projection or a terminal of a collection (see selectMany). A plain
   * select() is flattened through: the selector is handed the projection.
   */
  private assertFlattenable(relation: string): void {
    if (this.selector !== undefined && this.isDistinct) {
      throw new Error(
        `selectMany() on "${relation}" follows selectDistinct(): the rows a distinct projection keeps are not rows of "${relation}" to flatten. `
        + 'Call selectMany() on the collection itself, then selectDistinct() the flattened items.'
      );
    }

    const terminal = this.terminalName();

    if (terminal !== undefined) {
      throw new Error(`selectMany() on "${relation}" follows ${terminal}, which ends the collection: flatten it before ${terminal}.`);
    }
  }

  /** The terminal this builder is the result of — `count()`, `toList()`, … — if it is one. */
  private terminalName(): string | undefined {
    if (this.aggregationType !== undefined) {
      return `${this.aggregationType.toLowerCase()}()`;
    }

    if (this.flattenResultType !== undefined) {
      return this.flattenResultType === 'number' ? 'toNumberList()' : 'toStringList()';
    }

    return this.isMarkedAsList ? 'toList()' : undefined;
  }

  /**
   * The collection a selectMany() selector returned, checked: a collection of the item the selector was
   * handed (`projected`: of the item the projection it was handed was made of) — minted by that item or
   * by a reference row reached from it — without a distinct projection or a terminal. Anything else used
   * to be joined as if it were one (a collection of the OUTER row joined its foreign key to this
   * collection's key).
   */
  private flattenedCollectionOf(value: unknown, relation: string, projected: boolean): CollectionQueryBuilder<any> {
    if (!(value instanceof CollectionQueryBuilder)) {
      throw new Error(
        `The selector of selectMany() on "${relation}" must return a collection navigation of the item it is handed (\`s => s.books\`)`
        + (projected ? ' — here, of the projection select() made of the item (`x => x.books`) —' : ',')
        + ' and it returned something else: a reference navigation or a value cannot be flattened.'
      );
    }

    const terminal = value.terminalName();

    if (terminal !== undefined) {
      throw new Error(
        `The selector of selectMany() on "${relation}" returned "${value.relationName}" ending in ${terminal}: selectMany() flattens a collection. `
        + `Aggregate or list the flattened items instead.`
      );
    }

    if (value.selector !== undefined && value.isDistinct) {
      throw new Error(
        `The selector of selectMany() on "${relation}" returned "${value.relationName}" with selectDistinct(): its values are distinct per flattened row, `
        + 'which the flattened items cannot express. Flatten the collection first, then selectDistinct() the flattened items.'
      );
    }

    const ofItem = value.navigationPath.length === 0 ? value.sourceTable === this.targetTable : value.navigationPath[0].sourceAlias === this.targetTable;

    if (value.mintedChainId !== this.chainId || !ofItem) {
      throw new Error(
        `The selector of selectMany() on "${relation}" returned the collection "${value.relationName}" of another row: it must return a collection `
        + `of the item it is handed (\`s => s.books\`) or of a navigation of that item (\`s => s.curator.shelves\`). `
        + `Read "${value.relationName}" of the other row outside selectMany().`
      );
    }

    return value;
  }

  /**
   * The limit / offset of a ranking (see LevelRank), checked as PostgreSQL checks a LIMIT: a negative
   * one fails with the text the database gives a LIMIT / OFFSET, and a ranking keeps whole rows only.
   * Unchecked, a ranking kept nothing for `limit(-1)`, where every LATERAL `LIMIT -1` fails, and one
   * row for `limit(1.5)`, where `LIMIT 1.5` keeps two.
   */
  private static rankBound(value: number | undefined, keyword: 'LIMIT' | 'OFFSET', collection: string): number | undefined {
    if (value === undefined) {
      return undefined;
    }

    const call = `${keyword.toLowerCase()}(${String(value)}) on ${collection}`;

    if (typeof value === 'number' && value < 0) {
      throw new Error(`${keyword} must not be negative (${call})`);
    }

    if (!Number.isSafeInteger(value)) {
      throw new Error(`${keyword} must be an integer (${call}): expected a non-negative integer`);
    }

    return value;
  }

  /**
   * Refuses a limit on a level of this flattened collection whose rows cannot be told apart: a table
   * without a primary key (the limit keeps rows BY it), or rows reached through a navigation path of a
   * hop between the level and the rows it is ranked within — through a reference, one row can be
   * reached from several, and which ones the limit keeps has no single answer.
   */
  private assertRanksIdentifiable(): void {
    const check = (rank: LevelRank, level: number, table: string, tableSchema: TableSchema | undefined): void => {
      if (primaryKeyColumns(tableSchema).length === 0) {
        throw new Error(
          `limit() / offset() on "${rank.relationName}" keeps rows of "${table}", which has no primary key to tell them apart. `
          + 'Give the table a primary key, or limit the flattened items instead.'
        );
      }

      for (let hopIndex = rank.partition + 1; hopIndex < level; hopIndex++) {
        const path = this.hops[hopIndex].path;

        if (path.length > 0) {
          throw new Error(
            `limit() / offset() on "${rank.relationName}" ranks rows reached through the navigation "${path.map(step => step.alias).join('.')}" of `
            + `"${this.hops[hopIndex].relationName}": one of them can be reached from several rows, so which ones the limit keeps is ambiguous. `
            + 'Limit the collection the selector returns, or the flattened items, instead.'
          );
        }
      }
    };

    for (const [hopIndex, hop] of this.hops.entries()) {
      for (const constraint of hop.constraints) {
        if (constraint.rank !== undefined) {
          check(constraint.rank, hopIndex, hop.table, hop.tableSchema);
        }
      }
    }

    for (const constraint of this.itemConstraints) {
      if (constraint.rank !== undefined) {
        check(constraint.rank, this.hops.length, this.targetTable, this.targetTableSchema);
      }
    }
  }

  /**
   * Flatten result to number array (for single-column selections)
   * A terminal READ: captures a snapshot, persists nothing on this builder
   * (see {@link captureSnapshot}).
   */
  toNumberList(name?: string): CollectionResult<number> {
    const snapshot = this.captureSnapshot();
    if (name) {
      snapshot.asName = name;
    }
    snapshot.flattenResultType = 'number';
    snapshot.isMarkedAsList = true;
    return snapshot as any as CollectionResult<number>;
  }

  /**
   * Flatten result to string array (for single-column selections)
   * A terminal READ: captures a snapshot, persists nothing on this builder
   * (see {@link captureSnapshot}).
   */
  toStringList(name?: string): CollectionResult<string> {
    const snapshot = this.captureSnapshot();
    if (name) {
      snapshot.asName = name;
    }
    snapshot.flattenResultType = 'string';
    snapshot.isMarkedAsList = true;
    return snapshot as any as CollectionResult<string>;
  }

  /**
   * Specify the property name for the collection in the result
   * Marks this collection to be resolved as an array in the final result.
   * A terminal READ: captures a snapshot, persists nothing on this builder
   * (see {@link captureSnapshot}).
   */
  toList(name?: string): CollectionResult<TItem> {
    const snapshot = this.captureSnapshot();
    if (name) {
      snapshot.asName = name;
    }
    snapshot.isMarkedAsList = true;
    // Cast to CollectionResult for type inference
    // At runtime, this is still a CollectionQueryBuilder, but TypeScript sees it as CollectionResult
    return snapshot as any as CollectionResult<TItem>;
  }

  /**
   * Get first item from collection or null if empty
   * Automatically applies LIMIT 1 and returns a single item instead of array.
   * A terminal READ: captures a snapshot, persists nothing on this builder
   * (see {@link captureSnapshot}).
   */
  firstOrDefault(name?: string): CollectionResult<TItem | null> {
    const snapshot = this.captureSnapshot();
    if (name) {
      snapshot.asName = name;
    }
    snapshot.limitValue = 1;
    snapshot.isMarkedAsList = false;  // Single item, not a list
    return snapshot as any as CollectionResult<TItem | null>;
  }

  /**
   * Get target table schema
   */
  getTargetTableSchema(): TableSchema | undefined {
    return this.targetTableSchema;
  }

  /**
   * Get target table name
   */
  getTargetTable(): string {
    return this.targetTable;
  }

  /**
   * Get selected field configs (for mapper lookup during transformation)
   */
  getSelectedFieldConfigs(): SelectedField[] | undefined {
    return this._selectedFieldConfigs;
  }

  /**
   * Get schema registry (for mapper lookup during transformation of navigation fields)
   */
  getSchemaRegistry(): Map<string, TableSchema> | undefined {
    return this.schemaRegistry;
  }

  /**
   * Get the navigation path leading to this collection.
   * Non-empty when this collection was reached through a reference chain
   * (e.g. `cdc.discountCode!.discount!.discountProducts`). The outer collection
   * builder needs these joins emitted in its own FROM so the nested aggregation's
   * correlation key (e.g. `discount.id`) resolves.
   */
  getNavigationPath(): NavigationJoin[] {
    return this.navigationPath;
  }

  /** The alias this collection correlates to (its parent row's table alias). */
  getSourceAlias(): string {
    return this.sourceTable;
  }

  /**
   * The parent's key column this collection's foreign key refers to — the relation's principal key
   * (`withPrincipalKey`), `id` by default. The CTE and temp-table strategies group the collection by
   * its foreign-key value, so their aggregate joins back on THIS column of the parent, not on `id`.
   */
  getParentKeyColumn(): string {
    for (let i = 0; i < this.foreignKeys.length; i++) {
      const match = this.matches[i];

      if (match !== undefined && !isLiteralKeyPart(this.foreignKeys[i]) && !isLiteralKeyPart(match)) {
        return match;
      }
    }

    return 'id';
  }

  /**
   * The SQL type of {@link getParentKeyColumn} in the parent's table: the last hop of the navigation
   * path the collection hangs off, else its source table. `undefined` when the schema is not known.
   */
  getParentKeyType(): string | undefined {
    const parentTable = this.navigationPath.length > 0 ? this.navigationPath[this.navigationPath.length - 1].targetTable : this.sourceTable;
    const parentSchema = this.schemaRegistry?.get(parentTable);

    if (parentSchema === undefined) {
      return undefined;
    }

    const column = getSchemaColumnMeta(parentSchema).get(this.getParentKeyColumn())
      ?? [...getSchemaColumnMeta(parentSchema).values()].find(meta => meta.name === this.getParentKeyColumn());

    return column?.type;
  }

  /**
   * Whether the SQL this collection renders under `strategy` reads the last hop of its navigation
   * path from the ENCLOSING scope, which then has to join the path: the CTE and temp-table strategies
   * correlate their aggregate to it, and so does the correlated-subquery form of LATERAL (a count,
   * min / max / sum, exists or flat list without LIMIT / OFFSET). A LATERAL join joins the path itself.
   */
  correlatesThroughEnclosingPath(strategy: CollectionStrategyType): boolean {
    if (this.navigationPath.length === 0) {
      return false;
    }

    if (strategy !== 'lateral') {
      return true;
    }

    const scalarOrFlat = this.aggregationType !== undefined || this.flattenResultType !== undefined;

    return scalarOrFlat && this.limitValue === undefined && this.offsetValue === undefined;
  }

  /** The relation this collection navigates. */
  getRelationName(): string {
    return this.relationName;
  }

  /**
   * Check if this collection uses array aggregation (for flattened results)
   */
  isArrayAggregation(): boolean {
    return this.flattenResultType !== undefined;
  }

  /**
   * Check if this is a scalar aggregation (count, sum, max, min)
   */
  isScalarAggregation(): boolean {
    return this.aggregationType !== undefined;
  }

  /**
   * Whether this is a `toList()` of items — rendered as a json list (`json_agg`), never an aggregate or a
   * flat `toNumberList()` / `toStringList()` array: a column of that json type wherever it is projected.
   * @internal
   */
  isJsonItemList(): boolean {
    return this.isMarkedAsList && this.aggregationType === undefined && this.flattenResultType === undefined;
  }

  /**
   * Check if this is a single item result (firstOrDefault). A count / min / max / sum / exists or a
   * flat list over `.limit(1)` is not: it keeps its own shape and default (0, false, null, []) —
   * read as a single item, a parent without rows got `null` for its `.limit(1).count()`.
   */
  isSingleResult(): boolean {
    return !this.isMarkedAsList && this.limitValue === 1 && this.aggregationType === undefined && this.flattenResultType === undefined;
  }

  /**
   * Get the aggregation type
   */
  getAggregationType(): 'MIN' | 'MAX' | 'SUM' | 'COUNT' | 'EXISTS' | undefined {
    return this.aggregationType;
  }

  /**
   * The mapper a `min()` / `max()` of this collection reads back through: that of the BARE column it
   * aggregates — an item's (ITEM_COLUMN_MAPPER), or one reached through the item's navigations (`__mapper`).
   * Its smallest / greatest value is one of the column's values, and it used to read back as the driver sent
   * it: the stored smallint of a column mapped to `{ hour, minute }`, the text of a mapped timestamp.
   * `undefined` for every other aggregate (a count, a sum, an existence is not a value of the column), for an
   * aggregated EXPRESSION — `max(p => coalesce(p.at, …))`, `max(p => sql\`${p.at}\`)`: it reads as it always
   * did — and for an unmapped column.
   * @internal
   */
  getAggregateReadMapper(): { fromDriver(value: any): any } | undefined {
    if (this.aggregationType !== 'MIN' && this.aggregationType !== 'MAX') {
      return undefined;
    }

    const aggregated = this.evaluateSelector();

    return aggregated !== null && typeof aggregated === 'object' && '__dbColumnName' in aggregated
      ? fromDriverMapper((aggregated as any).__mapper ?? (aggregated as any)[ITEM_COLUMN_MAPPER])
      : undefined;
  }

  /**
   * Get the flatten result type (for determining PostgreSQL array type)
   */
  getFlattenResultType(): 'number' | 'string' | undefined {
    return this.flattenResultType;
  }

  /**
   * The field the items of a collection selecting ONE value are unwrapped from (`e => e.label`
   * yields its labels, not `{ label }` objects), once it was built; `undefined` otherwise.
   * @internal
   */
  getScalarSelectionAlias(): string | undefined {
    return this.scalarSelectionAlias;
  }

  /**
   * Get field references from this condition.
   *
   * Only the ones belonging to an ENCLOSING query — the root, or an enclosing collection — are
   * surfaced. Those are correlations, and the outer query has to have their tables in scope for
   * the subquery to reference them: a lambda saying `l.city!.name` needs the OUTER query to join
   * `city`, or the emitted `"city"."name"` has no FROM-clause entry to bind to. Reporting them
   * here is what lets the parent's join detection see the requirement.
   *
   * Our OWN refs stay hidden, as they always were — they are emitted inside this subquery and
   * must not drag joins into the parent. Required for duck-typing compatibility with the
   * Condition interface when used in WHERE clauses.
   *
   * The filters of the collections a `selectMany()` flattened this one through (its hops) are
   * rendered by this subquery too, so their correlations are reported with ours — and so are the order
   * keys of its rankings (see LevelRank): a ranking ordered through a navigation of the OUTER row needs
   * that navigation joined out there (`missing FROM-clause entry` in a WHERE otherwise). Our own
   * ORDER BY is not rendered here — a count or an existence does not depend on it.
   */
  getFieldRefs(): FieldRef[] {
    if (this.hops.length === 0) {
      return this.whereCond ? this.whereCond.getFieldRefs().filter(ref => isForeignChainRef(ref, this.chainId)) : [];
    }

    return [...this.whereFieldRefs(), ...CollectionQueryBuilder.orderKeyRefs(this.rankOrderKeys())].filter(ref => isForeignChainRef(ref, this.chainId));
  }

  /** The refs of every filter this collection renders: its hops' and its items' (see LevelConstraint). */
  private whereFieldRefs(): FieldRef[] {
    const refs: FieldRef[] = [];
    const add = (constraints: readonly LevelConstraint[]): void => {
      for (const constraint of constraints) {
        if (constraint.where !== undefined) {
          refs.push(...constraint.where.getFieldRefs());
        }
      }
    };

    for (const hop of this.hops) {
      add(hop.constraints);
    }

    add(this.itemConstraints);

    if (this.whereCond) {
      refs.push(...this.whereCond.getFieldRefs());
    }

    return refs;
  }

  /** The ORDER BY keys of every limit on a level of this flattened collection (see LevelRank). */
  private rankOrderKeys(): CollectionOrderKey[] {
    const keys: CollectionOrderKey[] = [];
    const add = (constraints: readonly LevelConstraint[]): void => {
      for (const constraint of constraints) {
        if (constraint.rank !== undefined) {
          keys.push(...constraint.rank.orderBy);
        }
      }
    };

    for (const hop of this.hops) {
      add(hop.constraints);
    }

    add(this.itemConstraints);

    return keys;
  }

  /**
   * Every ref this collection reads from an ENCLOSING query: in its WHERE (see {@link getFieldRefs}),
   * its projection — columns, `sql` fragments, nested objects, subqueries — its ORDER BY, and the
   * ones its own nested collections read from beyond it. The enclosing scope has to have their
   * tables in scope (it joins the navigations they read through), and a collection reading its
   * parent row this way cannot be aggregated apart from that row: under the CTE and temp-table
   * strategies it renders as LATERAL (see buildCTEBody).
   */
  getOuterFieldRefs(): FieldRef[] {
    const refs: FieldRef[] = [];
    const add = (ref: any): void => {
      if (ref && typeof ref === 'object' && '__dbColumnName' in ref && isForeignChainRef(ref, this.chainId)) {
        refs.push(ref);
      }
    };

    // Our own filter and those of our hops (see getFieldRefs)
    for (const ref of this.hops.length === 0 ? (this.whereCond ? this.whereCond.getFieldRefs() : []) : this.whereFieldRefs()) {
      add(ref);
    }

    // Our ORDER BY, the order a flattening's items come in, and the orders its limits rank by
    for (const ref of this.hops.length === 0 ? this.orderByRefs() : [...this.orderByRefs(), ...CollectionQueryBuilder.orderKeyRefs(this.rankOrderKeys())]) {
      add(ref);
    }

    if (this.selector) {
      this.collectOuterRefs(this.evaluateSelector(), add, 0);
    }

    return refs;
  }

  /**
   * Whether this collection renders as LATERAL whatever the collection strategy. The CTE and temp-table
   * strategies aggregate the items of EVERY parent in one pass: a collection that reads its parent row
   * beyond the relation key ({@link getOuterFieldRefs}) has no such row there, and a window value it
   * projects would number the items of all parents together (`row_number()` 1…n across them) instead
   * of each parent's.
   */
  rendersLateral(): boolean {
    return this.getOuterFieldRefs().length > 0 || holdsWindowFragment(this.evaluateSelector());
  }

  /**
   * Runs `build` with the refs this collection reads from an ENCLOSING collection's row renamed from
   * that collection's marker (`"__collection_<table>__"`) to the alias the row renders under: an
   * enclosing lateral's inner alias (its entry in `aliasMap`), else the table's own name — the CTE and
   * temp-table aggregations select from the table unaliased. The marker names a TABLE, not a query,
   * so only the collection that owns it can resolve it, and a nested build never reached it: a list
   * nested in a collection kept the foreign marker (`missing FROM-clause entry for table
   * "__collection_…__"`), and a collection over the table its enclosing collection reads
   * (`m.loans` → `ln.member.loans.where(x => gt(x.id, ln.id))`) rewrote the enclosing row's refs to
   * its own alias with its own marker — `x.id > x.id`, false for every row. An enclosing collection
   * subquery that renders its items under an alias of its own says so by the items' chain (see
   * EnclosingCollectionScope.items), which wins over the table name.
   */
  private withEnclosingRowAliases<T>(aliasMap: Map<string, string> | undefined, scope: EnclosingCollectionScope | undefined, build: () => T): T {
    const renamed: Array<[any, string]> = [];

    for (const ref of this.getOuterFieldRefs()) {
      const alias = (ref as any).__tableAlias;

      if (typeof alias === 'string' && alias.length > 15 && alias.startsWith('__collection_') && alias.endsWith('__')) {
        const table = alias.slice('__collection_'.length, -2);
        const chain = (ref as any).__chainId;
        (ref as any).__tableAlias = (chain !== undefined ? scope?.items.get(chain) : undefined) ?? aliasMap?.get(table) ?? table;
        renamed.push([ref, alias]);
      }
    }

    if (renamed.length === 0) {
      return build();
    }

    try {
      return build();
    } finally {
      for (const [ref, alias] of renamed) {
        ref.__tableAlias = alias;
      }
    }
  }

  /** Walks a selector result for {@link getOuterFieldRefs}. */
  private collectOuterRefs(value: any, add: (ref: any) => void, depth: number): void {
    if (value === null || typeof value !== 'object' || depth > 16) {
      return;
    }

    if ('__dbColumnName' in value) {
      add(value);
      return;
    }

    if (value instanceof SqlFragment) {
      for (const ref of value.getFieldRefs()) {
        add(ref);
      }
      return;
    }

    // A nested collection or a subquery: what it reads from beyond itself
    if (typeof value.getOuterFieldRefs === 'function') {
      for (const ref of value.getOuterFieldRefs()) {
        add(ref);
      }
      return;
    }

    if (Array.isArray(value) || value instanceof ReferenceQueryBuilder) {
      return;
    }

    // A navigation row projected whole: its first column's ref names its row
    if (isReferenceMockRow(value)) {
      const firstKey = findFirstGetterKey(value);

      if (firstKey !== undefined) {
        add(value[firstKey]);
      }
      return;
    }

    for (const key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        this.collectOuterRefs(value[key], add, depth + 1);
      }
    }
  }

  /**
   * The selector's result on this collection's item, evaluated once per builder: the enclosing
   * scope reads it for {@link getOuterFieldRefs}, and every build of this collection renders it.
   */
  private evaluateSelector(): any {
    if (!this.selector) {
      return undefined;
    }

    if (this.evaluatedSelection === undefined) {
      this.evaluatedSelection = { result: materializeNestedMockRows(this.selector(this.createMockItem())) };
    }

    return this.evaluatedSelection.result;
  }

  /** @internal */
  _readPlan(): { fields: SelectedField[] | undefined; alias: string | undefined } {
    return { fields: this._selectedFieldConfigs, alias: this.scalarSelectionAlias };
  }

  /** @internal */
  _adoptReadPlan(plan: { fields: SelectedField[] | undefined; alias: string | undefined }, substitutes?: ReadonlyMap<unknown, unknown>): void {
    this._selectedFieldConfigs = plan.fields === undefined || substitutes === undefined ? plan.fields : substitutedReads(plan.fields, substitutes);
    this.scalarSelectionAlias = plan.alias;
  }

  /** Writes down everything this collection's SQL depends on, see StatementShape. @internal */
  writeShape(shape: StatementShape): void {
    if (this.innerProjection) {
      shape.refuse('selectMany() of a projected collection');
      return;
    }

    shape.atom(this.constructor);
    shape.chain(this.chainId);
    shape.chain(this.mintedChainId);
    shape.atom(this.relationName);
    shape.atom(this.targetTable);
    shape.atom(this.targetTableSchema);
    shape.atom(this.foreignKey);
    shape.names(this.foreignKeys);
    shape.names(this.matches);
    shape.atom(this.sourceTable);
    shape.atom(this.schemaRegistry);
    shape.atom(this.limitValue);
    shape.atom(this.offsetValue);
    shape.atom(this.asName);
    shape.atom(this.isMarkedAsList);
    shape.atom(this.isDistinct);
    shape.atom(this.aggregationType);
    shape.atom(this.flattenResultType);
    shape.atom(this.itemRelationName);
    shape.path(this.navigationPath);
    shape.names(this.lateralNavigations);

    if (this.whereCond) {
      shape.node(this.whereCond);
    } else {
      shape.atom('§all');
    }

    this.writeOrderKeys(shape, this.orderByFields);
    this.writeOrderKeys(shape, this.itemBaseOrder);
    shape.known(this.mintedBy);
    shape.atom(this.hops.length);

    for (const hop of this.hops) {
      const rows = new Map<object, string>();
      mapRowTree(hop.item, '', rows);

      for (const row of rows.keys()) {
        shape.first(row);
      }

      shape.atom(rows.size);
      shape.atom(hop.table);
      shape.atom(hop.schema);
      shape.atom(hop.tableSchema);
      shape.atom(hop.relationName);
      shape.names(hop.foreignKeys);
      shape.names(hop.matches);
      shape.path(hop.path);
      this.writeConstraints(shape, hop.constraints);
    }

    this.writeConstraints(shape, this.itemConstraints);
    shape.mapper(this.getAggregateReadMapper());

    shape.collection(this as ShapedCollection, () => {
      if (this.selector) {
        const typedConstants = shape.typedConstants;
        shape.typedConstants = typedConstants || this.flattenResultType !== undefined;
        writeValueShape(shape, this.evaluateSelector());
        shape.typedConstants = typedConstants;
      } else {
        shape.atom('§all');
      }
    });
  }

  private writeConstraints(shape: StatementShape, constraints: readonly LevelConstraint[]): void {
    shape.atom(constraints.length);

    for (const { where, rank } of constraints) {
      if (rank === undefined) {
        shape.node(where);
        continue;
      }

      shape.atom(rank.partition);
      shape.atom(rank.limit);
      shape.atom(rank.offset);
      shape.atom(rank.relationName);
      this.writeOrderKeys(shape, rank.orderBy);
    }
  }

  private writeOrderKeys(shape: StatementShape, keys: readonly CollectionOrderKey[]): void {
    shape.atom(keys.length);

    for (const key of keys) {
      shape.atom(key.field);
      shape.atom(key.direction);
      shape.atom(key.table);

      if (key.ref !== undefined) {
        shape.ref(key.ref);
      } else {
        shape.atom(-1);
      }

      if (key.fragment !== undefined) {
        shape.node(key.fragment);
      } else {
        shape.atom(-1);
      }
    }
  }

  /**
   * Build SQL for this collection as a correlated subquery — the form it takes inside a condition
   * or a `sql` fragment.
   * EXISTS produces: EXISTS (SELECT 1 FROM "table" [JOINs] WHERE correlation AND conditions)
   * COUNT produces:  SELECT COUNT(*) FROM "table" [JOINs] WHERE correlation AND conditions
   *                  (a fragment wraps it in parentheses), e.g. sql`${u.posts.count()}::int`
   * Required for duck-typing compatibility with Condition interface when used in WHERE clauses.
   */
  buildSql(context: SqlBuildContext): string {
    if (this.aggregationType !== 'EXISTS' && this.aggregationType !== 'COUNT') {
      throw new Error('buildSql() on CollectionQueryBuilder is only supported for EXISTS and COUNT aggregations');
    }

    // In the projection of the collection a selectMany() selector returned (a `sql` fragment of it)
    CollectionQueryBuilder.assertOfProjectedRows(this, context.collectionScope);

    const scope = context.collectionScope;
    const pathAliases = this.pathAliasesIn(scope);

    return this.withEnclosingRowAliases(context.lateralTableAliasMap, scope, () =>
      this.withRenderedHops(context.lateralTableAliasMap, scope, () =>
        this.withNavigationPlan(undefined, () => this.buildSqlBody(context, pathAliases), scope, pathAliases)));
  }

  /**
   * The aliases the joins of the navigation path this collection hangs off render under in its
   * correlated subquery: each step's relation name, unless the enclosing scope reads a row by that name
   * — a row outside every enclosing collection subquery, read by its bare name (see
   * EnclosingCollectionScope.outerNames), or an alias an enclosing subquery renders — then with a suffix
   * (`nt_shelf_2`). For a navigation named like its table (`bk.nt_shelf.nt_library.shelves`), the plain
   * name shadowed the OUTER row of that table, and a collection of that row nested deeper read the
   * navigation's row instead (1.0.10 failed on it: the subquery's own table took that name too).
   */
  private pathAliasesIn(scope: EnclosingCollectionScope | undefined): string[] {
    const aliases = this.navigationPath.map(step => step.alias);
    const reserved = (alias: string): boolean => scope !== undefined && (scope.outerNames.has(alias) || scope.aliases.has(alias));

    if (!aliases.some(reserved)) {
      return aliases;
    }

    const taken = new Set<string>([...scope!.outerNames, ...scope!.aliases, ...aliases]);

    return aliases.map((alias, index) => {
      if (!reserved(alias)) {
        return alias;
      }

      // Room for a suffix within PostgreSQL's 63-byte identifiers
      const stem = utf8ByteLength(alias) <= 60 ? alias : `__path${index + 1}`;
      let renamed = stem;

      for (let suffix = 2; taken.has(renamed); suffix++) {
        renamed = `${stem}_${suffix}`;
      }

      taken.add(renamed);
      return renamed;
    });
  }

  /**
   * The navigation path this collection hangs off as its subquery joins it anew from the row the path starts
   * from (the LATERAL form, a count() / exists() subquery): a hop the query of that row probes with
   * `lateralJoin()` — the same relation path from the same row — is the same probe here, a copy of the hop
   * with `lateral` set (every renderer of a navigation join draws it as the probe). The path itself when the
   * query probes none of its hops, or when no query whose build is in progress probes anything (see
   * probedPathsInBuild): a query without `lateralJoin()` renders the joins it always rendered.
   *
   * A collection of the root row hanging off `b.author.region` joins `author` from the book and `region` from
   * `author` inside its subquery; with `lateralJoin(b => b.author.region)` the root's join of the region is a
   * probe, and a plain join of it here would leave the planner the merge join the probe took away.
   */
  private probedNavigationPath(): NavigationJoin[] {
    const path = this.navigationPath;
    // The chain of the row the path starts from: the row that minted us carries it, and our path starts from
    // the row of that same query (see mintMockRow)
    const chain = path.length === 0 || probedPathsInBuild.size === 0 ? undefined : this.mintedChainId;
    const probes = chain === undefined ? undefined : probedPathsInBuild.get(chain);

    if (probes === undefined || path[0].sourceAlias !== probes.anchor) {
      return path;
    }

    let rendered: NavigationJoin[] | undefined;
    let relationPath = '';

    for (const [index, step] of path.entries()) {
      relationPath = index === 0 ? step.alias : `${relationPath}.${step.alias}`;

      if (probes.paths.includes(relationPath)) {
        rendered ??= [...path];
        rendered[index] = { ...step, lateral: true };
      }
    }

    return rendered ?? path;
  }

  /**
   * The alias of the row this collection hangs off, as the enclosing build renders it: the row that
   * minted it (see mintedBy), when an enclosing collection subquery renders that row — a row of one of
   * its selectMany() hops, or its items (see EnclosingCollectionScope) — else `table` under the alias
   * an enclosing LATERAL gives it, else `table` itself. `table` is the name the collection reads that
   * row by: its source table, or the source of the first step of its navigation path.
   *
   * A table-name lookup alone bound a collection of ANY row of that table to the enclosing subquery's
   * row: in `t.children.where(c => sql`… ${t.children.count()} > 1`)` the count of the OUTER node's
   * children counted the children of each child. `outside` says the row is none of theirs (the root
   * query's row, read by name — see EnclosingCollectionScope.outerNames).
   */
  private enclosingRow(table: string, aliasMap: Map<string, string> | undefined, scope: EnclosingCollectionScope | undefined): { alias: string; outside: boolean } {
    if (scope !== undefined) {
      const hopAlias = this.mintedBy !== undefined ? scope.hopRows.get(this.mintedBy) : undefined;

      if (hopAlias !== undefined) {
        return { alias: hopAlias, outside: false };
      }

      const chain = this.mintedChainId;
      const itemAlias = chain !== undefined ? scope.items.get(chain) : undefined;

      if (itemAlias !== undefined) {
        return { alias: itemAlias, outside: false };
      }
    }

    return { alias: aliasMap?.get(table) || table, outside: true };
  }

  /**
   * What this collection's subquery exposes to the collections nested in it, added to what the
   * enclosing ones expose (see EnclosingCollectionScope): its items render under `itemAlias`, each row
   * of its hops — a hop's item, and the reference rows reached from it — under that hop's alias, and
   * every alias it renders is taken. `outerName`: the bare name it reads a row outside every
   * enclosing collection subquery by (its parent row, when that is the root query's), which no
   * subquery nested in it may render its table under.
   *
   * Inside the projection of the collection a selectMany() selector returned (see
   * EnclosingCollectionScope.projection), a collection there may read collections of our items. A
   * collection aggregated by a strategy (`barrier`: a nested list or aggregate — under the CTE and
   * temp-table strategies a statement apart from the rows around it) reads those of its OWN items only;
   * a correlated subquery sees the rows around it, and adds its items to theirs.
   */
  private enclosedScope(enclosing: EnclosingCollectionScope | undefined, itemAlias: string, outerName?: string, barrier = false): EnclosingCollectionScope {
    const items = new Map(enclosing?.items ?? []);
    const hopRows = new Map(enclosing?.hopRows ?? []);
    const aliases = new Set(enclosing?.aliases ?? []);
    const outerNames = new Set(enclosing?.outerNames ?? []);
    const enclosingProjection = enclosing?.projection;
    const projection = enclosingProjection === undefined
      ? undefined
      : barrier
        ? { ...enclosingProjection, nested: this.itemRelationName ?? this.relationName, chains: new Set([this.chainId]) }
        : { ...enclosingProjection, chains: new Set([...enclosingProjection.chains, this.chainId]) };

    if (outerName !== undefined) {
      outerNames.add(outerName);
    }

    items.set(this.chainId, itemAlias);
    if (itemAlias !== this.targetTable) {
      aliases.add(itemAlias);
    }

    const rendering = this.renderedHops;

    if (rendering !== undefined) {
      for (const alias of this.renderedHopAliases()) {
        aliases.add(alias);
      }

      for (const [index, hop] of this.hops.entries()) {
        mapRowTree(hop.item, rendering.aliases[index], hopRows);
      }
    }

    return { items, hopRows, aliases, outerNames, projection };
  }

  /**
   * The body of {@link buildSql}, run under the navigation plan of this collection's WHERE. `pathAliases`:
   * the aliases the joins of our navigation path render under (see pathAliasesIn).
   */
  private buildSqlBody(context: SqlBuildContext, pathAliases: readonly string[]): string {
    const targetTable = this.targetTable;
    const foreignKey = this.foreignKey;
    const sourceTable = this.sourceTable;

    // Inside a lateral, the collection's λ-root table is visible only under the
    // lateral's generated alias (e.g. `FROM "cart_discount_code" "lateral_3_cartDiscountCodes"`).
    // The first bridge hop / root correlation must anchor on that alias, not the raw
    // table name — mirrors lateral-collection-strategy's own correlation handling.
    // Only the λ-root is translated: bridge-internal aliases are emitted by this very
    // subquery and must never be remapped, even if they collide with a lateral's
    // target table name. Inside an enclosing collection subquery, the row we hang off is the row that
    // minted us, under the alias that subquery renders it with (see enclosingRow)
    const aliasMap = context.lateralTableAliasMap;
    const enclosing = context.collectionScope;
    const { alias: anchor, outside } = this.enclosingRow(this.navigationPath.length === 0 ? sourceTable : this.navigationPath[0].sourceAlias, aliasMap, enclosing);

    // COUNT names its own table: a count reached through a navigation back to the SAME table
    // (`post.user.posts`) would otherwise shadow the outer row that navigation hangs off — the
    // bridge join and the correlation would both bind to the inner row, and every row would count
    // everything. EXISTS keeps its historical unaliased form unless that bare name is one the
    // subquery reads from the enclosing scope — the row it correlates to (a relation of a table to
    // itself), the row the first hop of its navigation path starts from (`ed.book.editions` from an
    // edition), or an enclosing row its WHERE reads — the same shadowing made those EXISTS true for
    // every row — or a name one of its own path joins renders under: a navigation named like the
    // table of the collection it leads to (`ci.product.groupSiblings`, both "product") put
    // `FROM "product" LEFT JOIN "product" "product"` in one scope (`table name "product" specified
    // more than once`). A flattened collection (selectMany) names its table by that same rule, for a
    // COUNT too: its hops render under aliases of their own (see renderHops), so only such an
    // enclosing name needs one. Nested in another collection subquery, it never takes a bare name
    // a row outside them is read by (see EnclosingCollectionScope.outerNames): a collection of that
    // row nested in it — which correlates to it by that name — bound to ours.
    const readsOuterNamed = (name: string): boolean =>
      anchor === name || pathAliases.includes(name) || enclosing?.outerNames.has(name) === true || this.getOuterFieldRefs().some(ref => (ref as any).__tableAlias === name);
    const rendering = this.renderedHops;
    const named = rendering !== undefined
      ? readsOuterNamed(targetTable) ? `${this.relationName}__${this.aggregationType === 'COUNT' ? 'count' : 'exists'}` : targetTable
      : this.aggregationType === 'COUNT'
        ? `${this.relationName}__count`
        : readsOuterNamed(targetTable) ? `${this.relationName}__exists` : targetTable;
    // An alias the enclosing scope already exposes — an enclosing LATERAL's, or one an enclosing
    // collection subquery renders (a collection of the same relation in the filter of another:
    // `t.children.where(c => exists(c.children))`) — takes a suffix: under the same alias the inner
    // FROM would shadow the row it correlates to
    let ownAlias = named;
    if (named !== targetTable) {
      const taken = new Set<string>([...(aliasMap?.values() ?? []), ...(enclosing?.aliases ?? []), ...(enclosing?.outerNames ?? [])]);

      for (let suffix = 2; taken.has(ownAlias); suffix++) {
        ownAlias = `${named}_${suffix}`;
      }
    }
    const ownRef = (alias: string): string => (alias === targetTable ? ownAlias : alias);
    const ownMarker = collectionMarkerPattern(targetTable, false);

    // The row we correlate to, as this subquery renders it: the one we hang off (a row of the enclosing
    // scope), or the last join of our navigation path — under the alias it renders under here
    const pathAliasOf = (alias: string): string => {
      const index = this.navigationPath.findIndex(step => step.alias === alias);

      return index < 0 ? alias : pathAliases[index];
    };
    const correlationSource = this.navigationPath.length === 0 ? anchor : pathAliasOf(sourceTable);

    // Build JOINs needed inside the EXISTS subquery
    const allJoins: string[] = [];

    // Navigation path joins (for reference navigation like pc.order → orders), under the aliases
    // pathAliasesIn gives them
    for (const [index, nav] of this.probedNavigationPath().entries()) {
      const src = index === 0 ? anchor : pathAliasOf(nav.sourceAlias);
      const alias = pathAliases[index];

      // A hop the query our path starts from probes: the same probe here (see probedNavigationPath)
      if (nav.lateral === true) {
        allJoins.push(renderLateralNavigationJoin({ ...nav, alias }, src));
        continue;
      }

      allJoins.push(renderInlineNavigationJoin(nav, src, alias));
    }

    // The selectMany hops, from our table outwards, each under its own alias and on every key pair
    // of its relation (a constant key part included)
    for (const join of this.renderedHopJoins()) {
      allJoins.push(renderNavigationJoin(join, ownRef));
    }

    // Joins required by REFERENCE navigations inside the collection's own
    // where-condition, e.g. `exists(links.where(l => eq(l.campaign.isPublic, true)))`.
    // Navigation joins were historically derived from selectors only; an EXISTS
    // aggregation has no selector, so a where-navigated alias rendered unjoined and
    // the statement failed with `missing FROM-clause entry for table "<alias>"`.
    // Reuses the selector path's machinery: seed aliases + chains from the
    // condition's FieldRefs, then resolve multi-hop paths against the target schema. A navigation of
    // ours that is the inverse of our key IS the row we correlate to — under the alias that row renders
    // under here (the table's name read another row once the enclosing subquery took an alias)
    const itemNavigationJoins = this.resolveWhereNavigationJoins(correlationSource);
    this.markLateralJoins(itemNavigationJoins);
    for (const nav of itemNavigationJoins) {
      // A navigation lateralJoin() opted in: a LATERAL probe of its target's key
      if (nav.lateral === true) {
        allJoins.push(renderLateralNavigationJoin(nav, ownRef(nav.sourceAlias)));
        continue;
      }
      allJoins.push(renderInlineNavigationJoin(nav, ownRef(nav.sourceAlias), nav.alias));
    }

    // The navigations the hops' items are read through, joined from the hops
    for (const { join } of rendering?.navigationJoins ?? []) {
      allJoins.push(renderNavigationJoin(join, ownRef));
    }

    // Build WHERE clause: correlation + additional conditions
    // Use full composite-FK / literal-predicate form when navigation declared
    // multiple key pairs (e.g. SCD2 `[productId, isCurrent] / [id, true]`).
    // A flattened collection correlates through its first hop, which holds the parent's key.
    const fkTableAlias = rendering !== undefined ? rendering.aliases[0] : ownAlias;
    // Root-attached collections correlate on the λ-root itself, which a lateral
    // exposes only under its generated alias; nav-derived collections correlate on
    // the bridge's terminal alias, which this subquery emits itself (see correlationSource)
    let whereSQL: string;
    if (this.foreignKeys && this.foreignKeys.length > 0) {
      const matches = this.matches && this.matches.length > 0 ? this.matches : ['id'];
      whereSQL = buildCollectionCorrelationWhere(fkTableAlias, correlationSource, this.foreignKeys, matches);
    } else {
      whereSQL = `"${fkTableAlias}"."${foreignKey}" = "${correlationSource}"."id"`;
    }

    // What our filters see of us: a collection nested in them correlates to the row that minted it —
    // one of our items, a row of one of our hops (see EnclosingCollectionScope) — never to whatever
    // renders under its table's name here, and takes none of our aliases; a row outside every
    // collection subquery we read by name keeps that name for itself
    const scope = this.enclosedScope(enclosing, ownAlias, outside ? anchor : undefined);

    // A condition rendered in this subquery's parameter sequence
    const buildCondition = (condition: Condition): string => {
      const condBuilder = new ConditionBuilder();
      const { sql: condSql, params, placeholders, paramCounter } = condBuilder.build(
        condition, context.paramCounter, context.placeholders, context.hoistedCteNames, undefined, scope);
      context.paramCounter = paramCounter;
      context.params.push(...params);
      if (placeholders) {
        context.placeholders = placeholders;
      }

      return condSql;
    };

    // The hops' filters and limits, and the limits on our items (see levelPredicates): a ranking reads
    // the rows of the one row it ranks within
    if (rendering !== undefined) {
      const levelScope: LevelScope = {
        itemAlias: ownAlias,
        itemNavigationJoins,
        parentAlias: correlationSource,
        condition: (condition, level) => (level < this.hops.length
          ? buildCondition(condition)
          : buildCondition(condition).replace(ownMarker, `"${ownAlias}"`)),
        orderKey: key => this.orderKeySql(key, buildCondition).replace(ownMarker, `"${ownAlias}"`),
        orderKeyNavigationJoins: keys => this.resolveRefNavigationJoins(CollectionQueryBuilder.orderKeyRefs(keys), correlationSource),
      };

      for (const predicate of this.levelPredicates(levelScope)) {
        whereSQL += ` AND ${predicate}`;
      }
    }

    const navJoinsSQL = allJoins.join('\n');

    const itemWhere = this.itemWhereCondition();
    if (itemWhere) {
      const condSql = buildCondition(itemWhere);

      // Rewrite collection marker aliases to actual table names
      const rewrittenCondSql = condSql.replace(ownMarker, `"${ownAlias}"`);

      whereSQL += ` AND ${rewrittenCondSql}`;
    }

    // Its own limit / offset: how many items a count sees, and whether one is past the offset — which
    // items those are, their order cannot change, so none is rendered (nor joined for). They used to be
    // ignored: `limit(1).count()` counted them all
    const limited = this.limitValue !== undefined || this.offsetValue !== undefined;
    const limitSQL = (this.limitValue !== undefined ? `\nLIMIT ${this.limitValue}` : '')
      + (this.offsetValue !== undefined ? `\nOFFSET ${this.offsetValue}` : '');

    const fromTable = quoteTableReference(targetTable, this.targetTableSchema?.schema);
    const fromItem = ownAlias === targetTable ? fromTable : `${fromTable} "${ownAlias}"`;

    if (this.aggregationType === 'COUNT') {
      const countParts = [limited ? `SELECT COUNT(*) FROM (SELECT 1 FROM ${fromItem}` : `SELECT COUNT(*) FROM ${fromItem}`];
      if (navJoinsSQL) countParts.push(navJoinsSQL);
      countParts.push(limited ? `WHERE ${whereSQL}${limitSQL}) "${ownAlias}__rows"` : `WHERE ${whereSQL}`);

      return countParts.join('\n');
    }

    const parts = [`EXISTS (SELECT 1 FROM ${fromItem}`];
    if (navJoinsSQL) parts.push(navJoinsSQL);
    parts.push(`WHERE ${whereSQL}${limitSQL})`);

    return parts.join('\n');
  }

  /**
   * One ORDER BY key as SQL over the collection's FROM: an expression key rendered by `renderFragment`
   * (in the caller's parameter sequence), a column key qualified by its alias (see orderByKeyExpression).
   */
  private orderKeySql(key: CollectionOrderKey, renderFragment: (fragment: Condition) => string): string {
    return key.fragment !== undefined ? `(${renderFragment(key.fragment)})` : this.orderByKeyExpression(key);
  }

  /**
   * Runs one build with this collection's selectMany hops rendered (see {@link renderHops}), read by
   * every step of the build through `renderedHops`. A collection that was not flattened builds as it
   * always did.
   */
  private withRenderedHops<T>(enclosingAliasMap: Map<string, string> | undefined, enclosingScope: EnclosingCollectionScope | undefined, build: () => T): T {
    if (this.hops.length === 0) {
      return build();
    }

    const previous = this.renderedHops;
    const { rendering, restore } = this.renderHops(enclosingAliasMap, enclosingScope);
    this.renderedHops = rendering;

    try {
      return build();
    } finally {
      restore();
      this.renderedHops = previous;
    }
  }

  /**
   * This flattened collection's hops as one build renders them.
   *
   * Each hop renders under an alias of its own — `<relation>__bridge<n>`, `n` counted from the parent —
   * and never under its table's name, which a hop used to take: that name can be the flattened table's
   * own (a tree, `t.children.selectMany(c => c.children)`: an ambiguous table reference) or the
   * enclosing row's the subquery correlates to (the correlation then bound to the hop — no
   * grandchildren anywhere). An alias the enclosing scope exposes (a value of `enclosingAliasMap`, or
   * any alias an enclosing collection subquery renders — its hops', their navigations', its own: a
   * flattening nested in a filter of a flattening through the same relations, see
   * EnclosingCollectionScope.aliases) takes a suffix — under the same alias it shadowed the enclosing
   * hop, and a filter comparing the two rows compared one row with itself. Every hop joins the next
   * level in on the keys of the relation that reached that level — through the hop's navigation path, when the selector read the collection off
   * a navigation of the hop's item: the last hop joins the flattened table, every other hop the hop
   * after it.
   *
   * The refs minted from a hop's item are renamed until `restore()`: its columns to the hop's alias,
   * its navigations to `<hop alias>__<relation path>` (joined from the hop, see navigationJoins). A
   * ref of a hop can then render anywhere — in the hop's filter, in a filter of the next level that
   * reads it (`s => s.books.where(b => eq(b.curatorId, s.curatorId))`), in an order key, inside a
   * limit's ranking — even over the flattened table itself, which a textual marker rewrite cannot
   * tell apart from the items.
   */
  private renderHops(
    enclosingAliasMap: Map<string, string> | undefined,
    enclosingScope: EnclosingCollectionScope | undefined
  ): { rendering: HopRendering; restore: () => void } {
    const taken = new Set<string>([...(enclosingAliasMap?.values() ?? []), ...(enclosingScope?.aliases ?? []), ...(enclosingScope?.outerNames ?? [])]);
    const aliases: string[] = [];

    for (const [index, hop] of this.hops.entries()) {
      const named = `${hop.relationName}__bridge${index + 1}`;
      // Room for a suffix within PostgreSQL's 63-byte identifiers (a truncated alias can collide)
      const stem = utf8ByteLength(named) <= 60 ? named : `__bridge${index + 1}`;
      let alias = stem;

      for (let suffix = 2; taken.has(alias); suffix++) {
        alias = `${stem}_${suffix}`;
      }

      taken.add(alias);
      aliases.push(alias);
    }

    // `<hop alias>__<relation path>`, or a short `<hop alias>__nav<n>` past PostgreSQL's 63 bytes
    const navigationAliases = new Map<string, string>();
    const navigationAliasOf = (hopIndex: number, names: readonly string[]): string => {
      const key = `${hopIndex}|${names.join('.')}`;
      let alias = navigationAliases.get(key);

      if (alias === undefined) {
        const named = `${aliases[hopIndex]}__${names.join('__')}`;
        const stem = utf8ByteLength(named) <= 60 ? named : `__bridge${hopIndex + 1}__nav${navigationAliases.size + 1}`;
        alias = stem;

        for (let suffix = 2; taken.has(alias); suffix++) {
          alias = `${stem}_${suffix}`;
        }

        taken.add(alias);
        navigationAliases.set(key, alias);
      }

      return alias;
    };

    const last = this.hops.length - 1;
    const pathAliases: string[][] = [];
    const joinsByHop = this.hops.map((hop, index): NavigationJoin[] => {
      const next = index === last ? this.targetTable : aliases[index + 1];

      if (hop.path.length === 0) {
        pathAliases.push([]);
        return [{ alias: aliases[index], targetTable: hop.table, targetSchema: hop.schema, foreignKeys: hop.foreignKeys, matches: hop.matches, isMandatory: true, sourceAlias: next }];
      }

      // Through the path, from its end back to the hop: each step joined on its own keys, reversed
      const steps = hop.path.map((_, stepIndex) => navigationAliasOf(index, hop.path.slice(0, stepIndex + 1).map(step => step.alias)));
      pathAliases.push(steps);
      const end = hop.path.length - 1;
      const joins: NavigationJoin[] = [{
        alias: steps[end], targetTable: hop.path[end].targetTable, targetSchema: hop.path[end].targetSchema,
        foreignKeys: hop.foreignKeys, matches: hop.matches, isMandatory: true, sourceAlias: next,
      }];

      for (let stepIndex = end; stepIndex > 0; stepIndex--) {
        joins.push({
          alias: steps[stepIndex - 1], targetTable: hop.path[stepIndex - 1].targetTable, targetSchema: hop.path[stepIndex - 1].targetSchema,
          foreignKeys: hop.path[stepIndex].matches, matches: hop.path[stepIndex].foreignKeys, isMandatory: true, sourceAlias: steps[stepIndex],
        });
      }

      joins.push({
        alias: aliases[index], targetTable: hop.table, targetSchema: hop.schema,
        foreignKeys: hop.path[0].matches, matches: hop.path[0].foreignKeys, isMandatory: true, sourceAlias: steps[0],
      });

      return joins;
    });

    const joined = new Set<string>();
    for (const joins of joinsByHop) {
      for (const join of joins) {
        joined.add(join.alias);
      }
    }

    const restores: Array<() => void> = [];
    const rename = (slots: MockRowSlots | undefined, alias: string, navigationAliasesOfRow: string[] | undefined): void => {
      for (const key in slots?.refs) {
        const ref = slots!.refs[key];
        const previousAlias = ref.__tableAlias;
        const previousNavigationAliases = ref.__navigationAliases;
        ref.__tableAlias = alias;
        if (navigationAliasesOfRow !== undefined) {
          ref.__navigationAliases = navigationAliasesOfRow;
        }
        restores.push(() => {
          ref.__tableAlias = previousAlias;
          if (navigationAliasesOfRow !== undefined) {
            ref.__navigationAliases = previousNavigationAliases;
          }
        });
      }
    };

    const navigationJoins: Array<{ hop: number; join: NavigationJoin }> = [];
    for (const [hopIndex, hop] of this.hops.entries()) {
      if (hop.item === undefined) {
        continue;
      }

      const itemSlots: MockRowSlots | undefined = (hop.item as any)[MOCK_ROW_SLOTS];
      rename(itemSlots, aliases[hopIndex], undefined);

      // The reference rows reached from the hop's item, depth first: each one's refs, and its join
      const walk = (slots: MockRowSlots | undefined, names: string[], schema: TableSchema | undefined, parentAlias: string, ancestors: string[]): void => {
        const rows = slots?.navigations;

        for (const relationName in rows) {
          const next = rows![relationName];
          const relation: any = schema?.relations?.[relationName];

          if (next === null || typeof next !== 'object' || next instanceof CollectionQueryBuilder || !relation || relation.type !== 'one') {
            continue;
          }

          const path = [...names, relationName];
          const alias = navigationAliasOf(hopIndex, path);
          const targetSchema: TableSchema | undefined = this.schemaRegistry?.get(relation.targetTable) ?? relation.targetTableBuilder?.build();

          if (!joined.has(alias)) {
            joined.add(alias);
            navigationJoins.push({
              hop: hopIndex,
              join: {
                alias,
                targetTable: relation.targetTable,
                targetSchema: targetSchema?.schema,
                foreignKeys: relation.foreignKeys || [relation.foreignKey || ''],
                matches: relation.matches || ['id'],
                isMandatory: relation.isMandatory ?? false,
                sourceAlias: parentAlias,
              },
            });
          }

          rename(next[MOCK_ROW_SLOTS], alias, ancestors);
          walk(next[MOCK_ROW_SLOTS], path, targetSchema, alias, [...ancestors, alias]);
        }
      };

      walk(itemSlots, [], hop.tableSchema ?? this.schemaRegistry?.get(hop.table), aliases[hopIndex], []);
    }

    return {
      rendering: { aliases, joinsByHop, pathAliases, navigationJoins },
      restore: () => {
        for (let i = restores.length - 1; i >= 0; i--) {
          restores[i]();
        }
      },
    };
  }

  /** The joins of the hops being rendered, in FROM order: from the flattened table outwards. */
  private renderedHopJoins(): NavigationJoin[] {
    const rendering = this.renderedHops;

    if (rendering === undefined) {
      return [];
    }

    const joins: NavigationJoin[] = [];

    for (let i = rendering.joinsByHop.length - 1; i >= 0; i--) {
      joins.push(...rendering.joinsByHop[i]);
    }

    return joins;
  }

  /** Every alias the hops being rendered occupy: the hops', their paths' and their navigations'. */
  private renderedHopAliases(): string[] {
    const rendering = this.renderedHops;

    if (rendering === undefined) {
      return [];
    }

    const aliases: string[] = [];

    for (const joins of rendering.joinsByHop) {
      for (const join of joins) {
        aliases.push(join.alias);
      }
    }

    for (const { join } of rendering.navigationJoins) {
      aliases.push(join.alias);
    }

    return aliases;
  }

  /**
   * The WHERE predicates of this flattened collection's levels, beyond its items' own filter: every
   * hop's filters and limits, in the order they apply, then the limits on its items (their filters
   * render with the items' own — see itemWhereCondition). `scope` renders them in the build's
   * parameter sequence.
   */
  private levelPredicates(scope: LevelScope): string[] {
    const predicates: string[] = [];

    for (const [hopIndex, hop] of this.hops.entries()) {
      for (const [constraintIndex, constraint] of hop.constraints.entries()) {
        predicates.push(constraint.where !== undefined
          ? scope.condition(constraint.where, hopIndex)
          : this.rankPredicate(hopIndex, constraint.rank!, hop.constraints.slice(0, constraintIndex), scope));
      }
    }

    for (const [constraintIndex, constraint] of this.itemConstraints.entries()) {
      if (constraint.rank !== undefined) {
        predicates.push(this.rankPredicate(this.hops.length, constraint.rank, this.itemConstraints.slice(0, constraintIndex), scope));
      }
    }

    return predicates;
  }

  /**
   * A limit on one level of this flattened collection (see LevelRank) as a WHERE predicate: the level's
   * row is among the rows the limit keeps. The ranking reads the level and the hops between it and the
   * rows it ranks within, joined under the aliases they render under outside — their filters and limits
   * apply inside, as they do outside — plus every constraint of the level written before the limit, in
   * the limit's order, ties broken by the level's primary key.
   *
   * Where the build is correlated to the collection's parent row (a correlated subquery, a LATERAL:
   * `scope.parentAlias`), the ranking is tied to the ONE row it ranks within — the parent (through
   * the first hop's key to it), or the hop row outside (through the next level's key to it):
   * `pk IN (SELECT pk … WHERE <its key> = <that row's> … ORDER BY … LIMIT n OFFSET m)`, which an index
   * on that foreign key reads (once per parent, when the ranking hangs off the parent). It used to
   * number the rows of every parent with ROW_NUMBER() for each row it was asked about (seconds for a
   * few hundred parents). The set-based aggregations (CTE, temp table) read every parent at once, and
   * number every parent's rows once — ROW_NUMBER() per row ranked within — which a per-row LIMIT there
   * only slows down (4-5x, measured).
   */
  private rankPredicate(level: number, rank: LevelRank, before: readonly LevelConstraint[], scope: LevelScope): string {
    const rendering = this.renderedHops!;
    const levels = this.hops.length;
    const levelAlias = (index: number): string => (index === levels ? scope.itemAlias : rendering.aliases[index]);
    const alias = levelAlias(level);
    const table = level === levels ? this.targetTable : this.hops[level].table;
    const tableSchema = level === levels ? this.targetTableSchema : this.hops[level].tableSchema;
    const schemaName = level === levels ? this.targetTableSchema?.schema : this.hops[level].schema;
    const primaryKey = primaryKeyColumns(tableSchema);
    const itemSource = (source: string): string => (source === this.targetTable || source === this.relationName ? scope.itemAlias : source);

    // The level, then every hop between it and the rows it ranks within, from it outwards
    const from: string[] = [`${quoteTableReference(table, schemaName)} "${alias}"`];
    for (let hopIndex = level - 1; hopIndex > rank.partition; hopIndex--) {
      for (const join of rendering.joinsByHop[hopIndex]) {
        from.push(renderNavigationJoin(join, itemSource));
      }
    }
    for (const { hop, join } of rendering.navigationJoins) {
      if (hop > rank.partition && hop <= level) {
        from.push(renderNavigationJoin(join, itemSource));
      }
    }
    if (level === levels) {
      // The items' navigations: the ones their filters read, and the ones this ranking's order keys read
      const joined = new Set<string>();

      for (const join of [...scope.itemNavigationJoins, ...scope.orderKeyNavigationJoins(rank.orderBy)]) {
        if (!joined.has(join.alias)) {
          joined.add(join.alias);
          from.push(renderNavigationJoin(join, itemSource));
        }
      }
    }

    // The row ranked within: the parent (the first hop's key to it), or a hop (the next level's key)
    const [partitionAlias, partitionKeys, partitionMatches] = rank.partition < 0
      ? [rendering.aliases[0], this.foreignKeys, this.matches]
      : [levelAlias(rank.partition + 1), this.hops[rank.partition].foreignKeys, this.hops[rank.partition].matches];
    const parentAlias = scope.parentAlias;
    const where: string[] = [];

    if (parentAlias === undefined) {
      where.push(...buildLiteralOnlyPredicates(partitionAlias, partitionKeys, partitionMatches));
    } else if (rank.partition < 0) {
      // The rows of the parent the collection correlates to: the collection's own correlation, read by
      // the first hop rendered in here
      where.push(this.foreignKeys.length > 0
        ? buildCollectionCorrelationWhere(rendering.aliases[0], parentAlias, this.foreignKeys, this.matches.length > 0 ? this.matches : ['id'])
        : `"${rendering.aliases[0]}"."${this.foreignKey}" = "${parentAlias}"."id"`);
    } else {
      // The rows of the hop row outside (it is not rendered in here): the join of the next level in to it
      const join = rendering.joinsByHop[rank.partition][0];
      where.push(join.foreignKeys
        .map((fk, index) => `${formatJoinValue(itemSource(join.sourceAlias), fk)} = ${formatJoinValue(join.alias, join.matches[index] || 'id')}`)
        .join(' AND '));
    }

    for (let hopIndex = rank.partition + 1; hopIndex < level; hopIndex++) {
      const constraints = this.hops[hopIndex].constraints;

      for (const [constraintIndex, constraint] of constraints.entries()) {
        where.push(constraint.where !== undefined
          ? scope.condition(constraint.where, hopIndex)
          : this.rankPredicate(hopIndex, constraint.rank!, constraints.slice(0, constraintIndex), scope));
      }
    }

    for (const [constraintIndex, constraint] of before.entries()) {
      where.push(constraint.where !== undefined
        ? scope.condition(constraint.where, level)
        : this.rankPredicate(level, constraint.rank!, before.slice(0, constraintIndex), scope));
    }

    const orderBy = [
      ...rank.orderBy.map(key => `${scope.orderKey(key)} ${key.direction}`),
      ...primaryKey.map(column => `"${alias}"."${column}" ASC`),
    ];
    const whereSQL = where.length > 0 ? `\nWHERE ${where.join(' AND ')}` : '';

    // The navigation path of a ranked HOP — the one its items reach the next level through — renders
    // outside as that hop's path, which the ranking does not join: a step an order key or a filter of the
    // hop reads (`s.curator.name` under `selectMany(s => s.curator.shelves)`) read the step joined outside,
    // one value for every row ranked, and the limit kept the first rows by primary key. A step read in
    // here — and the steps before it — joins from the ranked row (LEFT: a row without it is still ranked)
    if (level < levels) {
      const steps = rendering.pathAliases[level];
      const path = this.hops[level].path;
      const read = [...orderBy, ...where, ...from.slice(1)].join('\n');
      let deepest = -1;

      steps.forEach((step, index) => {
        if (read.includes(`"${step}"`)) {
          deepest = index;
        }
      });

      from.splice(1, 0, ...steps.slice(0, deepest + 1).map((step, index) => renderNavigationJoin({
        alias: step,
        targetTable: path[index].targetTable,
        targetSchema: path[index].targetSchema,
        foreignKeys: path[index].foreignKeys,
        matches: path[index].matches,
        isMandatory: false,
        sourceAlias: index === 0 ? alias : steps[index - 1],
      }, source => source)));
    }

    if (parentAlias !== undefined) {
      // `pk IN (SELECT pk … LIMIT n OFFSET m)`: the key on the left is the level's row outside, the one
      // in the subquery the row the subquery reads under the same alias (row-valued for a composite key)
      const columns = primaryKey.map(column => `"${alias}"."${column}"`);
      const bounds = [
        ...(rank.limit !== undefined ? [`LIMIT ${rank.limit}`] : []),
        ...(rank.offset !== undefined ? [`OFFSET ${rank.offset}`] : []),
      ];

      return `${columns.length === 1 ? columns[0] : `(${columns.join(', ')})`} IN (SELECT ${columns.join(', ')}\n`
        + `FROM ${from.join('\n')}${whereSQL}\nORDER BY ${orderBy.join(', ')}\n${bounds.join(' ')})`;
    }

    const keys = primaryKey.map((column, index) => `"${alias}"."${column}" AS "__pk${index}"`).join(', ');
    const sameRow = primaryKey.map((column, index) => `"__ranked"."__pk${index}" = "${alias}"."${column}"`);
    const partitionBy = partitionKeys.filter(key => !isLiteralKeyPart(key)).map(key => `"${partitionAlias}"."${key}"`);
    const rowNumber = `ROW_NUMBER() OVER (${partitionBy.length > 0 ? `PARTITION BY ${partitionBy.join(', ')} ` : ''}ORDER BY ${orderBy.join(', ')})`;
    const offset = rank.offset ?? 0;
    const kept = [`"__ranked"."__rn" > ${offset}`];
    if (rank.limit !== undefined) {
      kept.push(`"__ranked"."__rn" <= ${offset + rank.limit}`);
    }

    return `EXISTS (SELECT 1 FROM (SELECT ${keys}, ${rowNumber} AS "__rn"\n`
      + `FROM ${from.join('\n')}${whereSQL}) "__ranked"\n`
      + `WHERE ${[...kept, ...sameRow].join(' AND ')})`;
  }

  /**
   * Runs one build under the navigation plan of this collection's item: every reference-navigation
   * path its selector result and its WHERE traverse is joined on its own parent, and the refs of a
   * path that lost its plain alias to another path ending in the same relation name render under a
   * path alias until `build` returns. See NavigationAliasPlan.
   */
  private withNavigationPlan<T>(
    selectorResult: unknown,
    build: (plan: NavigationAliasPlan | undefined) => T,
    enclosingScope?: EnclosingCollectionScope,
    pathAliases?: readonly string[]
  ): T {
    const anchorSchema = this.targetTableSchema ?? this.schemaRegistry?.get(this.targetTable);

    if (anchorSchema === undefined) {
      return build(undefined);
    }

    // Aliases that already mean something in our scope: the hops of the path this collection hangs
    // off (and of a selectMany bridge), which render in — or correlate from — the same scope, and
    // every alias an ENCLOSING row's ref we read renders under (`m.favoriteBook.category` next to
    // our `ln.edition.book.category`: one alias `category`, and the inner join would shadow the
    // outer row — the comparison became the inner row with itself). A navigation of ours by one of
    // those names gets a path alias. The parent's own alias is left to the correlation rules of
    // resolveRefNavigationJoins (the inverse of our own key IS the parent row). Nested in collection
    // subqueries, so are the names the enclosing scope reads rows by — a row outside all of them read by
    // its bare name (EnclosingCollectionScope.outerNames), an alias an enclosing subquery renders — and
    // the aliases our own path renders under (see pathAliasesIn): a navigation named like its table
    // (`k.nt_shelf`) shadowed the OUTER row of that table.
    const reserved = new Set(this.navigationPath.map(step => step.alias));
    for (const alias of this.renderedHopAliases()) {
      reserved.add(alias);
    }
    for (const alias of [...(pathAliases ?? []), ...(enclosingScope?.outerNames ?? []), ...(enclosingScope?.aliases ?? [])]) {
      reserved.add(alias);
    }
    for (const ref of this.getOuterFieldRefs()) {
      const alias = (ref as any).__tableAlias;

      if (typeof alias === 'string' && alias !== '' && alias !== this.sourceTable && !alias.startsWith('__collection_')) {
        reserved.add(alias);
      }
    }
    const plan = new NavigationAliasPlan(anchorSchema, this.targetTable, this.schemaRegistry, this.chainId, reserved.size > 0 ? reserved : undefined);
    const nestedPaths: string[][] = [];
    this.addSelectionToNavigationPlan(selectorResult, plan, nestedPaths);

    const itemWhere = this.itemWhereCondition();
    if (itemWhere) {
      for (const ref of itemWhere.getFieldRefs()) {
        plan.addRef(ref);
      }
    }

    // ORDER BY keys read through our navigations are joined (and aliased) like projected ones
    for (const ref of this.orderByRefs()) {
      plan.addRef(ref);
    }

    // After every ref: at equal depth, a path a field reads keeps the plain alias
    for (const path of nestedPaths) {
      plan.addPath(path);
    }

    const sealed = plan.seal();
    const previous = this.navigationPlan;
    this.navigationPlan = sealed;
    const restore = sealed?.apply();

    try {
      // The collections hanging off a path of our item lateralJoin() opted in probe it where they join it anew
      // (without a schema, lateralJoin() refuses: there is nothing of ours to register then)
      return withProbedPaths(this.chainId, this.targetTable, this.lateralNavigations, () => build(sealed));
    } finally {
      restore?.();
      this.navigationPlan = previous;
    }
  }

  /**
   * Records the navigation paths a selector result traverses — the same values detectNavigationJoins
   * walks: field refs, the refs inside `sql` fragments and nested objects, for a collection nested in
   * the selector the refs by which it correlates to our item, and — with the lowest precedence for a
   * plain alias — the refs by which a subquery of the item reads it. The path such a collection hangs
   * off (when it starts at our item) goes to `nestedPaths`.
   */
  private addSelectionToNavigationPlan(value: unknown, plan: NavigationAliasPlan, nestedPaths: string[][]): void {
    if (value === null || typeof value !== 'object') {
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

    if (value instanceof CollectionQueryBuilder) {
      for (const ref of value.getOuterFieldRefs()) {
        plan.addRef(ref);
      }

      const nestedPath = value.getNavigationPath();

      if (nestedPath.length > 0 && nestedPath[0].sourceAlias === this.targetTable) {
        nestedPaths.push(nestedPath.map(step => step.alias));
      }
      return;
    }

    if (value instanceof Subquery) {
      // A subquery of the item's projection reads our item's navigations through these refs: each
      // is planned — so it reads its own path, not another path's join of the same relation name —
      // with the lowest precedence for a plain alias (see NavigationAliasPlan.addSecondaryRef). Its
      // own properties are no fields to walk
      for (const ref of value.getOuterFieldRefs()) {
        plan.addSecondaryRef(ref);
      }
      return;
    }

    if (Array.isArray(value)) {
      return;
    }

    for (const key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        this.addSelectionToNavigationPlan((value as any)[key], plan, nestedPaths);
      }
    }
  }

  /**
   * The planned hops of the navigation path a nested collection hangs off, or `undefined` when the
   * plan does not cover that path (no plan, or a path that does not start at our item).
   */
  private plannedNestedPath(nestedPath: NavigationJoin[]): NavigationPathNode[] | undefined {
    const plan = this.navigationPlan;

    if (plan === undefined || nestedPath.length === 0 || nestedPath[0].sourceAlias !== this.targetTable) {
      return undefined;
    }

    let node = plan.nodeForPath(nestedPath.map(step => step.alias));

    if (node === undefined) {
      return undefined;
    }

    const nodes: NavigationPathNode[] = [];

    while (node !== undefined) {
      nodes.unshift(node);
      node = node.parent;
    }

    return nodes;
  }

  /**
   * Marks, in `joins` — a list the build in progress made — the joins of the navigations `lateralJoin()`
   * opted in: the last hop of an opted-in path from our item, under the alias the build's navigation plan
   * gives it (its relation name, unless the plan renames it), joined from our table for a reference of the
   * item itself, else from the hop before it (see lateralNavigationJoinOf). Each is replaced by a copy with
   * `lateral` set (join objects are shared with other builds), which every renderer of a collection's joins
   * draws as the LATERAL probe (see renderLateralNavigationJoin).
   */
  private markLateralJoins(joins: NavigationJoin[]): void {
    if (this.lateralNavigations.length === 0) {
      return;
    }

    const probed: Array<{ alias: string; sourceAlias: string }> = [];

    for (const path of this.lateralNavigations) {
      const join = lateralNavigationJoinOf(path, this.navigationPlan, this.targetTable);

      if (join !== undefined) {
        probed.push(join);
      }
    }

    for (let i = 0; i < joins.length; i++) {
      const join = joins[i];

      if (probed.some(probe => probe.alias === join.alias && probe.sourceAlias === join.sourceAlias)) {
        joins[i] = { ...join, lateral: true };
      }
    }
  }

  /**
   * Detect navigation property references in the selected fields and add necessary JOINs
   * This supports multi-level navigation like p.task.level.createdBy.username
   */
  private detectNavigationJoins(
    selection: any,
    joins: NavigationJoin[],
    currentSourceAlias: string,
    currentSchema: TableSchema,
    nestedCorrelationRefs?: FieldRef[]
  ): void {
    if (!selection || typeof selection !== 'object') {
      return;
    }

    // Collect all table aliases referenced in the selection
    const allTableAliases = new Set<string>();
    // Aliases already joined — kept in step with `joins` so membership is O(1) instead of a
    // `joins.some(...)` scan per field ref (a wide projection asks this for every field)
    const joinedAliases = new Set<string>();
    for (const join of joins) {
      joinedAliases.add(join.alias);
    }

    // Helper to collect from a single selection
    const collectFromSelection = (sel: any): void => {
      if (!sel || typeof sel !== 'object') {
        return;
      }

      // Handle single FieldRef
      if ('__tableAlias' in sel && '__dbColumnName' in sel) {
        this.addNavigationJoinForFieldRef(sel, joins, currentSourceAlias, currentSchema, allTableAliases, joinedAliases);
        return;
      }

      // An `sql` expression on its own — an aggregate's argument (`max(l => sql\`…${l.book.name}…\`)`)
      // or a scalar selection: the navigations it reads are joined like a projected field's. Its
      // own properties were walked as if they were fields, and the navigation left unjoined
      if (sel instanceof SqlFragment) {
        for (const fieldRef of sel.getFieldRefs()) {
          this.addNavigationJoinForFieldRef(fieldRef, joins, currentSourceAlias, currentSchema, allTableAliases, joinedAliases);
        }
        return;
      }

      // Handle object with multiple fields
      // Own enumerable keys only (the set Object.entries walks), without allocating the pairs:
      // a wide collection projection runs this for every field on every build.
      for (const key in sel) {
        if (!Object.prototype.hasOwnProperty.call(sel, key)) {
          continue;
        }
        const value = sel[key];
        if (value && typeof value === 'object' && '__tableAlias' in value && '__dbColumnName' in value) {
          // This is a FieldRef with a table alias
          this.addNavigationJoinForFieldRef(value, joins, currentSourceAlias, currentSchema, allTableAliases, joinedAliases);
        } else if (value instanceof SqlFragment) {
          // SqlFragment may contain navigation property references
          const fieldRefs = value.getFieldRefs();
          for (const fieldRef of fieldRefs) {
            this.addNavigationJoinForFieldRef(fieldRef, joins, currentSourceAlias, currentSchema, allTableAliases, joinedAliases);
          }
        } else if (value instanceof CollectionQueryBuilder) {
          // A nested collection that was reached via a reference chain (e.g.
          // `cdc.discountCode!.discount!.discountProducts`) carries the chain as its
          // navigationPath. The nested aggregation will correlate on the last alias's
          // PK (e.g. `discount.id`), so the outer collection must emit those joins
          // in its own FROM for the correlation to resolve.
          const nestedPath = value.getNavigationPath();
          // Under a navigation plan each hop joins under its planned alias, on its own parent: a
          // hop named like another path's hop must not reuse that path's join
          const plannedPath = this.plannedNestedPath(nestedPath);
          for (let i = 0; i < nestedPath.length; i++) {
            const planned = plannedPath?.[i];
            const step = planned === undefined || (planned.alias === nestedPath[i].alias && this.navigationPlan!.parentAliasOf(planned) === nestedPath[i].sourceAlias)
              ? nestedPath[i]
              : { ...nestedPath[i], alias: planned.alias, sourceAlias: this.navigationPlan!.parentAliasOf(planned) };
            if (!joinedAliases.has(step.alias)) {
              joins.push(step);
              joinedAliases.add(step.alias);
            }
          }
          // Its WHERE, projection or ORDER BY may also correlate to OUR item through one of our
          // navigations (`line.reader.passes.where(p => eq(line.book.genre.lendable, true))`):
          // that subquery renders `"genre"."lendable"`, leaves the ref to us as foreign, and relies
          // on this FROM to bind it. getOuterFieldRefs() reports exactly its foreign refs; the
          // caller resolves the ones that are ours under the same rules as our own WHERE.
          nestedCorrelationRefs?.push(...value.getOuterFieldRefs());
        } else if (value instanceof Subquery) {
          // A projected subquery correlates to our item as a nested collection does: the navigations
          // of our item it reads are joined here (its own properties are no fields to walk)
          nestedCorrelationRefs?.push(...value.getOuterFieldRefs());
        } else if (value && typeof value === 'object' && !Array.isArray(value)) {
          // Recursively check nested objects
          collectFromSelection(value);
        }
      }
    };

    // First pass: collect all table aliases
    collectFromSelection(selection);

    // Second pass: resolve all navigation joins by finding the correct path through schemas
    if (allTableAliases.size > 0) {
      this.resolveNavigationJoins(allTableAliases, joins, currentSchema, joinedAliases);
    }
  }

  /**
   * Add a navigation JOIN for a FieldRef if it references a related table
   * Handles multi-level navigation by recursively resolving the join chain
   */
  /**
   * The joins required by REFERENCE navigations inside this collection's OWN where-condition,
   * e.g. `shelves.where(s => eq(s.city!.name, 'Rural'))`.
   *
   * Navigation joins used to be derived from SELECTORS only, which left a where-navigated
   * alias unjoined. Both collection render paths need this and neither can rely on the other:
   * an `exists()` aggregation has no selector at all, and a collection in a PROJECTION has one
   * that says nothing about the where-clause. Emitting it in one place is what keeps the two
   * paths answering the same question — the projection path previously bound such an alias to
   * whatever the OUTER query happened to have joined under that name (silently wrong under
   * `lateral`) or failed with `missing FROM-clause entry` when it had not.
   *
   * `correlationAlias` is the parent's alias in the collection's implicit correlation; a
   * navigation of ours named the same would shadow it, which cannot be rendered.
   */
  private resolveWhereNavigationJoins(correlationAlias: string): NavigationJoin[] {
    const itemWhere = this.itemWhereCondition();

    if (!itemWhere) {
      return [];
    }

    return this.resolveRefNavigationJoins(itemWhere.getFieldRefs(), correlationAlias);
  }

  /**
   * The joins THIS collection's FROM needs for `refs`: the reference navigations of ours they
   * traverse. Serves our own WHERE and the correlations by which collections nested in our
   * selector reach our item (see detectNavigationJoins) — those subqueries leave such refs to us
   * as foreign, so without this the alias renders unjoined. One resolver, so both obey the same
   * alias rules below.
   */
  private resolveRefNavigationJoins(refs: readonly FieldRef[], correlationAlias: string): NavigationJoin[] {
    if (refs.length === 0) {
      return [];
    }

    const targetSchema = this.schemaRegistry?.get(this.targetTable);

    if (!targetSchema) {
      return [];
    }

    const alreadyJoined = new Set<string>([
      ...this.navigationPath.map(nav => nav.alias),
      ...this.renderedHopAliases(),
    ]);
    const whereJoins: NavigationJoin[] = [];
    const whereAliases = new Set<string>();

    for (const ref of refs) {
      const refAlias = (ref as any)?.__tableAlias as string | undefined;

      // Correlations to the enclosing row are filtered inside `addNavigationJoinForFieldRef` —
      // the choke point shared with the selector loops. Direct columns of the target arrive
      // under the `__collection_<table>__` marker or the bare table name; neither needs a join.
      if (!refAlias || refAlias === this.targetTable || refAlias.startsWith('__collection_') || alreadyJoined.has(refAlias)) {
        continue;
      }
      this.addNavigationJoinForFieldRef(ref, whereJoins, this.targetTable, targetSchema, whereAliases);
    }

    if (whereAliases.size > 0) {
      this.resolveNavigationJoins(whereAliases, whereJoins, targetSchema);
    }

    // A navigation of ours named like the collection's PARENT needs care: the collection's
    // correlation to that parent is implicit and always present, so both want one alias.
    //
    // Whether that is a problem depends on whether the navigation is the INVERSE of the
    // collection's own foreign key:
    //
    // - Same key pair (`userEshop.cards` correlating on `card.user_id = user_eshop.id`, and
    //   the card's own `userEshop` navigation joining on exactly that) — the navigation IS
    //   the parent row. The join would be the identity, so it is dropped and the alias keeps
    //   denoting the parent, which is what the reference meant. Rendering the join instead
    //   would shadow the correlation and detach every child from its parent.
    // - A DIFFERENT key pair — the navigation points at another row of the parent's table, so
    //   the alias would have to mean two things at once. That cannot be rendered; refuse it.
    const sameKeys = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean => {
      const left = a ?? [];
      const right = b ?? [];

      return left.length === right.length && left.every((key, index) => key === right[index]);
    };
    const inverseOfCollectionKey = (nav: NavigationJoin): boolean =>
      sameKeys(nav.foreignKeys, this.foreignKeys) && sameKeys(nav.matches, this.matches);

    const clashing = whereJoins.filter(nav => nav.alias === correlationAlias);
    assertNoCorrelatedAliasShadowing(
      this.targetTable,
      [correlationAlias],
      new Set(clashing.filter(nav => !inverseOfCollectionKey(nav)).map(nav => nav.alias))
    );

    return whereJoins.filter(nav => !alreadyJoined.has(nav.alias) && nav.alias !== correlationAlias);
  }

  private addNavigationJoinForFieldRef(
    fieldRef: any,
    joins: NavigationJoin[],
    sourceAlias: string,
    sourceSchema: TableSchema,
    allTableAliases: Set<string>,
    joinedAliases?: Set<string>
  ): void {
    if (!fieldRef || typeof fieldRef !== 'object' || !('__tableAlias' in fieldRef)) {
      return;
    }

    // A ref stamped by ANOTHER chain was minted by an enclosing query — the root, or an
    // enclosing collection — not by this collection: it is a correlation to the outer row,
    // which the outer query already has in scope. Refs this builder mints carry OUR chain id
    // (marker-aliased columns AND navigation traversals alike), so this separates
    // `s.library.name` (ours: join it) from `l.name` (outer: leave it) even though both render
    // under the alias `library`. Joining the latter pulls a second copy of the outer table
    // into the subquery and binds the correlation to it, which silently compares the wrong row.
    // Collection rows used to carry NO id, which made a ref reached through an enclosing
    // COLLECTION's item look like ours — see chainId.
    //
    // Guarded HERE rather than at each caller because this method is the single choke point
    // through which the WHERE loop and all three selector loops resolve a ref into a join.
    // See isForeignChainRef.
    if (isForeignChainRef(fieldRef, this.chainId)) {
      return;
    }

    const tableAlias = fieldRef.__tableAlias as string;

    // If this references the target table directly, no join needed
    if (!tableAlias || tableAlias === this.targetTable) {
      return;
    }

    // A path of the build's navigation plan: its ancestors' aliases, then its own — the order the
    // branch below records `__navigationAliases` and `__tableAlias` in. Only a hop of the collection's
    // own table is joined right away; a deeper one waits for its parent (resolveNavigationJoins).
    const planned = this.navigationPlan?.nodeOf(fieldRef);
    if (planned !== undefined) {
      for (let i = 1; i < planned.collectOrder.length; i++) {
        allTableAliases.add(planned.collectOrder[i]);
      }
      allTableAliases.add(planned.alias);

      if (planned.parent === undefined && !(joinedAliases !== undefined ? joinedAliases.has(planned.alias) : joins.some(j => j.alias === planned.alias))) {
        this.addNavigationJoin(planned.alias, planned.relation, joins, sourceAlias, joinedAliases);
      }
      return;
    }

    // Seed the chain the projection ACTUALLY navigated, not just its terminal alias.
    // Without this, a projection that names only the deep leaf (e.g. `oi.productPrice.product.category.name`
    // with no sibling scalar off `productPrice` / `product`) leaves the intermediates out of
    // `allTableAliases` entirely, so resolveNavigationJoins' direct-relation phase has nothing to
    // anchor on and falls through to the name-based schema-graph BFS - which happily reaches
    // `category` one hop sooner through an unrelated same-table FK (`loan.featured_book_id`)
    // and silently returns another row's data.
    // This is the same `__navigationAliases` signal QueryBuilder.collectTableAliasesFromSelection,
    // GroupedQueryBuilder and DbContext already consume, and the same treatment nested
    // CollectionQueryBuilder values already get in detectNavigationJoins.
    if (Array.isArray(fieldRef.__navigationAliases)) {
      for (const navAlias of fieldRef.__navigationAliases) {
        if (navAlias && navAlias !== this.targetTable) {
          allTableAliases.add(navAlias);
        }
      }
    }

    // Collect this table alias for later resolution
    allTableAliases.add(tableAlias);

    // Check if we already have this join
    if (joinedAliases !== undefined ? joinedAliases.has(tableAlias) : joins.some(j => j.alias === tableAlias)) {
      return;
    }

    // Find the relation in the current schema
    const relation = sourceSchema.relations?.[tableAlias];
    if (relation && relation.type === 'one') {
      this.addNavigationJoin(tableAlias, relation, joins, sourceAlias, joinedAliases);
    }
  }

  /**
   * Add a navigation join and return the target schema
   */
  private addNavigationJoin(
    alias: string,
    relation: any,
    joins: NavigationJoin[],
    sourceAlias: string,
    joinedAliases?: Set<string>
  ): TableSchema | undefined {
    // Check if already added
    if (joinedAliases !== undefined ? joinedAliases.has(alias) : joins.some(j => j.alias === alias)) {
      return undefined;
    }
    joinedAliases?.add(alias);

    // Get the target table schema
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

    // Build the join info
    const foreignKeys = relation.foreignKeys || [relation.foreignKey || ''];
    const matches = relation.matches || ['id'];  // Default to 'id' as the PK

    joins.push({
      alias,
      targetTable: relation.targetTable,
      targetSchema: targetSchemaName,
      foreignKeys,
      matches,
      isMandatory: relation.isMandatory ?? false,
      sourceAlias,
    });

    return targetSchema;
  }

  /**
   * Resolve all navigation joins by finding the correct path through the schema graph
   * This handles multi-level navigation like task.level.createdBy
   */
  private resolveNavigationJoins(
    allTableAliases: Set<string>,
    joins: NavigationJoin[],
    startSchema: TableSchema,
    joinedAliases?: Set<string>
  ): void {
    // Aliases already joined, kept in step with `joins` (O(1) membership; the caller may hand
    // in the set it maintained while collecting the field refs)
    if (joinedAliases === undefined) {
      joinedAliases = new Set<string>();
      for (const join of joins) {
        joinedAliases.add(join.alias);
      }
    }

    // Keep resolving until we've resolved all aliases or can't make progress
    // Fast path: every referenced alias is already joined (direct relations of the target table
    // were added while the field refs were collected) — the loop below would only mark them.
    let allJoined = true;
    for (const alias of allTableAliases) {
      if (!joinedAliases.has(alias)) {
        allJoined = false;
        break;
      }
    }
    if (allJoined) {
      return;
    }

    let resolved = new Set<string>();
    let lastResolvedCount = -1;
    let maxIterations = 100; // Prevent infinite loops

    while (resolved.size < allTableAliases.size && resolved.size !== lastResolvedCount && maxIterations-- > 0) {
      lastResolvedCount = resolved.size;

      // Build a map of already joined schemas for path resolution
      const joinedSchemas = new Map<string, TableSchema>();
      joinedSchemas.set(this.targetTable, startSchema);

      for (const join of joins) {
        let schema: TableSchema | undefined;
        if (this.schemaRegistry) {
          schema = this.schemaRegistry.get(join.targetTable);
        }
        if (schema) {
          joinedSchemas.set(join.alias, schema);
        }
      }

      // PHASE 1 - direct relation lookups, run to a FIXPOINT.
      // A join added here immediately becomes an anchor candidate for the remaining aliases in
      // this very pass, so a parent that is itself several hops away from the root (e.g.
      // loan -> edition -> book) can still anchor its own children. Without the
      // fixpoint those children never see their real parent (joinedSchemas was snapshotted before
      // the parent was joined) and fall through to the BFS below, which anchors them on whatever
      // other relation happens to point at the same table - e.g.
      // loan.featured_book_id -> book - silently returning another row's data.
      let progressed = true;

      // Termination (why no maxIterations guard is needed here, unlike every other loop in this
      // file): `progressed` is only ever set on a path that also adds a NEW alias to `resolved`
      // - every other path `continue`s - so `resolved` grows strictly monotonically and is
      // bounded above by `allTableAliases.size`. The loop therefore runs at most
      // `allTableAliases.size + 1` times.
      while (progressed) {
        progressed = false;

        for (const alias of allTableAliases) {
          if (resolved.has(alias)) {
            continue;
          }

          if (joinedAliases.has(alias)) {
            resolved.add(alias);
            continue;
          }

          // A path of the build's navigation plan hangs off its OWN parent, once that is joined —
          // never off whichever joined table happens to have a relation of the same name
          const planned = this.navigationPlan?.nodeForAlias(alias);
          if (planned !== undefined) {
            const parentAlias = this.navigationPlan!.parentAliasOf(planned);

            if (planned.parent === undefined || joinedSchemas.has(parentAlias)) {
              const targetSchema = this.addNavigationJoin(alias, planned.relation, joins, parentAlias, joinedAliases);
              if (targetSchema) {
                joinedSchemas.set(alias, targetSchema);
              }

              resolved.add(alias);
              progressed = true;
            }
            continue;
          }

          // Look for this alias in any of the already joined schemas (direct lookup)
          for (const [schemaAlias, schema] of joinedSchemas) {
            const relation = schema.relations?.[alias];
            if (!relation || relation.type !== 'one') {
              continue;
            }

            const targetSchema = this.addNavigationJoin(alias, relation, joins, schemaAlias, joinedAliases);
            if (targetSchema) {
              // Keep the anchor map current so the alias we just joined can serve as the
              // source for further direct lookups in the next fixpoint round
              joinedSchemas.set(alias, targetSchema);
            }

            resolved.add(alias);
            progressed = true;
            break;
          }
        }
      }

      // PHASE 2 - only aliases with no direct relation path at all fall back to the transitive
      // schema-graph BFS, which searches by relation NAME and therefore cannot tell which of
      // several relations pointing at the same table the projection actually meant
      for (const alias of allTableAliases) {
        // A planned path is anchored on its own parent or not at all — never by name
        if (resolved.has(alias) || !this.schemaRegistry || this.navigationPlan?.nodeForAlias(alias) !== undefined) {
          continue;
        }

        const path = this.findNavigationPath(alias, joinedSchemas, startSchema);
        if (path.length === 0) {
          continue;
        }

        // Add all intermediate joins
        for (const step of path) {
          if (!joinedAliases.has(step.alias)) {
            const stepSchema = this.addNavigationJoin(step.alias, step.relation, joins, step.sourceAlias, joinedAliases);
            if (stepSchema) {
              joinedSchemas.set(step.alias, stepSchema);
            }
          }
        }

        resolved.add(alias);
      }
    }
  }

  /**
   * Find a path from already-joined schemas to the target alias
   * Uses BFS to find the shortest path through the schema graph
   */
  private findNavigationPath(
    targetAlias: string,
    joinedSchemas: Map<string, TableSchema>,
    _startSchema: TableSchema
  ): Array<{ alias: string; relation: any; sourceAlias: string }> {
    if (!this.schemaRegistry) {
      return [];
    }

    // Memoised per registry — the BFS below depends only on the target alias and the ORDERED
    // joined alias→table pairs (order decides which of several equal-length paths wins), so
    // the same query shape resolves to the same path on every build. See NavigationPathCache.
    // Built by concatenation over the map (no spread / map / join allocations — this runs on every
    // build of every projection that reaches an alias through a second hop)
    let signature = targetAlias + '|';
    for (const [alias, schema] of joinedSchemas) {
      signature += alias + ':' + (schema.schema ?? '') + '.' + schema.name + ',';
    }

    return NavigationPathCache.getOrBuild(
      this.schemaRegistry,
      signature,
      () => this.computeNavigationPath(targetAlias, joinedSchemas),
    );
  }

  /** The uncached BFS behind {@link findNavigationPath}. */
  private computeNavigationPath(
    targetAlias: string,
    joinedSchemas: Map<string, TableSchema>
  ): Array<{ alias: string; relation: any; sourceAlias: string }> {
    if (!this.schemaRegistry) {
      return [];
    }

    // BFS to find path from any joined schema to the target alias
    const queue: Array<{
      schemaAlias: string;
      schema: TableSchema;
      path: Array<{ alias: string; relation: any; sourceAlias: string }>;
    }> = [];

    // Start from all currently joined schemas
    for (const [schemaAlias, schema] of joinedSchemas) {
      queue.push({ schemaAlias, schema, path: [] });
    }

    const visited = new Set<string>();
    for (const [alias] of joinedSchemas) {
      visited.add(alias);
    }

    while (queue.length > 0) {
      const { schemaAlias, schema, path } = queue.shift()!;

      if (!schema.relations) {
        continue;
      }

      for (const [relName, relConfig] of Object.entries(schema.relations)) {
        if (relConfig.type !== 'one') {
          continue; // Only follow reference (one-to-one/many-to-one) relations
        }

        if (visited.has(relName)) {
          continue;
        }

        const newPath = [...path, { alias: relName, relation: relConfig, sourceAlias: schemaAlias }];

        // Found the target!
        if (relName === targetAlias) {
          return newPath;
        }

        // Continue searching through this relation's schema
        visited.add(relName);
        const nextSchema = this.schemaRegistry.get(relConfig.targetTable);
        if (nextSchema) {
          queue.push({ schemaAlias: relName, schema: nextSchema, path: newPath });
        }
      }
    }

    return []; // No path found
  }

  /**
   * Build CTE for this collection query
   * Now delegates to collection strategy pattern
   * Returns full CollectionAggregationResult for strategies that need special handling (like LATERAL)
   */
  /**
   * @param joinOwnPath Set by the enclosing builder when it renders the last hop of the navigation
   *   path this collection hangs off under another alias than that hop's relation name (another path
   *   of the enclosing scope owns the name). The LATERAL correlated-subquery form then joins the path
   *   inside its own subquery, as the LATERAL-join form always does, instead of binding to the
   *   enclosing scope's join of that name — which would be the other path's row.
   */
  buildCTE(context: QueryContext, client?: DatabaseClient, parentIds?: any[], joinOwnPath?: boolean): { sql: string; params: any[]; isCTE?: boolean; joinClause?: string; selectExpression?: string; tableName?: string; memoId?: number } {
    // The user's selector is evaluated once per builder (see evaluateSelector). Downstream steps
    // (field collection, aggregate-expression discovery, navigation-join detection) all
    // need to walk the same selection, and re-invoking the selector is expensive
    // (rebuilds proxy mocks and any nested CollectionQueryBuilder instances).
    const selectorResult = this.evaluateSelector();

    return this.withEnclosingRowAliases(context.lateralTableAliasMap, context.collectionScope, () =>
      this.withRenderedHops(context.lateralTableAliasMap, context.collectionScope, () =>
        this.withNavigationPlan(selectorResult, () => this.buildCTEBody(context, client, parentIds, selectorResult, joinOwnPath === true), context.collectionScope)));
  }

  /**
   * A collection this one's projection aggregates, checked: at the top level of the projection of the
   * collection a selectMany() selector returned, a collection of a row the items were flattened
   * through (a hop's row: `s => s.books.select(b => ({ n: s.visibleBooks.count() }))`) is refused — a
   * nested aggregation correlates to the item's own row, and bound the hop's collection to another row
   * (the enclosing query's row of that table: silently wrong) or to none (`invalid reference to
   * FROM-clause entry`); a `sql` fragment of that projection reads the hop's row (see
   * EnclosingCollectionScope.hopRows). Every collection in that projection must be one it may read (see
   * assertOfProjectedRows).
   */
  private assertProjectable(field: CollectionQueryBuilder<any>, scope: EnclosingCollectionScope): void {
    const projection = scope.projection;

    if (field.mintedBy !== undefined && scope.hopRows.has(field.mintedBy) && projection?.nested === undefined) {
      throw new Error(
        `The projection of the items of "${projection?.relation ?? this.itemRelationName ?? this.relationName}" flattened by selectMany() `
        + `reads "${field.relationName}", a collection of a row they were flattened through: it is not aggregated per flattened item. `
        + `Count it in a sql fragment of this projection instead (sql\`\${<row>.${field.relationName}.count()}\`), which reads that row, `
        + 'or read it outside selectMany().'
      );
    }

    CollectionQueryBuilder.assertOfProjectedRows(field, scope);
  }

  /**
   * Refuses, in the projection of the collection a selectMany() selector returned (new in 1.0.11, see
   * EnclosingCollectionScope.projection), a collection of a row the aggregation there is not correlated
   * to:
   *
   * - of a row outside the flattening — the OUTER row's (`s => s.books.select(b => ({ n: l.crates.count() }))`):
   *   the CTE and temp-table strategies read it as some other row, or as none;
   * - inside a collection nested in that projection, of any row but that collection's own items — the
   *   flattened item's (`b.reviews.select(r => ({ n: b.reviews.count() }))`), a hop's row: under the CTE
   *   strategy the nested aggregation is a statement apart from them, and counted another row's.
   *
   * Each message names a form that works.
   */
  private static assertOfProjectedRows(collection: CollectionQueryBuilder<any>, scope: EnclosingCollectionScope | undefined): void {
    const projection = scope?.projection;
    const chain = collection.mintedChainId;

    if (projection === undefined || (chain !== undefined && projection.chains.has(chain))) {
      return;
    }

    const name = collection.relationName;
    const place = projection.nested === undefined
      ? `the items of "${projection.relation}" flattened by selectMany()`
      : `"${projection.nested}" inside the projection of the items of "${projection.relation}" flattened by selectMany()`;
    const rule = projection.nested === undefined
      ? 'it may read collections of the flattened items only'
      : 'a collection nested there may read collections of its own items only';

    if (collection.mintedBy !== undefined && scope!.hopRows.has(collection.mintedBy)) {
      throw new Error(
        `The projection of ${place} reads "${name}", a collection of a row the flattened items were flattened through: ${rule}. `
        + `Read "${name}" outside selectMany(), next to the flattened list.`
      );
    }

    if (chain !== undefined && chain === projection.flattenedChain) {
      throw new Error(
        `The projection of ${place} reads "${name}", a collection of the flattened items: ${rule}. `
        + `Read "${name}" in the projection of the items of "${projection.relation}" itself.`
      );
    }

    throw new Error(
      `The projection of ${place} reads "${name}", a collection of a row outside the flattening: ${rule}. `
      + `Read "${name}" outside selectMany(), next to the flattened list.`
    );
  }

  /**
   * Whether the enclosing scope of a collection renders the last hop of the navigation path the
   * collection hangs off under another alias than its relation name (see buildCTE's `joinOwnPath`).
   * `plan` is the enclosing build's navigation plan and `anchorAlias` the alias its paths start from.
   */
  static pathRenamedIn(collection: CollectionQueryBuilder<any>, plan: NavigationAliasPlan | undefined, anchorAlias: string): boolean {
    const path = collection.navigationPath;

    if (plan === undefined || path.length === 0 || path[0].sourceAlias !== anchorAlias) {
      return false;
    }

    const node = plan.nodeForPath(path.map(step => step.alias));

    return node !== undefined && node.alias !== path[path.length - 1].alias;
  }

  /** The body of {@link buildCTE}, run under the navigation plan of the collection's item. */
  private buildCTEBody(
    context: QueryContext,
    client: DatabaseClient | undefined,
    parentIds: any[] | undefined,
    selectorResult: any,
    joinOwnPath: boolean
  ): { sql: string; params: any[]; isCTE?: boolean; joinClause?: string; selectExpression?: string; tableName?: string; memoId?: number } {
    // Determine strategy type - default to 'lateral' if not specified. A temp-table collection needs
    // its parents' ids fetched first (executeWithTempTables); rendered inside one statement —
    // countOver(), prepare(), a UNION leg, a future — it takes the CTE form, which is the very
    // aggregation the temp-table strategy runs, over every parent (the temp-table strategy's
    // promise used to land in the SQL as a join to a CTE nobody declared). A collection that reads
    // its enclosing row beyond the relation key (see getOuterFieldRefs) cannot be aggregated apart
    // from that row, which is what the CTE and temp-table strategies do: it renders as LATERAL — and so
    // does one that projects a window value (see rendersLateral).
    const configuredStrategy: CollectionStrategyType = context.collectionStrategy || 'lateral';
    const requestedStrategy: CollectionStrategyType = configuredStrategy === 'temptable' && parentIds === undefined ? 'cte' : configuredStrategy;
    const strategyType: CollectionStrategyType = requestedStrategy !== 'lateral' && this.rendersLateral()
      ? 'lateral'
      : requestedStrategy;
    const strategy = CollectionStrategyFactory.getStrategy(strategyType);

    // For LATERAL strategy, reserve the counter early and register the table alias
    // This allows nested collections to reference this collection's aliased table
    let reservedCounter: number | undefined;
    let previousTableAlias: string | undefined;  // For restoring after build
    let hadPreviousEntry = false;
    if (strategyType === 'lateral') {
      reservedCounter = context.cteCounter++;
      const lateralAlias = `lateral_${reservedCounter}`;
      const innerTableAlias = `${lateralAlias}_${this.relationName}`;

      // Initialize the map if needed
      if (!context.lateralTableAliasMap) {
        context.lateralTableAliasMap = new Map();
      }
      // Save previous value (if any) so we can restore it after building
      // This prevents sibling collections from seeing each other's aliases
      hadPreviousEntry = context.lateralTableAliasMap.has(this.targetTable);
      previousTableAlias = context.lateralTableAliasMap.get(this.targetTable);
      // Register this collection's table alias for nested collections to reference
      context.lateralTableAliasMap.set(this.targetTable, innerTableAlias);
    }

    // What our filters and our projection see of us (see EnclosingCollectionScope): our items render
    // under the lateral's inner alias (else under our table's own name), our hops' rows under their aliases
    const itemAlias = strategyType === 'lateral' ? `lateral_${reservedCounter}_${this.relationName}` : this.targetTable;
    const scope = this.enclosedScope(context.collectionScope, itemAlias, undefined, true);
    // The projection of the collection a selectMany() selector returned (see innerProjection) reads
    // collections of the flattened items only, and a collection nested in it those of its own items
    // (see assertOfProjectedRows)
    const projectionScope: EnclosingCollectionScope = this.innerProjection
      ? { ...scope, projection: { relation: this.itemRelationName ?? this.relationName, flattenedChain: this.chainId, chains: new Set([this.chainId]) } }
      : scope;

    // Build selected fields configuration (supports nested objects)
    const selectedFieldConfigs: SelectedField[] = [];
    const localParams: any[] = [];

    // A literal of the item's projection. Typed from its JS type when the items are read as columns
    // (a CTE body) or aggregated into a native array (toNumberList / toStringList): untyped, the
    // array of a literal `7` aggregated as text[], and the JSON of a CTE body's items held '7'
    const typedLiterals = context.typedLiterals === true || this.flattenResultType !== undefined;
    const literalExpression = (value: unknown): string => {
      const start = context.allParams.length;
      const literalContext = { paramCounter: context.paramCounter, allParams: context.allParams, typedLiterals };
      const expression = projectionLiteralSql(value, literalContext);
      context.paramCounter = literalContext.paramCounter;
      localParams.push(...context.allParams.slice(start));

      return expression;
    };

    // Helper function to check if a value is a plain object (not FieldRef, SqlFragment, etc.)
    const isPlainObject = (val: any): boolean => {
      return typeof val === 'object' &&
        val !== null &&
        !('__dbColumnName' in val) &&
        !(val instanceof SqlFragment) &&
        !Array.isArray(val) &&
        val.constructor === Object;
    };

    // Helper function to recursively process fields and build SelectedField structures
    const collectionMarkerAlias = `__collection_${this.targetTable}__`;
    const processField = (alias: string, field: any): SelectedField => {
      if (field instanceof SqlFragment) {
        // SQL Fragment - build the SQL expression
        const sqlBuildContext = {
          paramCounter: context.paramCounter,
          params: context.allParams,
          placeholders: context.placeholders,  // Pass placeholders for prepared statements
          // Thread the lateral alias scope into fragments: an EXISTS collection
          // rendered inside this lateral must anchor its λ-root on the lateral's
          // generated alias (see CollectionQueryBuilder.buildSql rootAnchor).
          lateralTableAliasMap: context.lateralTableAliasMap,
          // A subquery in the item's projection reads the statement's CTEs by name
          hoistedCteNames: context.hoistedCteNames,
          collectionScope: projectionScope,
        };
        const fragmentSql = field.buildSql(sqlBuildContext);
        context.paramCounter = sqlBuildContext.paramCounter;
        // Its `mapWith` reads the item's value back, as it does in a root projection
        return { alias, expression: fragmentSql, mapper: fragmentReadMapper(field) };
      } else if (field instanceof Subquery) {
        // A subquery of the item's projection (`db.t.where(… p.col …).asSubquery('scalar')`): rendered in
        // parentheses in our parameter sequence, as a fragment interpolating it renders. It used to fall
        // through to the literal path — bound as a parameter, the item read back the serialized Subquery
        const subqueryContext: SqlBuildContext = {
          paramCounter: context.paramCounter,
          params: context.allParams,
          placeholders: context.placeholders,
          lateralTableAliasMap: context.lateralTableAliasMap,
          hoistedCteNames: context.hoistedCteNames,
          collectionScope: scope,
        };
        const subquerySql = field.buildSql(subqueryContext);
        context.paramCounter = subqueryContext.paramCounter;

        return { alias, expression: `(${subquerySql})` };
      } else if (field instanceof CollectionQueryBuilder) {
        this.assertProjectable(field, projectionScope);
        // Nested collection query builder, built as a subquery of this one. Inside a temp-table
        // aggregation — a statement of its own, with no WITH list of its enclosing query — it
        // renders as LATERAL, which needs nothing outside the aggregation's own FROM.
        // Inside a LATERAL collection it is LATERAL too: its aggregate joins back on this
        // collection's table, which is visible there only under the lateral's alias.
        const nestedCtx: QueryContext = {
          ...context,
          cteCounter: context.cteCounter,
          collectionStrategy: strategyType === 'cte' ? 'cte' : 'lateral',
          collectionScope: projectionScope,
        };
        const nestedResult = field.buildCTE(nestedCtx, client, undefined, CollectionQueryBuilder.pathRenamedIn(field, this.navigationPlan, this.targetTable));
        // Sync both counters back - cteCounter for CTE naming, paramCounter for parameter numbering
        context.cteCounter = nestedCtx.cteCounter;
        context.paramCounter = nestedCtx.paramCounter;

        // For CTE/LATERAL strategy, we need to track the nested join
        // The nested aggregation needs to be joined in the outer collection's subquery
        // However, correlated subqueries (used for toNumberList, etc.) don't need joins -
        // they are embedded directly in the SELECT expression
        if (nestedResult.tableName && (nestedResult.isCTE || nestedResult.joinClause)) {
          let nestedJoinClause: string;

          if (nestedResult.isCTE) {
            // CTE strategy: join by parent_id. When the nested collection was reached
            // through a reference chain (e.g. `cdc.discountCode!.discount!.discountProducts`),
            // the CTE aggregates on the chain's terminal PK (here `discount.id`), not on
            // the outer collection's own PK — and the outer's target table may not even
            // have an `id` column (junction tables like `cart_discount_codes`). The
            // intermediate joins are emitted into the outer's FROM via detectNavigationJoins
            // picking up the nested path.
            // The CTE groups by the nested collection's foreign key, i.e. by its PARENT's principal
            // key column (`withPrincipalKey`, `id` by default)
            const nestedPath = field.getNavigationPath();
            const parentKey = field.getParentKeyColumn();
            if (nestedPath.length > 0) {
              const lastStep = nestedPath[nestedPath.length - 1];
              // The alias detectNavigationJoins joined the path's last hop under
              const plannedPath = this.plannedNestedPath(nestedPath);
              const lastAlias = plannedPath !== undefined ? plannedPath[plannedPath.length - 1].alias : lastStep.alias;
              nestedJoinClause = `LEFT JOIN "${nestedResult.tableName}" ON "${lastAlias}"."${parentKey}" = "${nestedResult.tableName}".parent_id`;
            } else {
              nestedJoinClause = `LEFT JOIN "${nestedResult.tableName}" ON "${this.targetTable}"."${parentKey}" = "${nestedResult.tableName}".parent_id`;
            }
          } else {
            // LATERAL strategy: use the provided join clause (contains full LATERAL subquery)
            nestedJoinClause = nestedResult.joinClause!;
          }

          const joined: SelectedField = {
            alias,
            expression: nestedResult.selectExpression || nestedResult.sql,
            nestedCteJoin: {
              cteName: nestedResult.tableName,
              joinClause: nestedJoinClause,
              memoId: nestedResult.memoId,
            },
          };

          // A scalar aggregate (count / min / max / sum / exists) is a plain value: the collection
          // mapping of `nestedCollectionInfo` turned a CTE count into `{}` and a string min / max
          // into an object of its characters
          if (!field.isScalarAggregation()) {
            // Store nested collection info for recursive mapper transformation
            joined.nestedCollectionInfo = {
              targetTable: field.getTargetTable(),
              selectedFieldConfigs: field.getSelectedFieldConfigs(),
              isSingleResult: field.isSingleResult(),
              flattenResultType: field.getFlattenResultType(),
              scalarAlias: field.getScalarSelectionAlias(),
            };
          } else {
            // A min() / max() of a mapped column reads through that column's mapper (see getAggregateReadMapper)
            const aggregateMapper = field.getAggregateReadMapper();

            if (aggregateMapper !== undefined) {
              joined.mapper = aggregateMapper;
            }
          }

          return joined;
        }

        // The nested collection becomes a correlated subquery in SELECT
        // For scalar aggregations (count, min, max, sum), don't include nestedCollectionInfo
        // because the result is a scalar value, not a structured object that needs transformation
        const aggregationType = field.getAggregationType();
        const isScalarAggregation = aggregationType && ['COUNT', 'MIN', 'MAX', 'SUM', 'EXISTS'].includes(aggregationType);

        if (isScalarAggregation) {
          // Scalar aggregation - just return the expression, no nested transformation needed. A min() /
          // max() of a mapped column reads through that column's mapper (see getAggregateReadMapper)
          const aggregateMapper = field.getAggregateReadMapper();
          const scalar: SelectedField = { alias, expression: nestedResult.selectExpression || nestedResult.sql };

          if (aggregateMapper !== undefined) {
            scalar.mapper = aggregateMapper;
          }

          return scalar;
        }

        return {
          alias,
          expression: nestedResult.selectExpression || nestedResult.sql,
          // Store nested collection info for recursive mapper transformation
          nestedCollectionInfo: {
            targetTable: field.getTargetTable(),
            selectedFieldConfigs: field.getSelectedFieldConfigs(),
            isSingleResult: field.isSingleResult(),
            flattenResultType: field.getFlattenResultType(),
            scalarAlias: field.getScalarSelectionAlias(),
          },
        };
      } else if (typeof field === 'object' && field !== null && '__dbColumnName' in field) {
        // FieldRef object - use database column name with optional table alias
        const dbColumnName = (field as any).__dbColumnName;
        const tableAlias = (field as any).__tableAlias;
        const fieldName = (field as any).__fieldName;  // Property name for mapper lookup
        const sourceTable = (field as any).__sourceTable;  // Actual table name for schema lookup
        // If tableAlias differs from the target table (or its collection marker), it's a navigation property reference
        // The collection marker is `__collection_tableName__` and should be treated as the target table
        if (tableAlias && tableAlias !== this.targetTable && tableAlias !== collectionMarkerAlias) {
          return { alias, expression: `"${tableAlias}"."${dbColumnName}"`, propertyName: fieldName, sourceTable };
        }
        return { alias, expression: `"${dbColumnName}"`, propertyName: fieldName, isColumn: true };
      } else if (typeof field === 'string') {
        // A string is a value, as its type says — a parameter, read back as itself (`literal`). It
        // used to render as a column of that NAME of the item's table
        return { alias, expression: literalExpression(field), literal: { value: field } };
      } else if (isPlainObject(field)) {
        // Nested object - recursively process its fields
        const nestedFields: SelectedField[] = [];
        for (const nestedAlias in field) {
          if (Object.prototype.hasOwnProperty.call(field, nestedAlias)) {
            nestedFields.push(processField(nestedAlias, field[nestedAlias]));
          }
        }
        return { alias, nested: nestedFields };
      } else {
        // Literal value or expression: a parameter, which the item reads back as the value itself
        // (the database hands a parameter of unknown type back as text — `42` came back "42",
        // `true` as "true"). A list of columns has no one SQL value
        assertProjectionArrayOfValues(field, alias, `${this.relationName}.select()`);

        return { alias, expression: literalExpression(field), literal: { value: field } };
      }
    };

    // Step 1: Build field selection configuration
    if (this.selector) {
      const selectedFields = selectorResult;

      // A list / single item of ONE value (`e => e.label`, `e => sql\`upper(${e.label})\``) reads as
      // that value: its items are unwrapped from the one field they are built with (see isScalarSelection)
      const readsScalar = this.aggregationType === undefined && this.flattenResultType === undefined;
      this.scalarSelectionAlias = undefined;

      // Check if the selector returns a FieldRef directly (single field selection like p => p.title)
      if (typeof selectedFields === 'object' && selectedFields !== null && '__dbColumnName' in selectedFields) {
        // Single field selection - the column name is the alias; a column read through a
        // navigation (`ln => ln.edition.book.name`) renders qualified by that navigation's alias
        const config = processField(selectedFields.__dbColumnName, selectedFields);
        selectedFieldConfigs.push(config);
        if (readsScalar) {
          this.scalarSelectionAlias = config.alias;
        }
      } else if ((selectedFields instanceof SqlFragment || isScalarLiteralSelection(selectedFields)) && this.aggregationType === undefined) {
        // An expression of the item — or ONE literal (`() => 'x'`) — projected as a field of its
        // own (a list of it, a flattened list of it); it used to project no field at all — items
        // came back as `{}` — and a string was walked as an object of its characters
        selectedFieldConfigs.push(processField(SCALAR_SELECTION_ALIAS, selectedFields));
        if (readsScalar) {
          this.scalarSelectionAlias = SCALAR_SELECTION_ALIAS;
        }
      } else if (selectedFields instanceof CollectionQueryBuilder || selectedFields instanceof SqlFragment) {
        // Selector returns a scalar subquery (e.g. .sum(row => other.count())) or a raw fragment.
        // No per-column fields to collect — the aggregate argument lives on aggregateExpression.
      } else {
        // Object selection - extract each field (with support for nested objects)
        // Own enumerable keys, without allocating the entry pairs (this runs per field per build)
        for (const alias in selectedFields) {
          if (Object.prototype.hasOwnProperty.call(selectedFields, alias)) {
            selectedFieldConfigs.push(processField(alias, selectedFields[alias]));
          }
        }
      }
    } else {
      // No selector - select all fields from the target table schema
      if (this.targetTableSchema && this.targetTableSchema.columns) {
        // Performance: Use cached column name map
        const colNameMap = getColumnNameMapForSchema(this.targetTableSchema);
        for (const [colName, dbColumnName] of colNameMap) {
          selectedFieldConfigs.push({
            alias: colName,
            expression: `"${dbColumnName}"`,
            propertyName: colName,  // Same as alias when selecting all fields
            isColumn: true,
          });
        }
      } else {
        // Fallback: use * (less ideal, may cause issues)
        selectedFieldConfigs.push({
          alias: '*',
          expression: '*',
        });
      }
    }

    // Cache selected field configs for mapper lookup during transformation
    this._selectedFieldConfigs = selectedFieldConfigs;

    // Step 2: Build WHERE clause SQL (without WHERE keyword). Under LATERAL our table renders under
    // the lateral's alias: an exists() / count() over a collection of our item correlates to it
    let whereClause: string | undefined;
    let whereParams: any[] | undefined;
    // A flattening's items: the filters of the collection its selector returned, then our own
    const itemWhere = this.itemWhereCondition();
    if (itemWhere) {
      const condBuilder = new ConditionBuilder();
      const { sql, params, placeholders, paramCounter: newParamCounter } = condBuilder.build(
        itemWhere,
        context.paramCounter,
        context.placeholders,
        context.hoistedCteNames,
        strategyType === 'lateral' ? context.lateralTableAliasMap : undefined,
        scope
      );
      whereClause = sql;
      whereParams = params;
      context.paramCounter = newParamCounter;  // Use returned counter (handles both params and placeholders)
      localParams.push(...params);
      context.allParams.push(...params);
      if (placeholders) {
        context.placeholders = placeholders;
      }
    }

    // Step 3: ORDER BY keys as qualified expressions over the collection's FROM (see
    // orderByKeyExpression). They used to render as bare column NAMES: under LATERAL a name the
    // inner table lacks bound to the ENCLOSING row (the list came back unordered) and a name the
    // projection reuses as an alias bound to that alias; the CTE / temp-table aggregates ordered
    // by names their subquery output does not carry. Each strategy now orders by the expression
    // itself, or by a column of its inner SELECT carrying it.
    // A flattening's items come in the order of the rows they were flattened through before our own
    // keys break ties (see itemBaseOrder)
    let orderByClause: string | undefined;
    let orderByFields: CollectionAggregationConfig['orderByFields'];
    const orderKeys = this.itemBaseOrder.length === 0 ? this.orderByFields : [...this.orderByFields, ...this.itemBaseOrder];
    if (orderKeys.length > 0) {
      orderByFields = orderKeys.map(key => ({
        field: key.field,
        direction: key.direction,
        table: key.table,
        // An expression key renders in our parameter sequence, its own columns under our marker
        expression: key.fragment !== undefined
          ? buildOrderByExpressionSql(key.fragment, context, strategyType === 'lateral' ? context.lateralTableAliasMap : undefined, localParams, scope)
          : this.orderByKeyExpression(key),
      }));
      orderByClause = orderByFields.map(({ expression, direction }) => `${expression} ${direction}`).join(', ');
    }

    // Step 4: Determine aggregation type and field
    let aggregationType: 'jsonb' | 'array' | 'count' | 'min' | 'max' | 'sum' | 'exists';
    let aggregateField: string | undefined;
    let aggregateExpression: string | undefined;
    let arrayField: string | undefined;
    let defaultValue: string;
    // A collection summand that joins the path it hangs off inside its own subquery (see buildCTE's `joinOwnPath`)
    let summandJoinsOwnPath = false;

    if (this.aggregationType) {
      // Scalar aggregations: count, min, max, sum, exists
      aggregationType = this.aggregationType.toLowerCase() as 'count' | 'min' | 'max' | 'sum' | 'exists';

      // For aggregations other than COUNT and EXISTS, determine which field to aggregate
      if (this.aggregationType !== 'COUNT' && this.aggregationType !== 'EXISTS' && this.selector) {
        const selectedField = selectorResult;
        if (typeof selectedField === 'object' && selectedField !== null && '__dbColumnName' in selectedField) {
          const tableAlias = (selectedField as any).__tableAlias;

          if (tableAlias && tableAlias !== this.targetTable && tableAlias !== collectionMarkerAlias && !isForeignChainRef(selectedField, this.chainId)) {
            // A column read through a navigation (`max(ed => ed.category.name)`): aggregated
            // qualified by the navigation's alias — joined with the selector's navigations
            aggregateExpression = `"${tableAlias}"."${(selectedField as any).__dbColumnName}"`;
          } else {
            aggregateField = (selectedField as any).__dbColumnName;
          }
        } else if (selectedField instanceof CollectionQueryBuilder) {
          this.assertProjectable(selectedField, projectionScope);
          // Selector returns a nested collection (e.g., sum(row => other.where(...).count())).
          // We need a *scalar* SQL expression to feed into the aggregate — so force the nested
          // build to emit a correlated subquery (lateral's scalar form) rather than a CTE/temp
          // table that can't be composed inside SUM(...). Outer strategies (CTE, temp table,
          // lateral) then wrap this expression with the aggregate function via
          // config.aggregateExpression.
          const nestedCtx: QueryContext = { ...context, collectionStrategy: 'lateral', collectionScope: projectionScope };
          summandJoinsOwnPath = CollectionQueryBuilder.pathRenamedIn(selectedField, this.navigationPlan, this.targetTable);
          const nestedResult = selectedField.buildCTE(nestedCtx, client, undefined, summandJoinsOwnPath);
          context.cteCounter = nestedCtx.cteCounter;
          context.paramCounter = nestedCtx.paramCounter;
          aggregateExpression = nestedResult.selectExpression || nestedResult.sql;
        } else if (selectedField instanceof SqlFragment) {
          // An expression of the item (`max(p => sql\`length(${p.title})\`)`): aggregated as it
          // renders in the item's projection, its columns under our marker (each strategy rewrites
          // it to the alias the item's table renders under). It used to throw "MAX requires an
          // aggregate field".
          const sqlBuildContext: SqlBuildContext = {
            paramCounter: context.paramCounter,
            params: context.allParams,
            placeholders: context.placeholders,
            lateralTableAliasMap: context.lateralTableAliasMap,
            hoistedCteNames: context.hoistedCteNames,
            collectionScope: projectionScope,
          };
          aggregateExpression = selectedField.buildSql(sqlBuildContext);
          context.paramCounter = sqlBuildContext.paramCounter;
        }
      }

      // Set default value based on aggregation type
      if (aggregationType === 'count') {
        defaultValue = '0';
      } else if (aggregationType === 'exists') {
        defaultValue = 'false';
      } else {
        defaultValue = 'null';
      }
    } else if (this.flattenResultType) {
      // Array aggregation for toNumberList/toStringList
      aggregationType = 'array';

      // Determine the field to aggregate from the selected fields
      if (selectedFieldConfigs.length > 0) {
        const firstField = selectedFieldConfigs[0];
        arrayField = firstField.alias;
      }

      // Use typed empty array literal (PostgreSQL will infer type from array_agg).
      // Drivers that cannot decode native arrays aggregate via json_agg instead,
      // so the default must be a JSON empty array for those.
      defaultValue = context.useJsonArrayAggregation ? "'[]'::json" : "'{}'";
    } else {
      // JSON aggregation (default) - use JSON instead of JSONB for better performance
      aggregationType = 'jsonb';
      defaultValue = "'[]'::json";
    }

    // Step 5: Detect navigation joins from the selected fields
    const navigationJoins: NavigationJoin[] = [];
    // Refs by which collections nested in the selector correlate to OUR item — resolved below
    // under the same rules as our own WHERE (see detectNavigationJoins).
    const nestedCorrelationRefs: FieldRef[] = [];
    if (this.selector && this.targetTableSchema && selectorResult !== undefined) {
      // A collection summand (`sum(l => l.discount.codes.where(…).count())`) is a collection nested in
      // our selector like a projected one: its correlated subquery reads the reference hops it hangs off
      // (`"discount"."id"`) and our item's navigations its filter correlates through, and leaves both to
      // OUR FROM. They used to be skipped here — the walk would have read the builder's own properties as
      // fields — so the hop rendered unjoined: `missing FROM-clause entry` (42P01), or, where an enclosing
      // query had a join of that name, bound to THAT row — an aggregate of the enclosing query to
      // PostgreSQL (42803), and a wrong sum where the statement was accepted. The one summand that needs
      // nothing of our FROM is the one that joins its path inside its own subquery (the hop's name was taken
      // by an enclosing row): it rendered, and renders, the statement it always did.
      if (!(selectorResult instanceof CollectionQueryBuilder)) {
        this.detectNavigationJoins(selectorResult, navigationJoins, this.targetTable, this.targetTableSchema, nestedCorrelationRefs);
      } else if (!summandJoinsOwnPath) {
        this.detectNavigationJoins({ summand: selectorResult }, navigationJoins, this.targetTable, this.targetTableSchema, nestedCorrelationRefs);
      }
    }

    // The selector says nothing about the collection's own WHERE, so a navigation used only
    // there would render unjoined — and then bind to whatever the OUTER query has under that
    // alias instead of failing. Same resolution the inline EXISTS path uses. A nested
    // collection correlating through one of our navigations is in the same position: its
    // subquery leaves that ref to us, so the navigation must be joined HERE.
    const refNavigationJoins = [
      ...this.resolveWhereNavigationJoins(this.sourceTable),
      ...this.resolveRefNavigationJoins(nestedCorrelationRefs, this.sourceTable),
      // An ORDER BY key read through one of our navigations
      ...this.resolveRefNavigationJoins(this.orderByRefs(), this.sourceTable),
    ];
    for (const nav of refNavigationJoins) {
      if (!navigationJoins.some(existing => existing.alias === nav.alias)) {
        navigationJoins.push(nav);
      }
    }

    // The navigations lateralJoin() opted in join as LATERAL probes of their target's key
    this.markLateralJoins(navigationJoins);

    // Step 5a: What was written on the collections a selectMany() flattened us through (our hops) —
    // their filters and limits, each under its hop's alias — and the limits on our items (see
    // levelPredicates); the navigations of the hops' items join from the hops, after every join of
    // ours. Their parameters follow ours in the sequence
    const bridgeJoins = this.renderedHopJoins();
    const hopNavigationJoins: NavigationJoin[] = this.renderedHops?.navigationJoins.map(entry => entry.join) ?? [];
    if (this.renderedHops !== undefined) {
      const enclosingAliasMap = strategyType === 'lateral' ? context.lateralTableAliasMap : undefined;
      const itemMarker = collectionMarkerPattern(this.targetTable, false);
      const renderCondition = (condition: Condition): string => {
        const condBuilder = new ConditionBuilder();
        const { sql, params, placeholders, paramCounter: newParamCounter } = condBuilder.build(
          condition,
          context.paramCounter,
          context.placeholders,
          context.hoistedCteNames,
          enclosingAliasMap,
          scope
        );
        context.paramCounter = newParamCounter;
        localParams.push(...params);
        context.allParams.push(...params);
        whereParams = whereParams === undefined ? params : [...whereParams, ...params];
        if (placeholders) {
          context.placeholders = placeholders;
        }

        return sql;
      };
      // Under LATERAL we are correlated to the parent row — as the strategy renders it once our own entry
      // in the alias map is gone (Step 6) — and a ranking is tied to the row it ranks within; the CTE and
      // temp-table aggregations rank every parent's rows at once
      const parentAlias = strategyType !== 'lateral'
        ? undefined
        : (this.sourceTable === this.targetTable ? (hadPreviousEntry ? previousTableAlias : undefined) : context.lateralTableAliasMap?.get(this.sourceTable))
          || this.sourceTable;
      const levelScope: LevelScope = {
        itemAlias,
        itemNavigationJoins: navigationJoins,
        parentAlias,
        condition: (condition, level) => (level < this.hops.length
          ? renderCondition(condition)
          : renderCondition(condition).replace(itemMarker, `"${itemAlias}"`)),
        orderKey: key => this.orderKeySql(key, renderCondition).replace(itemMarker, `"${itemAlias}"`),
        orderKeyNavigationJoins: keys => this.resolveRefNavigationJoins(CollectionQueryBuilder.orderKeyRefs(keys), this.sourceTable),
      };
      const predicates = this.levelPredicates(levelScope);

      if (predicates.length > 0) {
        whereClause = whereClause === undefined ? predicates.join(' AND ') : [...predicates, whereClause].join(' AND ');
      }
    }

    // Step 5b: Merge navigation path joins (for intermediate tables in navigation chains)
    // These joins are needed when accessing a collection through a chain like:
    // ln.edition.book.category.formats
    // The navigation path contains joins for productPrice, product, category
    // which must be included in the lateral subquery for correlation
    // Include the selectMany hops in both all and selector navigation joins: they are structural
    // (from flattening) and needed by both CTE and LATERAL — and after our own joins, the
    // navigations of the hops' filters, which join from the hops
    // (the common case — no navigation path, no selectMany — reuses the detected array instead of
    // spreading it twice; strategies only read these lists)
    // A hop of that path the query it starts from probes renders as the same probe (see probedNavigationPath)
    const pathJoins = this.probedNavigationPath();
    const allNavigationJoins: NavigationJoin[] = pathJoins.length === 0 && bridgeJoins.length === 0
      ? navigationJoins
      : [...pathJoins, ...bridgeJoins, ...navigationJoins, ...hopNavigationJoins];
    // The correlated form joins the path this collection hangs off as well when the enclosing scope
    // renders the path's last hop under another alias (see buildCTE's `joinOwnPath`)
    const allSelectorJoins: NavigationJoin[] = joinOwnPath && strategyType === 'lateral' && this.navigationPath.length > 0
      ? allNavigationJoins
      : bridgeJoins.length === 0
        ? navigationJoins
        : [...bridgeJoins, ...navigationJoins, ...hopNavigationJoins];

    // Step 6: Build CollectionAggregationConfig object
    const config: CollectionAggregationConfig = {
      relationName: this.relationName,
      targetTable: this.targetTable,
      targetSchema: this.targetTableSchema?.schema,
      foreignKey: this.foreignKey,
      // Composite FK metadata: enables strategies to emit constant FK predicates
      // (e.g. SCD2 `is_current = TRUE` from `withForeignKey: [col, isCurrent] /
      // withPrincipalKey: [id, true]`) in the projection WHERE clause.
      foreignKeys: this.foreignKeys,
      matches: this.matches,
      // A flattened collection's parent key is held by its first hop
      foreignKeyTableAlias: this.renderedHops?.aliases[0],
      sourceTable: this.sourceTable,
      parentIds,  // Pass parent IDs for temp table strategy
      parentKeyType: strategyType === 'temptable' ? this.getParentKeyType() : undefined,
      selectedFields: selectedFieldConfigs,
      whereClause,
      whereParams,  // Pass WHERE clause parameters
      orderByClause,
      orderByFields,
      limitValue: this.limitValue,
      offsetValue: this.offsetValue,
      isDistinct: this.isDistinct,
      isSingleResult: this.isSingleResult(),  // For firstOrDefault() - returns single object instead of array
      aggregationType,
      aggregateField,
      aggregateExpression,
      arrayField,
      defaultValue,
      useJsonArrayAggregation: context.useJsonArrayAggregation,
      // Use the reserved counter for LATERAL strategy, otherwise increment as before
      counter: reservedCounter !== undefined ? reservedCounter : context.cteCounter++,
      navigationJoins: allNavigationJoins.length > 0 ? allNavigationJoins : undefined,
      selectorNavigationJoins: allSelectorJoins.length > 0 ? allSelectorJoins : undefined,
      // The very join objects of `navigationJoins` — a strategy tells the path's hops by identity
      navigationPath: pathJoins.length > 0 ? pathJoins : undefined,
    };

    // Step 6: Restore the lateralTableAliasMap to prevent sibling collections from seeing this alias
    // This is important because sibling collections at the same level should not affect each other.
    // Restored BEFORE the strategy renders this collection: our own entry exists for what we nest
    // (built above), while the names our correlation and the first hop of our navigation path read
    // are the ENCLOSING scope's — a relation of a table to itself (`c.children`, `ed.book.editions`)
    // used to correlate to its own inner row through that entry.
    if (strategyType === 'lateral' && context.lateralTableAliasMap) {
      if (hadPreviousEntry) {
        // Restore the previous value
        context.lateralTableAliasMap.set(this.targetTable, previousTableAlias!);
      } else {
        // Remove the entry we added
        context.lateralTableAliasMap.delete(this.targetTable);
      }
    }

    // Step 7: Call the strategy
    const result = strategy.buildAggregation(config, context, client!);

    // Step 8: Return the result
    // For synchronous strategies (like JSONB), result is returned directly
    // For async strategies (like temp table), return the Promise
    // Callers need to handle both cases
    if (result instanceof Promise) {
      // Async strategy - return special marker with the promise
      return result as any;
    }

    // Synchronous strategy (JSONB/CTE/LATERAL)
    return {
      sql: result.sql,
      params: localParams,
      isCTE: result.isCTE,
      joinClause: result.joinClause,
      selectExpression: result.selectExpression,
      tableName: result.tableName,
      memoId: result.memoId,
    };
  }
}
