import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  agg, and, caseWhen, cast, coalesce, DatabaseClient, DbCteBuilder, eq, eqAny, exists, gt, gte, inArray, inSubquery, isNotNull,
  jsonbBuildObject, like, LinkgressConfig, literal, lt, MockRowCache, ne, not, notExists, notInArray, or, param, QueryBatch, sql,
  SqlFragment, StatementCache, toChar, unnestZip, upper, win,
} from '../../src';
import { SqlBuildContext, WhereConditionBase } from '../../src/query/conditions';
import type { StatementShape } from '../../src/query/statement-shape';
import { AppDatabase } from '../../debug/schema/appDatabase';
import { expectToReject } from '../utils/expect-rejects';
import { getSharedDatabase, seedTestData, withDatabase } from '../utils/test-database';

/**
 * StatementCache: a query whose SQL was put together before gets that SQL again, with its own values. Whatever a
 * query is, its statement, its parameters and its rows are the same with the switch on and off.
 */

type Query = (db: AppDatabase, n: number) => Promise<unknown>;

const clientOf = (db: AppDatabase): DatabaseClient => (db as any).client;

/** What `run` sends, and what it gives. */
const recorded = async (db: AppDatabase, run: () => Promise<unknown>) => {
  const query = spyOn(clientOf(db), 'query');

  try {
    const result = await run();

    return { result, statements: query.mock.calls.map(([text, params]) => ({ text, params: params ?? [] })) };
  } finally {
    query.mockRestore();
  }
};

const withCache = async <T>(run: () => Promise<T>): Promise<T> => {
  StatementCache.reset();
  StatementCache.setEnabled(true);

  return run();
};

