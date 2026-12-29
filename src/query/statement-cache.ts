import { ShapeNode, StatementShape } from './statement-shape';

/** What building a statement gives. @internal */
export interface BuiltStatement {
  sql: string;
  params: any[];
  nestedPaths: Set<string>;
}

/** Two values PostgreSQL gets as the same parameter. */
const sameValue = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) {
    return true;
  }

  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }

  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
  }

  if (a.constructor !== b.constructor) {
    return false;
  }

  if (Array.isArray(a)) {
    return a.length === (b as unknown[]).length && a.every((item, index) => sameValue(item, (b as unknown[])[index]));
  }

  if (ArrayBuffer.isView(a)) {
    return sameBytes(a, b as ArrayBufferView);
  }

  const proto = Object.getPrototypeOf(a);

  if (proto !== Object.prototype && proto !== null) {
    return false;
  }

  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
};

const sameBytes = (a: ArrayBufferView, b: ArrayBufferView): boolean => {
  const left = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const right = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

  return left.length === right.length && left.every((byte, index) => byte === right[index]);
};

/** Which of a shape's values each `$n` of its statement is. */
interface ValueSlots {
  /** `undefined`: the values, as they were written. */
  slots: number[] | undefined;
  /** @see KeptStatement.equal */
  equal: number[];
}

/**
 * Finds the values of a shape among the parameters its build bound — by the values themselves, so two that are alike
 * are told apart by their order, which holds only for a query whose values are alike too (`equal`). `undefined` when
 * they are not the same values: the statement is not kept.
 */
const slotsOf = (values: readonly unknown[], params: readonly unknown[]): ValueSlots | undefined => {
  const groups: number[][] = [];
  const byValue = new Map<unknown, number[]>();

  /** The values like this one: a primitive by itself, an object by what PostgreSQL gets. */
  const groupOf = (value: unknown): number[] | undefined => byValue.get(value)
    ?? (typeof value === 'object' && value !== null ? groups.find((group) => sameValue(values[group[0]], value)) : undefined);

  for (let i = 0; i < values.length; i++) {
    const group = groupOf(values[i]);

    if (group !== undefined) {
      group.push(i);
    } else {
      const alone = [i];
      groups.push(alone);
      byValue.set(values[i], alone);
    }
  }

  const used = new Map<number[], number>();
  const slots: number[] = new Array(params.length);
  let inOrder = params.length === values.length;

  for (let p = 0; p < params.length; p++) {
    const group = groupOf(params[p]);

    if (group === undefined) {
      return undefined;
    }

    const count = used.get(group) ?? 0;
    used.set(group, count + 1);
    slots[p] = group[Math.min(count, group.length - 1)];
    inOrder &&= slots[p] === p;
  }

  const equal: number[] = [];

  for (const group of groups) {
    const count = used.get(group) ?? 0;

    if (count === 0 || (group.length > 1 && count !== group.length)) {
      return undefined;
    }

    for (let k = 1; k < group.length; k++) {
      equal.push(group[0], group[k]);
    }
  }

  return { slots: inOrder ? undefined : slots, equal };
};

/** One statement whose SQL is kept. @internal */
export class KeptStatement {
  /** What the build left on each of the shape's collections. */
  private readonly readPlans: readonly unknown[];
  /** @see StatementShape.readers */
  private readonly readers: readonly unknown[];

  constructor(
    readonly sql: string,
    readonly nestedPaths: Set<string>,
    /** `$n` → which value of the shape it is; `undefined`: the values, as they were written. */
    private readonly slots: readonly number[] | undefined,
    /** Values that were equal when the SQL was kept, pairwise: which `$n` reads which of them is known only while they are. */
    private readonly equal: readonly number[],
    shape: StatementShape
  ) {
    this.readPlans = shape.collections.map((collection) => collection._readPlan());
    this.readers = shape.readers;
  }

