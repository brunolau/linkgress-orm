import type { DbColumn, ExtractDbColumnKeys, ExtractDbColumns } from './db-column';
import { RowOnDemand } from '../query/row-on-demand';

/**
 * A column-only row of an entity: one column ref per mapped property, rendering qualified by an explicit
 * alias (`"v"."col"`) — or unqualified (`"col"`) where no alias is in scope. It is the row a statement
 * hands a callback when only the row's own columns exist there: the `existing` / `excluded` rows of an
 * upsert's conflict arm, the `t` / `v` rows of a bulk update or a row-guarded insert, the `old` row of a
 * RETURNING, an index expression's columns. Navigations are not in scope in those statements.
 */
export type ColumnRow<TEntity> = {
  readonly [K in ExtractDbColumnKeys<TEntity>]-?: DbColumn<ExtractDbColumns<TEntity>[K]>;
};

/** The part of a table schema a column row is built from. */
interface ColumnRowSchema {
  name: string;
  columns: Record<string, unknown>;
  relations: Record<string, unknown>;
}

/**
 * Build a {@link ColumnRow} over `schema`: every mapped property is a FieldRef carrying its column name,
 * mapper and SQL type, qualified by `alias` — or UNQUALIFIED when `alias` is `null` (an index expression,
 * an ON CONFLICT arbiter predicate). Each property returns the same ref object on every access.
 * Accessing a navigation throws, naming `usage`. `chainId` stamps the refs with a query-chain
 * identity (an aliased scope's rows: a query nested in the scope then reads them as correlations).
 * @internal
 */
export function createColumnRow<TEntity = any>(schema: ColumnRowSchema, alias: string | null, usage: string, chainId?: number): ColumnRow<TEntity> {
  return new Proxy({}, new ColumnRowOnDemand(schema, alias, usage, chainId)) as ColumnRow<TEntity>;
}

/** Reads the refs a column row has handed out, by property name (see {@link handedOutBy}). */
const COLUMN_ROW_REFS = Symbol('linkgress.columnRowRefs');

/** Whether `ref` is a column ref `row` — a {@link createColumnRow} — handed out: the same object, not an equal one. @internal */
export function handedOutBy(row: any, ref: any): boolean {
  return (row[COLUMN_ROW_REFS] as Map<string, unknown>).get(ref.__fieldName) === ref;
}

/** A {@link createColumnRow}: a column's ref is built when it is read. */
class ColumnRowOnDemand extends RowOnDemand {
  private readonly refs = new Map<string, unknown>();

  constructor(
    private readonly schema: ColumnRowSchema,
    private readonly alias: string | null,
    private readonly usage: string,
    private readonly chainId: number | undefined
  ) {
    super();
  }

  protected holds(name: string | symbol): boolean {
    return name === COLUMN_ROW_REFS || Object.prototype.hasOwnProperty.call(this.schema.columns, name)
      || Object.prototype.hasOwnProperty.call(this.schema.relations, name);
  }

  protected read(name: any): unknown {
    return name === COLUMN_ROW_REFS
      ? this.refs
      : Object.prototype.hasOwnProperty.call(this.schema.columns, name) ? this.refOf(name) : this.refuse(name);
  }

  protected define(row: any): void {
    for (const propName of Object.keys(this.schema.columns)) {
      Object.defineProperty(row, propName, { get: () => this.refOf(propName), enumerable: true });
    }

    for (const relName of Object.keys(this.schema.relations)) {
      Object.defineProperty(row, relName, { get: () => this.refuse(relName), enumerable: false });
    }

    Object.defineProperty(row, COLUMN_ROW_REFS, { value: this.refs, enumerable: false });
  }

  private refuse(relName: string): never {
    throw new Error(`${this.usage}: navigation "${relName}" is not available — only the row's own columns are in scope`);
  }

  private refOf(propName: string): unknown {
    let ref = this.refs.get(propName) as Record<string, unknown> | undefined;

    if (ref === undefined) {
      const config = (this.schema.columns[propName] as any).build();
      // Key order as the upsert / bulk-update proxies always built it (nothing may depend on it, but a
      // refactor is no place to find out)
      ref = this.alias !== null
        ? { __fieldName: propName, __dbColumnName: config.name, __tableAlias: this.alias, __mapper: config.mapper, __sqlType: config.type }
        : { __fieldName: propName, __dbColumnName: config.name, __mapper: config.mapper, __sqlType: config.type };

      if (this.chainId !== undefined) {
        ref.__chainId = this.chainId;
      }

      this.refs.set(propName, ref);
    }

    return ref;
  }
}
