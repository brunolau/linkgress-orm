import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { eq, gt, MockRowCache, sql } from '../../src';
import type { AppDatabase } from '../../debug/schema/appDatabase';
import { getSharedDatabase, seedTestData, withDatabase } from '../utils/test-database';

/**
 * The rows a callback gets build a column when it is read (RowOnDemand). To the callback they are the plain objects
 * they stand for: whatever it does with them, in whatever order.
 */

const POST_COLUMNS = [
  'id', 'title', 'subtitle', 'content', 'userId', 'publishedAt', 'views', 'publishTime', 'customDate', 'stringStampedAt', 'category',
];

interface Row {
  /** Runs a query with a callback that gets the row, and gives what `look` made of it. */
  look<T>(db: AppDatabase, look: (row: any) => T): Promise<T>;
  columns: string[];
  /** A navigation of the row. */
  navigation?: string;
  /** The navigations of a grouped query's row are listed as its columns are. */
  listsNavigations?: string[];
}

const looked = async <T>(run: (keep: (value: T) => void) => Promise<unknown>): Promise<T> => {
  const kept: T[] = [];
  await run(value => kept.push(value));

  return kept.at(-1) as T;
};

const ROWS: Record<string, Row> = {
  'the row of a table after where()': {
    look: (db, look) => looked(keep => db.posts.where(p => gt(p.id, 0)).select((p: any) => {
      keep(look(p));

      return { id: p.id };
    }).toList()),
    columns: POST_COLUMNS, navigation: 'user',
  },
  'the row under an alias': {
    look: async (db, look) => look(db.posts.as('p').row), columns: POST_COLUMNS,
  },
  'the row grouped by its columns': {
    look: (db, look) => looked(keep => (db.posts.select(p => p) as any).groupBy((p: any) => {
      keep(look(p));

      return { by: p.userId };
    }).select((g: any) => ({ by: g.key.by })).toList()),
    columns: POST_COLUMNS, navigation: 'user', listsNavigations: ['user', 'postComments'],
  },
  'the row of a joined table, grouped': {
    look: (db, look) => looked(keep => db.users.innerJoin(db.tags, (u, t) => eq(u.id, t.id), (u, t: any) => {
      keep(look(t));

      return { name: u.username, tag: t.name };
    }).groupBy(r => ({ tag: r.tag })).select(g => ({ tag: g.key.tag, count: g.count() })).toList()),
    columns: ['id', 'name'],
  },
};

const listed = (row: any): string[] => {
  const names: string[] = [];

  for (const name in row) {
    names.push(name);
  }

  return names;
};

describe('the row a callback gets', () => {
  beforeAll(() => withDatabase(seedTestData));

  afterEach(() => MockRowCache.reset());

  for (const [name, { look, columns, navigation, listsNavigations = [] }] of Object.entries(ROWS)) {
    const members = [...columns, ...listsNavigations];

    for (const mockRows of [false, true]) {
      describe(`${name} (MockRowCache ${mockRows ? 'on' : 'off'})`, () => {
        const saw = <T>(what: (row: any) => T): Promise<T> => {
          MockRowCache.setEnabled(mockRows);

          return look(getSharedDatabase(), what);
        };

        test('lists its columns, in their order', async () => {
          expect(await saw(row => Object.keys(row))).toEqual(members);
          expect(await saw(listed)).toEqual(members);
          expect(await saw(row => Object.keys({ ...row }))).toEqual(members);
          expect(await saw(row => Object.entries(row).slice(0, columns.length).map(([key, ref]: [string, any]) => [key, ref.__fieldName]))).toEqual(columns.map(key => [key, key]));
        });

        test('gives the same column each time, before and after it was listed', async () => {
          expect(await saw(row => {
            const before = row[columns[1]];
            const again = row[columns[1]] === before, spread = { ...row }[columns[1]] === before;

            return [again, spread, row[columns[1]] === before, Object.values(row)[1] === before];
          })).toEqual([true, true, true, true]);
        });

        test('keeps what a callback adds to itself', async () => {
          const added = await saw(row => {
            row.extra = row[columns[0]];

            return [row.extra === row[columns[0]], Object.keys(row).at(-1)];
          });
          expect(added).toEqual([true, 'extra']);
          expect(await saw(row => ['extra' in row, Object.keys(row)])).toEqual([false, members]);
        });

        test('says what it has', async () => {
          expect(await saw(row => [columns[0] in row, 'nothing' in row, row.nothing])).toEqual([true, false, undefined]);
          expect(await saw(row => [Object.prototype.hasOwnProperty.call(row, columns[0]), Object.prototype.hasOwnProperty.call(row, 'nothing')])).toEqual([true, false]);

          if (navigation !== undefined) {
            expect(await saw(row => [navigation in row, row[navigation] !== undefined, Object.keys(row).includes(navigation)])).toEqual([true, true, listsNavigations.length > 0]);
          }
        });
      });
    }
  }

  describe('of a table after where() can be changed as any object', () => {
    const { look } = ROWS['the row of a table after where()'];

    test('what is assigned is listed last, what is deleted no more', async () => {
      const db = getSharedDatabase();

      expect(await look(db, row => {
        row.extra = row.id;

        return [Object.keys(row).at(-1), row.extra === row.id];
      })).toEqual(['extra', true]);
      expect(await look(db, row => {
        delete row.title;

        return [Object.keys(row), 'title' in row, row.title];
      })).toEqual([POST_COLUMNS.filter(column => column !== 'title'), false, undefined]);
    });
  });
});

