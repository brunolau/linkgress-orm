import { ConditionBuilder, SqlBuildContext, FieldRef, UnwrapSelection } from './conditions';
import type { OrderDirection } from '../entity/db-context';
import { QueryExecutor } from '../entity/db-context';
import { parseOrderBy } from './query-utils';
import type { DatabaseClient } from '../database/database-client.interface';
import type { SelectQueryBuilder } from './query-builder';
import { materializeMockSelection } from './query-builder';
import { FutureCountQuery, FutureQuery, FutureSingleQuery } from './future-query';
import type { FutureBatchMeta } from './future-query';
import { Subquery } from './subquery';
import type { DbCte } from './cte-builder';
import { assertStatementLevelCtes, cteDeclarationAt, declareStatementCtes, isStatementCte, sameCteDefinition, withCteDependencies } from './cte-builder';
import { scalarSubqueryRead } from './sql-functions';
import { StatementCache } from './statement-cache';
import type { BuiltStatement } from './statement-cache';
import { NO_NESTED_PATHS, once, SharedSelection } from './statement-shape';
import type { StatementShape } from './statement-shape';

/**
 * Union type: UNION removes duplicates, UNION ALL keeps all rows
 */
export type UnionType = 'UNION' | 'UNION ALL';

/**
 * Minimal contract a union component must satisfy. SelectQueryBuilder provides
 * the optional `_consumeUnionMetadata` and `_applyUnionPostProcessing` hooks
 * so the union can reconstruct nested-object projections and apply collection
 * mappers; non-SelectQueryBuilder components (rare; e.g. ad-hoc objects used
 * in tests) skip those steps.
 */
export interface UnionLegBuilder {
  buildUnionSql: (context: SqlBuildContext, selection?: () => any) => string;
  /** @internal */
  _consumeUnionMetadata?(): { nestedPaths: Set<string>; selectionResult: any } | undefined;
  /** @internal */
  _applyUnionPostProcessing?(rows: any[], meta: { nestedPaths: Set<string>; selectionResult: any }): any[];
  /** @internal */
  _buildUnionBatchMeta?(selectionResult: any, hasNestedPaths: boolean, forcedRuntime?: ReadonlySet<string>): import('./future-query').FutureBatchMeta;
  /** What the leg declares for each flat alias of its selection — see SelectQueryBuilder._batchTypeSignatures. @internal */
  _batchTypeSignatures?(selectionResult: any): Map<string, string>;
  /**
   * CTEs this leg carries from `.with(...)`. The union hoists them to statement
   * level so every leg can reference them; see `UnionQueryBuilder.buildSql`.
   * @internal
   */
  _getAttachedCtes?(): DbCte<any>[];
  /**
   * The leg's correlations to an enclosing query (a WHERE reading `outer.nav.col`). The union's
   * subquery reports them so the enclosing query joins those navigations; see `UnionQueryBuilder.asSubquery`.
   * @internal
   */
  _getOuterFieldRefs?(): FieldRef[];
  /**
   * The leg's projection — how its columns read (a column's mapper and type, an expression's) — when the
   * leg is not an entity query (a CTE-rooted query, a set query): the union's columns read the way its FIRST
   * leg's do, as a CTE body's and a scalar subquery's. @internal
   */
  _unionSelection?(): Record<string, any>;
  /** @internal The selection the leg is built with, evaluated once for its shape and its SQL. */
  _evaluateUnionLeg?(): any;
  /** @internal What the leg renders, see StatementShape. */
  _writeUnionLeg?(shape: StatementShape, selection: () => any): void;
}

/**
 * Represents a query component in a union chain
 */
interface UnionComponent {
  /** Function that builds the SQL for this query component */
  buildSql: (context: SqlBuildContext, selection?: () => any) => string;
  /** The union type to use before this query (not used for the first query) */
  unionType?: UnionType;
  /** Owner reference so post-fetch processing can call back into the builder. */
  ownerBuilder?: UnionLegBuilder;
}

/**
 * The flat aliases (the first leg's) of a union's columns whose legs declare different types — compared
 * position by position, as PostgreSQL matches a union's columns (see
 * SelectQueryBuilder._batchTypeSignatures). `undefined` when every leg agrees, or when a leg cannot tell
 * (the first leg's metadata then stands for all, as it always did).
 */
function unionTypeConflicts(legs: ReadonlyArray<{ owner: UnionLegBuilder; selectionResult: any } | undefined>): ReadonlySet<string> | undefined {
  if (legs.length < 2 || legs.some(leg => leg === undefined || typeof leg.owner._batchTypeSignatures !== 'function')) {
    return undefined;
  }

  const [first, ...others] = legs.map(leg => [...leg!.owner._batchTypeSignatures!(leg!.selectionResult)]);
  const conflicts = new Set<string>();

  first.forEach(([key, signature], position) => {
    if (others.some(other => other[position]?.[1] !== signature)) {
      conflicts.add(key);
    }
  });

  return conflicts.size > 0 ? conflicts : undefined;
}

