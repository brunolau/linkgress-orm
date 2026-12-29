import {
  add, agg, and, asBoolean, between, caseOf, caseWhen, cast, coalesce, concat, DatabaseClient, DbCteBuilder, eq, eqAny, eqAnySubquery, eqSubquery, exists, flagHas,
  flagHasAny, gt, gte, gtSubquery, ilike, inArray, inArrayOpt, inSubquery, isDistinctFrom, isNotNull, isNull, jsonbArraySome, jsonbBuildObject, length, like,
  literal, lower, lt, lte, ltSubquery, mul, ne, neAll, not, notExists, notInArray, notInSubquery, or, param, QueryBatch, sql, startsWith, unnest, unnestRows, unnestZip, upper, win,
} from '../../src';
import type { AppDatabase } from '../../debug/schema/appDatabase';

/**
 * The decisions a random query is made of, each one a number of a list: the same list gives the same query, and a list
 * with one number changed a query that differs in one thing (and in what follows from it).
 */
export class Decisions {
  private at = 0;

  constructor(readonly numbers: number[], private readonly random: () => number) {}

  /** One of the numbers below `below`. */
  int(below: number): number {
    if (this.at === this.numbers.length) {
      this.numbers.push(Math.floor(this.random() * 1_000_000));
    }

    return this.numbers[this.at++] % below;
  }

  pick<T>(options: readonly T[]): T {
    return options[this.int(options.length)];
  }

  chance(percent: number): boolean {
    return this.int(100) >= 100 - percent;
  }

  /** The outcome of one of the options; the others decide nothing. */
  oneOf<T>(options: ReadonlyArray<() => T>): T {
    return this.pick(options)();
  }

  maybe<T>(percent: number, decide: () => T): T | undefined {
    return this.chance(percent) ? decide() : undefined;
  }

  some<T>(least: number, most: number, decide: (index: number) => T): T[] {
    return Array.from({ length: least + this.int(most - least + 1) }, (_, index) => decide(index));
  }
}

