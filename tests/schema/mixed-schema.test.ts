import { describe, test, expect } from 'bun:test';
import { withDatabase } from '../utils/test-database';
import { eq, JoinQueryBuilder } from '../../src';
import { AppDatabase } from '../../debug/schema/appDatabase';

describe('Mixed Schema Support in AppDatabase', () => {
  test('should handle tables in different schemas within same context', async () => {
    await withDatabase(async (db) => {
      // Insert a regular user (public schema)
      const regularUser = await db.users.insert({
        username: 'regular_user',
        email: 'regular@example.com',
        age: 30,
        isActive: true,
      }).returning();

      // Insert a schema user (auth schema)
      const schemaUser = await db.schemaUsers.insert({
        username: 'schema_user',
        email: 'schema@example.com',
        isActive: true,
      }).returning();

      // Verify both users were created
      expect(regularUser.username).toBe('regular_user');
      expect(schemaUser.username).toBe('schema_user');

      // Query regular users (public.users)
      const regularUsers = await db.users.toList();
      expect(regularUsers).toHaveLength(1);
      expect(regularUsers[0].username).toBe('regular_user');

      // Query schema users (auth.schema_users)
      const schemaUsers = await db.schemaUsers.toList();
      expect(schemaUsers).toHaveLength(1);
      expect(schemaUsers[0].username).toBe('schema_user');
    });
  });

  test('should handle foreign keys across different schemas in mixed context', async () => {
    await withDatabase(async (db) => {
      // Create a schema user in auth schema
      const author = await db.schemaUsers.insert({
        username: 'author',
        email: 'author@example.com',
        isActive: true,
      }).returning();

      // Create a schema post in public schema that references auth.schema_users
      const post = await db.schemaPosts.insert({
        title: 'Cross-Schema Post',
        userId: author.id,
      }).returning();

      expect(post.userId).toBe(author.id);

      // Query posts with navigation to user in different schema
      const posts = await db.schemaPosts
        .select(p => ({
          id: p.id,
          title: p.title,
          user: p.user,
        }))
        .toList();

      expect(posts).toHaveLength(1);
      expect(posts[0].title).toBe('Cross-Schema Post');
      expect(posts[0].user?.username).toBe('author');
      expect(posts[0].user?.email).toBe('author@example.com');
    });
  });

  test('should filter across schemas correctly', async () => {
    await withDatabase(async (db) => {
      // Create multiple schema users
      const user1 = await db.schemaUsers.insert({
        username: 'alice',
        email: 'alice@example.com',
        isActive: true,
      }).returning();

      const user2 = await db.schemaUsers.insert({
        username: 'bob',
        email: 'bob@example.com',
        isActive: false,
      }).returning();

      // Create posts for both users
      await db.schemaPosts.insert({
        title: 'Alice Post',
        userId: user1.id,
      });

      await db.schemaPosts.insert({
        title: 'Bob Post',
        userId: user2.id,
      });

      // Filter schema users
      const activeUsers = await db.schemaUsers
        .where(u => eq(u.isActive, true))
        .toList();

      expect(activeUsers).toHaveLength(1);
      expect(activeUsers[0].username).toBe('alice');

      // Filter posts with navigation
      const postsWithActiveUsers = await db.schemaPosts
        .select(p => ({
          title: p.title,
          user: p.user,
        }))
        .toList();

      expect(postsWithActiveUsers).toHaveLength(2);
      expect(postsWithActiveUsers[0].user?.username).toBeDefined();
      expect(['alice', 'bob']).toContain(postsWithActiveUsers[0].user?.username as string);

      // Find post by specific user - use select without chaining where for now
      const alicePosts = await db.schemaPosts
        .select(p => ({
          title: p.title,
          userId: p.userId,
          user: p.user,
        }))
        .toList();

      const alicePost = alicePosts.find(p => p.userId === user1.id);
      expect(alicePost).toBeDefined();
      expect(alicePost!.title).toBe('Alice Post');
      expect(alicePost!.user?.username).toBe('alice');
    });
  });

  test('should handle updates and deletes across schemas', async () => {
    await withDatabase(async (db) => {
      // Create a schema user
      const user = await db.schemaUsers.insert({
        username: 'testuser',
        email: 'test@example.com',
        isActive: true,
      }).returning();

      // Update the user
      const updated = await db.schemaUsers
        .where(u => eq(u.id, user.id))
        .update({
          username: 'updateduser',
          isActive: false,
        })
        .returning();

      expect(updated).toHaveLength(1);
      expect(updated[0].username).toBe('updateduser');
      expect(updated[0].isActive).toBe(false);

      // Verify update
      const found = await db.schemaUsers
        .where(u => eq(u.id, user.id))
        .first();

      expect(found?.username).toBe('updateduser');
      expect(found?.isActive).toBe(false);

      // Delete the user
      await db.schemaUsers.where(u => eq(u.id, user.id)).delete();

      // Verify deletion
      const notFound = await db.schemaUsers
        .where(u => eq(u.id, user.id))
        .first();

      expect(notFound).toBeNull();
    });
  });

  test('should count records across schemas independently', async () => {
    await withDatabase(async (db) => {
      // Create regular users
      await db.users.insert({
        username: 'user1',
        email: 'user1@example.com',
        age: 25,
      });

      await db.users.insert({
        username: 'user2',
        email: 'user2@example.com',
        age: 30,
      });

      // Create schema users
      await db.schemaUsers.insert({
        username: 'schemauser1',
        email: 'schemauser1@example.com',
        isActive: true,
      });

      // Count each independently
      const regularUserCount = await db.users.count();
      const schemaUserCount = await db.schemaUsers.count();

      expect(regularUserCount).toBe(2);
      expect(schemaUserCount).toBe(1);
    });
  });

  test('should handle cascade deletes across schemas', async () => {
    await withDatabase(async (db) => {
      // Create a schema user
      const user = await db.schemaUsers.insert({
        username: 'author',
        email: 'author@example.com',
        isActive: true,
      }).returning();

      // Create posts for this user
      await db.schemaPosts.insert({
        title: 'Post 1',
        userId: user.id,
      });

      await db.schemaPosts.insert({
        title: 'Post 2',
        userId: user.id,
      });

      // Verify posts exist
      const postsBefore = await db.schemaPosts
        .where(p => eq(p.userId, user.id))
        .toList();

      expect(postsBefore).toHaveLength(2);

      // Delete the user (should cascade delete posts)
      await db.schemaUsers.where(u => eq(u.id, user.id)).delete();

      // Verify posts were cascade deleted
      const postsAfter = await db.schemaPosts
        .where(p => eq(p.userId, user.id))
        .toList();

      expect(postsAfter).toHaveLength(0);
    });
  });
});