describe('a selection made of a whole row', () => {
  beforeAll(() => withDatabase(seedTestData));

  const alicesFirst = {
    id: 1, title: 'Alice Post 1', content: 'Content from Alice', userId: 1, views: 100, publishTime: { hour: 9, minute: 30 }, customDate: new Date('2024-01-15T10:00:00Z'),
  };

  const SELECTIONS: Record<string, [select: (post: any) => any, row: any]> = {
    'the row itself': [p => p, alicesFirst],
    'a spread': [p => ({ ...p }), alicesFirst],
    'a spread with a column replaced and one added': [p => ({ ...p, title: p.content, more: p.id }), { ...alicesFirst, title: 'Content from Alice', more: 1 }],
    'a spread after a column was read': [p => {
      const { views } = p;

      return { views, ...p, id: sql<number>`${p.id} + 1` };
    }, { ...alicesFirst, id: 2 }],
    'the row in an object': [p => ({ post: p, id: p.id }), { post: alicesFirst, id: 1 }],
    'its entries': [p => Object.fromEntries(Object.entries(p).map(([key, value]) => [`my_${key}`, value])), { my_id: 1, my_title: 'Alice Post 1', my_customDate: alicesFirst.customDate }],
    'the row with something assigned': [p => {
      p.author = p.user.username;

      return p;
    }, { ...alicesFirst, author: 'alice' }],
    'the row with a member defined': [
      p => Object.defineProperty(p, 'twice', { value: sql<number>`${p.views} * 2`.mapWith(Number), enumerable: true }), { ...alicesFirst, twice: 200 },
    ],
    'the row after a look at it': [p => (Object.keys(p).length > 0 ? p : { id: p.id }), alicesFirst],
    'a navigation read twice': [
      p => ({ name: p.user.username, mail: p.user.email, comments: p.postComments.where((c: any) => gt(c.id, 5)).count(), all: p.postComments.count() }),
      { name: 'alice', mail: 'alice@test.com', comments: 0, all: 1 },
    ],
  };

  for (const [name, [select, row]] of Object.entries(SELECTIONS)) {
    test(name, async () => {
      const db = getSharedDatabase();
      const first = (on: any) => on.where((p: any) => eq(p.id, 1)).select(select).toList();
      expect(await first(db.posts)).toMatchObject([row]);
      expect(await db.posts.where(p => eq(p.id, 1)).select(p => p).select(select).toList()).toMatchObject([row]);
      // the same without the where() before it, whose row is another one
      expect((await (db.posts as any).select(select).toList()).length).toBe(3);
    });
  }

  test('the row after where() with a column replaced and one deleted', async () => {
    const first = getSharedDatabase().posts.where(p => eq(p.id, 1));
    const changed = (p: any) => {
      delete p.subtitle;

      return Object.assign(p, { title: p.content });
    };

    for (const rows of [await first.select(changed).toList(), await (first as any).selectDistinct(changed).toList()]) {
      expect(rows).toMatchObject([{ ...alicesFirst, title: 'Content from Alice' }]);
      expect(Object.keys(rows[0]).sort()).toEqual(POST_COLUMNS.filter(column => column !== 'subtitle').sort());
    }

    // the row of the next query is its own
    expect(await first.select(p => p).toList()).toMatchObject([alicesFirst]);
  });
});