/** The kinds of queries, each with a value of its own in every part that binds one. */
const QUERIES: Record<string, Query> = {
  'every column of a table': (db, n) => db.posts.where(p => eq(p.id, n)).toList(),
  'a projection, ordered, one page of it': (db, n) => db.users.where(u => gt(u.age, 20 + n)).select(u => ({ id: u.id, name: u.username }))
    .orderBy(u => [[u.name, 'DESC']]).limit(2).offset(0).toList(),
  'the first row': (db, n) => db.users.where(u => eq(u.id, n)).select(u => u.username).firstOrDefault(),
  'where() after where()': (db, n) => db.posts.where(p => gt(p.views, n)).where(p => ne(p.title, `x${n}`)).select(p => ({ id: p.id }))
    .where(r => gte(r.id, n)).toList(),
  'and(), or(), not(), lists': (db, n) => db.users.where(u => and(
    or(gt(u.age, 10 + n), like(u.username, `${n}%`)), not(eq(u.email, `mail ${n}`)), inArray(u.id, [1, 8, n + 1]), notInArray(u.username, ['x', `${n}`]), eqAny(u.id, [n, 1, 3]),
  )).select(u => ({ id: u.id })).toList(),
  'values of mapped columns': (db, n) => db.posts.where(p => and(
    gt(p.customDate, new Date(Date.UTC(2024, 0, n))), ne(p.publishTime, { hour: n, minute: 0 }),
  )).select(p => ({ id: p.id, at: p.customDate, time: p.publishTime })).toList(),
  'expressions and constants': (db, n) => db.users.where(u => sql`${u.age} + ${n} > ${10}`).select(u => ({
    sum: sql<number>`${u.age} + ${n}`.mapWith(Number), upper: upper(u.username), age: coalesce(u.age, n), text: cast(u.age, 'text'),
    kind: caseWhen(gt(u.age, 20 + n), literal('old')).else(literal('young')), n, day: new Date(Date.UTC(2024, 0, n)), nothing: null,
  })).toList(),
  'conditions as columns': (db, n) => db.users.select(u => ({ id: u.id, old: gt(u.age, 20 + n), both: and(eq(u.isActive, true), lt(u.id, n)) })).toList(),
  'a json document, a formatted date, a window': (db, n) => db.posts.where(p => gt(p.id, n - 1)).select(p => ({
    doc: jsonbBuildObject({ id: p.id, n: param(n, 'integer') }), day: toChar(p.publishedAt, '"d"'), rank: win.rowNumber().over({ partitionBy: p.userId, orderBy: [[p.views, 'DESC']] }),
  })).toList(),
  'three navigations deep, nested objects': (db, n) => db.orderTasks.where(t => and(gt(t.orderId, n - 1), eq(t.task!.level!.createdBy!.isActive, true))).select(t => ({
    task: t.task!.title, level: { name: t.task!.level!.name, by: t.task!.level!.createdBy!.username }, buyer: t.order!.user,
  })).toList(),
  'lists, counts and sums of a collection': (db, n) => db.users.where(u => gt(u.id, n - 1)).select(u => ({
    id: u.id,
    posts: u.posts!.where(p => gt(p.views, 100 * n)).orderBy(p => [[p.views, 'DESC']]).select(p => ({ title: p.title, at: p.customDate, time: p.publishTime, n })).toList('posts'),
    count: u.posts!.where(p => gt(p.views, n)).count(), views: u.posts!.sum(p => p.views), ordered: u.orders!.exists(),
    ids: u.posts!.select(p => p.id).toNumberList(), last: u.posts!.orderBy(p => [[p.id, 'DESC']]).select(p => ({ title: p.title })).firstOrDefault(),
  })).toList(),
  'collections in a collection': (db, n) => db.users.where(u => gt(u.id, n - 1)).select(u => ({
    id: u.id, posts: u.posts!.select(p => ({ title: p.title, comments: p.postComments!.where(c => gt(c.id, n)).select(c => ({ text: c.comment, status: c.order!.status })).toList('comments') })).toList('posts'),
  })).toList(),
  'selectMany(), a collection through a navigation': (db, n) => db.postComments.where(c => gt(c.id, n - 1)).select(c => ({
    id: c.id, others: c.post!.user!.posts!.where(p => ne(p.id, n)).select(p => ({ title: p.title })).toList('others'),
    texts: c.post!.user!.posts!.selectMany(p => p.postComments!).select(x => ({ text: x.comment })).toList('texts'),
  })).toList(),
  'a collection in a condition': (db, n) => db.users.where(u => and(exists(u.posts!.where(p => gt(p.views, 100 * n))), gt(u.orders!.count(), n - 2))).select(u => ({ id: u.id })).toList(),
  'subqueries': (db, n) => db.users.where(u => and(
    inSubquery(u.id, db.posts.where(p => gt(p.views, n)).select(p => p.userId).asSubquery('array')),
    notExists(db.orders.where(o => and(eq(o.userId, u.id), gt(o.id, 100 * n))).select(o => ({ id: o.id })).asSubquery('table')),
  )).select(u => ({ id: u.id, best: db.posts.where(p => and(eq(p.userId, u.id), gt(p.id, n - 1))).select(p => agg.max(p.views)).asSubquery('scalar') })).toList(),
  'a table under an alias': (db, n) => db.posts.where(p => gt(p.id, n - 1)).select(p => ({
    id: p.id, newer: db.posts.as('newer').where(x => and(eq(x.userId, p.userId), gt(x.id, p.id), gt(x.views, n))).exists(),
    best: db.posts.as('best').where(b => eq(b.userId, p.userId)).orderBy(b => [[b.views, 'DESC']]).limit(1).scalar(b => b.title),
  })).toList(),
  'joins written by hand': (db, n) => db.users.innerJoin(db.posts, (u, p) => and(eq(u.id, p.userId), gt(p.views, n)), (u, p) => ({ name: u.username, title: p.title }))
    .where(r => ne(r.name, `${n}`)).toList(),
  'a join of a grouped subquery': (db, n) => db.users.leftJoin(
    db.posts.where(p => gt(p.views, n)).select(p => ({ userId: p.userId, views: p.views })).groupBy(p => ({ userId: p.userId })).select(g => ({ userId: g.key.userId, total: g.sum(p => p.views) })).asSubquery('table'),
    (u, s) => eq(u.id, s.userId), (u, s) => ({ name: u.username, total: s.total }), 'stats',
  ).toList(),
  'a group by a navigation, having, ordered': (db, n) => db.posts.where(p => gt(p.views, n)).select(p => ({ author: p.user!.username, views: p.views }))
    .groupBy(p => ({ author: p.author })).select(g => ({ author: g.key.author, count: g.count(), views: g.sum(p => p.views), titles: g.arrayAgg(p => p.views) }))
    .having(g => gt(g.count(), n - 1)).orderBy(r => [[r.views, 'DESC']]).limit(5).toList(),
  'a group by an expression': (db, n) => db.posts.where(p => gt(p.views, n)).select(p => ({ size: sql<string>`case when ${p.views} > ${100} then ${'big'} else ${'small'} end`, id: p.id }))
    .groupBy(p => ({ size: p.size })).select(g => ({ size: g.key.size, count: g.count() })).orderBy(r => r.size).toList(),
  'one row over a table': (db, n) => db.posts.where(p => gt(p.views, n)).select(p => ({ count: agg.count(), big: agg.count().filter(gt(p.views, 100 * n)), last: agg.max(p.id) })).firstOrDefault(),
  'count(), exists(), countOver()': async (db, n) => [
    await db.posts.where(p => gt(p.views, 100 * n)).count(), await db.posts.where(p => gt(p.views, 100 * n)).exists(),
    await db.posts.where(p => gt(p.views, n)).select(p => ({ id: p.id })).orderBy(p => p.id).limit(1).countOver(),
  ],
  'a CTE joined to a table': (db, n) => {
    const { cte } = new DbCteBuilder(clientOf(db)).with('grown', db.users.where(u => gt(u.age, 20 + n)).select(u => ({ userId: u.id, name: u.username, n })));

    return db.posts.with(cte).innerJoin(cte, (p, g) => and(eq(p.userId, g.userId), gt(p.views, n)), (p, g) => ({ title: p.title, by: g.name, n: g.n })).toList();
  },
  'a CTE that reads another one, as the root': (db, n) => {
    const ctes = new DbCteBuilder(clientOf(db));
    const { cte: seen } = ctes.with('seen', db.posts.where(p => gt(p.views, n)).select(p => ({ userId: p.userId, views: p.views })));
    const { cte: totals } = ctes.with('totals', db.selectFromCte(seen).where(s => gt(s.views, n)).select(s => ({ userId: s.userId, views: s.views })));
    const { cte: named } = ctes.with('named', db.users.with(totals).innerJoin(totals, (u, t) => eq(u.id, t.userId), (u, t) => ({ name: u.username, views: t.views })).where(r => gt(r.views, n)));

    return db.selectFromCte(named).where(r => gt(r.views, 2 * n)).select(r => ({ name: r.name, views: r.views })).orderBy(r => [[r.views, 'ASC']]).toList();
  },
  'a union': (db, n) => db.users.where(u => gt(u.id, n)).select(u => ({ id: u.id, name: u.username, at: { n } }))
    .unionAll(db.posts.where(p => gt(p.id, n)).select(p => ({ id: p.id, name: p.title, at: { n: 2 * n } }))).orderBy(r => r.name).limit(5).toList(),
  'the rows of a union in a condition, and counted': async (db, n) => {
    const ids = () => db.posts.where(p => gt(p.views, 100 * n)).select(p => ({ id: p.userId })).union(db.orders.where(o => gt(o.id, n)).select(o => ({ id: o.userId })));

    return [await db.users.where(u => inSubquery(u.id, ids().asSubquery('array') as any)).select(u => ({ id: u.id })).toList(), await ids().count()];
  },
  'a list of values as a table': (db, n) => db.selectFromSet(unnestZip({ id: { values: [1, 2, n], type: 'integer' }, tag: { values: ['a', 'b', `${n}`], type: 'text' } }), 'wanted')
    .where(w => gt(w.id, n - 1)).select(w => ({ id: w.id, tag: w.tag, n })).toList(),
};

