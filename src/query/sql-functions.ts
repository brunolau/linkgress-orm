import type { StatementShape } from './statement-shape';
import type { DbColumn } from '../entity/db-column';
import { toPgArrayLiteral } from '../types/custom-types';
import {
  and,
  applyToDriverMapper,
  assertPgTypeName,
  castTo,
  Condition,
  declaredSqlType,
  DRIVER_VALUE_MAPPER,
  FieldLike,
  FieldRef,
  getValueMapper,
  isPlainSqlValue,
  numericTypeName,
  operandSqlType,
  PgCastType,
  pickResultMapper,
  Placeholder,
  quoteSqlLiteral,
  SqlBuildContext,
  SqlFragment,
  varcharTypeName,
  WhereConditionBase,
} from './conditions';
import { getterOf } from './query-utils';
import { readerThrough } from './shared-values';
import { chunkJsonBuildArgs, JSON_BUILD_OBJECT_MAX_PAIRS, jsonTextSpliceParts, POSTGRES_FUNC_MAX_ARGS, usesSqlJsonConstructors } from './sql-utils';

/**
 * SQL expression helpers — the built-in spelling of the expressions that otherwise end up
 * hand-written in `sql` templates: casts, literals, CASE, GREATEST/LEAST/NULLIF,
 * IS DISTINCT FROM, string, math and date/time functions, JSONB paths and mutations, and
 * array-column operators.
 *
 * Every helper returns a `SqlFragment` (or, for predicates, a fragment usable as a
 * Condition), so helpers nest inside each other, inside `sql` templates, in `select`,
 * `where`, `orderBy`, UPDATE assignments and upsert values. Column refs inside them keep
 * their navigation information, so JOIN detection sees through any depth of nesting.
 *
 * ## Plain JS values
 * A plain JS value (string, number, boolean, bigint, Date, object) is always sent as a bind
 * parameter — never inlined — except through {@link literal}. Where PostgreSQL cannot infer
 * the parameter's type from context (every branch of a CASE is a literal, the VARIADIC
 * `concat` / `jsonb_build_object`, a function argument) the helper types it from its JS type:
 *
 * | JS value | PostgreSQL type |
 * |---|---|
 * | boolean | `boolean` |
 * | integer in int4 range | `integer` |
 * | other safe integer / bigint | `bigint` |
 * | other number | `double precision` |
 * | string | `text` |
 * | Date | `timestamptz` |
 * | plain object / array | `jsonb` (serialized with `JSON.stringify`) |
 *
 * Where a column or expression already fixes the type (a CASE with one column branch, the
 * right-hand side of IS DISTINCT FROM), literals stay untyped and PostgreSQL resolves them
 * against it — the same way `eq(col, value)` binds.
 */

// ============================================================================
// Shared types and value handling
// ============================================================================

/** Anything an expression helper accepts as an operand: a column, a fragment or a plain value. */
export type SqlOperand<V = any> = FieldLike<V> | DbColumn<V> | SqlFragment<V> | V;

/** The value type an operand carries: fragment and column types unwrap, conditions are boolean. */
export type OperandValue<T> = T extends SqlFragment<infer V>
  ? V
  : T extends DbColumn<infer V>
    ? V
    : T extends WhereConditionBase
      ? boolean
      : T extends FieldRef<any, infer V>
        ? V
        : T;

const INT4_MIN = -2147483648;
const INT4_MAX = 2147483647;

/** SQL NULL, untyped — PostgreSQL resolves it against the other operands. */
const NULL_SQL = new SqlFragment<null>(['NULL'], []);

/** Reads numeric and bigint results (which the drivers return as strings) back as JS numbers. */
const NUMBER_RESULT_MAPPER = {
  fromDriver: (value: unknown) => (value == null ? value : Number(value)),
};

/**
 * Whether `mapper` is the numeric-result mapper of the helpers (`agg.count()` / `sum()` / `avg()`,
 * `round()`, `extract()`, a numeric `literal()`, …): it reads the driver's text and a JSON number alike,
 * so such a value travels through a QueryBatch as it is. @internal
 */
export function isNumberResultMapper(mapper: unknown): boolean {
  return mapper === NUMBER_RESULT_MAPPER;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    return false;
  }

  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The PostgreSQL type a plain JS value binds as when nothing else fixes it (see the table in
 * the module docs), or `undefined` for values that should stay untyped.
 */
export function pgTypeOfValue(value: unknown): string | undefined {
  switch (typeof value) {
    case 'boolean':
      return 'boolean';
    case 'number':
      if (Number.isInteger(value)) {
        if (value >= INT4_MIN && value <= INT4_MAX) {
          return 'integer';
        }
        return Number.isSafeInteger(value) ? 'bigint' : 'double precision';
      }
      return 'double precision';
    case 'bigint':
      return 'bigint';
    case 'string':
      return 'text';
    case 'object':
      if (value instanceof Date) {
        return 'timestamptz';
      }
      if (Array.isArray(value) || isPlainObject(value)) {
        return 'jsonb';
      }
      return undefined;
    default:
      return undefined;
  }
}

/**
 * A plain value typed from its JS type (`CAST($1 AS integer)`), SQL NULL for null/undefined;
 * anything else (columns, fragments, conditions) passes through.
 */
function typedOperand(value: unknown): unknown {
  if (!isPlainSqlValue(value)) {
    return value;
  }

  if (value === null || value === undefined) {
    return NULL_SQL;
  }

  const pgType = pgTypeOfValue(value);
  return pgType ? castTo(value, pgType) : value;
}

/**
 * Prepare a set of operands that PostgreSQL unifies into ONE result type (CASE results,
 * GREATEST/LEAST, NULLIF, COALESCE-like lists):
 * - the first mapper found on a column/fragment operand becomes the result mapper, and its
 *   `toDriver` is applied to the plain values (as `coalesce` does);
 * - when every operand is a plain value, each is typed from its JS type — otherwise
 *   PostgreSQL would resolve the whole expression as text;
 * - when any operand is an expression, plain values stay untyped and PostgreSQL resolves
 *   them against it.
 */
function unifiedOperands(values: readonly unknown[]): { operands: unknown[]; mapper?: any } {
  const mapper = pickResultMapper(values) ?? DRIVER_VALUE_MAPPER;
  const allPlain = values.every(isPlainSqlValue);

  const operands = values.map((value) => {
    if (!isPlainSqlValue(value)) {
      return value;
    }

    if (value === null || value === undefined) {
      return NULL_SQL;
    }

    const driverValue = mapper ? applyToDriverMapper(value, mapper) : value;
    return allPlain ? typedOperand(driverValue) : driverValue;
  });

  return { operands, mapper };
}

/** `name(arg1, arg2, …)` with every plain argument typed from its JS type. */
function callFunction<T>(name: string, args: readonly unknown[], mapper: any = DRIVER_VALUE_MAPPER): SqlFragment<T> {
  const parts: string[] = [`${name}(`];
  for (let i = 1; i < args.length; i++) {
    parts.push(', ');
  }
  parts.push(')');

  return new SqlFragment<T>(parts, args.map(typedOperand), mapper);
}

/** `name()` with no arguments, or a bare keyword such as CURRENT_DATE. */
function sqlKeyword<T>(text: string): SqlFragment<T> {
  return new SqlFragment<T>([text], []);
}

function requireOperand(name: string, value: unknown): void {
  if (value === undefined) {
    throw new Error(`${name}: the operand is undefined — pass a column, a fragment or a value`);
  }
}

// ============================================================================
// Casts
// ============================================================================

/**
 * `CAST(value AS pgType)`.
 *
 * A column or fragment is cast as an expression; a plain value becomes ONE typed bind
 * parameter (`CAST($1 AS bigint)`); `null` becomes a typed NULL. The type name is validated
 * (it is inlined into the SQL). Fragments also offer the same as a method: `.cast('integer')`.
 *
 * @example
 * db.events.select(e => ({ day: cast<string>(e.startsAt, 'date') }))
 * db.orders.where(o => gt(cast(jsonbPathText(o.payload, 'qty'), 'integer'), 5))
 * cast(42, 'bigint')                    // CAST($1 AS bigint), params [42]
 */
export function cast<T = unknown>(value: SqlOperand | Placeholder<any>, pgType: PgCastType): SqlFragment<T> {
  return castTo<T>(value, pgType);
}

/** `CAST(value AS integer)` — read back as a JS number. */
export function castAsInt(value: SqlOperand): SqlFragment<number> {
  return castTo<number>(value, 'integer');
}

/** `CAST(value AS smallint)` — read back as a JS number. */
export function castAsSmallInt(value: SqlOperand): SqlFragment<number> {
  return castTo<number>(value, 'smallint');
}

/**
 * `CAST(value AS bigint)`. The drivers return int8 as a STRING (a JS number cannot hold every
 * int8) — chain `.mapWith(Number)` or `.mapWith(BigInt)` to convert.
 */
export function castAsBigInt(value: SqlOperand): SqlFragment<string> {
  return castTo<string>(value, 'bigint');
}

/**
 * `CAST(value AS numeric)` / `numeric(p)` / `numeric(p, s)`, read back as a JS number. For
 * the exact decimal text, use `cast<string>(value, 'numeric')` (the drivers return numeric
 * as a string).
 */
export function castAsNumeric(value: SqlOperand, precision?: number, scale?: number): SqlFragment<number> {
  return castTo<string>(value, numericTypeName(precision, scale)).mapWith<number>(Number);
}

/** `CAST(value AS double precision)` — read back as a JS number. */
export function castAsDouble(value: SqlOperand): SqlFragment<number> {
  return castTo<number>(value, 'double precision');
}

/** `CAST(value AS text)`. */
export function castAsString(value: SqlOperand): SqlFragment<string> {
  return castTo<string>(value, 'text');
}

/** `CAST(value AS varchar)` / `varchar(n)`. */
export function castAsVarchar(value: SqlOperand, length?: number): SqlFragment<string> {
  return castTo<string>(value, varcharTypeName(length));
}

/** `CAST(value AS boolean)`. */
export function castAsBoolean(value: SqlOperand): SqlFragment<boolean> {
  return castTo<boolean>(value, 'boolean');
}

/** `CAST(value AS date)`. */
export function castAsDate(value: SqlOperand): SqlFragment<Date> {
  return castTo<Date>(value, 'date');
}

/** `CAST(value AS timestamp)` — without time zone. */
export function castAsTimestamp(value: SqlOperand): SqlFragment<Date> {
  return castTo<Date>(value, 'timestamp');
}

/** `CAST(value AS timestamptz)`. */
export function castAsTimestamptz(value: SqlOperand): SqlFragment<Date> {
  return castTo<Date>(value, 'timestamptz');
}

/**
 * `CAST(value AS jsonb)` — a plain JS object/array is serialized with JSON.stringify, a string is JSON
 * text; JSON text binds as `text` (`CAST(CAST($1 AS text) AS jsonb)`), the same on every driver.
 */
export function castAsJsonb<T = unknown>(value: SqlOperand): SqlFragment<T> {
  return castTo<T>(value, 'jsonb');
}

/**
 * `CAST(value AS json)` — a plain JS object/array is serialized with JSON.stringify, a string is JSON
 * text; JSON text binds as `text` (`CAST(CAST($1 AS text) AS json)`), the same on every driver.
 */
export function castAsJson<T = unknown>(value: SqlOperand): SqlFragment<T> {
  return castTo<T>(value, 'json');
}

/** `CAST(value AS uuid)`. */
export function castAsUuid(value: SqlOperand): SqlFragment<string> {
  return castTo<string>(value, 'uuid');
}

// ============================================================================
// Literals, typed NULLs and conditions as values
// ============================================================================

/** Render a JS primitive as inline SQL literal text. */
function renderInlineLiteral(value: unknown): string {
  if (value === null || value === undefined) {
    return 'NULL';
  }

  switch (typeof value) {
    case 'boolean':
      return value ? 'TRUE' : 'FALSE';
    case 'number': {
      if (!Number.isFinite(value)) {
        // NaN / ±Infinity are only representable as quoted float8 input
        return `'${String(value)}'`;
      }
      const text = String(value);
      return value < 0 || Object.is(value, -0) ? `(${text})` : text;
    }
    case 'bigint':
      return value < 0n ? `(${String(value)})` : String(value);
    case 'string':
      return quoteSqlLiteral(value);
    default:
      throw new TypeError(
        `literal() inlines strings, numbers, bigints, booleans and null only — got ${
          value instanceof Date ? 'a Date' : typeof value
        }. Bind other values as parameters (e.g. cast(value, 'timestamptz')).`
      );
  }
}

/**
 * An INLINE SQL literal: `'text'`, `42`, `(-5)`, `TRUE`, `NULL` — optionally cast
 * (`CAST('x' AS text)`).
 *
 * Unlike every other helper, the value becomes part of the statement TEXT instead of a bind
 * parameter. Use it where that matters: a constant a partial or expression index predicate
 * must match literally, a discriminator column in UNION legs (`'product'`), a value that
 * must not change the statement's parameter list. Strings are quoted safely
 * ({@link quoteSqlLiteral}); only primitives are accepted.
 *
 * @example
 * db.books.select(b => ({ kind: literal('book'), id: b.id }))
 *   .unionAll(db.films.select(f => ({ kind: literal('film'), id: f.id })))
 */
export function literal<T extends LiteralValue>(
  value: T,
  pgType?: PgCastType
): SqlFragment<WidenLiteral<T>> {
  const text = renderInlineLiteral(value);
  // A decimal constant is numeric in PostgreSQL (the driver returns its text): read numbers
  // back as JS numbers, as the TypeScript type says. bigint keeps its exact text.
  const mapper = typeof value === 'number' ? NUMBER_RESULT_MAPPER : DRIVER_VALUE_MAPPER;

  if (pgType === undefined) {
    return new SqlFragment<WidenLiteral<T>>([text], [], mapper);
  }

  return castTo<WidenLiteral<T>>(new SqlFragment([text], []), pgType).mapWith(mapper);
}