/**
 * How `futureCount()` / `futureFirstOrDefault()` refuse a union whose WITH declares a data-modifying CTE: a
 * QueryBatch reads every member as a subquery, where PostgreSQL allows no such WITH — and would run the
 * mutation as a side effect of a read.
 */
function unbatchableUnionError(method: 'futureCount' | 'futureFirstOrDefault', immediate: 'count' | 'firstOrDefault', cteName: string): Error {
  return new Error(
    `${method}(): the union's legs declare the data-modifying CTE "${cteName}" — a future is read as a subquery `
    + 'by a QueryBatch, where a data-modifying WITH is not allowed (it must lead its statement). '
    + `Run ${immediate}() for it: a statement of its own.`
  );
}

/**
 * Builder for UNION and UNION ALL queries.
 * Combines multiple SELECT queries into a single result set.
 *
 * @example
 * ```typescript
 * // Basic UNION (removes duplicates)
 * const result = await db.users
 *   .select(u => ({ id: u.id, name: u.name }))
 *   .union(
 *     db.customers.select(c => ({ id: c.id, name: c.name }))
 *   )
 *   .toList();
 *
 * // UNION ALL (keeps duplicates)
 * const allRows = await db.activeUsers
 *   .select(u => ({ id: u.id }))
 *   .unionAll(
 *     db.inactiveUsers.select(u => ({ id: u.id }))
 *   )
 *   .toList();
 *
 * // Multiple unions with ordering
 * const sorted = await db.users
 *   .select(u => ({ id: u.id, name: u.name }))
 *   .union(db.customers.select(c => ({ id: c.id, name: c.name })))
 *   .unionAll(db.vendors.select(v => ({ id: v.id, name: v.name })))
 *   .orderBy(r => r.name)
 *   .limit(100)
 *   .toList();
 * ```
 */
export class UnionQueryBuilder<TSelection> {
  private components: UnionComponent[] = [];
  private orderByFields: Array<{ field: string; direction: OrderDirection }> = [];
  private limitValue?: number;
  private offsetValue?: number;
  private client: DatabaseClient;
  private executor?: QueryExecutor;

  /**
   * Internal constructor - use SelectQueryBuilder.union() or unionAll() to create instances
   */
  constructor(
    firstQuery: UnionLegBuilder,
    client: DatabaseClient,
    executor?: QueryExecutor
  ) {
    this.client = client;
    this.executor = executor;
    this.components.push({
      buildSql: (ctx, selection) => firstQuery.buildUnionSql(ctx, selection),
      ownerBuilder: firstQuery,
    });
  }

  /**
   * Override the timeout for this union query (ms). Only this query is wrapped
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
   * Mark this union query as expected to finish within `expectedMs` (ms). If it
   * runs longer, the context's `onQueryTakingTooLong` callback fires (the query
   * is NOT cancelled). Overrides the context's `longRunningQueryThreshold`.
   */
  expectedExecutionTime(expectedMs: number): this {
    this.executor = this.executor
      ? this.executor.withExpectedExecutionTime(expectedMs)
      : new QueryExecutor(this.client, undefined, undefined, expectedMs);
    return this;
  }

  /**
   * Add a query with UNION (removes duplicate rows)
   *
   * @param query The query to union with the current result
   * @returns A new UnionQueryBuilder with the added query
   *
   * @example
   * ```typescript
   * const users = await db.activeUsers
   *   .select(u => ({ id: u.id, email: u.email }))
   *   .union(db.pendingUsers.select(u => ({ id: u.id, email: u.email })))
   *   .toList();
   * ```
   */
  union(query: UnionLegBuilder): UnionQueryBuilder<TSelection> {
    const newBuilder = this.clone();
    newBuilder.components.push({
      buildSql: (ctx, selection) => query.buildUnionSql(ctx, selection),
      unionType: 'UNION',
      ownerBuilder: query,
    });
    return newBuilder;
  }