const named = (db: AppDatabase) => db.users.select(u => ({ id: u.id, name: u.username }));
const titled = (db: AppDatabase) => db.posts.select(p => ({ id: p.id, name: p.title }));
const byAuthor = (db: AppDatabase) => db.posts.select(p => ({ by: p.userId, views: p.views })).groupBy(p => ({ by: p.by })).select(g => ({ by: g.key.by, views: g.sum(p => p.views), count: g.count() }));

const grown = (db: AppDatabase, materialized: boolean | undefined) => {
  const { cte } = new DbCteBuilder(clientOf(db)).with('grown', named(db), { materialized });

  return db.selectFromCte(cte).select(g => ({ id: g.id })).toList();
};

/** The comments of a page of each user's posts. */
const commented = (db: AppDatabase, page: (posts: any) => any) => db.users.select(u => ({
  texts: page(u.posts!.orderBy(p => p.id)).selectMany((p: any) => p.postComments).select((c: any) => c.comment).toStringList() as string[],
})).toList();

/** Pairs of queries that differ in one thing, which their SQL depends on. */
const PAIRS: Record<string, [Query, Query]> = {
  'the limit': [db => db.posts.select(p => ({ id: p.id })).limit(1).toList(), db => db.posts.select(p => ({ id: p.id })).limit(2).toList()],
  'the direction of the order': [db => db.posts.select(p => ({ id: p.id })).orderBy(p => [[p.id, 'ASC']]).toList(), db => db.posts.select(p => ({ id: p.id })).orderBy(p => [[p.id, 'DESC']]).toList()],
  'the operator': [db => db.posts.where(p => gt(p.id, 2)).toList(), db => db.posts.where(p => gte(p.id, 2)).toList()],
  'the column': [db => db.posts.where(p => gt(p.id, 2)).toList(), db => db.posts.where(p => gt(p.views, 2)).toList()],
  'the name of a property': [db => db.posts.select(p => ({ a: p.id })).toList(), db => db.posts.select(p => ({ b: p.id })).toList()],
  'null and a value': [db => db.users.where(u => eq(u.age, null as any)).toList(), db => db.users.where(u => eq(u.age, 25)).toList()],
  'the length of a list': [db => db.posts.where(p => inArray(p.id, [1])).toList(), db => db.posts.where(p => inArray(p.id, [1, 2])).toList()],
  'an empty list': [db => db.posts.where(p => inArray(p.id, [1])).toList(), db => db.posts.where(p => inArray(p.id, [])).toList()],
  'the text of a template': [db => db.posts.where(p => sql`${p.id} > ${1}`).toList(), db => db.posts.where(p => sql`${p.id} < ${1}`).toList()],
  'an expression a column is compared with': [db => db.posts.where(p => eq(p.id, sql`${p.userId} + 1`)).toList(), db => db.posts.where(p => eq(p.id, sql`${p.views} + 1`)).toList()],
  'exists() and notExists()': [db => db.users.where(u => exists(u.posts!)).toList(), db => db.users.where(u => notExists(u.posts!)).toList()],
  'the way to a navigation': [
    db => db.postComments.select(c => ({ name: c.post!.user!.username })).toList(), db => db.postComments.select(c => ({ name: c.order!.user!.username })).toList(),
  ],
  'the navigation the rows are ordered by': [
    db => db.postComments.orderBy(c => c.post!.id).select(c => ({ id: c.id })).toList(), db => db.postComments.orderBy(c => c.order!.id).select(c => ({ id: c.id })).toList(),
  ],
  'raw SQL': [db => db.posts.where(p => sql`${p.id} ${sql.raw('>')} ${1}`).toList(), db => db.posts.where(p => sql`${p.id} ${sql.raw('<')} ${1}`).toList()],
  'the type of a parameter': [db => db.posts.where(p => sql`${p.id} > ${param(1, 'integer')}`).toList(), db => db.posts.where(p => sql`${p.id} > ${param(1, 'bigint')}`).toList()],
  'a lock': [db => db.posts.select(p => ({ id: p.id })).toList(), db => db.posts.select(p => ({ id: p.id })).forUpdate().toList()],
  'distinct': [db => db.posts.select(p => ({ by: p.userId })).toList(), db => db.posts.selectDistinct(p => ({ by: p.userId })).toList()],
  'the limit of a collection': [
    db => db.users.select(u => ({ posts: u.posts!.select(p => ({ id: p.id })).limit(1).toList('posts') })).toList(),
    db => db.users.select(u => ({ posts: u.posts!.select(p => ({ id: p.id })).limit(2).toList('posts') })).toList(),
  ],
  'the expression a collection is ordered by': [
    db => db.users.select(u => ({ ids: u.posts!.orderBy(p => sql`${p.id} % 2`).select(p => p.id).toNumberList() })).toList(),
    db => db.users.select(u => ({ ids: u.posts!.orderBy(p => sql`${p.id} % 3`).select(p => p.id).toNumberList() })).toList(),
  ],
  'the limit of the rows that are flattened': [db => commented(db, posts => posts.limit(1)), db => commented(db, posts => posts.limit(2))],
  'the offset of the rows that are flattened': [db => commented(db, posts => posts.offset(0)), db => commented(db, posts => posts.offset(1))],
  'the table under an alias': [
    db => db.users.select(u => ({ any: db.posts.as('x').where(x => eq(x.userId, u.id)).exists() })).toList(), db => db.users.select(u => ({ any: db.orders.as('x').where(x => eq(x.userId, u.id)).exists() })).toList(),
  ],
  'the order of the rows under an alias': [
    db => db.users.select(u => ({ top: db.posts.as('x').where(x => eq(x.userId, u.id)).orderBy(x => [[x.id, 'ASC']]).limit(1).scalar(x => x.id) })).toList(),
    db => db.users.select(u => ({ top: db.posts.as('x').where(x => eq(x.userId, u.id)).orderBy(x => [[x.id, 'DESC']]).limit(1).scalar(x => x.id) })).toList(),
  ],
  'what the groups are ordered by': [db => byAuthor(db).orderBy(g => g.views).toList(), db => byAuthor(db).orderBy(g => g.count).toList()],
  'the direction the groups are ordered in': [db => byAuthor(db).orderBy(g => [[g.views, 'ASC']]).toList(), db => byAuthor(db).orderBy(g => [[g.views, 'DESC']]).toList()],
  'a materialized CTE': [db => grown(db, undefined), db => grown(db, true)],
  'union() and unionAll()': [db => named(db).union(titled(db)).toList(), db => named(db).unionAll(titled(db)).toList()],
  'what a union is ordered by': [db => named(db).union(titled(db)).orderBy(r => r.id).toList(), db => named(db).union(titled(db)).orderBy(r => r.name).toList()],
  'the rows of a union and their number': [db => named(db).union(titled(db)).toList(), db => named(db).union(titled(db)).count()],
  'the type of a constant other queries read': [
    db => db.users.innerJoin(db.posts.select(p => ({ by: p.userId, mark: 1 })).asSubquery('table'), (u, p) => eq(u.id, p.by), (u, p) => ({ id: u.id, mark: p.mark }), 'marked').toList(),
    db => db.users.innerJoin(db.posts.select(p => ({ by: p.userId, mark: 'x' })).asSubquery('table'), (u, p) => eq(u.id, p.by), (u, p) => ({ id: u.id, mark: p.mark }), 'marked').toList(),
  ],
};