/**
 * {@link literal} typed as the value's declared type instead of its widened one: renders and reads
 * exactly like `literal(value, pgType)`, but `literalOf<'book' | 'film'>('book')` is a
 * `SqlFragment<'book' | 'film'>` (a `literal('book')` is a `SqlFragment<string>`), so UNION legs
 * projecting different discriminators share one declared union type. A value outside the declared
 * type is a compile error.
 *
 * @example
 * db.books.select(b => ({ kind: literalOf<'book' | 'film'>('book'), id: b.id }))
 *   .unionAll(db.films.select(f => ({ kind: literalOf<'book' | 'film'>('film'), id: f.id })))
 */
export function literalOf<T extends LiteralValue>(value: T, pgType?: PgCastType): SqlFragment<T> {
  return literal(value, pgType) as unknown as SqlFragment<T>;
}

/** The values {@link literal} can inline. */
export type LiteralValue = string | number | bigint | boolean | null;

/** The widened type of a literal: `'shelf'` → string, `42` → number, bigint → its exact text. */
export type WidenLiteral<T> = T extends string
  ? string
  : T extends number
    ? number
    : T extends bigint
      ? string
      : T extends boolean
        ? boolean
        : null;

/**
 * A bound parameter: renders `$n` and pushes its value — ALWAYS exactly one parameter, whatever the
 * value (null included), and no other rendering branch (a value is never taken for a column, a
 * table reference or an expression).
 */
class BoundParameter<T> extends SqlFragment<T> {
  constructor(private readonly boundValue: unknown, private readonly castType: string | undefined) {
    super([], [], DRIVER_VALUE_MAPPER);
  }

  /** @internal */
  override writeShape(shape: StatementShape): void {
    shape.atom(this.constructor);
    shape.atom(this.castType);
    shape.bound(this.boundValue);
  }

  override buildSql(context: SqlBuildContext): string {
    context.params.push(this.boundValue);
    const marker = `$${context.paramCounter++}`;

    return this.castType === undefined ? marker : `CAST(${marker} AS ${this.castType})`;
  }

  override getFieldRefs(): FieldRef[] {
    return [];
  }
}

/**
 * A bound parameter as an expression: `$n`, or `CAST($n AS pgType)` with a type.
 *
 * It ALWAYS binds exactly one parameter — `null` / `undefined` bind as NULL — and never inlines, so
 * the statement text does not depend on the value: `castAsInt(null)` inlines `CAST(NULL AS integer)`
 * and `eq(col, null)` becomes `col IS NULL` (both change the text, and the latter the meaning),
 * while `eq(col, param(value, 'integer'))` is `col = CAST($1 AS integer)` for every value — a NULL
 * value compares as SQL NULL, i.e. matches nothing. Usable anywhere a fragment is: a comparison
 * operand, a JSON path key (`jsonbPathText(col, param(lang))` renders `(col->>$1)`, no cast), a CASE
 * arm, a function argument, a boolean operand of `and()` / `or()`.
 *
 * The value binds as given — no column's `toDriver` mapper applies. A JS array binds as ONE
 * PostgreSQL array literal and needs an array type (`param([1, 2], 'integer[]')`); a JSON document
 * goes through {@link castAsJsonb} / {@link castAsJson}, which serialize it. The type name is
 * validated like {@link cast}'s. Reads back as the driver delivers the value.
 *
 * @example
 * db.accounts.where(a => or(eq(a.id, param(byId, 'integer')), eq(a.ownerId, param(byOwner, 'integer'))))
 * db.pages.select(p => ({ title: jsonbPathText(p.titles, param(language)) }))
 */
export function param<T>(value: T | null | undefined, pgType?: PgCastType): SqlFragment<T> {
  if (!isPlainSqlValue(value)) {
    throw new TypeError('param() binds a JS value — got a column, an expression or a subquery; use it directly');
  }

  const castType = pgType === undefined ? undefined : assertPgTypeName(pgType);

  if (Array.isArray(value)) {
    if (castType === undefined || !castType.endsWith(']')) {
      throw new TypeError('param(): a JS array binds as one PostgreSQL array literal — give it an array type (param(values, \'integer[]\'))');
    }

    return new BoundParameter<T>(toPgArrayLiteral(value as readonly unknown[]), castType);
  }

  if (isPlainObject(value)) {
    throw new TypeError('param() binds a scalar — for a JSON document use castAsJsonb(value) / castAsJson(value), which serialize it');
  }

  return new BoundParameter<T>(value === undefined ? null : value, castType);
}

/**
 * A typed SQL NULL: `CAST(NULL AS pgType)`.
 *
 * The filler for a column one UNION ALL leg does not have: a bare JS `null` would bind as an
 * untyped parameter, and a bare `NULL` leaves PostgreSQL to guess the column type.
 *
 * @example
 * db.books.select(b => ({ id: b.id, isbn: b.isbn }))
 *   .unionAll(db.films.select(f => ({ id: f.id, isbn: typedNull<string>('text') })))
 */
export function typedNull<T = unknown>(pgType: PgCastType): SqlFragment<T> {
  // Typed as the column it stands in for (the value is always NULL), so UNION legs line up
  return castTo<T>(null, pgType);
}

/**
 * A condition as a boolean VALUE — for a `select` projection, a CASE result, a function
 * argument. The condition's column refs stay visible to JOIN detection.
 *
 * @example
 * db.members.select(m => ({ name: m.name, isAdult: asBoolean(gte(m.age, 18)) }))
 */
export function asBoolean(condition: Condition): SqlFragment<boolean> {
  if (!(condition instanceof WhereConditionBase)) {
    throw new TypeError('asBoolean() expects a condition (eq(), and(), exists(), a boolean sql fragment, …)');
  }

  return condition instanceof SqlFragment
    ? new SqlFragment<boolean>(['(', ')'], [condition])
    : new SqlFragment<boolean>(['', ''], [condition]);
}

/**
 * Selection normalizer behind the query builders: every condition value that is not already a
 * fragment becomes a boolean fragment ({@link asBoolean}), recursing into plain object literals —
 * so a condition projects directly: `select(m => ({ isAdult: gte(m.age, 18) }))`.
 *
 * Returns the SAME object when nothing needed replacing, so every other selection is untouched.
 * Objects built with accessors (mock rows, whole navigation rows), class instances (builders,
 * Dates, fragments), arrays and column refs pass through as they are.
 * @internal
 */
export function projectConditionValues<T>(selection: T): T {
  return projectConditionValue(selection, 0) as T;
}

function projectConditionValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value !== 'object' || '__dbColumnName' in value) {
    return value;
  }

  if (value instanceof WhereConditionBase) {
    return value instanceof SqlFragment ? value : asBoolean(value);
  }

  if (!isPlainObject(value) || depth > 16 || '__collectionResult' in value) {
    return value;
  }

  let copy: Record<string, unknown> | undefined;
  let first = true;

  for (const key in value) {
    // Accessor-built (a mock row — its first property tells): never materialize or copy it
    if (first && getterOf(value, key) !== undefined) {
      return value;
    }

    first = false;
    const held = value[key];
    const projected = projectConditionValue(held, depth + 1);

    if (projected !== held) {
      copy ??= { ...value };
      copy[key] = projected;
    }
  }

  return copy ?? value;
}

/**
 * Marks a selector that projects its row's COLUMNS and nothing else — a table's select-all row: no
 * expression, no aggregate, no set-returning value, no collection. What a query checks a projection for
 * before counting its rows (`count()` / `exists()`) never holds there, so it is not evaluated for it.
 * @internal
 */
export const SELECTS_ONLY_COLUMNS = Symbol('linkgress.selectsOnlyColumns');

/** Marks `selector` as projecting only its row's columns (see {@link SELECTS_ONLY_COLUMNS}). @internal */
export function selectingOnlyColumns<F extends (...args: any[]) => any>(selector: F): F {
  (selector as any)[SELECTS_ONLY_COLUMNS] = true;
  return selector;
}

/** On a select-all selector: `(mockRow) => row`, the row it returns read on demand (see selectAllSelectorOf). @internal */
export const ROW_ON_DEMAND = Symbol('linkgress.rowOnDemand');

/** Marks `selector` — a table's select-all — and gives it the on-demand form of its row. @internal */
export function withRowOnDemand(selector: (row: any) => any, onDemand: (row: any) => any): (row: any) => any {
  selectingOnlyColumns(selector);
  (selector as any).__projectsConditions = true; // columns only: no condition to project
  (selector as any)[ROW_ON_DEMAND] = onDemand;

  return selector;
}

/**
 * Wrap a selector so its result goes through {@link projectConditionValues}; idempotent. The wrapper keeps
 * the selector's {@link SELECTS_ONLY_COLUMNS} mark.
 * @internal
 */
export function selectorProjectingConditions<F extends (...args: any[]) => any>(selector: F): F {
  if (typeof selector !== 'function' || (selector as any).__projectsConditions) {
    return selector;
  }

  const wrapped = ((...args: any[]) => projectConditionValues(selector(...args))) as F;
  (wrapped as any).__projectsConditions = true;
  if ((selector as any)[SELECTS_ONLY_COLUMNS] === true) {
    (wrapped as any)[SELECTS_ONLY_COLUMNS] = true;
  }
  return wrapped;
}

// ============================================================================
// CASE
// ============================================================================

interface CaseBranch {
  readonly when: unknown;
  readonly then: unknown;
}

/**
 * A condition rendered WITHOUT the parentheses a fragment puts around an interpolated
 * condition — for positions that delimit it anyway (`WHEN … THEN`). AND/OR groups keep their
 * own parentheses. Refs pass through for JOIN detection.
 */
class BareCondition extends SqlFragment<boolean> {
  constructor(private readonly condition: WhereConditionBase) {
    super([], []);
  }

  /** @internal */
  override writeShape(shape: StatementShape): void {
    shape.atom(this.constructor);
    shape.node(this.condition);
  }

  override buildSql(context: SqlBuildContext): string {
    return this.condition.buildSql(context);
  }

  override getFieldRefs(): FieldRef[] {
    return this.condition.getFieldRefs();
  }
}

function bareCondition(condition: unknown): unknown {
  return condition instanceof WhereConditionBase && !(condition instanceof SqlFragment)
    ? new BareCondition(condition)
    : condition;
}

function assertCondition(name: string, condition: unknown): void {
  if (!(condition instanceof WhereConditionBase)) {
    throw new TypeError(`${name}: WHEN expects a condition (eq(), and(), a boolean sql fragment, …)`);
  }
}

/** Compile `CASE [subject] WHEN … THEN … [ELSE …] END` into fragment parts. */
function compileCase(
  subject: { value: unknown } | undefined,
  branches: readonly CaseBranch[],
  elseValue: { value: unknown } | undefined
): { parts: string[]; values: unknown[]; mapper?: any } {
  if (branches.length === 0) {
    throw new Error('A CASE expression needs at least one WHEN branch');
  }

  const results = branches.map(branch => branch.then);
  if (elseValue) {
    results.push(elseValue.value);
  }

  const { operands, mapper } = unifiedOperands(results);
  const parts: string[] = [];
  const values: unknown[] = [];

  let head = 'CASE ';
  if (subject) {
    parts.push(head);
    values.push(subject.value);
    head = ' ';
  }

  // Simple CASE: plain match values bind with the subject's mapper, untyped (PostgreSQL
  // resolves them against the subject, like eq()).
  const subjectMapper = subject ? getValueMapper(subject.value) : undefined;

  branches.forEach((branch, index) => {
    parts.push(`${index === 0 ? head : ' '}WHEN `);
    const when = subject
      ? (isPlainSqlValue(branch.when)
        ? (branch.when === null || branch.when === undefined ? NULL_SQL : applyToDriverMapper(branch.when, subjectMapper))
        : branch.when)
      : bareCondition(branch.when);
    values.push(when);
    parts.push(' THEN ');
    values.push(operands[index]);
  });

  if (elseValue) {
    parts.push(' ELSE ');
    values.push(operands[operands.length - 1]);
  }

  // One part precedes every value, plus the tail — the shape SqlFragment expects
  parts.push(' END');

  return { parts, values, mapper };
}

/**
 * A searched CASE expression under construction: `CASE WHEN … THEN … END`. It already IS a
 * fragment (implicit `ELSE NULL`); `.when()` adds a branch, `.else()` closes it.
 */
export class CaseWhenExpression<T> extends SqlFragment<T> {
  private readonly caseBranches: readonly CaseBranch[];

  constructor(branches: readonly CaseBranch[]) {
    const compiled = compileCase(undefined, branches, undefined);
    super(compiled.parts, compiled.values, compiled.mapper);
    this.caseBranches = branches;
  }

  /** Add a `WHEN condition THEN value` branch (branches are tested in order). */
  when<U>(condition: Condition, then: U): CaseWhenExpression<T | OperandValue<U>> {
    assertCondition('caseWhen().when()', condition);
    return new CaseWhenExpression<T | OperandValue<U>>([...this.caseBranches, { when: condition, then }]);
  }

  /** Close the expression with `ELSE value`. */
  else<U>(value: U): SqlFragment<T | OperandValue<U>> {
    const compiled = compileCase(undefined, this.caseBranches, { value });
    return new SqlFragment<T | OperandValue<U>>(compiled.parts, compiled.values, compiled.mapper);
  }
}