/**
 * A table MANUALLY joined (`innerJoin` / `leftJoin` on a table) is named with its schema, as the FROM root and a
 * navigation join name theirs. It was named bare — `INNER JOIN "schema_users"` — which PostgreSQL resolves through
 * the search_path only, so a table of another schema failed with 42P01 (QA_AT-1950).
 */
describe('a manually joined table keeps its schema', () => {
  const seedAndLog = async (db: AppDatabase) => {
    const ada = await db.schemaUsers.insert({ username: 'ada', email: 'ada@example.com', isActive: true }).returning();
    const bob = await db.schemaUsers.insert({ username: 'bob', email: 'bob@example.com', isActive: true }).returning();
    const posts = [
      await db.schemaPosts.insert({ title: 'First', userId: ada.id }).returning(),
      await db.schemaPosts.insert({ title: 'Second', userId: ada.id }).returning(),
      await db.schemaPosts.insert({ title: 'Third', userId: bob.id }).returning(),
    ];
    const statements: string[] = [];
    const logged = new AppDatabase((db as any).client, { logQueries: true, logger: (message: string) => { statements.push(message); } });
    return { logged, statements, postIdSum: posts.reduce((sum, post) => sum + post.id, 0) };
  };

  const joinsOf = (statements: string[]) => statements.join('\n').match(/(?:INNER|LEFT) JOIN [^\s]+/g) ?? [];

  test('innerJoin / leftJoin: the row query, count, exists, min / max / sum, a union leg and a grouped query', async () => {
    await withDatabase(async db => {
      const { logged, statements, postIdSum } = await seedAndLog(db);
      const inner = () => logged.schemaPosts
        .innerJoin(logged.schemaUsers, (p, u) => eq(u.id, p.userId), (p, u) => ({ id: p.id, title: p.title, author: u.username }));
      const left = () => logged.schemaPosts
        .leftJoin(logged.schemaUsers, (p, u) => eq(u.id, p.userId), (p, u) => ({ id: p.id, title: p.title, author: u.username }));

      expect(await inner().orderBy(r => r.title).toList()).toEqual([
        expect.objectContaining({ title: 'First', author: 'ada' }),
        expect.objectContaining({ title: 'Second', author: 'ada' }),
        expect.objectContaining({ title: 'Third', author: 'bob' }),
      ]);
      expect((await left().orderBy(r => r.title).toList()).map(r => r.author)).toEqual(['ada', 'ada', 'bob']);
      expect(await inner().count()).toBe(3);
      expect(await left().exists()).toBe(true);
      expect(await inner().min(r => r.author)).toBe('ada');
      expect(await left().max(r => r.author)).toBe('bob');
      expect(Number(await inner().sum(r => r.id))).toBe(postIdSum);
      expect((await inner().where(r => eq(r.author, 'ada')).union(left().where(r => eq(r.author, 'bob'))).toList()).length).toBe(3);
      expect(await inner()
        .groupBy(r => ({ author: r.author }))
        .select(g => ({ author: g.key.author, posts: g.count() }))
        .orderBy(r => r.author)
        .toList()).toEqual([{ author: 'ada', posts: 2 }, { author: 'bob', posts: 1 }]);

      const joins = joinsOf(statements);
      expect(joins.length).toBeGreaterThanOrEqual(10);
      expect(joins.every(join => join.endsWith('"auth"."schema_users"'))).toBe(true);
    });
  });

  test('JoinQueryBuilder names its root and its joined table with their schemas', async () => {
    await withDatabase(async db => {
      const { logged, statements } = await seedAndLog(db);
      const users = (logged.schemaUsers as any)._getSchema();
      const posts = (logged.schemaPosts as any)._getSchema();
      const client = (logged.schemaPosts as any)._getClient();
      const executor = (logged.schemaPosts as any)._getExecutor();
      const on = eq({ __dbColumnName: 'user_id', __tableAlias: 'p' } as any, { __dbColumnName: 'id', __tableAlias: 'u' } as any);

      const fromPosts = new JoinQueryBuilder<any, any>(posts, 'p', users, 'u', 'INNER', on, client, executor);
      fromPosts._setSelection((p: any, u: any) => ({ title: p.title, author: u.username }));
      expect((await fromPosts.orderBy((p: any) => p.title).toList()).map((r: any) => r.author)).toEqual(['ada', 'ada', 'bob']);

      const fromUsers = new JoinQueryBuilder<any, any>(users, 'u', posts, 'p', 'LEFT', on, client, executor);
      fromUsers._setSelection((u: any, p: any) => ({ author: u.username, title: p.title }));
      expect((await fromUsers.orderBy((u: any) => u.username).toList()).map((r: any) => r.author)).toEqual(['ada', 'ada', 'bob']);

      const sql = statements.join('\n');
      expect(sql).toContain('INNER JOIN "auth"."schema_users" AS "u"');
      expect(sql).toContain('FROM "auth"."schema_users" AS "u"');
    });
  });
});