  /**
   * Add a query with UNION ALL (keeps all rows including duplicates)
   *
   * @param query The query to union with the current result
   * @returns A new UnionQueryBuilder with the added query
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
  unionAll(query: UnionLegBuilder): UnionQueryBuilder<TSelection> {
    const newBuilder = this.clone();
    newBuilder.components.push({
      buildSql: (ctx, selection) => query.buildUnionSql(ctx, selection),
      unionType: 'UNION ALL',
      ownerBuilder: query,
    });
    return newBuilder;
  }

  /**
   * Order the combined result set
   *
   * @param selector Function that selects the field(s) to order by
   * @returns This builder for chaining
   *
   * @example
   * ```typescript
   * // Single field
   * .orderBy(r => r.name)
   *
   * // Multiple fields
   * .orderBy(r => [r.lastName, r.firstName])
   *
   * // With direction
   * .orderBy(r => [[r.createdAt, 'DESC'], [r.name, 'ASC']])
   * ```
   */
  orderBy<T>(selector: (row: TSelection) => T): this;
  orderBy<T>(selector: (row: TSelection) => T[]): this;
  orderBy<T>(selector: (row: TSelection) => Array<[T, OrderDirection]>): this;
  orderBy<T>(selector: (row: TSelection) => T | T[] | Array<[T, OrderDirection]>): this {
    // Create a mock row with field refs for the selection
    const mockRow = this.createMockRow();
    const result = selector(mockRow as TSelection);

    // Clear previous orderBy
    this.orderByFields = [];
    parseOrderBy(result, this.orderByFields);

    return this;
  }

  /**
   * Limit the number of results
   *
   * @param count Maximum number of rows to return
   * @returns This builder for chaining
   */
  limit(count: number): this {
    this.limitValue = count;
    return this;
  }

  /**
   * Skip a number of results
   *
   * @param count Number of rows to skip
   * @returns This builder for chaining
   */
  offset(count: number): this {
    this.offsetValue = count;
    return this;
  }

  /**
   * Execute the union query and return results
   *
   * @returns Promise resolving to array of results
   */
  async toList(): Promise<TSelection[]> {
    // buildSql() walks every component which, for SelectQueryBuilder legs,
    // stashes nestedPaths + selectionResult on the builder via
    // _consumeUnionMetadata. We read it back AFTER buildSql finishes (and
    // before query execution — order doesn't actually matter, just consume
    // before another buildSql wipes it).
    const { sql, params } = this.statement('rows', selections => {
      const context: SqlBuildContext = { paramCounter: 1, params: [] };
      const { withClause, body } = this.buildSqlParts(context, false, selections);

      return { sql: withClause ? `${withClause}\n${body}` : body, params: context.params };
    });

    // First-leg metadata is canonical for post-processing because UNION
    // requires every leg to project the same column shape. If the first leg
    // has nestedPaths or a transformable selection (collections / mappers /
    // FieldRefs), apply the same reconstruction that SelectQueryBuilder.toList
    // would normally apply.
    let firstLegMeta: { nestedPaths: Set<string>; selectionResult: any } | undefined;
    let firstLegOwner: UnionLegBuilder | undefined;
    for (let i = 0; i < this.components.length; i++) {
      const c = this.components[i];
      if (c.ownerBuilder?._consumeUnionMetadata) {
        const meta = c.ownerBuilder._consumeUnionMetadata();
        if (i === 0) {
          firstLegMeta = meta;
          firstLegOwner = c.ownerBuilder;
        }
        // Non-first legs: just drain to avoid stale state on the builder.
      }
    }

    const result = this.executor
      ? await this.executor.query(sql, params)
      : await this.client.query(sql, params);

    // Apply post-processing through the FIRST leg's builder. This is correct
    // because:
    //   - Postgres's UNION semantics enforce column-shape equality across all
    //     legs (otherwise we'd get a SQL error before reaching here),
    //   - the result mapper only cares about the column SHAPE (names, types,
    //     nested-path encoding), which is identical across legs,
    //   - first-leg ownership is the natural pick (the union is initiated
    //     from `firstLeg.unionAll(...)`).
    if (firstLegOwner?._applyUnionPostProcessing && firstLegMeta) {
      return firstLegOwner._applyUnionPostProcessing(result.rows, firstLegMeta) as TSelection[];
    }

    return result.rows as TSelection[];
  }

  /**
   * Render this union as a CTE body for `DbCteBuilder.with(...)` — parameter
   * numbering chains through the outer context's counter/array, mirroring
   * {@link asSubquery}'s nested mode, so a union CTE composes with other CTEs
   * and the outer statement without placeholder collisions.
   * @internal
   */
  buildCteQuery(queryContext: { paramCounter?: number; allParams?: unknown[]; hoistedCteNames?: Set<string> }): { sql: string } {
    const context: SqlBuildContext = {
      paramCounter: queryContext.paramCounter ?? 1,
      params: (queryContext.allParams ?? []) as any[],
      // A data-modifying CTE a leg reads is read by name in a CTE's body (see CteDependencies)
      hoistedCteNames: queryContext.hoistedCteNames,
    };
    const sql = this.buildSql(context);
    queryContext.paramCounter = context.paramCounter;
    return { sql };
  }