  /** Whether this is the statement of a query with the same atoms. */
  serves(shape: StatementShape): boolean {
    const { equal } = this;
    const { values } = shape;

    for (let i = 0; i < equal.length; i += 2) {
      if (!sameValue(values[equal[i]], values[equal[i + 1]])) {
        return false;
      }
    }

    return this.readsAlike(shape);
  }

  /** Whether each reader of the kept query has one in this query to take its place — the plans tell them apart by identity. */
  private readsAlike(shape: StatementShape): boolean {
    const own = this.readers;
    const other = shape.readers;
    let i = 0;

    while (i < own.length && Object.is(own[i], other[i])) {
      i++;
    }

    if (i === own.length) {
      return true;
    }

    const substitutes = new Map<unknown, unknown>();

    for (i = 0; i < own.length; i++) {
      if (!substitutes.has(own[i])) {
        substitutes.set(own[i], other[i]);
      } else if (!Object.is(substitutes.get(own[i]), other[i])) {
        return false;
      }
    }

    shape.substitutes = substitutes;

    return true;
  }

  /** The parameters, from the values of a query it serves. */
  params(values: unknown[]): unknown[] {
    const { slots } = this;

    if (slots === undefined) {
      return values;
    }

    const params: unknown[] = new Array(slots.length);

    for (let i = 0; i < slots.length; i++) {
      params[i] = values[slots[i]];
    }

    return params;
  }

  /** The statement of a query it serves, whose rows are then read by what the kept query's build left. */
  statement(shape: StatementShape): BuiltStatement {
    const { collections } = shape;

    for (let i = 0; i < collections.length; i++) {
      collections[i]._adoptReadPlan(this.readPlans[i], shape.substitutes);
    }

    return { sql: this.sql, params: this.params(shape.values), nestedPaths: this.nestedPaths };
  }
}

/** Values of one kind of shape that are alike in other ways: see {@link KeptStatement.serves}. */
const MAX_VARIANTS = 8;

/** A statement with more values is one of many lengths: a key list written out. */
const MAX_VALUES = 1_000;

/**
 * Keeps the SQL of the queries built so far, and hands it to every later query that renders the same: the query is
 * still written and evaluated as always, but its SQL is not put together again.
 *
 * A query is recognised by its shape (see {@link StatementShape}), never by its text or by where it stands in the
 * code: two queries that would render different SQL have different shapes, and a query that cannot say what it renders
 * is built as always. The SQL, the parameters and the rows are the same with the switch on and off.
 *
 * Like {@link MockRowCache}, which it goes best with, it is a static switch the HOST APPLICATION flips at boot.
 * Default: OFF.
 */
export class StatementCache {
  /**
   * About how many bytes of SQL and shapes are kept. When they are full all of it is dropped and collected anew: an
   * application has a limited number of statements, so a cache that fills up holds mostly ones that never come back.
   */
  static readonly MAX_BYTES = 64 * 1024 * 1024;

  private static enabled = false;
  private static verifying = false;
  private static roots = new WeakMap<object, ShapeNode>();
  /** The SQL of the statements. */
  private static texts = new Set<string>();
  private static statements = 0;
  private static bytes = 0;
  private static hits = 0;
  private static misses = 0;
  private static unkept = 0;
  private static refused = new Map<string, number>();

  private constructor() {
    // static class — never instantiated
  }

  /** Turns the cache on or off, for the next query. */
  static setEnabled(value: boolean): void {
    StatementCache.enabled = value === true;
  }

  static isEnabled(): boolean {
    return StatementCache.enabled;
  }

  /**
   * For a test suite: builds every statement anyway, and throws when the one kept is not the same. The rows are still
   * read by what was kept, so a test that checks them checks that too.
   */
  static setVerifying(value: boolean): void {
    StatementCache.verifying = value === true;
  }

  /** What the cache holds and how often it had the statement. `refused`: queries that are always built, by reason. */
  static diagnostics(): {
    enabled: boolean;
    statements: number;
    bytes: number;
    maxBytes: number;
    hits: number;
    misses: number;
    unkept: number;
    refused: Record<string, number>;
  } {
    return {
      enabled: StatementCache.enabled,
      statements: StatementCache.statements,
      bytes: StatementCache.bytes,
      maxBytes: StatementCache.MAX_BYTES,
      hits: StatementCache.hits,
      misses: StatementCache.misses,
      unkept: StatementCache.unkept,
      refused: Object.fromEntries(StatementCache.refused),
    };
  }