/**
 * Searched CASE: `CASE WHEN condition THEN value [WHEN …] [ELSE …] END`.
 *
 * Branches are tested in order and PostgreSQL evaluates CASE lazily, so a branch can guard a
 * later one (division by zero, a cast that would fail). Without `.else()` the result is
 * NULL when no branch matches.
 *
 * Results unify into one type: a column or expression branch fixes it (plain values are
 * then resolved against it, and a column's type mapper applies to the result); when every
 * result is a plain value, each is typed from its JS type so `1` / `0` come back as numbers,
 * not text.
 *
 * @example
 * db.loans.select(l => ({
 *   state: caseWhen(isNotNull(l.returnedAt), 'returned')
 *     .when(lt(l.dueAt, today), 'overdue')
 *     .else('open'),
 * }))
 *
 * @example
 * // Conditional counter in an UPDATE — one statement, no read
 * db.books.where(b => eq(b.id, id)).update(b => ({
 *   copies: caseWhen(gt(b.copies, 0), sub(b.copies, 1)).else(0),
 * }))
 */
export function caseWhen<T>(condition: Condition, then: T): CaseWhenExpression<OperandValue<T>> {
  assertCondition('caseWhen()', condition);
  return new CaseWhenExpression<OperandValue<T>>([{ when: condition, then }]);
}

/**
 * A simple CASE expression under construction: `CASE subject WHEN match THEN value … END`.
 */
export class CaseOfExpression<V, T> extends SqlFragment<T> {
  private readonly caseSubject: unknown;
  private readonly caseBranches: readonly CaseBranch[];

  constructor(subject: unknown, branches: readonly CaseBranch[]) {
    const compiled = compileCase({ value: subject }, branches, undefined);
    super(compiled.parts, compiled.values, compiled.mapper);
    this.caseSubject = subject;
    this.caseBranches = branches;
  }

  /** Add a `WHEN match THEN value` branch. */
  when<U>(match: SqlOperand<V>, then: U): CaseOfExpression<V, T | OperandValue<U>> {
    return new CaseOfExpression<V, T | OperandValue<U>>(this.caseSubject, [...this.caseBranches, { when: match, then }]);
  }

  /** Close the expression with `ELSE value`. */
  else<U>(value: U): SqlFragment<T | OperandValue<U>> {
    const compiled = compileCase({ value: this.caseSubject }, this.caseBranches, { value });
    return new SqlFragment<T | OperandValue<U>>(compiled.parts, compiled.values, compiled.mapper);
  }
}

/** The subject of a simple CASE, waiting for its first `.when()`. */
export class CaseOfBuilder<V> {
  constructor(private readonly subject: unknown) {}

  /** Add the first `WHEN match THEN value` branch. */
  when<U>(match: SqlOperand<V>, then: U): CaseOfExpression<V, OperandValue<U>> {
    return new CaseOfExpression<V, OperandValue<U>>(this.subject, [{ when: match, then }]);
  }
}

/**
 * Simple CASE: `CASE subject WHEN match THEN value [WHEN …] [ELSE …] END` — the subject is
 * compared with `=`, so a NULL subject matches no branch.
 *
 * Match values bind like `eq()` (the subject's mapper applies); results unify like
 * {@link caseWhen}.
 *
 * @example
 * db.books.select(b => ({
 *   format: caseOf(b.formatCode).when(1, 'hardcover').when(2, 'paperback').else('other'),
 * }))
 */
export function caseOf<V>(subject: SqlOperand<V>): CaseOfBuilder<OperandValue<V>> {
  requireOperand('caseOf()', subject);
  return new CaseOfBuilder<OperandValue<V>>(subject);
}

// ============================================================================
// GREATEST / LEAST / NULLIF / IS DISTINCT FROM
// ============================================================================

function variadicFunction<T>(name: string, values: readonly unknown[]): SqlFragment<T> {
  // greatest(a) arrives as [a, undefined]
  if (values.length < 2 || (values.length === 2 && values[1] === undefined)) {
    throw new Error(`${name} needs at least two operands`);
  }

  const { operands, mapper } = unifiedOperands(values);
  const parts: string[] = [`${name}(`];
  for (let i = 1; i < operands.length; i++) {
    parts.push(', ');
  }
  parts.push(')');

  return new SqlFragment<T>(parts, operands, mapper);
}

/**
 * `GREATEST(a, b, …)` — the largest operand; NULL operands are ignored (the result is NULL
 * only when every operand is NULL).
 *
 * @example
 * // A closing stamp that can never fall before the opening one
 * db.periods.where(p => eq(p.id, id)).update(p => ({ closedAt: greatest(p.openedAt, now) }))
 */
export function greatest<T1, T2, TRest extends any[]>(
  value1: T1,
  value2: T2,
  ...rest: TRest
): SqlFragment<OperandValue<T1> | OperandValue<T2>> {
  return variadicFunction('GREATEST', [value1, value2, ...rest]);
}

/**
 * `LEAST(a, b, …)` — the smallest operand; NULL operands are ignored.
 *
 * @example
 * // Clamp a balance to its limit
 * db.cards.select(c => ({ usable: least(c.balance, c.limit) }))
 */
export function least<T1, T2, TRest extends any[]>(
  value1: T1,
  value2: T2,
  ...rest: TRest
): SqlFragment<OperandValue<T1> | OperandValue<T2>> {
  return variadicFunction('LEAST', [value1, value2, ...rest]);
}

/**
 * `NULLIF(value, other)` — NULL when the two are equal, else `value`.
 *
 * @example
 * db.members.select(m => ({ nickname: nullIf(m.nickname, '') }))
 */
export function nullIf<T>(value: T, other: SqlOperand): SqlFragment<OperandValue<T> | null> {
  requireOperand('nullIf()', value);
  const { operands, mapper } = unifiedOperands([value, other]);
  return new SqlFragment<OperandValue<T> | null>(['NULLIF(', ', ', ')'], operands, mapper);
}

function distinctFrom(operator: string, left: unknown, right: unknown): SqlFragment<boolean> {
  requireOperand(operator, left);
  const { operands } = unifiedOperands([left, right === undefined ? null : right]);
  return new SqlFragment<boolean>(['(', ` ${operator} `, ')'], operands);
}

/**
 * `a IS DISTINCT FROM b` — NULL-safe "not equal": two NULLs are NOT distinct, NULL and a
 * value are. Usable as a condition and as a boolean value.
 *
 * @example
 * // Rows whose value actually changes (NULL → value counts, NULL → NULL does not)
 * db.books.where(b => isDistinctFrom(b.subtitle, newSubtitle))
 */
export function isDistinctFrom<V>(left: SqlOperand<V>, right: SqlOperand<V> | null): SqlFragment<boolean> {
  return distinctFrom('IS DISTINCT FROM', left, right);
}

/** `a IS NOT DISTINCT FROM b` — NULL-safe equality: two NULLs are equal. */
export function isNotDistinctFrom<V>(left: SqlOperand<V>, right: SqlOperand<V> | null): SqlFragment<boolean> {
  return distinctFrom('IS NOT DISTINCT FROM', left, right);
}

// ============================================================================
// String functions
// ============================================================================

/** `lower(value)`. */
export function lower(value: SqlOperand<string | null | undefined>): SqlFragment<string> {
  requireOperand('lower()', value);
  return callFunction('lower', [value]);
}

/** `upper(value)`. */
export function upper(value: SqlOperand<string | null | undefined>): SqlFragment<string> {
  requireOperand('upper()', value);
  return callFunction('upper', [value]);
}

/** `btrim(value)` — or `btrim(value, characters)` to strip a set of characters instead of spaces. */
export function trim(value: SqlOperand<string | null | undefined>, characters?: SqlOperand<string>): SqlFragment<string> {
  requireOperand('trim()', value);
  return callFunction('btrim', characters === undefined ? [value] : [value, characters]);
}

/** `ltrim(value[, characters])`. */
export function trimStart(value: SqlOperand<string | null | undefined>, characters?: SqlOperand<string>): SqlFragment<string> {
  requireOperand('trimStart()', value);
  return callFunction('ltrim', characters === undefined ? [value] : [value, characters]);
}

/** `rtrim(value[, characters])`. */
export function trimEnd(value: SqlOperand<string | null | undefined>, characters?: SqlOperand<string>): SqlFragment<string> {
  requireOperand('trimEnd()', value);
  return callFunction('rtrim', characters === undefined ? [value] : [value, characters]);
}

/** `char_length(value)` — the number of characters (not bytes). */
export function length(value: SqlOperand<string | null | undefined>): SqlFragment<number> {
  requireOperand('length()', value);
  return callFunction('char_length', [value]);
}

/**
 * `concat(a, b, …)` — text concatenation that treats NULL as the empty string (unlike `||`,
 * which turns the whole result NULL). One function call: at most 100 operands (past that 54023 on
 * PostgreSQL and on the in-memory database) — split a longer list.
 */
export function concat(...values: SqlOperand[]): SqlFragment<string> {
  if (values.length === 0) {
    throw new Error('concat() needs at least one operand');
  }
  return callFunction('concat', values);
}

/**
 * `concat_ws(separator, a, b, …)` — joins the non-NULL operands with the separator. One function
 * call: at most 99 operands after the separator (past that 54023 on PostgreSQL and on the in-memory
 * database) — split a longer list.
 *
 * @example
 * db.members.select(m => ({ fullName: concatWs(' ', m.firstName, m.lastName) }))
 */
export function concatWs(separator: SqlOperand<string>, ...values: SqlOperand[]): SqlFragment<string> {
  if (values.length === 0) {
    throw new Error('concatWs() needs at least one operand after the separator');
  }
  return callFunction('concat_ws', [separator, ...values]);
}

/**
 * `(a || b || …)` — text concatenation that is NULL when ANY operand is NULL (unlike
 * {@link concat}, which treats NULL as the empty string, and {@link concatWs}, which skips it).
 *
 * Columns and fragments render as they are (a navigation's column joins it); a separator written
 * with {@link literal} stays inline; a plain JS value binds typed as text (`CAST($1 AS text)`) and
 * `null` / `undefined` are a typed NULL (`CAST(NULL AS text)`). Reads back as the driver delivers
 * the text — a digits-only result stays a string, NULL stays null.
 *
 * @example
 * db.loans.select(l => ({ issuedBy: concatStrict(l.clerk.firstName, literal(' '), l.clerk.lastName) }))
 */
export function concatStrict(...values: SqlOperand[]): SqlFragment<string | null> {
  if (values.length < 2) {
    throw new Error('concatStrict() needs at least two operands');
  }

  const parts: string[] = ['('];
  for (let i = 1; i < values.length; i++) {
    parts.push(' || ');
  }
  parts.push(')');

  return new SqlFragment<string | null>(
    parts,
    values.map(value => (isPlainSqlValue(value) ? castTo(value, 'text') : value)),
    DRIVER_VALUE_MAPPER
  );
}

/** `substring(value, start[, count])` — 1-based start, like PostgreSQL. */
export function substring(
  value: SqlOperand<string | null | undefined>,
  start: SqlOperand<number>,
  count?: SqlOperand<number>
): SqlFragment<string>;
/**
 * `substring(value, pattern)` — the POSIX regular-expression form: the part of `value` the pattern's
 * first parenthesized group matches (the whole match without a group), NULL when nothing matches.
 * Always the function-call syntax, which is the expression an index written as
 * `substring(col, '…')` holds; pass the pattern through {@link literal} to inline it.
 *
 * @example
 * db.shelves.where(s => eq(substring(s.code, literal('^[0-9]+-([0-9]+)$')), serial))
 */
export function substring(
  value: SqlOperand<string | null | undefined>,
  pattern: SqlOperand<string>
): SqlFragment<string | null>;
export function substring(
  value: SqlOperand<string | null | undefined>,
  startOrPattern: SqlOperand<number> | SqlOperand<string>,
  count?: SqlOperand<number>
): SqlFragment<string | null> {
  requireOperand('substring()', value);
  return callFunction('substring', count === undefined ? [value, startOrPattern] : [value, startOrPattern, count]);
}

/** `replace(value, from, to)` — replaces every occurrence of `from`. */
export function replace(
  value: SqlOperand<string | null | undefined>,
  from: SqlOperand<string>,
  to: SqlOperand<string>
): SqlFragment<string> {
  requireOperand('replace()', value);
  return callFunction('replace', [value, from, to]);
}

/**
 * `regexp_replace(value, pattern, replacement[, flags])` — POSIX regex replacement; pass
 * `'g'` in flags to replace every match.
 *
 * To match an expression index written with a literal pattern, pass the pattern through
 * {@link literal} so it is inlined instead of bound.
 */
export function regexpReplace(
  value: SqlOperand<string | null | undefined>,
  pattern: SqlOperand<string>,
  replacement: SqlOperand<string>,
  flags?: SqlOperand<string>
): SqlFragment<string> {
  requireOperand('regexpReplace()', value);
  return callFunction('regexp_replace', flags === undefined ? [value, pattern, replacement] : [value, pattern, replacement, flags]);
}

// ============================================================================
// Math functions
// ============================================================================

/**
 * `round(value)` — or `round(value, digits)`, which works on numeric (the value is cast to
 * numeric first, since PostgreSQL has no `round(double precision, integer)`).
 * The result is read back as a JS number.
 */
export function round(value: SqlOperand<number | null | undefined>, digits?: SqlOperand<number>): SqlFragment<number> {
  requireOperand('round()', value);

  if (digits === undefined) {
    return callFunction('round', [value], NUMBER_RESULT_MAPPER);
  }

  return callFunction('round', [castTo(value, 'numeric'), digits], NUMBER_RESULT_MAPPER);
}

/** `floor(value)` — read back as a JS number. */
export function floor(value: SqlOperand<number | null | undefined>): SqlFragment<number> {
  requireOperand('floor()', value);
  return callFunction('floor', [value], NUMBER_RESULT_MAPPER);
}

/** `ceil(value)` — read back as a JS number. */
export function ceil(value: SqlOperand<number | null | undefined>): SqlFragment<number> {
  requireOperand('ceil()', value);
  return callFunction('ceil', [value], NUMBER_RESULT_MAPPER);
}

/** `abs(value)` — read back as a JS number. */
export function abs(value: SqlOperand<number | null | undefined>): SqlFragment<number> {
  requireOperand('abs()', value);
  return callFunction('abs', [value], NUMBER_RESULT_MAPPER);
}