  /**
   * First-leg selection metadata — canonical for the whole union because
   * PostgreSQL enforces column-shape equality across every leg. This is what
   * lets a union serve as a CTE body with typed column refs.
   * @internal
   */
  getSelectionMetadata(): Record<string, any> {
    return this.firstLegSelection() ?? {};
  }

  /** The first leg's projection (see getSelectionMetadata), or `undefined` for a leg that cannot tell. */
  private firstLegSelection(): Record<string, any> | undefined {
    const firstLeg = this.components[0]?.ownerBuilder as any;
    if (firstLeg && typeof firstLeg._createMockRow === 'function' && typeof firstLeg.selector === 'function') {
      return materializeMockSelection(firstLeg.selector(firstLeg._createMockRow()));
    }
    if (firstLeg && typeof firstLeg._unionSelection === 'function') {
      return firstLeg._unionSelection();
    }
    return undefined;
  }

  /**
   * Create an unlaunched future for this union so it can join a QueryBatch
   * (one round trip shared with other queries). Mirrors toList(): SQL + params
   * come from the same buildSql() pass, and the FIRST leg's metadata drives
   * both post-processing (nested reconstruction, collection mappers) and JSON
   * revival — correct because UNION semantics force every leg to project the
   * identical column shape, so the shape-driven mapping applies to all rows.
   * A column whose legs declare different types (a date in one, a timestamp in
   * another) has the type PostgreSQL resolves for the union, which the first
   * leg does not declare: the batch sends that column's runtime type.
   */
  future(): FutureQuery<TSelection> {
    const { sql, params, transformFn, batchMeta } = this.buildFutureParts();

    const future = new FutureQuery<TSelection>(sql, params, transformFn, this.client, this.executor);
    future._batchMeta = batchMeta;

    return future;
  }

  /**
   * Create a future query of this union's first row, or null — `firstOrDefault()` fixed now and executed
   * later: by `execute()`, by `FutureQueryRunner.runAsync()`, or as a member of a `QueryBatch`
   * (`batch.addFirstOrDefault(union, id)`), which reads it in the batch's one round trip. LIMIT 1 is applied
   * to the future only: the builder keeps its own paging. The row reads as {@link future}'s rows do.
   *
   * A union whose legs declare a data-modifying CTE is refused (see {@link futureCount}).
   *
   * @example
   * ```typescript
   * const batch = new QueryBatch();
   * const newest = batch.addFirstOrDefault(
   *   db.errorLogs.select(l => ({ at: l.createdAt, message: l.message }))
   *     .unionAll(db.infoLogs.select(l => ({ at: l.createdAt, message: l.message })))
   *     .orderBy(r => [[r.at, 'DESC']]),
   *   'newest',
   * );
   * ```
   */
  futureFirstOrDefault(): FutureSingleQuery<TSelection> {
    const originalLimit = this.limitValue;
    this.limitValue = 1;

    let parts: ReturnType<UnionQueryBuilder<TSelection>['buildFutureParts']>;
    try {
      parts = this.buildFutureParts('futureFirstOrDefault');
    } finally {
      this.limitValue = originalLimit;
    }

    const future = new FutureSingleQuery<TSelection>(parts.sql, parts.params, parts.transformFn, this.client, this.executor);
    future._batchMeta = parts.batchMeta;

    return future;
  }

  /**
   * Create a future query of the number of rows of this union — `count()` fixed now and executed later: by
   * `execute()`, by `FutureQueryRunner.runAsync()`, or as a member of a `QueryBatch`
   * (`batch.addCount(union, id)`), which counts it in the batch's one round trip. It is the statement
   * `count()` runs: `SELECT COUNT(*) as count FROM (<the union, its WITH included>) as union_count` — the
   * union's own LIMIT / OFFSET included, as `count()` counts them.
   *
   * A union whose legs declare a data-modifying CTE is refused: a batch reads every member as a subquery,
   * where PostgreSQL does not allow one (0A000 "WITH clause containing a data-modifying statement must be at
   * the top level") — and a batch would run the mutation as a side effect of a read. `count()` runs it as a
   * statement of its own.
   *
   * @example
   * ```typescript
   * const batch = new QueryBatch();
   * const cart = batch.addFirstOrDefault(db.carts.where(c => eq(c.id, cartId)).select(c => ({ id: c.id })), 'cart');
   * const cards = batch.addCount(
   *   db.campaigns.where(c => eq(c.active, true)).select(c => ({ id: c.id, holderId: literal(0) }))
   *     .with(scope.cte)
   *     .unionAll(db.codes.select(c => ({ id: c.discountId, holderId: c.userId }))
   *       .selectDistinct(r => ({ id: r.id, holderId: r.holderId }))),
   *   'cards',
   * );
   *
   * await batch.executeBatch();   // ONE statement
   * batch.getCount(cards);        // number
   * ```
   */
  futureCount(): FutureCountQuery {
    const { sql, params, dataModifying } = this.buildCountStatement();

    if (dataModifying !== undefined) {
      throw unbatchableUnionError('futureCount', 'count', dataModifying);
    }

    const future = new FutureCountQuery(sql, params, this.client, this.executor);
    future._batchMeta = { hasNestedPaths: false };

    return future;
  }

