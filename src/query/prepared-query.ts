import type { DatabaseClient } from '../database/database-client.interface';
import type { DataContext, QueryExecutor } from '../entity/db-context';
import { toPgArrayLiteral } from '../types/custom-types';
import { PlaceholderSlots } from './conditions';
import { FutureQuery, FutureSingleQuery } from './future-query';
import type { FutureBatchMeta } from './future-query';

/** What `prepare()` hands its query besides the SQL. @internal */
export interface PreparedQueryRun {
  /** The executor of the query that was prepared, with what `.withTimeout()` and the like set on it. */
  executor?: QueryExecutor;
  /** How the rows of the query travel through a batch. */
  batchMeta?: () => FutureBatchMeta;
}

/**
 * Prepared query for efficient reusable parameterized queries.
 *
 * Prepared queries build the SQL once and allow multiple executions
 * with different parameter values. This is useful for:
 * 1. Query building optimization - Build SQL once, execute many times
 * 2. Type-safe placeholders - Named parameters with validation
 * 3. Developer ergonomics - Cleaner API for reusable queries
 *
 * Every other value the query binds — a literal (`eq(u.isActive, true)`), a `param()`, a CTE's
 * parameters — is bound on every execution as it was when the query was prepared.
 *
 * A statement it sends is treated as the same query's `toList()` would be: it is logged and timed, reported when it is
 * slow, sent named with `preparedStatements`, and `.withTimeout()` holds for it.
 *
 * @example
 * const getUserById = db.users
 *   .where(u => eq(u.id, sql.placeholder('userId')))
 *   .prepare('getUserById');
 *
 * await getUserById.execute({ userId: 10 });
 * await getUserById.execute({ userId: 20 });
 *
 * @example
 * // Multiple placeholders
 * const searchUsers = db.users
 *   .where(u => and(
 *     gt(u.age, sql.placeholder('minAge')),
 *     like(u.name, sql.placeholder('namePattern'))
 *   ))
 *   .prepare('searchUsers');
 *
 * await searchUsers.execute({ minAge: 18, namePattern: '%john%' });
 */
export class PreparedQuery<TResult, TParams extends Record<string, any> = Record<string, any>> {
  /**
   * Every `$n` of the statement: the value the build bound for it, or — a placeholder's slot —
   * `null` until an execution fills it.
   */
  private readonly boundTemplate: unknown[];

  private batchMeta: FutureBatchMeta | undefined;

  /**
   * @param sql - The prepared SQL query string with $1, $2, etc. placeholders
   * @param placeholderMap - Map of placeholder names to their 1-indexed parameter positions
   * @param paramCount - Total number of parameters in the query
   * @param client - The database client for execution
   * @param transformFn - Function to transform raw database rows to the result type
   * @param name - Optional name for the prepared query (for debugging)
   * @param boundParams - The values the build bound for every NON-placeholder `$n`, in `$n` order
   *   (placeholders take a number but bind nothing at build time)
   * @param run - What the query runs with
   */
  constructor(
    private readonly sql: string,
    private readonly placeholderMap: Map<string, number>,
    private readonly paramCount: number,
    private readonly client: DatabaseClient,
    private readonly transformFn: (rows: any[]) => TResult[],
    public readonly name: string,
    boundParams: readonly unknown[] = [],
    private readonly run: PreparedQueryRun = {}
  ) {
    const placeholderSlots = new Set(placeholderMap.values());
    let next = 0;

    this.boundTemplate = Array.from({ length: paramCount }, (_, index) =>
      placeholderSlots.has(index + 1) || next >= boundParams.length ? null : boundParams[next++]);
  }

  /**
   * Execute the prepared query with the given parameters
   *
   * @param params - Object mapping placeholder names to their values
   * @param context - The context to run on instead of the one the query was prepared on: the one a
   *   `transaction()` hands its callback, to run inside it
   * @returns Promise resolving to the query results
   * @throws Error if a required placeholder parameter is missing
   *
   * @example
   * const result = await preparedQuery.execute({ userId: 10 });
   *
   * @example
   * await db.transaction(async tx => {
   *   const result = await preparedQuery.execute({ userId: 10 }, tx);
   * });
   */
  async execute(params: TParams, context?: DataContext<any>): Promise<TResult[]> {
    const values = this.valuesOf(params);
    const { client, executor } = this.connectionOf(context);
    const { rows } = executor ? await executor.query(this.sql, values) : await client.query(this.sql, values);

    return executor?.getOptions().rawResult ? rows as TResult[] : this.transformFn(rows);
  }