/** `mod(dividend, divisor)` — the remainder, with the sign of the dividend. Read back as a JS number. */
export function mod(dividend: SqlOperand<number | null | undefined>, divisor: SqlOperand<number>): SqlFragment<number> {
  requireOperand('mod()', dividend);
  // No mapper crossing here: the divisor is not a value of the dividend's domain.
  const allPlain = isPlainSqlValue(dividend) && isPlainSqlValue(divisor);
  const operands = [dividend, divisor].map(value => (allPlain ? typedOperand(value) : value));
  return new SqlFragment<number>(['mod(', ', ', ')'], operands, NUMBER_RESULT_MAPPER);
}

/**
 * `(dividend % divisor)` — the remainder as the `%` OPERATOR, with the sign of the dividend.
 *
 * Same result as {@link mod}, but a different expression: `%` is an operator and `mod()` a function
 * call, and an expression index written with `%` (`CREATE INDEX … ((code % 10000000))`) is only
 * used by a query that spells the same operator. Keep a constant divisor inline with
 * {@link literal} (`literal(10000000, 'bigint')`) — a bound one cannot match the index under a
 * generic plan. Plain operands are typed like `mod()`'s (both plain: from their JS types; otherwise
 * untyped). Reads back as a JS number; a value compared with it binds unchanged.
 *
 * @example
 * db.accounts.where(a => eq(modulo(a.number, literal(10000000, 'bigint')), lastSevenDigits))
 */
export function modulo(
  dividend: SqlOperand<number | bigint | string | null | undefined>,
  divisor: SqlOperand<number | bigint>
): SqlFragment<number> {
  requireOperand('modulo()', dividend);
  requireOperand('modulo()', divisor);
  const allPlain = isPlainSqlValue(dividend) && isPlainSqlValue(divisor);
  const operands = [dividend, divisor].map(value => (allPlain ? typedOperand(value) : value));
  return new SqlFragment<number>(['(', ' % ', ')'], operands, NUMBER_RESULT_MAPPER);
}

// ============================================================================
// Date / time
// ============================================================================

/** Units `date_trunc` accepts. */
export type DateTruncUnit =
  | 'microseconds' | 'milliseconds' | 'second' | 'minute' | 'hour' | 'day' | 'week'
  | 'month' | 'quarter' | 'year' | 'decade' | 'century' | 'millennium';

const DATE_TRUNC_UNITS: ReadonlySet<string> = new Set<DateTruncUnit>([
  'microseconds', 'milliseconds', 'second', 'minute', 'hour', 'day', 'week',
  'month', 'quarter', 'year', 'decade', 'century', 'millennium',
]);

/** Fields `EXTRACT` accepts. */
export type DatePartField =
  | 'century' | 'day' | 'decade' | 'dow' | 'doy' | 'epoch' | 'hour' | 'isodow' | 'isoyear'
  | 'julian' | 'microseconds' | 'millennium' | 'milliseconds' | 'minute' | 'month'
  | 'quarter' | 'second' | 'timezone' | 'timezone_hour' | 'timezone_minute' | 'week' | 'year';

const DATE_PART_FIELDS: ReadonlySet<string> = new Set<DatePartField>([
  'century', 'day', 'decade', 'dow', 'doy', 'epoch', 'hour', 'isodow', 'isoyear',
  'julian', 'microseconds', 'millennium', 'milliseconds', 'minute', 'month',
  'quarter', 'second', 'timezone', 'timezone_hour', 'timezone_minute', 'week', 'year',
]);

/** `CURRENT_TIMESTAMP` — the transaction's start time, timestamptz. */
export function currentTimestamp(): SqlFragment<Date> {
  return sqlKeyword<Date>('CURRENT_TIMESTAMP');
}

/** `LOCALTIMESTAMP` — the transaction's start time in the session time zone, timestamp without time zone. */
export function localTimestamp(): SqlFragment<Date> {
  return sqlKeyword<Date>('LOCALTIMESTAMP');
}

/** `CURRENT_DATE` — today in the session time zone. */
export function currentDate(): SqlFragment<Date> {
  return sqlKeyword<Date>('CURRENT_DATE');
}

/**
 * `(now() AT TIME ZONE 'UTC')` — the transaction's start time as a UTC timestamp WITHOUT
 * time zone: the value to compare with or store in `timestamp` columns that hold UTC.
 */
export function utcTimestamp(): SqlFragment<Date> {
  return sqlKeyword<Date>("(now() AT TIME ZONE 'UTC')");
}

/**
 * A date/time operand: a JS Date binds as timestamptz; a plain string stays untyped so
 * PostgreSQL parses it as the date/time type the function needs; columns and expressions
 * pass through.
 */
function dateTimeOperand(value: unknown): unknown {
  if (value instanceof Date) {
    return castTo(value, 'timestamptz');
  }

  if (typeof value === 'string') {
    return value;
  }

  return typedOperand(value);
}

/** A time zone operand: a plain name binds as text; a column/expression is cast to text (enum-safe). */
function timeZoneOperand(zone: unknown): SqlFragment<string> {
  requireOperand('time zone', zone);
  return castTo<string>(zone, 'text');
}

/**
 * `(value AT TIME ZONE zone)`.
 *
 * - timestamptz → the local wall-clock time in `zone` (timestamp without time zone);
 * - timestamp → interpreted AS local time in `zone`, giving a timestamptz.
 *
 * The zone is an IANA name (`'Europe/Vienna'`) or a column/expression holding one; a column
 * is cast to text, so enum-typed zone columns work too.
 *
 * @example
 * // A UTC timestamp column, as wall-clock time in each branch's zone
 * db.visits.select(v => ({ local: atTimeZone(atTimeZone(v.startedAtUtc, 'UTC'), v.branch.timeZone) }))
 */
export function atTimeZone(value: SqlOperand, zone: SqlOperand<string>): SqlFragment<Date> {
  requireOperand('atTimeZone()', value);
  return new SqlFragment<Date>(['(', ' AT TIME ZONE ', ')'], [dateTimeOperand(value), timeZoneOperand(zone)], DRIVER_VALUE_MAPPER);
}

/**
 * `date_trunc('unit', value[, zone])` — truncate to the start of the unit. The optional zone
 * (timestamptz values) truncates in that zone's local time.
 */
export function dateTrunc(unit: DateTruncUnit, value: SqlOperand, zone?: SqlOperand<string>): SqlFragment<Date> {
  if (!DATE_TRUNC_UNITS.has(unit)) {
    throw new Error(`dateTrunc: unknown unit ${JSON.stringify(unit)}`);
  }
  requireOperand('dateTrunc()', value);

  return zone === undefined
    ? new SqlFragment<Date>([`date_trunc('${unit}', `, ')'], [dateTimeOperand(value)], DRIVER_VALUE_MAPPER)
    : new SqlFragment<Date>([`date_trunc('${unit}', `, ', ', ')'], [dateTimeOperand(value), timeZoneOperand(zone)], DRIVER_VALUE_MAPPER);
}

/**
 * `EXTRACT(field FROM value)` — read back as a JS number (PostgreSQL returns numeric).
 *
 * @example
 * db.loans.where(l => eq(datePart('isodow', l.dueAt), 7))   // due on a Sunday
 */
export function datePart(field: DatePartField, value: SqlOperand): SqlFragment<number> {
  if (!DATE_PART_FIELDS.has(field)) {
    throw new Error(`datePart: unknown field ${JSON.stringify(field)}`);
  }
  requireOperand('datePart()', value);

  return new SqlFragment<number>([`EXTRACT(${field.toUpperCase()} FROM `, ')'], [dateTimeOperand(value)], NUMBER_RESULT_MAPPER);
}

/**
 * `to_char(value, format)` — format a date/time or number with a PostgreSQL template
 * (`'YYYY-MM-DD"T"HH24:MI:SS'`).
 */
export function toChar(value: SqlOperand, format: SqlOperand<string>): SqlFragment<string> {
  requireOperand('toChar()', value);
  return new SqlFragment<string>(['to_char(', ', ', ')'], [dateTimeOperand(value), castTo(format, 'text')], DRIVER_VALUE_MAPPER);
}

/** An interval as text (`'1 day 2 hours'`) or as parts. */
export type IntervalSpec =
  | string
  | {
      years?: number;
      months?: number;
      weeks?: number;
      days?: number;
      hours?: number;
      minutes?: number;
      seconds?: number;
      milliseconds?: number;
    };

const INTERVAL_PARTS = ['years', 'months', 'weeks', 'days', 'hours', 'minutes', 'seconds', 'milliseconds'] as const;

function intervalText(spec: Exclude<IntervalSpec, string>): string {
  const pieces: string[] = [];

  for (const part of INTERVAL_PARTS) {
    const amount = spec[part];
    if (amount === undefined) {
      continue;
    }
    if (typeof amount !== 'number' || !Number.isFinite(amount)) {
      throw new Error(`interval: ${part} must be a finite number, got ${String(amount)}`);
    }
    pieces.push(`${amount} ${part}`);
  }

  if (pieces.length === 0) {
    throw new Error('interval: the spec has no parts');
  }

  return pieces.join(' ');
}

/**
 * An interval value: `CAST($1 AS interval)` from text (`'90 minutes'`) or parts
 * (`{ days: 1, hours: 2 }`), bound as one parameter; a fragment is cast as an expression.
 */
export function toInterval(spec: IntervalSpec | SqlFragment<any>): SqlFragment<string> {
  if (spec instanceof SqlFragment) {
    return castTo<string>(spec, 'interval');
  }

  if (typeof spec === 'string') {
    if (!spec.trim()) {
      throw new Error('toInterval: empty interval text');
    }
    return castTo<string>(spec, 'interval');
  }

  if (!spec || typeof spec !== 'object') {
    throw new TypeError('toInterval: expects interval text, interval parts or a fragment');
  }

  return castTo<string>(intervalText(spec), 'interval');
}

/** `(value + interval)`. */
export function addInterval<T = Date>(value: SqlOperand, spec: IntervalSpec | SqlFragment<any>): SqlFragment<T> {
  requireOperand('addInterval()', value);
  return new SqlFragment<T>(['(', ' + ', ')'], [dateTimeOperand(value), toInterval(spec)], DRIVER_VALUE_MAPPER);
}

/** `(value - interval)`. */
export function subInterval<T = Date>(value: SqlOperand, spec: IntervalSpec | SqlFragment<any>): SqlFragment<T> {
  requireOperand('subInterval()', value);
  return new SqlFragment<T>(['(', ' - ', ')'], [dateTimeOperand(value), toInterval(spec)], DRIVER_VALUE_MAPPER);
}

// ============================================================================
// JSONB
// ============================================================================

/** A JSON path step: an object key (quoted inline), an array index, or a bound key fragment. */
export type JsonbPathKey = string | number | SqlFragment<any> | Placeholder<any>;

function renderPathKey(fnName: string, key: JsonbPathKey): { text?: string; value?: unknown } {
  if (typeof key === 'string') {
    return { text: quoteSqlLiteral(key) };
  }

  if (typeof key === 'number') {
    if (!Number.isSafeInteger(key)) {
      throw new Error(`${fnName}: an array index must be an integer, got ${key}`);
    }
    return { text: key < 0 ? `(${key})` : String(key) };
  }

  if (key instanceof SqlFragment || key instanceof Placeholder) {
    return { value: key };
  }

  throw new TypeError(`${fnName}: a path key must be a string, an integer index or a fragment`);
}

function jsonbPathFragment<T>(fnName: string, target: unknown, keys: readonly JsonbPathKey[], asText: boolean): SqlFragment<T> {
  requireOperand(fnName, target);

  if (keys.length === 0) {
    throw new Error(`${fnName} needs at least one key`);
  }

  // parts[i] precedes values[i]; the last part is the running tail that inline keys extend. The path is
  // parenthesised as a whole — `(target->'a'->>'b')` — so it stays ONE operand of whatever it is composed
  // with: bare, `concatStrict(x, jsonbPathText(t, 'k'))` read `(x || t)->>'k'`, `jsonbRemoveKey(jsonbPath(t,
  // 'a'), 'k')` read `t->('a' - 'k')`, and a `::type` a template wrote after it cast the key.
  const parts: string[] = ['(', ''];
  const values: unknown[] = [target];

  keys.forEach((key, index) => {
    const operator = asText && index === keys.length - 1 ? '->>' : '->';
    const rendered = renderPathKey(fnName, key);

    if (rendered.text !== undefined) {
      parts[parts.length - 1] += `${operator}${rendered.text}`;
    } else {
      parts[parts.length - 1] += operator;
      values.push(rendered.value);
      parts.push('');
    }
  });

  parts[parts.length - 1] += ')';

  return new SqlFragment<T>(parts, values, DRIVER_VALUE_MAPPER);
}

/**
 * A plain JSON path: `(target->'a'->'b')` (jsonb result).
 *
 * Unlike `jsonbSelect`, there is no `#>> '{}'` text round trip: the column is read as the
 * jsonb it is. String keys are inlined as quoted literals, integers are array indexes, and a
 * fragment (`sql\`${key}\``) binds a key as a parameter — one statement text for every key.
 *
 * @example
 * db.shelves.select(s => ({ firstTag: jsonbPath(s.meta, 'tags', 0) }))
 */
export function jsonbPath<T = unknown>(target: SqlOperand, ...keys: JsonbPathKey[]): SqlFragment<T> {
  return jsonbPathFragment<T>('jsonbPath()', target, keys, false);
}

/**
 * A plain JSON path read as text: `(target->'a'->>'b')`.
 *
 * @example
 * db.orders.where(o => eq(jsonbPathText(o.payload, 'shipping', 'country'), 'AT'))
 * db.orders.select(o => ({ qty: jsonbPathText(o.payload, 'qty').castAsInt() }))
 */