  /**
   * What a future of this union's rows is made of (see {@link future}): the statement, the first leg's reads
   * and how the rows travel through a QueryBatch. `refusing` names the method that refuses a data-modifying
   * WITH ({@link future} itself builds it, as it always did).
   */
  private buildFutureParts(refusing?: 'futureFirstOrDefault'): {
    sql: string;
    params: any[];
    transformFn: (rows: any[]) => TSelection[];
    batchMeta: FutureBatchMeta;
  } {
    let dataModifying: string | undefined;
    const { sql, params } = this.statement('rows', selections => {
      const context: SqlBuildContext = { paramCounter: 1, params: [] };
      const parts = this.buildSqlParts(context, false, selections);
      dataModifying = parts.dataModifying;

      return { sql: parts.withClause ? `${parts.withClause}\n${parts.body}` : parts.body, params: context.params };
    });

    let firstLegMeta: { nestedPaths: Set<string>; selectionResult: any } | undefined;
    let firstLegOwner: UnionLegBuilder | undefined;
    const legs: Array<{ owner: UnionLegBuilder; selectionResult: any } | undefined> = [];
    for (let i = 0; i < this.components.length; i++) {
      const c = this.components[i];
      if (c.ownerBuilder?._consumeUnionMetadata) {
        const meta = c.ownerBuilder._consumeUnionMetadata();
        if (i === 0) {
          firstLegMeta = meta;
          firstLegOwner = c.ownerBuilder;
        }
        legs.push(meta ? { owner: c.ownerBuilder, selectionResult: meta.selectionResult } : undefined);
      } else {
        legs.push(undefined);
      }
    }

    // After the legs' metadata is drained: a refused build leaves no stale state on the leg builders
    if (refusing !== undefined && dataModifying !== undefined) {
      throw unbatchableUnionError(refusing, 'firstOrDefault', dataModifying);
    }

    const forcedRuntime = unionTypeConflicts(legs);

    const transformFn = (rows: any[]): TSelection[] => {
      if (firstLegOwner?._applyUnionPostProcessing && firstLegMeta) {
        return firstLegOwner._applyUnionPostProcessing(rows, firstLegMeta) as TSelection[];
      }

      return rows as TSelection[];
    };

    const batchMeta: FutureBatchMeta = firstLegMeta && firstLegOwner?._buildUnionBatchMeta
      ? firstLegOwner._buildUnionBatchMeta(firstLegMeta.selectionResult, firstLegMeta.nestedPaths.size > 0, forcedRuntime)
      : { hasNestedPaths: (firstLegMeta?.nestedPaths.size ?? 0) > 0 };

    return { sql, params, transformFn, batchMeta };
  }

  /**
   * Get the first result or null if no results
   *
   * @returns Promise resolving to first result or null
   */
  async firstOrDefault(): Promise<TSelection | null> {
    const originalLimit = this.limitValue;
    this.limitValue = 1;

    const results = await this.toList();

    this.limitValue = originalLimit;
    return results.length > 0 ? results[0] : null;
  }

  /**
   * Count the total number of results
   *
   * @returns Promise resolving to the count
   */
  async count(): Promise<number> {
    const { sql, params } = this.buildCountStatement();

    const result = this.executor
      ? await this.executor.query(sql, params)
      : await this.client.query(sql, params);

    return parseInt(result.rows[0]?.count || '0', 10);
  }

  /**
   * The statement {@link count} runs; `dataModifying` names the data-modifying CTE its WITH declares, when it
   * declares one (the WITH then leads the statement — see below).
   */
  private buildCountStatement(): { sql: string; params: any[]; dataModifying: string | undefined } {
    let dataModifying: string | undefined;
    const { sql, params } = this.statement('count', selections => {
      const built = this.renderCountStatement(selections);
      dataModifying = built.dataModifying;

      return built;
    });

    return { sql, params, dataModifying };
  }