beforeAll(() => withDatabase(seedTestData));

beforeEach(() => StatementCache.reset());

afterEach(() => {
  StatementCache.reset();
  MockRowCache.reset();
});

describe('StatementCache', () => {
  test('is off after a reset, and keeps nothing then', async () => {
    await QUERIES['every column of a table'](getSharedDatabase(), 1);

    expect(StatementCache.isEnabled()).toBe(false);
    expect(StatementCache.diagnostics()).toEqual({
      enabled: false, statements: 0, bytes: 0, maxBytes: StatementCache.MAX_BYTES, hits: 0, misses: 0, unkept: 0, refused: {},
    });
  });

  for (const mockRows of [false, true]) {
    describe(`a query that comes again with other values (MockRowCache ${mockRows ? 'on' : 'off'})`, () => {
      for (const [name, query] of Object.entries(QUERIES)) {
        test(name, async () => {
          for (const collectionStrategy of name.includes('ollection') ? ['cte', 'lateral'] as const : ['cte'] as const) {
            StatementCache.reset();
            const db = getSharedDatabase({ collectionStrategy });
            const built = [await recorded(db, () => query(db, 1)), await recorded(db, () => query(db, 2))];
            MockRowCache.setEnabled(mockRows);

            await withCache(async () => {
              expect(await recorded(db, () => query(db, 1))).toEqual(built[0]);
              const { misses } = StatementCache.diagnostics();

              // the same query with other values, and the first one again: nothing is built
              expect(await recorded(db, () => query(db, 2))).toEqual(built[1]);
              expect(await recorded(db, () => query(db, 1))).toEqual(built[0]);
              expect(StatementCache.diagnostics()).toMatchObject({ misses, unkept: 0, refused: {} });
              expect(StatementCache.diagnostics().hits).toBeGreaterThanOrEqual(2 * built[0].statements.length);
            });
          }
        });
      }
    });
  }

  describe('two queries that differ in one thing', () => {
    for (const [name, pair] of Object.entries(PAIRS)) {
      test(name, async () => {
        const db = getSharedDatabase({ collectionStrategy: 'lateral' });
        const built = [await recorded(db, () => pair[0](db, 1)), await recorded(db, () => pair[1](db, 1))];
        expect(built[0].statements).not.toEqual(built[1].statements);

        await withCache(async () => {
          for (const which of [0, 1, 0, 1]) {
            expect(await recorded(db, () => pair[which](db, 1))).toEqual(built[which]);
          }
        });
      });
    }
  });

  test('values that were equal when the SQL was kept each keep their place when they no longer are', async () => {
    const db = getSharedDatabase();
    // a CTE strategy binds the collection's value first, the shape writes the condition's first
    const query = (a: number, b: number, c: number) => db.users.where(u => and(gt(u.id, a), lt(u.id, b))).select(u => ({
      id: u.id, posts: u.posts!.where(p => gt(p.views, c)).select(p => ({ id: p.id })).toList('posts'),
    })).toList();
    const values: Array<[number, number, number]> = [[2, 2, 2], [1, 3, 1], [0, 3, 3], [0, 9, 120], [2, 2, 2]];
    const built: Array<Awaited<ReturnType<typeof recorded>>> = [];

    for (const [a, b, c] of values) {
      built.push(await recorded(db, () => query(a, b, c)));
    }

    await withCache(async () => {
      for (let i = 0; i < values.length; i++) {
        expect(await recorded(db, () => query(...values[i]))).toEqual(built[i]);
      }
    });
  });

  test('the items of a collection are read with the mappers and the constants of their own query', async () => {
    const db = getSharedDatabase({ collectionStrategy: 'lateral' });
    const query = (mark: string) => db.users.where(u => eq(u.id, 1)).select(u => ({
      mark,
      posts: u.posts!.orderBy(p => p.id).select(p => ({
        mark, title: sql<string>`upper(${p.title})`.mapWith((title: string) => `${title}${mark}`),
        in: { mark }, comments: p.postComments!.select(c => ({ mark, text: sql<string>`${c.comment}`.mapWith((text: string) => text.length + mark) })).toList('comments'),
      })).toList('posts'),
    })).toList();

    await withCache(async () => {
      const [first] = await query('!');
      const [second] = await query('?');

      expect(StatementCache.diagnostics()).toMatchObject({ hits: 1, misses: 1 });
      expect(first.posts.map(p => [p.mark, p.title, p.in.mark, p.comments[0].mark, p.comments[0].text])).toEqual([['!', 'ALICE POST 1!', '!', '!', '16!'], ['!', 'ALICE POST 2!', '!', '!', '22!']] as any);
      expect(second.posts.map(p => [p.mark, p.title, p.in.mark, p.comments[0].mark, p.comments[0].text])).toEqual([['?', 'ALICE POST 1?', '?', '?', '16?'], ['?', 'ALICE POST 2?', '?', '?', '22?']] as any);
      expect(second.mark).toBe('?');
    });
  });

  test('a batch, whose legs are kept too', async () => {
    const db = getSharedDatabase({ collectionStrategy: 'lateral' });
    const run = async (n: number) => {
      const batch = new QueryBatch();
      const users = batch.addList(db.users.where(u => gt(u.id, n)).select(u => ({ id: u.id, at: u.createdAt })), 'users');
      const one = batch.addFirstOrDefault(db.posts.where(p => and(eq(p.id, n), gt(p.views, n))), 'one');
      const count = batch.addCount(db.posts.where(p => gt(p.views, 100 * n)), 'count');
      await batch.executeBatch();

      return [batch.getList(users), batch.getItem(one), batch.getCount(count)];
    };
    const built = [await recorded(db, () => run(1)), await recorded(db, () => run(2))];

    await withCache(async () => {
      expect(await recorded(db, () => run(1))).toEqual(built[0]);
      const { misses } = StatementCache.diagnostics();
      expect(await recorded(db, () => run(2))).toEqual(built[1]);
      expect(await recorded(db, () => run(1))).toEqual(built[0]);
      expect(StatementCache.diagnostics()).toMatchObject({ misses, unkept: 0, refused: {} });
    });
  });

  test('a transaction\'s queries share the statements of the context, and run on its connection', async () => {
    const db = getSharedDatabase();

    await withCache(async () => {
      const query = (on: AppDatabase, n: number) => on.users.where(u => eq(u.id, n)).select(u => ({ name: u.username })).toList();
      expect(await query(db, 1)).toEqual([{ name: 'alice' }]);

      await expectToReject(db.transaction(async tx => {
        await tx.users.where(u => eq(u.id, 1)).update({ username: 'renamed' });
        expect(await query(tx, 1)).toEqual([{ name: 'renamed' }]);
        throw new Error('undo');
      }), 'undo');

      expect(await query(db, 1)).toEqual([{ name: 'alice' }]);
      expect(StatementCache.diagnostics()).toMatchObject({ hits: 2, misses: 1 });
    });
  });

  test('a setting the SQL depends on drops what is kept', async () => {
    const db = getSharedDatabase();
    const { inArrayUsesOpt, inArrayOptThreshold, orUsesOpt, serverVersion } = LinkgressConfig;
    const lists = () => recorded(db, () => db.posts.where(p => and(inArray(p.id, [1, 2, 3]), or(eq(p.id, 1), eq(p.id, 2), eq(p.id, 3)))).select(p => ({ id: p.id })).toList());
    const text = async () => (await lists()).statements[0].text;

    try {
      await withCache(async () => {
        const plain = await text();
        LinkgressConfig.inArrayOptThreshold = 2;
        LinkgressConfig.inArrayUsesOpt = true;
        const asArrays = await text();
        expect(plain).toContain('IN ($1, $2, $3)');
        expect(asArrays).not.toContain('IN ($1, $2, $3)');

        LinkgressConfig.inArrayUsesOpt = inArrayUsesOpt;
        LinkgressConfig.inArrayOptThreshold = inArrayOptThreshold;
        expect(await text()).toBe(plain);
        expect(StatementCache.diagnostics().statements).toBe(1);

        // a value that is the same drops nothing: contexts write theirs each time one is made
        for (const [name, value] of [['orUsesOpt', !orUsesOpt], ['serverVersion', 17]] as const) {
          (LinkgressConfig as any)[name] = value;
          expect([name, StatementCache.diagnostics().statements]).toEqual([name, 0]);
          (LinkgressConfig as any)[name] = { orUsesOpt, serverVersion }[name];
          await text();
        }
      });
    } finally {
      Object.assign(LinkgressConfig, { inArrayOptThreshold, inArrayUsesOpt, orUsesOpt, serverVersion });
    }
  });

  test('a full cache starts anew', async () => {
    const db = getSharedDatabase();
    const maxBytes = StatementCache.MAX_BYTES;
    const queries = Array.from({ length: 12 }, (_, k) => () => db.posts.where(p => gt(p.id, 1)).select(p => ({ [`column${k}`]: p.id })).orderBy(r => r[`column${k}`]).toList());

    try {
      await withCache(async () => {
        await queries[0]();
        (StatementCache as any).MAX_BYTES = 4 * StatementCache.diagnostics().bytes;

        for (const [k, query] of [...queries.entries(), ...queries.entries()]) {
          expect(await query()).toEqual([{ [`column${k}`]: 2 }, { [`column${k}`]: 3 }]);
          expect(StatementCache.diagnostics().bytes).toBeLessThanOrEqual(StatementCache.MAX_BYTES);
          expect(StatementCache.diagnostics().statements).toBeLessThan(6);
        }
      });
    } finally {
      (StatementCache as any).MAX_BYTES = maxBytes;
    }
  });

  test('a statement kept while another one is being built changes nothing about the other', () => {
    const table = {};
    let builds = 0;
    const statement = (text: string, during?: () => void): string => StatementCache.statement(table, shape => [...text].forEach(atom => shape.atom(atom)), () => {
      builds++;
      during?.();

      return { sql: text, params: [], nestedPaths: new Set() };
    }).sql;
    StatementCache.setEnabled(true);

    // Each inner one parts the stretch the outer one stands in, or goes on from where it stands
    expect(statement('abcd')).toBe('abcd');
    expect(statement('abcx', () => statement('aby'))).toBe('abcx');
    expect(statement('abcdef', () => statement('abcdeg'))).toBe('abcdef');
    expect(statement('ab', () => statement('ab'))).toBe('ab');
    expect(statement('q', () => statement('q', () => statement('qr')))).toBe('q');

    const all = ['abcd', 'abcx', 'aby', 'abcdef', 'abcdeg', 'ab', 'q', 'qr', 'a', 'abc', ''];
    all.forEach(text => expect(statement(text)).toBe(text));
    builds = 0;
    all.forEach(text => expect(statement(text)).toBe(text));
    expect(builds).toBe(0);
  });

  /** A condition of an application's own. */
  class Written extends WhereConditionBase {
    constructor(private readonly text: string, private readonly shape?: string) {
      super();
    }

    override writeShape(shape: StatementShape): void {
      if (this.shape === undefined) {
        super.writeShape(shape);
      } else {
        shape.atom(this.shape);
      }
    }

    buildSql(_context: SqlBuildContext): string {
      return this.text;
    }
  }

  test('a condition that does not say what it renders is built every time', async () => {
    const db = getSharedDatabase();
    const ids = (text: string) => db.posts.where(() => new Written(text) as any).select(p => ({ id: p.id })).orderBy(p => p.id).toList();

    await withCache(async () => {
      expect(await ids('"posts"."id" > 2')).toEqual([{ id: 3 }]);
      expect(await ids('"posts"."id" < 2')).toEqual([{ id: 1 }]);
      expect(StatementCache.diagnostics()).toMatchObject({ hits: 0, misses: 0, statements: 0, refused: { 'Written has no shape': 2 } });
    });
  });

  test('compared with what is built, a kept statement that is another one is refused', async () => {
    const db = getSharedDatabase();
    const ids = (text: string) => db.posts.where(() => new Written(text, 'the same') as any).select(p => ({ id: p.id })).toList();

    await withCache(async () => {
      StatementCache.setVerifying(true);
      expect(await ids('"posts"."id" > 2')).toEqual([{ id: 3 }]);
      expect(await ids('"posts"."id" > 2')).toEqual([{ id: 3 }]);
      const error = await expectToReject(ids('"posts"."id" < 2'), 'StatementCache: the kept SQL is not the SQL of this query.');
      expect(error.message).toContain('built: ');
    });
  });
});