export function jsonbPathText(target: SqlOperand, ...keys: JsonbPathKey[]): SqlFragment<string> {
  return jsonbPathFragment<string>('jsonbPathText()', target, keys, true);
}

/** A jsonb operand: a plain JS value serialized and cast to jsonb, an expression as is. */
function jsonbOperand(value: unknown): unknown {
  if (!isPlainSqlValue(value)) {
    return value;
  }

  if (value === undefined) {
    throw new Error('A jsonb value is undefined — pass null for JSON null');
  }

  return castTo(JSON.stringify(value), 'jsonb');
}

function textArrayOperand(fnName: string, path: readonly (string | number)[]): SqlFragment<string[]> {
  if (!Array.isArray(path) || path.length === 0) {
    throw new Error(`${fnName}: the path must be a non-empty array of keys`);
  }

  return castTo<string[]>(toPgArrayLiteral(path.map(step => String(step))), 'text[]');
}

/**
 * `jsonb_set(target, path, value, createMissing)` — replace (or add) the value at `path`.
 *
 * A plain JS value is serialized to JSON (`'x'` sets the JSON string "x"); an expression
 * must already be jsonb (wrap others in {@link toJsonb}). A NULL target stays NULL, as in
 * PostgreSQL — `coalesce(col, literal('{}', 'jsonb'))` starts from an empty object.
 *
 * @example
 * db.books.where(b => eq(b.id, id)).update(b => ({ meta: jsonbSet(b.meta, ['shelf', 'row'], 3) }))
 */
export function jsonbSet<T = unknown>(
  target: SqlOperand,
  path: readonly (string | number)[],
  value: unknown,
  options?: { createMissing?: boolean }
): SqlFragment<T> {
  requireOperand('jsonbSet()', target);
  const createMissing = options?.createMissing ?? true;

  return new SqlFragment<T>(
    ['jsonb_set(', ', ', ', ', `, ${createMissing ? 'true' : 'false'})`],
    [target, textArrayOperand('jsonbSet()', path), jsonbOperand(value)],
    DRIVER_VALUE_MAPPER
  );
}

/** `(target - key)` / `(target - keys[])` — remove top-level keys. */
export function jsonbRemoveKey<T = unknown>(target: SqlOperand, ...keys: string[]): SqlFragment<T> {
  requireOperand('jsonbRemoveKey()', target);

  if (keys.length === 0) {
    throw new Error('jsonbRemoveKey() needs at least one key');
  }

  const keyOperand = keys.length === 1
    ? castTo(keys[0], 'text')
    : castTo(toPgArrayLiteral(keys), 'text[]');

  return new SqlFragment<T>(['(', ' - ', ')'], [target, keyOperand], DRIVER_VALUE_MAPPER);
}

/** `(target #- path)` — remove the value at a nested path. */
export function jsonbRemovePath<T = unknown>(target: SqlOperand, path: readonly (string | number)[]): SqlFragment<T> {
  requireOperand('jsonbRemovePath()', target);
  return new SqlFragment<T>(['(', ' #- ', ')'], [target, textArrayOperand('jsonbRemovePath()', path)], DRIVER_VALUE_MAPPER);
}

/**
 * `(target @> value)` — jsonb containment; served by a GIN index on the column.
 *
 * @example
 * db.shelves.where(s => jsonbContains(s.meta, { genre: 'poetry' }))
 */
export function jsonbContains(target: SqlOperand, value: unknown): SqlFragment<boolean> {
  requireOperand('jsonbContains()', target);
  return new SqlFragment<boolean>(['(', ' @> ', ')'], [target, jsonbOperand(value)]);
}

/** `(target <@ value)` — `target` is contained in `value`. */
export function jsonbContainedBy(target: SqlOperand, value: unknown): SqlFragment<boolean> {
  requireOperand('jsonbContainedBy()', target);
  return new SqlFragment<boolean>(['(', ' <@ ', ')'], [target, jsonbOperand(value)]);
}

/** `(target ? key)` — the top-level key (or array string element) exists; GIN-indexable. */
export function jsonbHasKey(target: SqlOperand, key: SqlOperand<string>): SqlFragment<boolean> {
  requireOperand('jsonbHasKey()', target);
  return new SqlFragment<boolean>(['(', ' ? ', ')'], [target, castTo(key, 'text')]);
}

/** `(target ?| keys)` — any of the keys exists. */
export function jsonbHasAnyKey(target: SqlOperand, keys: readonly string[]): SqlFragment<boolean> {
  requireOperand('jsonbHasAnyKey()', target);
  return new SqlFragment<boolean>(['(', ' ?| ', ')'], [target, castTo(toPgArrayLiteral(keys), 'text[]')]);
}

/** `(target ?& keys)` — every key exists. */
export function jsonbHasAllKeys(target: SqlOperand, keys: readonly string[]): SqlFragment<boolean> {
  requireOperand('jsonbHasAllKeys()', target);
  return new SqlFragment<boolean>(['(', ' ?& ', ')'], [target, castTo(toPgArrayLiteral(keys), 'text[]')]);
}

/**
 * `jsonb_array_length(target)`. PostgreSQL raises for a non-array value (object, scalar);
 * guard with `caseWhen(eq(jsonbTypeOf(x), 'array'), jsonbArrayLength(x))` when the column
 * can hold other shapes.
 */
export function jsonbArrayLength(target: SqlOperand): SqlFragment<number> {
  requireOperand('jsonbArrayLength()', target);
  return new SqlFragment<number>(['jsonb_array_length(', ')'], [target], DRIVER_VALUE_MAPPER);
}

/** `jsonb_typeof(target)` — `'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'`. */
export function jsonbTypeOf(target: SqlOperand): SqlFragment<'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'> {
  requireOperand('jsonbTypeOf()', target);
  return new SqlFragment(['jsonb_typeof(', ')'], [target], DRIVER_VALUE_MAPPER);
}

/** Which JSON type a `*_build_object` / `*_build_array` call builds. */
type JsonFlavor = 'json' | 'jsonb';

/** A value inside json(b)_build_object / json(b)_build_array: nested plain objects and arrays recurse. */
function jsonBuildOperand(flavor: JsonFlavor, value: unknown): unknown {
  // Columns (FieldRefs are plain objects too), fragments and conditions first
  if (!isPlainSqlValue(value)) {
    return value instanceof WhereConditionBase && !(value instanceof SqlFragment)
      ? asBoolean(value)
      : value;
  }

  if (Array.isArray(value)) {
    return buildJsonArray(flavor, value);
  }

  if (isPlainObject(value)) {
    return buildJsonObject(flavor, `${flavor === 'json' ? 'jsonBuildObject' : 'jsonbBuildObject'}()`, value);
  }

  return typedOperand(value);
}

/**
 * The object of `entries`: ONE `<flavor>_build_object` call up to 50 keys (a call takes at most 100 arguments), as it
 * always was; past that, on PostgreSQL 16+ ({@link usesSqlJsonConstructors}) one {@link jsonConstructorCall}, below 16
 * or unknown runs of 50 keys joined by {@link joinJsonCalls}.
 */
function buildJsonObject<T>(flavor: JsonFlavor, fnName: string, entries: Record<string, unknown>): SqlFragment<T> {
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    throw new TypeError(`${fnName} expects an object of key → value`);
  }

  const keys = Object.keys(entries);
  if (keys.length <= JSON_BUILD_OBJECT_MAX_PAIRS) {
    return jsonObjectCall<T>(flavor, keys, entries);
  }

  if (usesSqlJsonConstructors()) {
    return jsonConstructorCall<T>(flavor, keys, keys.map(key => entries[key]));
  }

  return joinJsonCalls<T>(flavor, chunkJsonBuildArgs(keys, JSON_BUILD_OBJECT_MAX_PAIRS).map(chunk => jsonObjectCall(flavor, chunk, entries)));
}

/** `<flavor>_build_object('key', value, …)` over `keys` of `entries`, each value as a `flavor` builder takes it (jsonBuildOperand). */
function jsonObjectCall<T>(flavor: JsonFlavor, keys: readonly string[], entries: Record<string, unknown>): SqlFragment<T> {
  const call = `${flavor}_build_object(`;
  if (keys.length === 0) {
    return new SqlFragment<T>([`${call})`], [], DRIVER_VALUE_MAPPER);
  }

  const parts: string[] = [];
  const values: unknown[] = [];
  keys.forEach((key, index) => {
    parts.push(`${index === 0 ? call : ', '}${quoteSqlLiteral(key)}, `);
    values.push(jsonBuildOperand(flavor, entries[key]));
  });
  parts.push(')');

  return new SqlFragment<T>(parts, values, DRIVER_VALUE_MAPPER);
}

/**
 * The array of `values`: ONE `<flavor>_build_array` call up to 100 elements, as it always was; past that, on PostgreSQL
 * 16+ one {@link jsonConstructorCall}, below 16 or unknown runs of 100 joined by {@link joinJsonCalls}, the elements in
 * order.
 */
function buildJsonArray<T>(flavor: JsonFlavor, values: readonly unknown[]): SqlFragment<T> {
  if (values.length <= POSTGRES_FUNC_MAX_ARGS) {
    return jsonArrayCall<T>(flavor, values);
  }

  if (usesSqlJsonConstructors()) {
    return jsonConstructorCall<T>(flavor, null, values);
  }

  return joinJsonCalls<T>(flavor, chunkJsonBuildArgs(values, POSTGRES_FUNC_MAX_ARGS).map(chunk => jsonArrayCall(flavor, chunk)));
}

/**
 * PostgreSQL 16+, past one call's cap: `JSON_OBJECT('k' VALUE v, … RETURNING <flavor>)` (`keys` given) or
 * `JSON_ARRAY(v, … NULL ON NULL RETURNING <flavor>)` — SQL/JSON constructors, not function calls, so no argument cap;
 * the value one `<flavor>_build_object` / `_build_array` call builds (the server runs the same code), any operand
 * evaluated where it is written, each value once and in order. Both clauses are load-bearing: JSON_ARRAY drops NULL
 * elements by default (ABSENT ON NULL), and either constructor returns jsonb once one value is jsonb.
 */
function jsonConstructorCall<T>(flavor: JsonFlavor, keys: readonly string[] | null, values: readonly unknown[]): SqlFragment<T> {
  const parts = values.map((_, i) => (i === 0 ? (keys ? 'JSON_OBJECT(' : 'JSON_ARRAY(') : ', ') + (keys ? `${quoteSqlLiteral(keys[i])} VALUE ` : ''));
  parts.push(`${keys ? '' : ' NULL ON NULL'} RETURNING ${flavor})`);

  return new SqlFragment<T>(parts, values.map(value => jsonBuildOperand(flavor, value)), DRIVER_VALUE_MAPPER);
}

/** `<flavor>_build_array(a, b, …)` over `values`, each as a `flavor` builder takes it (jsonBuildOperand). */
function jsonArrayCall<T>(flavor: JsonFlavor, values: readonly unknown[]): SqlFragment<T> {
  const call = `${flavor}_build_array(`;
  if (values.length === 0) {
    return new SqlFragment<T>([`${call})`], [], DRIVER_VALUE_MAPPER);
  }

  const parts: string[] = [call];
  for (let i = 1; i < values.length; i++) {
    parts.push(', ');
  }
  parts.push(')');

  return new SqlFragment<T>(parts, values.map(value => jsonBuildOperand(flavor, value)), DRIVER_VALUE_MAPPER);
}

/**
 * Below PostgreSQL 16 or unknown: two or more `<flavor>_build_object` / `_build_array` calls joined into the one value
 * a single call would build:
 * json — their texts spliced (`(left(a::text, -1) || ', ' || right(b::text, -1))::json`, jsonTextSpliceParts), the text
 * one call prints byte for byte; jsonb — `(a || b)`, which merges the objects (their keys are distinct) and
 * concatenates the arrays in order: the jsonb one call builds. Never the row_to_json sub-select renderJsonBuildObject uses:
 * a helper's operands are anything (an aggregate, a window, `random()`), and inside a sub-select they would be
 * evaluated one query level down. Each call appears once: its parameters bind once, in order.
 */
function joinJsonCalls<T>(flavor: JsonFlavor, calls: SqlFragment[]): SqlFragment<T> {
  const parts = flavor === 'json' ? jsonTextSpliceParts(calls.length) : ['(', ...calls.slice(1).map(() => ' || '), ')'];

  return new SqlFragment<T>(parts, calls, DRIVER_VALUE_MAPPER);
}

/**
 * `jsonb_build_object('key', value, …)` from an object literal. Keys are inlined as quoted
 * literals; values may be columns, fragments, conditions or plain values, and nested plain
 * objects / arrays become nested jsonb_build_object / jsonb_build_array calls — so column
 * refs anywhere in the tree stay live.
 *
 * @example
 * db.loans.select(l => ({ summary: jsonbBuildObject({ id: l.id, member: { name: l.member.name } }) }))
 */
export function jsonbBuildObject<T = Record<string, unknown>>(entries: Record<string, unknown>): SqlFragment<T> {
  return buildJsonObject<T>('jsonb', 'jsonbBuildObject()', entries);
}

/** `jsonb_build_array(a, b, …)` — values as in {@link jsonbBuildObject}. */
export function jsonbBuildArray<T = unknown[]>(...values: unknown[]): SqlFragment<T> {
  return buildJsonArray<T>('jsonb', values);
}

/**
 * `json_build_object('key', value, …)` — the `json` twin of {@link jsonbBuildObject}, with the same
 * operand rules (keys inlined as quoted literals; columns and fragments as they are; plain values
 * bound typed from their JS type; conditions as booleans; nested plain objects / arrays as nested
 * json_build_object / json_build_array calls). `json` keeps the keys in the written order (jsonb
 * sorts them) and is cheaper to build when the value is only shipped to the client. Reads back as
 * the driver-parsed JSON. Past 50 keys (100 elements for the arrays) one call would exceed
 * PostgreSQL's 100 arguments of a function call: with `LinkgressConfig.serverVersion` 16 or more the
 * value is ONE `JSON_OBJECT('k' VALUE v, … RETURNING json)` / `JSON_ARRAY(v, … NULL ON NULL RETURNING
 * json)` (jsonb: `RETURNING jsonb`); below 16 or unknown the json texts of calls of 50 keys (100
 * elements) are spliced and cast back to json once — the text one call would print, keys in written
 * order — and jsonbBuildObject() / jsonbBuildArray() merge their jsonb runs with `||`.
 *
 * @example
 * db.loans.select(l => ({ summary: jsonBuildObject({ id: l.id, dueAt: l.dueAt }) }))
 */