  private renderCountStatement(selections: ReadonlyArray<() => any> | undefined): { sql: string; params: any[]; dataModifying: string | undefined } {
    const context: SqlBuildContext = { paramCounter: 1, params: [] };
    const { withClause, body, dataModifying } = this.buildSqlParts(context, false, selections);
    const params = context.params;

    // A data-modifying CTE must be declared by the statement's OWN WITH — PostgreSQL refuses it inside the
    // count's subquery (0A000 "WITH clause containing a data-modifying statement must be at the top level"):
    // the WITH then leads the statement, the count reads the union below it. Otherwise the union, its WITH
    // included, is the count's subquery, as it always was.
    const sql = dataModifying !== undefined
      ? `${withClause}\nSELECT COUNT(*) as count FROM (${body}) as union_count`
      : `SELECT COUNT(*) as count FROM (${withClause ? `${withClause}\n${body}` : body}) as union_count`;

    return { sql, params, dataModifying };
  }

  /**
   * Build the SQL for this union query
   * @internal
   */
  buildSql(): { sql: string; params: any[] };
  /**
   * Build the SQL for this union query inside an outer context (e.g. when
   * this union is used as a subquery via {@link asSubquery}). Reuses the
   * outer context's `paramCounter` and `params` array so parameter indices
   * chain correctly across the whole composite statement.
   *
   * @internal
   */
  buildSql(outerContext: SqlBuildContext, selections?: ReadonlyArray<() => any>): string;
  buildSql(outerContext?: SqlBuildContext, selections?: ReadonlyArray<() => any>): { sql: string; params: any[] } | string {
    const isNested = outerContext !== undefined;
    const context: SqlBuildContext = isNested
      ? outerContext
      : {
          paramCounter: 1,
          params: [],
        };

    const { withClause, body } = this.buildSqlParts(context, isNested, selections);
    const sql = withClause ? `${withClause}\n${body}` : body;

    if (isNested) {
      return sql;
    }

    return { sql, params: context.params };
  }