/**
 * A field its node's shape leaves out gives two queries that render different SQL the same statement. Each field of a
 * class that writes a shape is written there (`this.<field>` in a `writeShape` / `_write…` method), or named here with
 * the reason why the SQL does not depend on it.
 */
const NOT_IN_A_SHAPE: Record<string, Record<string, string>> = {
  AliasedScopeBody: {
    outerRefsCache: 'computed from the state', ownRefs: 'whose columns they are is read off the rows', selectionRefs: 'the refs of the selection, which is written',
  },
  CteRootQueryBuilder: { client: 'what the SQL depends on is written by buildQuery()', executor: 'runs the statement' },
  CteJoinedQueryBuilder: { _joinSteps: 'written as `joinSteps` by its base class' },
  GroupedSelectQueryBuilder: {
    client: 'what the SQL depends on is in the context', executor: 'runs the statement', navigationPlan: 'made by the build', joinCounter: 'names later joins',
    groupingKeySelector: 'evaluated: the keys are written', resultSelector: 'evaluated: the result is written', havingSelectors: 'evaluated: the condition is written',
  },
  SelectQueryBuilder: {
    executor: 'runs the statement', navigationPlan: 'made by the build', joinCounter: 'names later joins', correlatedAliasesFromCondition: 'computed from the condition',
  },
  CollectionQueryBuilder: {
    _cachedMockItem: 'a row its selectors read', evaluatedSelection: 'the selection, which is written', writtenInPlace: 'whether the builder is handed out again',
    navigationPlan: 'made by the build', renderedHops: 'made by the build', _selectedFieldConfigs: 'left by the build, see _readPlan()', scalarSelectionAlias: 'left by the build, see _readPlan()',
  },
  SetReturningFunction: { columnMappers: 'read the rows', callParts: 'the parts of the fragment, which are written', callValues: 'the values of the fragment, which are written' },
  CaseWhenExpression: { caseBranches: 'the fragment they are rendered to is written' },
  CaseOfExpression: { caseBranches: 'the fragment they are rendered to is written', caseSubject: 'the fragment it is rendered to is written' },
  WindowFragment: { spec: 'the fragment it is rendered to is written' },
  Subquery: {
    sqlBuilder: 'builds the query `_shapeWriter` writes', selectionMetadata: 'reads the rows', outerFieldRefs: 'computed from the query', scalarRead: 'reads the value', __resultType: 'a type',
  },
  UnionQueryBuilder: { client: 'what the SQL depends on is written by statement()', executor: 'runs the statement' },
};