  /**
   * The query with its values, to run it with others: a leg of a {@link QueryBatch}, or a future of a
   * {@link FutureQueryRunner}. It costs no build, only the values are new.
   *
   * @param params - Object mapping placeholder names to their values
   * @param context - The context to run on, see {@link execute}. All legs of a batch run on one
   * @throws Error if a required placeholder parameter is missing
   *
   * @example
   * const batch = new QueryBatch();
   * const user = batch.addFirstOrDefault(getUserById.bind({ userId: 10 }), 'user');
   * const posts = batch.addList(db.posts.where(p => eq(p.userId, 10)), 'posts');
   * await batch.executeBatch();
   */
  bind(params: TParams, context?: DataContext<any>): BoundPreparedQuery<TResult> {
    const { client, executor } = this.connectionOf(context);
    this.batchMeta ??= this.run.batchMeta?.();

    return new BoundPreparedQuery(this.sql, this.valuesOf(params), this.transformFn, client, executor, this.batchMeta);
  }

  /**
   * Get the prepared SQL string (for debugging)
   */
  getSql(): string {
    return this.sql;
  }

  /**
   * Get the placeholder names used in this query
   */
  getPlaceholderNames(): string[] {
    return Array.from(this.placeholderMap.keys());
  }

  /** The values of one execution: those bound as built, each placeholder's slot from the named params. */
  private valuesOf(params: TParams): unknown[] {
    const values = [...this.boundTemplate];

    for (const [name, index] of this.placeholderMap) {
      if (!(name in params)) {
        throw new Error(`Missing parameter: ${name}`);
      }

      const value: unknown = (params as Record<string, any>)[name];
      // Convert from 1-indexed (SQL $1, $2) to 0-indexed array
      values[index - 1] = Array.isArray(value) && this.placeholderMap instanceof PlaceholderSlots && this.placeholderMap.arrays.has(name)
        ? toPgArrayLiteral(value)
        : value;
    }

    return values;
  }

  private connectionOf(context: DataContext<any> | undefined): { client: DatabaseClient; executor: QueryExecutor | undefined } {
    if (context === undefined) {
      return { client: this.client, executor: this.run.executor };
    }

    if (typeof context?._connection !== 'function') {
      throw new TypeError(`Prepared query "${this.name}": expected a context to run on — the one db.transaction() hands its callback, or another DataContext`);
    }

    const { client, executor } = context._connection();

    // The SQL carries arrays in the form the client it was built for reads
    if (client.supportsBinaryArrayResults() !== this.client.supportsBinaryArrayResults()) {
      throw new Error(`Prepared query "${this.name}" was built for another kind of database client than the one of the context it is to run on — prepare it on a context of that client`);
    }

    return { client, executor: this.run.executor === undefined ? executor : this.run.executor.settingsOver(client, executor) };
  }
}

/** A {@link PreparedQuery} with its values: see {@link PreparedQuery.bind}. */
export class BoundPreparedQuery<TResult> {
  /** @internal */
  constructor(
    private readonly sql: string,
    private readonly values: unknown[],
    private readonly transformFn: (rows: any[]) => TResult[],
    private readonly client: DatabaseClient,
    private readonly executor: QueryExecutor | undefined,
    private readonly batchMeta: FutureBatchMeta | undefined
  ) {}

  /** All rows, as a future. */
  future(): FutureQuery<TResult> {
    return this.prepared(new FutureQuery(this.sql, this.values, this.transformFn, this.client, this.executor));
  }

  /** The first row or `null`, as a future. The SQL is the one that was prepared: prepare it with `.limit(1)`. */
  futureFirstOrDefault(): FutureSingleQuery<TResult> {
    return this.prepared(new FutureSingleQuery(this.sql, this.values, this.transformFn, this.client, this.executor));
  }

  private prepared<TFuture extends FutureQuery<TResult> | FutureSingleQuery<TResult>>(future: TFuture): TFuture {
    future._batchMeta = this.batchMeta;
    future._prepared = true;

    return future;
  }
}