  /**
   * The union's statement in two parts: the `WITH` that declares the legs' CTEs (`''` when it declares none) and
   * the union below it (with ORDER BY / LIMIT / OFFSET); `dataModifying` names the first data-modifying CTE
   * that WITH declares, when it declares one. The parameters land in `context` in the statement's order — the WITH's first.
   */
  private buildSqlParts(context: SqlBuildContext, isNested: boolean, selections?: ReadonlyArray<() => any>): { withClause: string; body: string; dataModifying: string | undefined } {
    // Hoist the legs' attached CTEs to STATEMENT level.
    //
    // Every leg renders its own `WITH` prefix and this builder wraps each leg in
    // parentheses, so a CTE attached to leg 1 used to be scoped INSIDE
    // `(WITH x AS (...) SELECT ...)` where no sibling leg could see it — the next
    // leg then failed with SQLSTATE 42P01, `relation "x" does not exist`. Emitting
    // ONE `WITH` ahead of the union is what makes a shared (typically MATERIALIZED)
    // candidate CTE usable by all legs, which is the entire point of fencing one.
    //
    // Order matters twice over:
    //   * dedupe by name, first declaration wins — the same `DbCte` attached to
    //     several legs must be declared exactly once. Two DIFFERENT definitions
    //     sharing one name is refused rather than deduplicated: a statement-level
    //     `WITH` can declare each name only once, so the loser would silently bind
    //     its leg to the winner's body AND drop its params (shifting every later
    //     placeholder) — wrong rows with no error anywhere;
    //   * the params are pushed BEFORE any leg body is built, because `DbCte`
    //     bodies carry placeholders numbered from $1 and therefore have to occupy
    //     the opening slots of the statement. This mirrors the contract
    //     `buildQueryCore` already honours for the non-union path.
    // `hoistedCteNames` then tells each leg to skip both the param push and its own
    // `WITH` entry for those names.
    const hoistedCtes: DbCte<any>[] = [];
    for (const component of this.components) {
      // A leg's CTEs, each after the data-modifying CTEs it reads (see withCteDependencies)
      const legCtes = withCteDependencies(component.ownerBuilder?._getAttachedCtes?.() ?? []);
      for (const cte of legCtes) {
        const declared = hoistedCtes.find(existing => existing.name === cte.name);

        if (declared === undefined) {
          hoistedCtes.push(cte);
          continue;
        }

        // Identity first — re-attaching the SAME `DbCte` to several legs is the
        // intended case and a no-op. Otherwise the two definitions must be the same
        // by content to be collapsed (see sameCteDefinition); anything else is a name
        // collision the emitted SQL cannot represent, so fail loudly instead of
        // binding a leg to somebody else's CTE.
        if (!sameCteDefinition(declared, cte)) {
          throw new Error(
            `Union legs attach two different CTEs named "${cte.name}". A statement-level WITH declares each ` +
              `name once, so the second definition would be silently discarded and its leg would read the ` +
              `first one's rows. Rename one of them, or attach the same DbCte instance to both legs.`
          );
        }
      }
    }

    const outerHoistedCteNames = context.hoistedCteNames;

    // A CTE the ENCLOSING statement already declares (this union nested in it as a subquery) is read
    // from there: declaring it again inside the subquery would re-bind its params and — for a
    // data-modifying CTE — be invalid SQL. A different CTE under a declared name is refused.
    const declaredHere = hoistedCtes.filter(cte => !isStatementCte(outerHoistedCteNames, cte));

    if (isNested) {
      assertStatementLevelCtes(declaredHere, undefined);
    }

    // Each body is renumbered from where ITS parameters land (a nested union's after the statement's)
    const withParts: string[] = [];

    if (hoistedCtes.length > 0) {
      for (const cte of declaredHere) {
        withParts.push(cteDeclarationAt(cte, context.paramCounter));
        context.params.push(...cte.params);
        context.paramCounter += cte.params.length;
      }

      context.hoistedCteNames = declareStatementCtes(outerHoistedCteNames, hoistedCtes);
    }

    const sqlParts: string[] = [];

    // The legs' values reach the driver as they are — unless a UNION compares them (json has no
    // equality): only then does an arrayAgg a leg projects stay array_agg on a driver without
    // native array results. Nested, the union is such a value only as the enclosing projection's root.
    const outerJsonArrayProjection = context.jsonArrayProjection;
    context.jsonArrayProjection = (isNested ? outerJsonArrayProjection === true : !this.client.supportsBinaryArrayResults())
      && this.components.every(component => component.unionType !== 'UNION');

    try {
      for (let i = 0; i < this.components.length; i++) {
        const component = this.components[i];

        if (i > 0 && component.unionType) {
          sqlParts.push(component.unionType);
        }

        // Each component query should be wrapped in parentheses
        const componentSql = component.buildSql(context, selections?.[i]);
        sqlParts.push(`(${componentSql})`);
      }
    } finally {
      context.jsonArrayProjection = outerJsonArrayProjection;
    }

    // Restore whatever the enclosing builder had declared — the hoist is scoped to
    // this union's legs and must not leak into a sibling expression.
    context.hoistedCteNames = outerHoistedCteNames;

    let body = sqlParts.join('\n');

    // Add ORDER BY (applies to the entire union result)
    if (this.orderByFields.length > 0) {
      const orderParts = this.orderByFields.map(({ field, direction }) => `"${field}" ${direction}`);
      body += `\nORDER BY ${orderParts.join(', ')}`;
    }

    // Add LIMIT
    if (this.limitValue !== undefined) {
      body += `\nLIMIT ${this.limitValue}`;
    }

    // Add OFFSET
    if (this.offsetValue !== undefined) {
      body += `\nOFFSET ${this.offsetValue}`;
    }

    return {
      withClause: withParts.length > 0 ? `WITH ${withParts.join(', ')}` : '',
      body,
      dataModifying: withParts.length > 0 ? declaredHere.find(cte => cte.dataModifying)?.name : undefined,
    };
  }