describe('the shape of a query node', () => {
  interface NodeClass {
    base: string | undefined;
    fields: string[];
    writes: boolean;
    /** The text of its methods that write shapes. */
    shape: string;
  }

  const classes = new Map<string, NodeClass>();
  const directory = path.join(__dirname, '../../src/query');

  for (const file of readdirSync(directory, { recursive: true }).map(String).filter(name => name.endsWith('.ts'))) {
    const source = ts.createSourceFile(file, readFileSync(path.join(directory, file), 'utf8'), ts.ScriptTarget.Latest, true);

    source.forEachChild(node => {
      if (!ts.isClassDeclaration(node) || node.name === undefined) {
        return;
      }

      const found: NodeClass = {
        base: node.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0].expression.getText(source), fields: [], writes: false, shape: '',
      };

      for (const member of node.members) {
        const name = member.name?.getText(source) ?? '';

        if (ts.isPropertyDeclaration(member) && !member.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.StaticKeyword)) {
          found.fields.push(name);
        } else if (ts.isConstructorDeclaration(member)) {
          found.fields.push(...member.parameters.filter(parameter => parameter.modifiers !== undefined).map(parameter => parameter.name.getText(source)));
        } else if (ts.isMethodDeclaration(member) && /^_?write/.test(name)) {
          found.writes ||= /^_?writeShape$/.test(name);
          found.shape += member.getText(source);
        }
      }

      classes.set(node.name.text, found);
    });
  }

  const writesShape = (name: string | undefined): boolean => {
    const known = name === undefined ? undefined : classes.get(name);

    return known !== undefined && (known.writes || writesShape(known.base));
  };

  test('says every field of the node, or this file says why not', () => {
    const missing: string[] = [];
    const stale: string[] = [];

    for (const [name, { fields, shape }] of classes) {
      if (!writesShape(name)) {
        continue;
      }

      const reasons = NOT_IN_A_SHAPE[name] ?? {};
      const left = fields.filter(field => !new RegExp(`this\\.${field}\\b`).test(shape));
      missing.push(...left.filter(field => reasons[field] === undefined).map(field => `${name}.${field}`));
      stale.push(...Object.keys(reasons).filter(field => !left.includes(field)).map(field => `${name}.${field}`));
    }

    expect({ missing, stale }).toEqual({ missing: [], stale: [] });
    expect([...classes.keys()].filter(writesShape).length).toBeGreaterThan(20);
    expect(Object.keys(NOT_IN_A_SHAPE).filter(name => !writesShape(name))).toEqual([]);
  });
});