export function jsonBuildObject<T = Record<string, unknown>>(entries: Record<string, unknown>): SqlFragment<T> {
  return buildJsonObject<T>('json', 'jsonBuildObject()', entries);
}

/** `json_build_array(a, b, …)` — the `json` twin of {@link jsonbBuildArray}; values as in {@link jsonBuildObject}. */
export function jsonBuildArray<T = unknown[]>(...values: unknown[]): SqlFragment<T> {
  return buildJsonArray<T>('json', values);
}

/**
 * `(target #>> '{}')` — the whole jsonb value as text: a JSON string unquoted (`"x"` → `x`), a
 * number or boolean as its text, an object or array as its JSON text; SQL NULL and JSON `null` give
 * NULL. Unlike `castAsString(target)` (`jsonb::text`), a string keeps no quotes. Reads back as the
 * driver delivers the text (a digits-only value stays a string).
 *
 * @example
 * db.pages.select(p => ({ slug: jsonbValueText(p.slug) }))
 */
export function jsonbValueText(target: SqlOperand): SqlFragment<string | null> {
  requireOperand('jsonbValueText()', target);
  return new SqlFragment<string | null>(['(', " #>> '{}')"], [jsonbOperand(target)], DRIVER_VALUE_MAPPER);
}

/** `to_jsonb(value)` — any SQL value as jsonb. */
export function toJsonb<T = unknown>(value: SqlOperand): SqlFragment<T> {
  requireOperand('toJsonb()', value);
  return callFunction<T>('to_jsonb', [value]);
}

/** Whether a plain JS value holds a column, an expression or a subquery anywhere in it. */
function holdsSqlOperand(value: unknown, depth: number = 0): boolean {
  if (!isPlainSqlValue(value)) {
    return true;
  }

  if (depth > 16) {
    return false;
  }

  if (Array.isArray(value)) {
    return value.some(item => holdsSqlOperand(item, depth + 1));
  }

  return isPlainObject(value) && Object.values(value).some(item => holdsSqlOperand(item, depth + 1));
}

/**
 * `jsonb_path_exists(target, path[, vars[, silent]])` — an SQL/JSON path predicate.
 *
 * The path is a string — bound as ONE parameter, `CAST($1 AS jsonpath)` — or a fragment, which
 * renders verbatim: `literal(path, 'jsonpath')` keeps the path INLINE (`CAST('…' AS jsonpath)`), so
 * a statement repeating the predicate per rule binds nothing for it.
 *
 * `vars` (referenced from the path as `$name`) is a plain object serialized to jsonb, or a fragment
 * rendered verbatim — `jsonbBuildObject({ day: expr })` passes per-row SQL values. A plain object
 * holding columns or expressions is refused (its JSON would be the objects themselves): build it
 * with `jsonbBuildObject`. `silent: true` suppresses the structural errors (missing keys, type
 * mismatches) a `strict` path raises; with `vars` or `silent` given, the call has all four
 * arguments (`…, false)` when not silent).
 *
 * @example
 * db.events.where(e => jsonbPathExists(e.slots, '$[*] ? (@.from <= $day && @.to >= $day)', { vars: { day } }))
 * db.events.where(e => jsonbPathExists(e.closures, literal('strict $[*] ? (@.from <= $d)', 'jsonpath'), {
 *   vars: jsonbBuildObject({ d: e.localDay }),
 *   silent: true,
 * }))
 */
export function jsonbPathExists(
  target: SqlOperand,
  path: string | SqlFragment<string>,
  options?: { vars?: Record<string, unknown> | SqlFragment<unknown>; silent?: boolean }
): SqlFragment<boolean> {
  requireOperand('jsonbPathExists()', target);

  let pathOperand: unknown;

  if (path instanceof SqlFragment) {
    pathOperand = path;
  } else if (typeof path === 'string' && path.trim()) {
    pathOperand = castTo(path, 'jsonpath');
  } else {
    throw new Error('jsonbPathExists(): the path must be a non-empty SQL/JSON path string, or a fragment (literal(path, \'jsonpath\') keeps it inline)');
  }

  if (options?.vars === undefined && options?.silent === undefined) {
    return new SqlFragment<boolean>(['jsonb_path_exists(', ', ', ')'], [target, pathOperand]);
  }

  const vars = options?.vars;
  let varsOperand: unknown;

  if (vars instanceof SqlFragment || !isPlainSqlValue(vars)) {
    // A fragment — or a jsonb column, a placeholder, a raw expression — IS the vars operand, rendered as it
    // stands (as before 1.0.9). Only a PLAIN object is serialized, and one holding columns cannot be.
    varsOperand = vars;
  } else {
    if (holdsSqlOperand(vars)) {
      throw new Error(
        'jsonbPathExists(): vars holds a column or an expression, which cannot be serialized — '
        + 'build the vars in SQL with jsonbBuildObject({ … }) and pass that fragment'
      );
    }

    varsOperand = jsonbOperand(vars ?? {});
  }

  return new SqlFragment<boolean>(
    ['jsonb_path_exists(', ', ', ', ', `, ${options?.silent ? 'true' : 'false'})`],
    [target, pathOperand, varsOperand]
  );
}

// ============================================================================
// Aggregate fragments (agg)
// ============================================================================

/**
 * One ORDER BY key of a list aggregate: a column or an expression (ascending), or
 * `[key, 'ASC' | 'DESC']`. A plain JS value is refused — it would order by a constant.
 */
export type AggOrderKey = SqlOperand | readonly [SqlOperand, 'ASC' | 'DESC'];

/** Options of the list aggregates (`arrayAgg`, `jsonAgg`, `jsonbAgg`). */
export interface AggListOptions {
  /** `DISTINCT` — each distinct argument value once (NULL is a value here, like in PostgreSQL). */
  distinct?: boolean;
  /** `ORDER BY` inside the aggregate: the order of the list's elements. */
  orderBy?: AggOrderKey | readonly AggOrderKey[];
}

/** What an {@link AggregateFragment} renders. @internal */
export interface AggregateSpec {
  /** The function, lower-case (`count`, `array_agg`, …) */
  readonly name: string;
  /** Its argument; `undefined` renders `*` (count(*)) */
  readonly argument?: unknown;
  readonly distinct: boolean;
  readonly orderBy: ReadonlyArray<readonly [unknown, 'ASC' | 'DESC']>;
  readonly filter?: Condition;
  readonly mapper: any;
}

/** A mapper normalized to the object that has `fromDriver` (a custom type builder unwrapped). */
function readMapperOf(value: unknown): { fromDriver(value: unknown): unknown; toDriver?: unknown } | undefined {
  let mapper = getValueMapper(value);

  if (mapper && typeof mapper.getType === 'function') {
    mapper = mapper.getType();
  }

  return mapper && typeof mapper.fromDriver === 'function' ? mapper : undefined;
}

/**
 * How a list of the operand's values reads: each element through the operand's mapper — for a type declared
 * immutable, through one memo per result set (see readerThrough): the elements of every row's list share it. The
 * elements are not the result set's rows: a one-row result set still shares a list's elements.
 */
function arrayReadMapper(argument: unknown): any {
  const element = readMapperOf(argument);

  if (element === undefined || element === DRIVER_VALUE_MAPPER) {
    return DRIVER_VALUE_MAPPER;
  }

  return readerThrough(element, read => ({
    fromDriver: (value: unknown) => (Array.isArray(value)
      ? value.map(item => (item === null || item === undefined ? item : read.fromDriver(item)))
      : value),
  }), false);
}

/** `name(…)` parts / values: `[DISTINCT] <argument> [ORDER BY <key> <dir>, …]) [FILTER (WHERE <cond>)]`. */
function compileAggregate(spec: AggregateSpec): { parts: string[]; values: unknown[] } {
  // parts[i] precedes values[i]; the last part is the running tail
  const parts: string[] = [`${spec.name}(`];
  const values: unknown[] = [];
  const text = (sqlText: string): void => {
    parts[parts.length - 1] += sqlText;
  };
  const value = (operand: unknown): void => {
    values.push(operand);
    parts.push('');
  };

  if (spec.argument === undefined) {
    text('*');
  } else {
    if (spec.distinct) {
      text('DISTINCT ');
    }
    value(typedOperand(spec.argument));
  }

  spec.orderBy.forEach(([key, direction], index) => {
    text(index === 0 ? ' ORDER BY ' : ', ');
    value(key);
    text(` ${direction}`);
  });

  text(')');

  if (spec.filter !== undefined) {
    text(' FILTER (WHERE ');
    value(bareCondition(spec.filter));
    text(')');
  }

  return { parts, values };
}

/**
 * What a projected value renders as, through the wrappers that only rename or re-read it:
 * `.as()` / `.mapWith()` / `.withReadType()` of a fragment subclass (an aggregate) and
 * `Subquery.asExpression()` wrap their target as the ONE value of an otherwise empty fragment
 * (`sql\`${x}\`` is the same shape). The driver reads the root of a projected value directly.
 * @internal
 */
export function projectedValueRoot(value: unknown): unknown {
  let current = value;

  for (let depth = 0; depth < 16 && current instanceof SqlFragment && current.constructor === SqlFragment; depth++) {
    // A plain fragment's template (read the way sql.join reads it)
    const { sqlParts, values } = current as unknown as { sqlParts: readonly string[]; values: readonly unknown[] };
    const inner = values.length === 1 && sqlParts.length === 2 && sqlParts[0] === '' && sqlParts[1] === '' ? values[0] : undefined;

    if (inner === null || typeof inner !== 'object') {
      break;
    }

    current = inner;
  }

  return current;
}

function isAggOrderTuple(value: unknown): value is readonly [unknown, string] {
  return Array.isArray(value) && value.length === 2 && typeof value[1] === 'string' && /^(asc|desc)$/i.test(value[1]);
}

/** The ORDER BY keys of a list aggregate, validated: `[key, direction]` pairs. */
function aggregateOrderKeys(fnName: string, orderBy: AggListOptions['orderBy']): Array<readonly [unknown, 'ASC' | 'DESC']> {
  if (orderBy === undefined) {
    return [];
  }

  const keys: readonly unknown[] = isAggOrderTuple(orderBy) || !Array.isArray(orderBy) ? [orderBy] : orderBy;

  return keys.map(entry => {
    const [key, direction] = isAggOrderTuple(entry) ? entry : [entry, 'ASC'];

    if (isPlainSqlValue(key)) {
      throw new TypeError(
        `${fnName}: an ORDER BY key must be a column or an expression (optionally as [key, 'ASC' | 'DESC']) — got ${
          key === null ? 'null' : Array.isArray(key) ? 'an array' : typeof key
        }`
      );
    }

    return [key, direction.toUpperCase() as 'ASC' | 'DESC'] as const;
  });
}

/**
 * An aggregate as an expression — built by {@link agg}: `count(*)`, `sum(x)`, `array_agg(DISTINCT x
 * ORDER BY y DESC)`, … — with an optional `FILTER (WHERE …)` added by {@link filter}. Immutable:
 * `filter()` returns a new fragment.
 *
 * A select of aggregate fragments without a `groupBy()` is a whole-set aggregate: ONE row, also over
 * zero input rows (a count is 0 there, every other aggregate NULL — a list aggregate NULL, not `[]`:
 * for an always-array wrap `jsonAgg` / `jsonbAgg` in `coalesce(…, literal('[]', 'json'))` and
 * `arrayAgg` in `coalesce(…, literal('{}', 'integer[]'))` — the array type of its elements). Its
 * `count()` is refused (it would count the input rows). Inside a scalar subquery it is an aggregate
 * per enclosing row — `asSubquery('scalar')` of one aggregate reads like the aggregate; inside a
 * grouped select, an aggregate per group (of the keys it reads through `g.key`).
 */
export class AggregateFragment<T> extends SqlFragment<T> {
  private readonly spec: AggregateSpec;

  /** @internal — aggregates are built through {@link agg}. */
  constructor(spec: AggregateSpec) {
    const compiled = compileAggregate(spec);
    super(compiled.parts, compiled.values, spec.mapper);
    this.spec = spec;
  }

  /**
   * `<aggregate> FILTER (WHERE <condition>)` — aggregate only the rows the condition holds for. A
   * second call is ANDed with the first. Returns a new fragment.
   *
   * @example
   * agg.count().filter(eq(l.returned, literal(false)))
   */
  filter(condition: Condition): AggregateFragment<T> {
    const accepted = filterConditionOf(condition);

    if (accepted === undefined) {
      throw new TypeError(`agg.${this.spec.name}().filter() expects a condition (eq(), and(), a boolean sql fragment, …)`);
    }

    return new AggregateFragment<T>({
      ...this.spec,
      filter: this.spec.filter === undefined ? accepted : and(this.spec.filter, accepted),
    });
  }

  /** @internal */
  override writeShape(shape: StatementShape): void {
    super.writeShape(shape);
    shape.atom(this.spec.name);
    shape.atom(this.spec.name === 'array_agg' && deliversElementsAsText(this.spec.argument));
  }