  /**
   * Convert this union query to a subquery usable in WHERE, SELECT, JOIN, or
   * FROM clauses of an outer query. Mirrors {@link SelectQueryBuilder.asSubquery}
   * but composes a UNION ALL / UNION across multiple SELECT legs into a single
   * subquery expression.
   *
   * @template TMode - 'scalar' for a single value, 'array' for column list (use
   *   with `inSubquery(...)`), 'table' for full rows
   * @returns Subquery that can be passed to `inSubquery`, `exists`, etc. A `'table'` subquery's
   *   rows are the union's rows, and its columns read and bind the way the FIRST leg's columns do
   *   (see {@link getSelectionMetadata}) — a mapped column through its mapper — as a select's table
   *   subquery does.
   *
   * @example
   * ```typescript
   * // Filter outer query by the union of two id selections
   * const friendIds = db.userRelations
   *   .where(r => eq(r.parentId, userId))
   *   .select(r => r.slaveId)
   *   .unionAll(
   *     db.userRelations
   *       .where(r => eq(r.slaveId, userId))
   *       .select(r => r.parentId)
   *   )
   *   .asSubquery('array');
   *
   * const rows = await db.usersEshop
   *   .where(u => inSubquery(u.id, friendIds))
   *   .select(u => ({ id: u.id, name: u.name }))
   *   .toList();
   * ```
   */
  asSubquery<TMode extends 'scalar' | 'array' | 'table' = 'table'>(
    mode: TMode = 'table' as TMode
  ): Subquery<
    TMode extends 'scalar' ? TSelection : TMode extends 'array' ? TSelection[] : TSelection,
    TMode
  > {
    const selections = this.components.map(({ ownerBuilder }) => new SharedSelection(() => ownerBuilder?._evaluateUnionLeg?.()));
    const sqlBuilder = (outerContext: SqlBuildContext & { tableAlias?: string }): string => {
      // Reuse the outer context so $1, $2, ... numbering and the params array
      // chain across the whole composite statement.
      return this.buildSql(outerContext, selections.map(selection => () => selection.take()));
    };
    // Every leg's correlations to the enclosing query, as a single SELECT's subquery reports its
    // own: a leg reading `outer.nav.col` needs the enclosing query to JOIN that navigation.
    const outerFieldRefs = this.components.flatMap(component => component.ownerBuilder?._getOuterFieldRefs?.() ?? []);
    // A scalar union of one column reads like the first leg's column (see scalarSubqueryRead)
    const scalarRead = mode === 'scalar' ? once(() => scalarSubqueryRead(this.firstLegSelection())) : undefined;
    // A table union's columns read and bind like the first leg's (its mapper, its SQL type), as a select's table
    // subquery keeps its own selection: without it a joined union's mapped column read the driver value and bound a
    // compared value raw (a Date against an integer column)
    const selectionMetadata = mode === 'table' ? once(() => this.firstLegSelection()) : undefined;
    const subquery = new Subquery(sqlBuilder, mode, selectionMetadata, outerFieldRefs, scalarRead) as any;
    subquery._shapeWriter = (shape: StatementShape): void => this._writeShape(shape, selections.map(selection => () => selection.read()));

    return subquery;
  }

  /** The statement `build` gives, from the kept SQL when a union of the same shape was built before (see StatementCache). */
  private statement(
    kind: 'rows' | 'count',
    build: (selections: ReadonlyArray<() => any> | undefined) => { sql: string; params: any[] }
  ): { sql: string; params: any[] } {
    if (!StatementCache.isEnabled()) {
      return build(undefined);
    }

    const selections = this.components.map(({ ownerBuilder }) => once(() => ownerBuilder?._evaluateUnionLeg?.()));

    return StatementCache.statement((this.components[0]?.ownerBuilder as any)?.schema ?? UnionQueryBuilder, shape => {
      shape.atom(kind);
      shape.atom(this.client.supportsBinaryArrayResults());
      this._writeShape(shape, selections);

      if (shape.dataModifying) {
        shape.refuse('a union with a data-modifying CTE');
      }
    }, (): BuiltStatement => ({ ...build(selections), nestedPaths: NO_NESTED_PATHS }));
  }

  /** Writes down what this union renders, see StatementShape. @internal */
  _writeShape(shape: StatementShape, selections: ReadonlyArray<() => any>): void {
    shape.atom(UnionQueryBuilder);
    shape.atom(this.limitValue);
    shape.atom(this.offsetValue);
    shape.atom(this.orderByFields.length);

    for (const { field, direction } of this.orderByFields) {
      shape.atom(field);
      shape.atom(direction);
    }

    shape.atom(this.components.length);

    for (let i = 0; i < this.components.length; i++) {
      const { unionType, ownerBuilder } = this.components[i];
      shape.atom(unionType);

      if (ownerBuilder?._writeUnionLeg === undefined) {
        shape.refuse('a union leg of another kind');
        return;
      }

      ownerBuilder._writeUnionLeg(shape, selections[i]);
    }
  }

  /**
   * Get the SQL string for debugging
   *
   * @returns The SQL that would be executed
   */
  toSql(): string {
    return this.buildSql().sql;
  }

  /**
   * Create a mock row for orderBy selector
   */
  private createMockRow(): any {
    // Create a proxy that returns FieldRef objects for any property access
    return new Proxy({}, {
      get: (_target, prop: string | symbol) => {
        if (typeof prop === 'symbol') return undefined;
        return {
          __fieldName: prop,
          __dbColumnName: prop,
        } as FieldRef;
      },
      has: () => true,
    });
  }

  /**
   * Clone this builder
   */
  private clone(): UnionQueryBuilder<TSelection> {
    const cloned = Object.create(UnionQueryBuilder.prototype) as UnionQueryBuilder<TSelection>;
    cloned.components = [...this.components];
    cloned.orderByFields = [...this.orderByFields];
    cloned.limitValue = this.limitValue;
    cloned.offsetValue = this.offsetValue;
    cloned.client = this.client;
    cloned.executor = this.executor;
    return cloned;
  }
}

/**
 * Check if a value is a UnionQueryBuilder
 */
export function isUnionQueryBuilder(value: any): value is UnionQueryBuilder<any> {
  return value instanceof UnionQueryBuilder;
}
