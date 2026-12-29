import { afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { MockRowCache, StatementCache } from '../../src';
import type { AppDatabase } from '../../debug/schema/appDatabase';
import { Decisions, randomNumbers, randomQuery } from '../utils/random-query';
import { getSharedDatabase, seedTestData, withDatabase } from '../utils/test-database';

// Another search, or a longer one: LINKGRESS_TEST_SEED=7 LINKGRESS_TEST_QUERIES=5000 bun tests/run.ts statement-cache-random --memory
const SEED = Number(process.env.LINKGRESS_TEST_SEED ?? 1);
const QUERIES = Number(process.env.LINKGRESS_TEST_QUERIES ?? 100);
/** How often a query comes again with one of its decisions changed. */
const CHANGES = 20;

/** What a query sends, and what it gives or fails with. */
const outcome = async (databases: AppDatabase[], numbers: number[], random: () => number): Promise<{ rows?: unknown; error?: string; statements: unknown[] }> => {
  const decisions = new Decisions(numbers, random);
  const db = decisions.pick(databases);
  const query = spyOn((db as any).client, 'query');
  const statements = () => query.mock.calls.map(([text, params]: any[]) => [text, params ?? []]);

  try {
    const rows = await randomQuery(decisions)(db);

    return { rows, statements: statements() };
  } catch (error) {
    return { error: (error as Error).message, statements: statements() };
  } finally {
    query.mockRestore();
  }
};

/**
 * Each random query runs once as it is built, once from what was kept for the ones before it — and then again and
 * again with one of its decisions changed. Two queries that are nearly the same are the ones a cache can take for each other.
 */
describe('random queries, with and without the statement cache', () => {
  beforeAll(() => withDatabase(seedTestData));

  afterEach(() => {
    StatementCache.reset();
    MockRowCache.reset();
  });

  test('send the same statements, and give the same rows', async () => {
    const databases = [getSharedDatabase({ collectionStrategy: 'lateral' }), getSharedDatabase({ collectionStrategy: 'cte' })];
    const random = randomNumbers(SEED);
    let failed = 0;

    for (let k = 0; k < QUERIES; k++) {
      const base: number[] = [];

      for (let change = 0; change <= CHANGES; change++) {
        const numbers = change === 0 ? base : base.slice();

        if (change > 0) {
          const at = Math.floor(random() * base.length);
          numbers[at] = change % 2 === 0 ? base[at] + 1 : Math.floor(random() * 1_000_000);
        }

        StatementCache.setEnabled(false);
        MockRowCache.setEnabled(false);
        const built = await outcome(databases, numbers, random);
        StatementCache.setEnabled(true);
        MockRowCache.setEnabled(k % 2 === 0);
        expect({ query: k, change, ...await outcome(databases, numbers, random) }).toEqual({ query: k, change, ...built });
        failed += built.error === undefined ? 0 : 1;
      }
    }

    // Most of them run, and many of the changed ones are the same statement with other values
    const { hits, misses, refused } = StatementCache.diagnostics();
    expect(failed).toBeLessThan((QUERIES * CHANGES) / 10);
    expect(hits).toBeGreaterThan(misses);
    expect(refused).toEqual({});
  }, 60_000 + 100 * QUERIES);
});