  /**
   * On a driver that cannot decode native array results (Bun's binary protocol), the `array_agg`
   * a projection reads back directly — the value the query builders mark as the context's
   * `jsonArrayRoot` — renders as JSON: `json_agg(…)` with the same arguments, or, for a list of
   * int8 / numeric / money values, `to_json(CAST(array_agg(…) AS text[]))`: each element its exact
   * text (a JSON number loses an int8's precision), under the aggregate's own DISTINCT / ORDER BY.
   * Wherever SQL consumes the list — a function argument, an operand, a WHERE, a HAVING, a CTE
   * body, a compared UNION leg — it stays `array_agg`.
   */
  override buildSql(context: SqlBuildContext): string {
    const sqlText = super.buildSql(context);

    if (this.spec.name !== 'array_agg' || context.jsonArrayRoot !== this) {
      return sqlText;
    }

    return deliversElementsAsText(this.spec.argument)
      ? `to_json(CAST(${sqlText} AS text[]))`
      : `json_agg${sqlText.slice('array_agg'.length)}`;
  }
}

/** Element types a JSON number cannot carry exactly (int8 beyond 2^53, numeric) — or not as the driver reads them (money). */
const TEXT_ELEMENT_TYPE = /^\s*(bigint|int8|bigserial|serial8|numeric|decimal|money)\b/i;

/** Numeric types whose MIN / MAX reads back as a JS number (the drivers deliver numeric and int8 as text). */
const NUMERIC_EXTREME_TYPE = /^\s*(smallint|integer|int|int2|int4|int8|bigint|smallserial|serial|serial2|serial4|bigserial|serial8|decimal|numeric|real|float4|float8|double precision)\b/i;

function deliversElementsAsText(argument: unknown): boolean {
  const sqlType = operandSqlType(argument);
  return sqlType !== undefined && TEXT_ELEMENT_TYPE.test(sqlType);
}

/**
 * What `filter()` aggregates by: a condition, or a condition by shape — a collection navigation's
 * `exists()` snapshot renders `EXISTS (…)` and reports its refs, but is no WhereConditionBase.
 * A subquery (a value, not a condition) is not one. `undefined` for anything else.
 */
function filterConditionOf(condition: unknown): Condition | undefined {
  if (condition instanceof WhereConditionBase) {
    return condition;
  }

  const candidate = condition as { buildSql?: unknown; getFieldRefs?: unknown } | null | undefined;

  return candidate !== null && typeof candidate === 'object'
    && typeof candidate.buildSql === 'function' && typeof candidate.getFieldRefs === 'function'
    ? new BareCondition(candidate as unknown as WhereConditionBase)
    : undefined;
}

/**
 * Whether an operand binds a parameter where it renders: rendered twice (an argument and its
 * DISTINCT ORDER BY key), it binds a new `$n` each time — two different expressions to PostgreSQL.
 */
function bindsParameters(operand: unknown): boolean {
  if (operand === null || typeof operand !== 'object' || typeof (operand as { buildSql?: unknown }).buildSql !== 'function') {
    return false;
  }

  try {
    const probe: SqlBuildContext = { paramCounter: 1, params: [] };
    (operand as { buildSql(context: SqlBuildContext): string }).buildSql(probe);
    return probe.params.length > 0;
  } catch {
    // Not renderable on its own (it needs its query): the statement build reports it
    return false;
  }
}

/**
 * Whether a projection holds an aggregate fragment — at its top, in a nested object or inside an
 * `sql` expression — which makes a select without `groupBy()` a whole-set aggregate: ONE row. A
 * subquery's aggregate is its own. Getters (navigations) are not followed. @internal
 */
export function holdsAggregateFragment(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== 'object' || '__dbColumnName' in value) {
    return false;
  }

  if (value instanceof AggregateFragment) {
    return true;
  }

  const values: readonly unknown[] = value instanceof SqlFragment
    // A plain fragment's template values (read the way sql.join reads them)
    ? ((value as unknown as { values?: readonly unknown[] }).values ?? [])
    : isPlainObject(value)
      ? Object.values(Object.getOwnPropertyDescriptors(value)).filter(d => 'value' in d).map(d => d.value)
      : [];

  return values.some(inner => holdsAggregateFragment(inner, depth + 1));
}

/**
 * How a SCALAR subquery's value reads, from its selection (the value itself, or an object of
 * exactly one value): a COLUMN like that column — through its own mapper, or as a value of its SQL type
 * (a text column's digits-only '0042' stays the string, a numeric column's value becomes a number as
 * before); an aggregate fragment through its mapper (`.as()` / `.mapWith()` of one included), a
 * read-typed fragment as its read type. `undefined` for anything else — a projected scalar subquery of an
 * expression reads raw, as it always did. @internal
 */
export function scalarSubqueryRead(selection: unknown): { mapper?: unknown; readType?: string } | undefined {
  const value = isPlainObject(selection) && Object.keys(selection).length === 1 ? Object.values(selection)[0] : selection;

  if (value !== null && typeof value === 'object' && '__dbColumnName' in value && !(value instanceof WhereConditionBase)) {
    return columnScalarRead(value as Record<string, any>);
  }

  if (!(value instanceof SqlFragment)) {
    return undefined;
  }

  const readType = value.getReadType();
  if (readType !== undefined) {
    return { readType };
  }

  const mapper = value.getMapper();

  return mapper !== undefined && projectedValueRoot(value) instanceof AggregateFragment ? { mapper } : undefined;
}

/**
 * The read of a scalar subquery projecting ONE column ref — a table's, a navigation's, a CTE's or table
 * subquery's, a set's: its own mapper when it has one (a set column's "as the driver delivers it" excepted:
 * that one reads by its type, as before), its SQL type otherwise — the type decides whether a numeric string
 * becomes a number (see coercesNumericText), so a digits-only text keeps its text and a numeric column reads
 * as it always did. A literal a CTE body projected reads by its type. `undefined` when the ref carries neither.
 */
function columnScalarRead(ref: Record<string, any>): { mapper?: unknown; readType?: string } | undefined {
  const readType = typeof ref.__sqlType === 'string' ? ref.__sqlType : undefined;
  // The ref's own mapper, or the one a projection's metadata hands its readers (getMapper); a custom type's
  // builder resolves to its mapper (as fromDriverMapper does)
  const declared = ref.__mapper ?? (typeof ref.getMapper === 'function' ? ref.getMapper() : undefined);
  const resolved = declared != null && typeof declared.getType === 'function' ? declared.getType() : declared;
  const mapper = ref.__cteKind !== 'literal' && declared !== DRIVER_VALUE_MAPPER && resolved != null && typeof resolved.fromDriver === 'function'
    ? declared
    : undefined;

  if (mapper === undefined && readType === undefined) {
    return undefined;
  }

  return mapper !== undefined ? { mapper, readType } : { readType };
}

function aggregate<T>(
  fnName: string,
  name: string,
  argument: unknown,
  mapper: any,
  options?: { distinct?: boolean; orderBy?: AggListOptions['orderBy'] }
): AggregateFragment<T> {
  if (argument === undefined) {
    throw new Error(`${fnName}: the operand is undefined — pass a column, a fragment or a value`);
  }

  const distinct = options?.distinct === true;
  const orderBy = aggregateOrderKeys(fnName, options?.orderBy);

  // With DISTINCT PostgreSQL requires every ORDER BY key to be the argument, character for character
  if (distinct && orderBy.some(([key]) => bindsParameters(key))) {
    throw new TypeError(
      `${fnName}: with DISTINCT, an ORDER BY key must render exactly as the argument — this one binds a `
      + 'parameter, which renders a new $n each time, so PostgreSQL rejects it. Inline its constants with literal().'
    );
  }

  return new AggregateFragment<T>({ name, argument, distinct, orderBy, mapper });
}

/**
 * How a MIN / MAX reads — like the grouped `g.min()` / `g.max()`: through the operand's mapper; as a
 * JS number for a numeric or int8 operand (the drivers deliver those as text); else as delivered.
 */
function extremeReadMapper(operand: unknown): any {
  const sqlType = operandSqlType(operand);

  return readMapperOf(operand)
    ?? (sqlType !== undefined && NUMERIC_EXTREME_TYPE.test(sqlType) ? NUMBER_RESULT_MAPPER : DRIVER_VALUE_MAPPER);
}

/** The aggregate functions of {@link agg}. */
export interface AggregateFunctions {
  /** `count(*)` — the number of rows (0 over no rows); read as a JS number. */
  count(): AggregateFragment<number>;
  /** `count(value)` — the rows whose value is not NULL. */
  count(value: SqlOperand): AggregateFragment<number>;
  /** `count(DISTINCT value)` — the distinct non-NULL values. */
  countDistinct(value: SqlOperand): AggregateFragment<number>;
  /** `sum([DISTINCT] value)` — NULL over no rows; read as a JS number (numeric / int8 text converted). */
  sum(value: SqlOperand, options?: { distinct?: boolean }): AggregateFragment<number | null>;
  /** `avg([DISTINCT] value)` — NULL over no rows; read as a JS number. */
  avg(value: SqlOperand, options?: { distinct?: boolean }): AggregateFragment<number | null>;
  /**
   * `min(value)` — read like `g.min()`: a mapped column through its mapper, a numeric / int8 operand
   * as a JS number, anything else as the driver delivers it.
   */
  min<T>(value: SqlOperand<T>): AggregateFragment<T | null>;
  /**
   * `max(value)` — read like `g.max()`: a mapped column through its mapper, a numeric / int8 operand
   * as a JS number, anything else as the driver delivers it.
   */
  max<T>(value: SqlOperand<T>): AggregateFragment<T | null>;
  /** `bit_or(value)` — the OR of the non-NULL values (NULL over none); a JS number. */
  bitOr(value: SqlOperand<number | null | undefined>): AggregateFragment<number | null>;
  /** `bit_and(value)` — the AND of the non-NULL values (NULL over none); a JS number. */
  bitAnd(value: SqlOperand<number | null | undefined>): AggregateFragment<number | null>;
  /**
   * `array_agg([DISTINCT] value [ORDER BY …])` — NULL over no rows; each element read like the operand
   * (through its mapper). Projected as the value itself on a driver without native array results,
   * it renders as JSON (see {@link AggregateFragment.buildSql}); wherever SQL consumes it, it stays
   * `array_agg`. For an always-array default: `coalesce(agg.arrayAgg(x), literal('{}', 'integer[]'))`.
   */
  arrayAgg<T>(value: SqlOperand<T>, options?: AggListOptions): AggregateFragment<T[] | null>;
  /** `json_agg([DISTINCT] value [ORDER BY …])` — NULL over no rows; the driver-parsed JSON, no per-element mapping. */
  jsonAgg<T>(value: SqlOperand<T>, options?: AggListOptions): AggregateFragment<T[] | null>;
  /** `jsonb_agg([DISTINCT] value [ORDER BY …])` — NULL over no rows; the driver-parsed JSON, no per-element mapping. */
  jsonbAgg<T>(value: SqlOperand<T>, options?: AggListOptions): AggregateFragment<T[] | null>;
}

/**
 * Aggregates as expressions — `count(*)`, `count(DISTINCT x)`, `sum`, `avg`, `min`, `max`, `bit_or`,
 * `bit_and`, `array_agg` / `json_agg` / `jsonb_agg` with `DISTINCT` and `ORDER BY` — each with an
 * optional `.filter(condition)` (`FILTER (WHERE …)`).
 *
 * A select of them (no `groupBy()`) aggregates the whole filtered set into one row; inside
 * `asSubquery('scalar')` they make a correlated aggregate subquery; inside a grouped select they
 * aggregate each group. Function names render lower-case; an ORDER BY key always carries its
 * direction.
 *
 * @example
 * // Whole-set: one row, whatever the filter matches
 * db.loans.where(l => eq(l.memberId, id)).select(l => ({
 *   total: agg.count(),
 *   open: agg.count().filter(isNull(l.returnedAt)),
 *   titles: agg.arrayAgg(l.bookId, { distinct: true, orderBy: [[l.bookId, 'ASC']] }),
 * }))
 *
 * @example
 * // A correlated aggregate per row
 * db.members.select(m => ({
 *   loans: db.loans.where(l => eq(l.memberId, m.id)).select(() => agg.count()).asSubquery('scalar'),
 * }))
 */
export const agg: AggregateFunctions = Object.freeze({
  count(value?: SqlOperand): AggregateFragment<number> {
    return arguments.length === 0
      ? new AggregateFragment<number>({ name: 'count', distinct: false, orderBy: [], mapper: NUMBER_RESULT_MAPPER })
      : aggregate<number>('agg.count()', 'count', value, NUMBER_RESULT_MAPPER);
  },
  countDistinct(value: SqlOperand): AggregateFragment<number> {
    return aggregate<number>('agg.countDistinct()', 'count', value, NUMBER_RESULT_MAPPER, { distinct: true });
  },
  sum(value: SqlOperand, options?: { distinct?: boolean }): AggregateFragment<number | null> {
    return aggregate<number | null>('agg.sum()', 'sum', value, NUMBER_RESULT_MAPPER, { distinct: options?.distinct });
  },
  avg(value: SqlOperand, options?: { distinct?: boolean }): AggregateFragment<number | null> {
    return aggregate<number | null>('agg.avg()', 'avg', value, NUMBER_RESULT_MAPPER, { distinct: options?.distinct });
  },
  min<T>(value: SqlOperand<T>): AggregateFragment<T | null> {
    return aggregate<T | null>('agg.min()', 'min', value, extremeReadMapper(value));
  },
  max<T>(value: SqlOperand<T>): AggregateFragment<T | null> {
    return aggregate<T | null>('agg.max()', 'max', value, extremeReadMapper(value));
  },
  bitOr(value: SqlOperand<number | null | undefined>): AggregateFragment<number | null> {
    return aggregate<number | null>('agg.bitOr()', 'bit_or', value, NUMBER_RESULT_MAPPER);
  },
  bitAnd(value: SqlOperand<number | null | undefined>): AggregateFragment<number | null> {
    return aggregate<number | null>('agg.bitAnd()', 'bit_and', value, NUMBER_RESULT_MAPPER);
  },
  arrayAgg<T>(value: SqlOperand<T>, options?: AggListOptions): AggregateFragment<T[] | null> {
    return aggregate<T[] | null>('agg.arrayAgg()', 'array_agg', value, arrayReadMapper(value), options);
  },
  jsonAgg<T>(value: SqlOperand<T>, options?: AggListOptions): AggregateFragment<T[] | null> {
    return aggregate<T[] | null>('agg.jsonAgg()', 'json_agg', value, DRIVER_VALUE_MAPPER, options);
  },
  jsonbAgg<T>(value: SqlOperand<T>, options?: AggListOptions): AggregateFragment<T[] | null> {
    return aggregate<T[] | null>('agg.jsonbAgg()', 'jsonb_agg', value, DRIVER_VALUE_MAPPER, options);
  },
});