/** Numbers that look random, the same for a seed. */
export const randomNumbers = (seed: number): (() => number) => {
  let state = seed;

  return () => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Reads something off a row. Everything is decided before: a selector runs more than once. */
type Read = (row: any) => any;

/** One step of a builder. */
type Step = (query: any) => any;

type Kind = 'numbers' | 'texts' | 'others';

interface Table {
  numbers: string[];
  texts: string[];
  others: string[];
  one: Record<string, string>;
  many: Record<string, string>;
}

const TABLES: Record<string, Table> = {
  users: { numbers: ['id', 'age'], texts: ['username', 'email'], others: ['isActive', 'createdAt', 'lastActiveAt'], one: {}, many: { posts: 'posts', orders: 'orders' } },
  posts: {
    numbers: ['id', 'userId', 'views'], texts: ['title', 'content'], others: ['publishedAt', 'publishTime', 'customDate', 'category'], one: { user: 'users' },
    many: { postComments: 'postComments' },
  },
  orders: { numbers: ['id', 'userId'], texts: [], others: ['status', 'totalAmount', 'createdAt'], one: { user: 'users' }, many: { orderTasks: 'orderTasks' } },
  orderTasks: { numbers: ['orderId', 'taskId', 'sortOrder'], texts: [], others: [], one: { order: 'orders', task: 'tasks' }, many: {} },
  tasks: { numbers: ['id', 'levelId'], texts: ['title'], others: ['status', 'priority'], one: { level: 'taskLevels' }, many: {} },
  taskLevels: { numbers: ['id', 'createdById'], texts: ['name'], others: [], one: { createdBy: 'users' }, many: {} },
  postComments: { numbers: ['id', 'postId', 'orderId'], texts: ['comment'], others: [], one: { post: 'posts', order: 'orders' }, many: {} },
};

const NUMBERS = [0, 1, 2, 3, 25, 100, 150] as const;
const TEXTS = ['a', 'alice', 'Bob Post', '%o%', 'A%', ''] as const;

/** Makes a query of what `d` decides. Every part of it can be any of the ways the library has to write it. */
class RandomQuery {
  constructor(private readonly d: Decisions) {}

  private number(): number {
    return this.d.pick(NUMBERS);
  }

  private text(): string {
    return this.d.pick(TEXTS);
  }

  /** A column of the row, or of a row it leads to. */
  private column(table: string, kind: Kind, depth: number): Read {
    const { d } = this;
    const { one, [kind]: names, numbers } = TABLES[table];

    if (depth > 0 && Object.keys(one).length > 0 && d.chance(30)) {
      const [name, target] = d.pick(Object.entries(one));
      const read = this.column(target, kind, depth - 1);

      return row => read(row[name]);
    }

    if (names.length === 0) {
      const name = d.pick(numbers);

      return kind === 'texts' ? row => cast(row[name], 'text') : row => row[name];
    }

    const name = d.pick(names);

    return row => row[name];
  }

  private numberOf(table: string, depth: number): Read {
    const { d } = this;
    const column = this.column(table, 'numbers', depth);

    if (depth <= 0 || d.chance(50)) {
      return column;
    }

    return d.oneOf<Read>([
      () => { const n = this.number(); return row => sql<number>`${column(row)} + ${n}`; },
      () => { const n = this.number(); return row => sql<number>`${column(row)} - ${n}`.mapWith(Number); },
      () => { const n = this.number(); return row => coalesce(column(row), n); },
      () => { const n = this.number(), f = d.pick([add, mul]); return row => f(column(row), n); },
      () => { const type = d.pick(['integer', 'bigint', 'smallint'] as const); return row => cast(column(row), type); },
      () => { const n = this.number(), type = d.pick(['integer', 'bigint'] as const); return row => sql<number>`${column(row)} * ${param(n, type)}`; },
      () => { const n = this.number(); return row => sql<number>`${column(row)} + ${literal(n)}`; },
      () => { const name = d.pick(['+', '-']); return row => sql<number>`${column(row)} ${sql.raw(name)} 1`; },
      () => {
        const when = this.condition(table, depth - 1), a = this.number(), b = d.maybe(60, () => this.number());

        return row => (b === undefined ? caseWhen(when(row), a) : caseWhen(when(row), a).else(b));
      },
      () => { const text = this.textOf(table, 0); return row => length(text(row)); },
      () => { const n = this.number(), m = this.number(); return row => caseOf(column(row)).when(n, literal(1)).else(literal(m)); },
      () => { const n = this.number(), mark = d.pick([', ', ' + ']); return row => sql<number>`(${sql.join([sql`${column(row)}`, sql`${n}`], sql` + `)}${sql.raw(mark === ', ' ? '' : ' + 0')})`; },
      () => this.aggregateOfItems(table, depth) ?? column,
      () => this.scalar(table, depth),
    ]);
  }

  private textOf(table: string, depth: number): Read {
    const { d } = this;
    const column = this.column(table, 'texts', depth);

    if (depth <= 0 || d.chance(60)) {
      return column;
    }

    return d.oneOf<Read>([
      () => { const f = d.pick([lower, upper]); return row => f(column(row)); },
      () => { const text = this.text(); return row => concat(column(row), text); },
      () => { const text = this.text(); return row => sql<string>`${column(row)} || ${text}`; },
      () => { const text = this.text(), mark = d.pick(['!', '?']); return row => sql<string>`${column(row)} || ${param(text, 'text')}`.mapWith((value: string) => value + mark); },
      () => { const text = this.text(); return row => coalesce(column(row), text); },
    ]);
  }

  private condition(table: string, depth: number): Read {
    const { d } = this;

    const plain: Array<() => Read> = [
      () => { const f = d.pick([eq, ne, gt, gte, lt, lte]), a = this.numberOf(table, depth), n = this.number(); return row => f(a(row), n); },
      () => { const f = d.pick([eq, ne, gt, gte, lt, lte]), a = this.numberOf(table, depth), b = this.numberOf(table, depth - 1); return row => f(a(row), b(row)); },
      () => { const f = d.pick([like, ilike, startsWith, eq, ne]), a = this.textOf(table, depth), text = this.text(); return row => f(a(row), text); },
      () => { const f = d.pick([isNull, isNotNull]), a = this.column(table, d.pick(['numbers', 'texts', 'others'] as const), depth); return row => f(a(row)); },
      () => { const f = d.pick([eq, ne]), a = this.column(table, 'numbers', depth), n = d.pick([null, undefined, 1]); return row => f(a(row), n as any); },
      () => { const a = this.numberOf(table, depth), from = this.number(), to = this.number(); return row => between(a(row), from, to); },
      () => {
        const f = d.pick([inArray, notInArray, inArrayOpt, eqAny, neAll] as any[]), a = this.column(table, 'numbers', depth), list = d.some(0, 3, () => this.number());

        return row => f(a(row), list);
      },
      () => { const f = d.pick([inArray, notInArray, eqAny] as any[]), a = this.column(table, 'texts', 0), list = d.some(0, 3, () => this.text()); return row => f(a(row), list); },
      () => { const a = this.column(table, 'numbers', depth), n = d.pick([null, 1, 2]); return row => isDistinctFrom(a(row), n as any) as any; },
      () => { const f = d.pick([flagHas, flagHasAny] as any[]), a = this.column(table, 'numbers', depth), n = this.number(); return row => f(a(row), n); },
      () => { const a = this.column(table, 'numbers', depth), n = this.number(), m = this.number(); return row => sql<boolean>`(${a(row)} + ${n}) % 3 = ${m}`; },
      () => { const a = this.column(table, 'numbers', depth), n = this.number(); return row => sql<boolean>`${a(row)} > ${n} or ${a(row)} is null`; },
      () => { const { others } = TABLES[table]; const day = d.int(3); return row => (others.includes('customDate') ? gt(row.customDate, new Date(Date.UTC(2024, 0, 14 + day))) : isNotNull(row[TABLES[table].numbers[0]])); },
    ];

    if (depth <= 0) {
      return d.oneOf(plain);
    }

    return d.oneOf<Read>([
      ...plain,
      () => { const f = d.pick([and, or]), parts = d.some(1, 3, () => this.condition(table, depth - 1)); return row => f(...parts.map(part => part(row))); },
      () => { const f = d.pick([not, asBoolean] as any[]), part = this.condition(table, depth - 1); return row => f(part(row)); },
      () => {
        const f = d.pick([gtSubquery, ltSubquery, eqSubquery] as any[]), a = this.column(table, 'numbers', 0), other = this.table(), b = this.column(other, 'numbers', 0), n = this.number();

        return row => f(a(row), this.db[other].where((o: any) => gt(b(o), n)).select((o: any) => agg.max(b(o))).asSubquery('scalar'));
      },
      () => {
        const name = d.pick(['a', 'b']), text = this.text(), column = this.column(table, 'numbers', 0);

        return row => jsonbArraySome(sql`jsonb_build_array(jsonb_build_object('a', ${column(row)}))` as any, (element: any) => eq(element[name], text));
      },
      () => { const f = d.pick([exists, notExists] as any[]), items = this.items(table, depth - 1); return items === undefined ? this.condition(table, 0) : row => f(items(row)); },
      () => { const f = d.pick([gt, eq]), items = this.items(table, depth - 1), n = this.number(); return items === undefined ? this.condition(table, 0) : row => f(items(row).count(), n); },
      () => { const items = this.items(table, depth - 1); return items === undefined ? this.condition(table, 0) : row => items(row).exists(); },
      () => {
        const f = d.pick([inSubquery, notInSubquery, eqAnySubquery] as any[]), a = this.column(table, 'numbers', 0), other = this.table(), b = this.column(other, 'numbers', 0);
        const where = d.maybe(60, () => this.condition(other, 0));

        return row => f(a(row), this.db[other].where(where ?? (() => and())).select(b).asSubquery('array'));
      },
      () => {
        const f = d.pick([exists, notExists] as any[]), other = this.otherThan(table), a = this.column(table, 'numbers', 0), b = this.column(other, 'numbers', 0), where = this.condition(other, 0);

        return row => f(this.db[other].where((o: any) => and(eq(b(o), a(row)), where(o))).select((o: any) => ({ found: b(o) })).asSubquery('table'));
      },
      () => { const scope = this.scope(table, depth), name = d.pick(['exists', 'notExists'] as const); return row => scope(row)[name](); },
    ]);
  }

  /** The database, once the query runs. */
  private db: any;

  private table(): string {
    return this.d.pick(Object.keys(TABLES));
  }

  private otherThan(table: string): string {
    return this.d.pick(Object.keys(TABLES).filter(name => name !== table));
  }

  /** Rows of a table under an alias that belong to the row. */
  private scope(table: string, depth: number): Read {
    const { d } = this;
    const other = this.table(), alias = d.pick(['x', 'y']);
    const a = this.column(table, 'numbers', 0), b = this.column(other, 'numbers', 0), where = d.maybe(60, () => this.condition(other, 0));
    const joined = d.maybe(20, () => ({ table: this.table(), kind: d.pick(['innerJoin', 'leftJoin'] as const) }));
    const left = joined && this.column(other, 'numbers', 0), right = joined && this.column(joined.table, 'numbers', 0);

    return row => {
      let scope = this.db[other].as(alias);

      if (joined !== undefined) {
        scope = scope[joined.kind](this.db[joined.table].as('z'), (x: any, z: any) => eq(left!(x), right!(z)));
      }

      return scope.where((x: any) => (where === undefined ? eq(b(x), a(row)) : and(eq(b(x), a(row)), where(x))));
    };
  }

  /** One value of another query. */
  private scalar(table: string, depth: number): Read {
    const { d } = this;

    return d.oneOf<Read>([
      () => {
        const other = this.otherThan(table), a = this.column(table, 'numbers', 0), b = this.column(other, 'numbers', 0), v = this.column(other, 'numbers', 0);
        const f = d.pick([agg.max, agg.min, agg.sum, agg.count]);

        return row => this.db[other].where((o: any) => eq(b(o), a(row))).select((o: any) => f(v(o))).asSubquery('scalar');
      },
      () => {
        const scope = this.scope(table, depth), direction = d.pick(['ASC', 'DESC'] as const), n = 1 + d.int(2), limit = d.int(2);
        const key = (x: any): any => Object.values(x)[0];

        return row => scope(row).orderBy((x: any) => [[key(x), direction]]).limit(limit).scalar((x: any) => (n === 1 ? key(x) : sql<number>`${key(x)} * ${n}`));
      },
    ]);
  }

  /** A collection of the row, or of a row it leads to, filtered. */
  private items(table: string, depth: number): Read | undefined {
    const { d } = this;
    const { one, many } = TABLES[table];

    if (Object.keys(many).length === 0) {
      if (depth <= 0 || Object.keys(one).length === 0) {
        return undefined;
      }

      const [name, target] = d.pick(Object.entries(one));
      const read = this.items(target, depth - 1);

      return read === undefined ? undefined : row => read(row[name]);
    }

    const [name, target] = d.pick(Object.entries(many));
    const where = d.maybe(50, () => this.condition(target, depth - 1));

    return where === undefined ? row => row[name] : row => row[name].where(where);
  }

  private itemsTable(table: string, name: (row: any) => any): string | undefined {
    let found: string | undefined;
    const probe = (at: string): any => new Proxy({}, {
      get: (_, key: string) => {
        if (key in TABLES[at].many) {
          found = TABLES[at].many[key];

          return { where: () => undefined };
        }

        return probe(TABLES[at].one[key]);
      },
    });
    name(probe(table));

    return found;
  }

  private aggregateOfItems(table: string, depth: number): Read | undefined {
    const { d } = this;
    const items = this.items(table, depth - 1);

    if (items === undefined) {
      return undefined;
    }

    const target = this.itemsTable(table, items)!;

    return d.oneOf<Read>([
      () => row => items(row).count(),
      () => { const f = d.pick(['sum', 'min', 'max']), column = this.column(target, 'numbers', 0); return row => items(row)[f](column); },
    ]);
  }

  /** What a collection gives: its items, one of them, one value of each. */
  private collection(table: string, depth: number): Read | undefined {
    const { d } = this;
    const items = this.items(table, depth);

    if (items === undefined) {
      return undefined;
    }

    let target = this.itemsTable(table, items)!;
    const steps: Step[] = [];

    if (Object.keys(TABLES[target].many).length > 0 && d.chance(20)) {
      const [name, next] = d.pick(Object.entries(TABLES[target].many)), inner = this.page(next, 0, 25), filter = d.maybe(30, () => this.condition(next, 0));
      steps.push(...this.page(target, 0, 35));
      target = next;
      steps.push(list => list.selectMany((row: any) => inner.reduce((items, step) => step(items), filter === undefined ? row[name] : row[name].where(filter))));
      const where = d.maybe(40, () => this.condition(next, 0));

      if (where !== undefined) {
        steps.push(list => list.where(where));
      }
    }

    steps.push(...this.page(target, 1, 50));
    const select = d.pick(['select', 'select', 'select', 'select', 'selectDistinct']);
    const end = d.oneOf<Step>([
      ...Array.from({ length: 3 }, () => () => {
        const shape = this.selection(target, depth - 1), name = d.pick(['list', 'items', undefined]), last = d.pick(['toList', 'toList', 'firstOrDefault']);

        return (list: any) => list[select](shape)[last](name);
      }),
      () => { const last = d.pick(['toList', 'firstOrDefault']); return list => list[last](); },
      () => {
        const column = this.column(target, d.pick(['numbers', 'texts'] as const), 1), last = d.pick(['toNumberList', 'toStringList', 'toList', 'count']);

        return list => list[select](column)[last]();
      },
    ]);

    return row => end(steps.reduce((list, step) => step(list), items(row)));
  }

  /** Order, limit and offset. */
  private page(table: string, depth: number, percent: number): Step[] {
    const { d } = this;
    const steps: Step[] = [];

    if (d.chance(percent)) {
      const keys = d.some(1, 2, () => [d.oneOf([() => this.column(table, 'numbers', depth), () => this.textOf(table, depth), () => this.numberOf(table, depth)]), d.pick(['ASC', 'DESC', 'DESC NULLS LAST'])] as const);
      steps.push(query => query.orderBy((row: any) => keys.map(([read, direction]) => [read(row), direction])));
    }

    const limit = d.maybe(percent / 2, () => d.int(4)), offset = d.maybe(percent / 4, () => d.int(3));

    if (limit !== undefined) {
      steps.push(query => query.limit(limit));
    }

    if (offset !== undefined) {
      steps.push(query => query.offset(offset));
    }

    return steps;
  }

  private field(table: string, depth: number): Read {
    const { d } = this;
    const plain: Array<() => Read> = [
      () => this.column(table, 'numbers', depth),
      () => this.column(table, 'texts', depth),
      () => this.column(table, 'others', depth),
      () => { const value = d.pick([1, 2, 'x', 'y', true, null, new Date(0)] as any[]); return () => value; },
      () => this.numberOf(table, depth),
      () => this.textOf(table, depth),
    ];

    if (depth <= 0) {
      return d.oneOf(plain);
    }

    return d.oneOf<Read>([
      ...plain,
      () => this.condition(table, depth - 1),
      () => this.selection(table, depth - 1),
      () => { const column = this.column(table, 'numbers', 1), n = this.number(); return row => jsonbBuildObject({ a: column(row), n: param(n, 'integer') }); },
      () => { const ones = Object.keys(TABLES[table].one); return ones.length === 0 ? this.column(table, 'others', 0) : (name => (row: any) => row[name])(d.pick(ones)); },
      () => this.collection(table, depth - 1) ?? this.column(table, 'numbers', depth),
      () => this.collection(table, depth - 1) ?? this.column(table, 'texts', depth),
      () => this.collection(table, depth - 1) ?? this.column(table, 'others', depth),
      () => this.scalar(table, depth - 1),
    ]);
  }

  private selection(table: string, depth: number): Read {
    const fields = this.d.some(1, 3, index => [this.d.pick([`f${index}`, `g${index}`]), this.field(table, depth)] as const);

    return row => Object.fromEntries(fields.map(([name, read]) => [name, read(row)]));
  }

  /** Rows of a table: filtered, and one page of them. */
  private rows(table: string, depth: number): Step[] {
    const { d } = this;
    const steps: Step[] = d.some(0, 2, () => this.condition(table, depth)).map(where => (query: any) => query.where(where));
    const ones = Object.keys(TABLES[table].one);

    if (ones.length > 0 && d.chance(10)) {
      const name = d.pick(ones);
      steps.push(query => query.lateralJoin((row: any) => row[name]));
    }

    if (d.chance(10)) {
      const how = d.pick(['joinFilter', 'leftJoinFilter']), other = this.otherThan(table), a = this.column(table, 'numbers', 0), b = this.column(other, 'numbers', 0), where = d.maybe(50, () => this.condition(other, 0));
      steps.push(query => query[how](this.db[other], (l: any, r: any) => eq(a(l), b(r)), where && ((_: any, r: any) => where(r))));
    }

    steps.push(...this.page(table, 1, 40));

    return steps;
  }

  /** `{ n, t }` of some rows, to be a leg, a CTE, or what is grouped or joined. */
  private pairs(depth: number, constants: number): (() => any) & { table: string } {
    const { d } = this;
    const table = this.table(), n = d.chance(constants) ? d.pick([() => 1, () => 2, () => null]) : this.numberOf(table, depth), t = d.chance(constants) ? d.pick([() => 'x', () => 'y']) : this.textOf(table, depth), where = d.maybe(60, () => this.condition(table, depth)), page = this.page(table, 0, 15);
    const build = () => page.reduce((query, step) => step(query), this.db[table].where(where ?? (() => and()))).select((row: any) => ({ n: n(row), t: t(row) }));

    return Object.assign(build, { table });
  }

  /** The end of a query over `{ n, t }`. */
  private pageOfPairs(): Step {
    const { d } = this;
    const key = d.pick(['n', 't']), direction = d.pick(['ASC', 'DESC']), limit = d.maybe(30, () => d.int(4)), offset = d.maybe(20, () => d.int(3)), ordered = d.chance(60);

    return query => {
      const sorted = ordered ? query.orderBy((row: any) => [[row[key], direction]]) : query, page = limit === undefined ? sorted : sorted.limit(limit);

      return offset === undefined ? page : page.offset(offset);
    };
  }

  private whole(): () => Promise<unknown> {
    const { d } = this;
    const table = this.table(), rows = this.rows(table, 2), shape = d.maybe(85, () => (d.chance(12) ? this.field(table, 1) : this.selection(table, 2))), distinct = d.chance(8);
    const end = d.pick(['toList', 'toList', 'toList', 'toList', 'firstOrDefault', 'count', 'exists', 'countOver', 'asLeg']);
    const lock = d.maybe(distinct || end !== 'toList' ? 0 : 12, () => d.pick([{}, { skipLocked: true }, { noWait: true }]));

    return async () => {
      let query = rows.reduce((q, step) => step(q), this.db[table]);

      if (distinct && shape !== undefined) {
        query = this.db[table].selectDistinct(shape);
      } else if (shape !== undefined || lock !== undefined) {
        query = query.select(shape ?? ((row: any) => row));
      }

      if (lock !== undefined) {
        query = query.forUpdate(lock);
      }

      if (end === 'asLeg') {
        const batch = new QueryBatch();
        const list = batch.addList(query, 'list'), count = batch.addCount(this.db[table], 'count');
        await batch.executeBatch();

        return [batch.getList(list), batch.getCount(count)];
      }

      return query[end]();
    };
  }

  private windowed(): () => Promise<unknown> {
    const { d } = this;
    const table = this.table(), rows = this.rows(table, 1), f = d.pick([win.rowNumber, win.rank, win.denseRank]);
    const by = this.column(table, 'numbers', 1), key = this.column(table, 'numbers', 1), direction = d.pick(['ASC', 'DESC'] as const), parted = d.chance(50);

    return () => rows.reduce((q, step) => step(q), this.db[table])
      .select((row: any) => ({ id: by(row), rank: f().over({ ...(parted ? { partitionBy: by(row) } : {}), orderBy: [[key(row), direction]] }) })).toList();
  }

  private grouped(): (() => any) & { finish: Step } {
    const { d } = this;
    const pairs = this.pairs(1, 0), by = d.pick(['n', 't', 'both', 'expression']), n = this.number();
    const fields = d.some(1, 3, index => {
      const name = d.pick([`f${index}`, `g${index}`]), of = d.pick(['n', 't'] as const);

      return [name, d.oneOf<Read>([
        () => g => g.count(),
        () => { const f = d.pick(['sum', 'avg', 'min', 'max']); return g => g[f]((row: any) => row.n); },
        () => { const distinct = d.chance(50), direction = d.pick(['ASC', 'DESC'] as const); return g => g.arrayAgg((row: any) => row[of], { distinct, orderBy: [[(row: any) => row[of], direction]] }); },
        () => g => g.countDistinct((row: any) => row[of]),
        () => g => g.key.k,
        () => g => sql`${g.count()} + ${n}`,
        () => g => sql`${g.key.k}`,
        () => () => n,
      ])] as const;
    });
    const having = d.maybe(40, () => { const f = d.pick([gt, lt, ne]), m = this.number(); return (g: any) => f(g.count(), m); }), limit = d.maybe(20, () => d.int(3)), offset = d.maybe(20, () => d.int(2));
    const order = d.maybe(40, () => [d.pick(fields.map(([name]) => name)), d.pick(['ASC', 'DESC'])] as const);
    const key = (row: any): any => ({ n: { k: row.n }, t: { k: row.t }, both: { k: row.n, l: row.t }, expression: { k: sql`${row.n} + ${n}` } })[by];
    const build = () => {
      const query = pairs().groupBy(key).select((g: any) => Object.fromEntries(fields.map(([name, read]) => [name, read(g)])));

      return having === undefined ? query : query.having(having);
    };

    return Object.assign(build, {
      finish: (query: any) => {
        const sorted = order === undefined ? query : query.orderBy((row: any) => [[row[order[0]], order[1]]]), page = limit === undefined ? sorted : sorted.limit(limit);

        return offset === undefined ? page : page.offset(offset);
      },
    });
  }

  private groups(): () => Promise<unknown> {
    const grouped = this.grouped();

    return () => grouped.finish(grouped()).toList();
  }

  private union(): () => Promise<unknown> {
    const { d } = this;
    const legs = d.some(2, 3, index => [this.pairs(1, index === 0 ? 0 : 20), d.pick(['union', 'unionAll'])] as const), page = this.pageOfPairs(), end = d.pick(['toList', 'toList', 'firstOrDefault', 'count']);

    return () => page(legs.slice(1).reduce((query, [leg, how]) => query[how](leg()), legs[0][0]()))[end]();
  }

  private joined(): () => Promise<unknown> {
    const { d } = this;
    const table = this.table(), rows = this.rows(table, 1), how = d.pick(['innerJoin', 'leftJoin']), a = this.column(table, 'numbers', 0), m = this.number(), shape = this.selection(table, 1);
    const other = this.otherThan(table), b = this.column(other, 'numbers', 0), c = this.column(other, d.pick(['numbers', 'texts', 'others'] as const), 0), kind = d.pick(['table', 'subquery', 'grouped', 'set']), pairs = this.pairs(1, kind === 'subquery' ? 20 : 0);
    const where = d.maybe(40, () => this.number()), values = d.some(1, 3, () => this.number()), alias = d.pick(['joined', 'added']);

    return () => {
      const query = rows.reduce((q, step) => step(q), this.db[table]);

      if (kind === 'set') {
        return query.crossJoinLateral(() => unnest(values, 'integer'), (l: any, r: any) => ({ ...shape(l), n: r.value }), alias).toList();
      }

      const joined = kind === 'table'
        ? query[how](this.db[other], (l: any, r: any) => and(eq(a(l), b(r)), ne(b(r), m)), (l: any, r: any) => ({ ...shape(l), n: b(r), t: c(r) }))
        : query[how](
          (kind === 'subquery' ? pairs() : pairs().groupBy((p: any) => ({ n: p.n })).select((g: any) => ({ n: g.key.n, t: g.count() }))).asSubquery('table'),
          (l: any, r: any) => and(eq(a(l), r.n), ne(r.n, m)), (l: any, r: any) => ({ ...shape(l), n: r.n, t: r.t }), alias,
        );

      return (where === undefined ? joined : joined.where((r: any) => ne(r.n, where))).toList();
    };
  }

  private withCte(): () => Promise<unknown> {
    const { d } = this;
    const pairs = this.pairs(1, 10), more = this.pairs(0, 10), name = d.pick(['one', 'two']), kind = d.pick(['root', 'join', 'read twice', 'joined ctes', 'in a fragment']), how = d.pick(['leftJoin', 'innerJoin', 'fullOuterJoin']), n = this.number(), m = this.number();
    const table = this.table(), a = this.column(table, 'numbers', 0), rows = this.rows(table, 0), materialized = d.maybe(30, () => d.chance(50)), page = this.pageOfPairs(), named = d.chance(50);

    return () => {
      const ctes = new DbCteBuilder(this.db.getClient() as DatabaseClient);
      const { cte } = ctes.with(name, pairs(), materialized === undefined ? undefined : { materialized });

      if (kind === 'join') {
        return rows.reduce((q, step) => step(q), this.db[table]).with(cte).innerJoin(cte, (l: any, c: any) => and(eq(a(l), c.n), ne(c.n, m)), (l: any, c: any) => ({ n: a(l), t: c.t })).toList();
      }

      if (kind === 'in a fragment') {
        const ref = named ? cte.as('r') : cte.as();

        return rows.reduce((q, step) => step(q), this.db[table]).with(cte).select((l: any) => ({ n: a(l), t: sql`(select count(*) from ${ref} where ${(ref as any).n} > ${m})` })).toList();
      }

      if (kind === 'joined ctes') {
        const { cte: other } = ctes.with('other', more());

        return this.db.selectFromCte(cte)[how](other, eq((cte.as() as any).n, (other.as() as any).n)).where((l: any, r: any) => ne(l.n, n)).select((l: any, r: any) => ({ n: l.n, t: r.t })).toList();
      }

      const { cte: last } = kind === 'root' ? { cte } : ctes.with('last', this.db.selectFromCte(cte).where((c: any) => gt(c.n, m)).select((c: any) => ({ n: c.n, t: c.t })));

      return page(this.db.selectFromCte(last).where((c: any) => ne(c.n, n)).select((c: any) => ({ n: c.n, t: c.t }))).toList();
    };
  }

  private ofValues(): () => Promise<unknown> {
    const { d } = this;
    const rows = d.some(1, 3, () => [this.number(), this.text()] as const), alias = d.pick(['wanted', 'given']), type = d.pick(['integer', 'bigint'] as const), n = this.number(), page = this.pageOfPairs();
    const table = this.table(), b = this.column(table, 'numbers', 0), found = d.maybe(40, () => this.condition(table, 0)), columns = d.pick([['title', 'views'], ['views'], ['views', 'userId']] as const);

    if (d.chance(25)) {
      return () => this.db.selectFromSet(unnestRows(this.db.posts as any, rows.map(([views, title]) => ({ views, title, userId: n })) as any[], columns as any), alias)
        .where((w: any) => ne(w.views, n)).select((w: any) => ({ n: w.views, t: w[columns[0]] })).toList();
    }

    return () => page(this.db.selectFromSet(unnestZip({ n: { values: rows.map(([v]) => v), type }, t: { values: rows.map(([, v]) => v), type: 'text' } }), alias)
      .where((w: any) => (found === undefined ? ne(w.n, n) : exists(this.db[table].where((r: any) => and(eq(b(r), w.n), found(r))).select((r: any) => ({ id: b(r) })).asSubquery('table'))))
      .select((w: any) => ({ n: w.n, t: w.t }))).toList();
  }

  private aggregated(): () => Promise<unknown> {
    const { d } = this;
    const table = this.table(), where = d.maybe(60, () => this.condition(table, 1)), fields = d.some(1, 3, index => {
      const f = d.pick([agg.count, agg.sum, agg.min, agg.max, agg.countDistinct, agg.arrayAgg] as any[]), column = this.column(table, 'numbers', 1), filter = d.maybe(40, () => this.condition(table, 0));

      return [`f${index}`, (row: any) => (filter === undefined ? f(column(row)) : f(column(row)).filter(filter(row)))] as const;
    });

    return () => this.db[table].where(where ?? (() => and())).select((row: any) => Object.fromEntries(fields.map(([name, read]) => [name, read(row)]))).firstOrDefault();
  }

  make(): (db: AppDatabase) => Promise<unknown> {
    const run = this.d.oneOf<() => Promise<unknown>>([
      ...Array.from({ length: 9 }, () => () => this.whole()), () => this.windowed(), () => this.groups(), () => this.groups(), () => this.union(), () => this.joined(), () => this.joined(),
      () => this.withCte(), () => this.withCte(), () => this.ofValues(), () => this.aggregated(),
    ]);

    return db => {
      this.db = db;

      return run();
    };
  }
}

/** The query `decisions` stand for. It runs any number of times. */
export const randomQuery = (decisions: Decisions): ((db: AppDatabase) => Promise<unknown>) => new RandomQuery(decisions).make();