  /** Drops what is kept: a setting every statement is rendered with has changed. @internal */
  static forget(): void {
    if (StatementCache.statements > 0) {
      StatementCache.roots = new WeakMap();
      StatementCache.texts.clear();
      StatementCache.statements = 0;
      StatementCache.bytes = 0;
    }
  }

  /** Test seam: drops what is kept and what was counted, and restores the default state. */
  static reset(): void {
    StatementCache.forget();
    StatementCache.enabled = StatementCache.verifying = false;
    StatementCache.hits = StatementCache.misses = StatementCache.unkept = 0;
    StatementCache.refused.clear();
  }

  /** Whether a query gets this very SQL again when it comes again: what is made of it is worth keeping too. @internal */
  static keeps(sql: string): boolean {
    return StatementCache.texts.has(sql);
  }

  /**
   * The statement `build` gives, or the one kept for a query of the same shape.
   * @param table Whose statements it is looked for among.
   * @internal
   */
  static statement(table: object, write: (shape: StatementShape) => void, build: () => BuiltStatement): BuiltStatement {
    let root = StatementCache.roots.get(table);

    if (root === undefined) {
      root = new ShapeNode();
      StatementCache.roots.set(table, root);
    }

    const shape = new StatementShape(root, StatementCache.verifying);
    write(shape);

    if (shape.refusal !== undefined) {
      StatementCache.refused.set(shape.refusal, (StatementCache.refused.get(shape.refusal) ?? 0) + 1);

      return build();
    }

    const kept = shape.kept?.find((statement) => statement.serves(shape));

    if (kept !== undefined) {
      StatementCache.hits++;

      return StatementCache.verifying ? StatementCache.verified(kept, shape, build()) : kept.statement(shape);
    }

    StatementCache.misses++;
    const built = build();
    StatementCache.keep(shape, built);

    return built;
  }

  private static keep(shape: StatementShape, built: BuiltStatement): void {
    const slots = shape.values.length > MAX_VALUES ? undefined : slotsOf(shape.values, built.params);
    const size = 256 + 8 * (shape.length + shape.values.length) + built.sql.length;

    if (StatementCache.bytes + size > StatementCache.MAX_BYTES) {
      StatementCache.forget();
      return;
    }

    const place = slots === undefined ? undefined : shape.place();

    if (slots === undefined || place === undefined) {
      StatementCache.unkept++;
      return;
    }

    place.statements ??= [];
    place.statements.unshift(new KeptStatement(built.sql, built.nestedPaths, slots.slots, slots.equal, shape));
    StatementCache.texts.add(built.sql);
    StatementCache.bytes += size;

    if (place.statements.length > MAX_VARIANTS) {
      StatementCache.texts.delete(place.statements.pop()!.sql);
    } else {
      StatementCache.statements++;
    }
  }

  private static verified(kept: KeptStatement, shape: StatementShape, built: BuiltStatement): BuiltStatement {
    const params = kept.params(shape.values);

    if (kept.sql !== built.sql || !sameValue(params, built.params) || !sameValue([...kept.nestedPaths].sort(), [...built.nestedPaths].sort())) {
      let at = 0;

      while (at < kept.sql.length && kept.sql[at] === built.sql[at]) {
        at++;
      }

      throw new Error(
        `StatementCache: the kept SQL is not the SQL of this query.\nkept:  …${kept.sql.slice(Math.max(0, at - 80), at + 160)}\n`
        + `built: …${built.sql.slice(Math.max(0, at - 80), at + 160)}\nkept params:  ${String(JSON.stringify(params)).slice(0, 300)}\n`
        + `built params: ${String(JSON.stringify(built.params)).slice(0, 300)}`
      );
    }

    return kept.statement(shape);
  }
}