// ============================================================================
// Window functions
// ============================================================================

/** The window of a {@link WindowFragment}: `OVER ([PARTITION BY …] [ORDER BY …])`. */
export interface WindowOptions {
  /** `PARTITION BY` — columns or expressions; the function starts over in each partition. */
  partitionBy?: SqlOperand | readonly SqlOperand[];
  /** `ORDER BY` inside the window — a key or `[key, 'ASC' | 'DESC']`, as the `agg` list aggregates take it. */
  orderBy?: AggOrderKey | readonly AggOrderKey[];
}

/** What a {@link WindowFragment} renders. @internal */
interface WindowSpec {
  /** The SQL function, lower-case (`row_number`, `rank`, `dense_rank`) */
  readonly name: string;
  /** The builder's name for error messages (`rowNumber()`) */
  readonly fnName: string;
  readonly partitionBy: readonly unknown[];
  readonly orderBy: ReadonlyArray<readonly [unknown, 'ASC' | 'DESC']>;
}

/** The PARTITION BY keys of a window, validated: columns or expressions, never plain JS values. */
function windowPartitionKeys(fnName: string, partitionBy: WindowOptions['partitionBy']): unknown[] {
  if (partitionBy === undefined) {
    return [];
  }

  const keys: readonly unknown[] = Array.isArray(partitionBy) ? partitionBy : [partitionBy];

  return keys.map(key => {
    if (isPlainSqlValue(key)) {
      throw new TypeError(
        `${fnName}.over(): a PARTITION BY key must be a column or an expression — got ${
          key === null ? 'null' : Array.isArray(key) ? 'an array' : typeof key
        }`
      );
    }

    return key;
  });
}

/** `name() OVER ([PARTITION BY <key>, …] [ORDER BY <key> <dir>, …])` parts / values. */
function compileWindow(spec: WindowSpec): { parts: string[]; values: unknown[] } {
  // parts[i] precedes values[i]; the last part is the running tail
  const parts: string[] = [`${spec.name}() OVER (`];
  const values: unknown[] = [];
  const text = (sqlText: string): void => {
    parts[parts.length - 1] += sqlText;
  };
  const value = (operand: unknown): void => {
    values.push(operand);
    parts.push('');
  };

  spec.partitionBy.forEach((key, index) => {
    text(index === 0 ? 'PARTITION BY ' : ', ');
    value(key);
  });

  spec.orderBy.forEach(([key, direction], index) => {
    text(index > 0 ? ', ' : spec.partitionBy.length > 0 ? ' ORDER BY ' : 'ORDER BY ');
    value(key);
    text(` ${direction}`);
  });

  text(')');

  return { parts, values };
}

/**
 * A window ranking function — built by {@link win} — over the window {@link over} gives it:
 * `row_number() OVER (PARTITION BY … ORDER BY …)`; without `over()` the window is empty (`OVER ()`).
 * Immutable: `over()` returns a new fragment. Reads as a JS number (the drivers deliver int8 as text).
 *
 * Unlike an {@link AggregateFragment} it keeps every input row. PostgreSQL computes window functions
 * after WHERE, GROUP BY and HAVING, so a window value cannot be filtered in the query that computes
 * it: compute it in a CTE (`DbCteBuilder.with`) or a table subquery and filter where that is read
 * (`db.selectFromCte(cte).where(…)`).
 */
export class WindowFragment<T> extends SqlFragment<T> {
  private readonly spec: WindowSpec;

  /** @internal — window fragments are built through {@link win}. */
  constructor(spec: WindowSpec) {
    const compiled = compileWindow(spec);
    super(compiled.parts, compiled.values, NUMBER_RESULT_MAPPER);
    this.spec = spec;
  }

  /**
   * The window: `OVER ([PARTITION BY …] [ORDER BY …])`. Returns a new fragment over THIS window — a
   * window given before is replaced, not merged.
   *
   * @example
   * win.rowNumber().over({ partitionBy: m.clubId, orderBy: [[m.points, 'DESC'], m.id] })
   */
  over(window: WindowOptions): WindowFragment<T> {
    return new WindowFragment<T>({
      ...this.spec,
      partitionBy: windowPartitionKeys(this.spec.fnName, window?.partitionBy),
      orderBy: aggregateOrderKeys(`${this.spec.fnName}.over()`, window?.orderBy),
    });
  }
}

/**
 * Whether a projected value holds a window fragment — at its top, through `.as()` / `.mapWith()`, in a
 * nested object or inside an `sql` expression. A subquery's or a nested collection's window is its own.
 * Getters (navigations) are not followed. @internal
 */
export function holdsWindowFragment(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== 'object' || '__dbColumnName' in value) {
    return false;
  }

  if (value instanceof WindowFragment) {
    return true;
  }

  const values: readonly unknown[] = value instanceof SqlFragment
    // A plain fragment's template values (read the way sql.join reads them)
    ? ((value as unknown as { values?: readonly unknown[] }).values ?? [])
    : isPlainObject(value)
      ? Object.values(Object.getOwnPropertyDescriptors(value)).filter(d => 'value' in d).map(d => d.value)
      : [];

  return values.some(inner => holdsWindowFragment(inner, depth + 1));
}

/** The window ranking functions of {@link win}. */
export interface WindowFunctions {
  /** `row_number() OVER (…)` — 1, 2, 3, … in the window's order, starting over in each partition. */
  rowNumber(): WindowFragment<number>;
  /** `rank() OVER (…)` — rows tied in the window's ORDER BY share a rank; the next rank skips (1, 1, 3). */
  rank(): WindowFragment<number>;
  /** `dense_rank() OVER (…)` — like `rank()` without gaps (1, 1, 2). */
  denseRank(): WindowFragment<number>;
}

const windowFunction = (fnName: string, name: string): WindowFragment<number> =>
  new WindowFragment<number>({ name, fnName, partitionBy: [], orderBy: [] });

/**
 * Window ranking functions as expressions — `row_number()`, `rank()`, `dense_rank()` — each over the
 * window `.over({ partitionBy, orderBy })` gives it.
 *
 * @example
 * // The 1st, 2nd, … member of each club by points
 * db.members.select(m => ({
 *   id: m.id,
 *   rowInClub: win.rowNumber().over({ partitionBy: m.clubId, orderBy: [[m.points, 'DESC'], m.id] }),
 * }))
 */
export const win: WindowFunctions = Object.freeze({
  rowNumber: (): WindowFragment<number> => windowFunction('rowNumber()', 'row_number'),
  rank: (): WindowFragment<number> => windowFunction('rank()', 'rank'),
  denseRank: (): WindowFragment<number> => windowFunction('denseRank()', 'dense_rank'),
});

// ============================================================================
// Array columns
// ============================================================================

/**
 * The bound form of a JS array against an array column: one parameter holding a PostgreSQL
 * array literal, cast to the column's declared array type when the ref carries it.
 */
function arrayOperand(column: unknown, values: unknown): unknown {
  if (!isPlainSqlValue(values)) {
    return values;
  }

  if (!Array.isArray(values)) {
    throw new TypeError('Expected a JS array of values');
  }

  const literalText = toPgArrayLiteral(values as readonly unknown[]);
  const arrayType = declaredSqlType(column);

  return arrayType && arrayType.endsWith(']')
    ? castTo(literalText, arrayType)
    : literalText;
}

/** `(value = ANY(arrayColumn))` — the array contains the value. */
export function arrayContains<V>(column: SqlOperand<V[] | null | undefined>, value: SqlOperand<V>): SqlFragment<boolean> {
  requireOperand('arrayContains()', column);

  const arrayType = declaredSqlType(column);
  const elementType = arrayType && arrayType.endsWith('[]') ? arrayType.slice(0, -2) : undefined;
  const element = isPlainSqlValue(value) && value !== null && value !== undefined && elementType
    ? castTo(value, elementType)
    : (value === null || value === undefined ? NULL_SQL : value);

  return new SqlFragment<boolean>(['(', ' = ANY(', '))'], [element, column]);
}

/** The element type of an array column, when the ref carries its declared type (`integer[]` → `integer`). */
function arrayElementType(column: unknown): string | undefined {
  const arrayType = declaredSqlType(column);

  return arrayType && arrayType.endsWith('[]') ? arrayType.slice(0, -2) : undefined;
}

/** A value as an element of `column`: a plain value is ONE parameter cast to the element type, when it is known. */
function arrayElementOperand(column: unknown, value: unknown): unknown {
  const elementType = arrayElementType(column);

  return isPlainSqlValue(value) && elementType ? castTo(value, elementType) : value === null ? NULL_SQL : value;
}

/**
 * The array with `value` appended — unless it holds the value already, then the array as it is:
 * `(CASE WHEN value = ANY(col) THEN col ELSE array_append(COALESCE(col, '{}'), value) END)`. A NULL array is
 * treated as empty: the result is `{value}`. For the SET of an UPDATE: the append happens in the statement,
 * on the row's current value — no read-modify-write, and running it twice adds the value once.
 *
 * @example
 * await db.products
 *   .where(p => inArray(p.id, productIds))
 *   .update(p => ({ locationIds: arrayAppendUnique(p.locationIds, locationId) }));
 */
export function arrayAppendUnique<V>(column: SqlOperand<V[] | null | undefined>, value: SqlOperand<V>): SqlFragment<V[]> {
  requireOperand('arrayAppendUnique()', column);
  requireOperand('arrayAppendUnique()', value);

  if (value === null) {
    // NULL = ANY(…) is never true: every call would append another NULL
    throw new TypeError('arrayAppendUnique(): the value is null — NULL equals nothing, so it would be appended on every call');
  }

  const arrayType = declaredSqlType(column);
  const element = arrayElementOperand(column, value);
  const empty = new SqlFragment(["'{}'"], []);

  return new SqlFragment<V[]>(
    ['(CASE WHEN ', ' = ANY(', ') THEN ', ' ELSE array_append(COALESCE(', ', ', '), ', ') END)'],
    [element, column, column, column, arrayType && arrayType.endsWith(']') ? castTo(empty, arrayType) : empty, element]
  );
}

/**
 * `array_remove(col, value)` — the array without the elements equal to `value` (every occurrence; `null`
 * removes the NULL elements). An array that does not hold the value comes back as it is, and a NULL array
 * stays NULL. For the SET of an UPDATE, like {@link arrayAppendUnique}.
 *
 * @example
 * await db.products
 *   .where(p => arrayContains(p.locationIds, locationId))
 *   .update(p => ({ locationIds: arrayRemove(p.locationIds, locationId) }));
 */
export function arrayRemove<V>(column: SqlOperand<V[] | null | undefined>, value: SqlOperand<V | null>): SqlFragment<V[] | null> {
  requireOperand('arrayRemove()', column);
  requireOperand('arrayRemove()', value);

  return new SqlFragment<V[] | null>(['array_remove(', ', ', ')'], [column, arrayElementOperand(column, value)]);
}

/** `(arrayColumn @> values)` — the array contains every value. */
export function arrayContainsAll<V>(column: SqlOperand<V[] | null | undefined>, values: readonly V[] | SqlFragment<V[]>): SqlFragment<boolean> {
  requireOperand('arrayContainsAll()', column);
  return new SqlFragment<boolean>(['(', ' @> ', ')'], [column, arrayOperand(column, values)]);
}

/** `(arrayColumn && values)` — the array shares at least one value with the list. */
export function arrayOverlaps<V>(column: SqlOperand<V[] | null | undefined>, values: readonly V[] | SqlFragment<V[]>): SqlFragment<boolean> {
  requireOperand('arrayOverlaps()', column);
  return new SqlFragment<boolean>(['(', ' && ', ')'], [column, arrayOperand(column, values)]);
}

/** `(arrayColumn <@ values)` — every element of the array is in the list. */
export function arrayContainedBy<V>(column: SqlOperand<V[] | null | undefined>, values: readonly V[] | SqlFragment<V[]>): SqlFragment<boolean> {
  requireOperand('arrayContainedBy()', column);
  return new SqlFragment<boolean>(['(', ' <@ ', ')'], [column, arrayOperand(column, values)]);
}

/** `cardinality(arrayColumn)` — the element count (0 for an empty array, NULL for NULL). */
export function arrayLength(column: SqlOperand<unknown[] | null | undefined>): SqlFragment<number> {
  requireOperand('arrayLength()', column);
  return new SqlFragment<number>(['cardinality(', ')'], [column], DRIVER_VALUE_MAPPER);
}

/** `(cardinality(arrayColumn) = 0)` — an empty array. A NULL array is NOT empty (the predicate is NULL). */
export function arrayIsEmpty(column: SqlOperand<unknown[] | null | undefined>): SqlFragment<boolean> {
  requireOperand('arrayIsEmpty()', column);
  return new SqlFragment<boolean>(['(cardinality(', ') = 0)'], [column]);
}

/** `(cardinality(arrayColumn) > 0)` — a non-empty array. */
export function arrayIsNotEmpty(column: SqlOperand<unknown[] | null | undefined>): SqlFragment<boolean> {
  requireOperand('arrayIsNotEmpty()', column);
  return new SqlFragment<boolean>(['(cardinality(', ') > 0)'], [column]);
}
