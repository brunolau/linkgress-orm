import { afterAll, describe, expect, test } from 'bun:test';
import { createCustomType, DbColumn, DbContext, DbEntity, DbEntityTable, DbModelConfig, eq, integer, MockRowCache, varchar } from '../../src';
import { withDatabase, seedTestData } from '../utils/test-database';

/** Two more models over the table `users`: how they name its column `username`, and how they read it, is their own. */
class Member extends DbEntity {
	id!: DbColumn<number>;
	login!: DbColumn<string>;
}

class Contact extends DbEntity {
	id!: DbColumn<number>;
	name!: DbColumn<string>;
}

const loud = createCustomType<{ data: string; driverData: string }>({
	dataType: () => 'varchar(100)',
	toDriver: value => value!.toLowerCase(),
	fromDriver: value => value!.toUpperCase(),
});

class MemberDatabase extends DbContext {
	get members(): DbEntityTable<Member> {
		return this.table(Member);
	}

	protected override setupModel(model: DbModelConfig): void {
		model.entity(Member, entity => {
			entity.toTable('users');
			entity.property(e => e.id).hasType(integer('id').primaryKey());
			entity.property(e => e.login).hasType(varchar('username', 100)).hasCustomMapper(loud);
		});
	}
}

class ContactDatabase extends DbContext {
	get contacts(): DbEntityTable<Contact> {
		return this.table(Contact);
	}

	protected override setupModel(model: DbModelConfig): void {
		model.entity(Contact, entity => {
			entity.toTable('users');
			entity.property(e => e.id).hasType(integer('id').primaryKey());
			entity.property(e => e.name).hasType(varchar('username', 100));
		});
	}
}

/**
 * MockRowCache static switch: the cross-row descriptor cache is OPT-IN, off by default,
 * and produces byte-identical query results in both modes.
 */
describe('MockRowCache static switch', () => {
	afterAll(() => {
		MockRowCache.reset();
	});

	test('default state is disabled with zero retained entries', () => {
		expect(MockRowCache.isEnabled()).toBe(false);
		expect(MockRowCache.diagnostics()).toMatchObject({ enabled: false, entries: 0 });
	});

	test('queries work unchanged with the cache OFF and retain no entries', async () => {
		await withDatabase(async (db) => {
			await seedTestData(db);

			const rows = await db.posts
				.select(p => ({
					title: p.title,
					authorName: p.user!.username,
					authorId: p.user!.id,
				}))
				.toList();

			expect(rows.length).toBeGreaterThan(0);
			expect(MockRowCache.diagnostics().entries).toBe(0);
		});
	});

	test('enabling the cache retains signature entries and returns IDENTICAL results', async () => {
		await withDatabase(async (db) => {
			await seedTestData(db);

			const runQuery = () => db.posts
				.select(p => ({
					title: p.title,
					authorName: p.user!.username,
					authorId: p.user!.id,
					// deep navigation: post -> user -> their posts' titles (collection nav)
					otherTitles: (p.user as any).posts.select((op: any) => ({ t: op.title })).toList('otherTitles'),
				}))
				.toList();

			MockRowCache.setEnabled(false);
			const before = await runQuery();
			expect(MockRowCache.diagnostics().entries).toBe(0);

			MockRowCache.setEnabled(true);
			const cached = await runQuery();
			// A second run reuses the retained signature entries.
			const cachedAgain = await runQuery();

			expect(MockRowCache.isEnabled()).toBe(true);
			expect(MockRowCache.diagnostics().entries).toBeGreaterThan(0);
			expect(cached).toEqual(before);
			expect(cachedAgain).toEqual(before);
		});
	});

	test('reset() restores the default-off state and drops retained entries', async () => {
		await withDatabase(async (db) => {
			await seedTestData(db);

			MockRowCache.setEnabled(true);
			await db.posts.select(p => ({ title: p.title, authorName: p.user!.username })).toList();
			expect(MockRowCache.diagnostics().entries).toBeGreaterThan(0);

			MockRowCache.reset();
			expect(MockRowCache.isEnabled()).toBe(false);
			expect(MockRowCache.diagnostics().entries).toBe(0);
		});
	});

	test('cache ON: rows of one signature share a prototype but keep their own state slots', async () => {
		await withDatabase(async (db) => {
			await seedTestData(db);

			const captured: any[] = [];
			const runQuery = () => db.posts
				.select(p => {
					captured.push(p.user);

					return { title: p.title, authorName: p.user!.username };
				})
				.toList();

			MockRowCache.setEnabled(true);
			await runQuery();
			await runQuery();

			expect(captured.length).toBeGreaterThanOrEqual(2);
			const [first, second] = captured;

			// The getters are inherited from ONE shared prototype per signature …
			expect(first).not.toBe(second);
			expect(Object.getPrototypeOf(first)).toBe(Object.getPrototypeOf(second));
			expect(Object.getPrototypeOf(first)).not.toBe(Object.prototype);
			// … which is why own-property APIs see no columns on the row itself …
			expect(Object.keys(first)).toEqual([]);
			// … while normal access and enumeration still behave like a plain mock row.
			expect('username' in first).toBe(true);
			expect(first.username.__fieldName).toBe('username');
			expect(Object.keys(Object.getPrototypeOf(first))).toContain('username');
			// Per-row state stays per row: the FieldRef built on `first` is not `second`'s.
			expect(first.username).not.toBe(second.username);
		});
	});

	test('two models over one table each read their own row; two contexts of one model share it; reset() drops it', async () => {
		await withDatabase(async (db) => {
			await seedTestData(db);

			const members = new MemberDatabase(db.getClient());
			const contacts = new ContactDatabase(db.getClient());
			const alice = (from: MemberDatabase) => from.members
				.where(m => eq(m.login, 'ALICE'))
				.select(m => ({ login: m.login, names: Object.keys(m) }))
				.toList();
			const readBoth = async () => {
				expect(await alice(members)).toMatchObject([{ login: 'ALICE', names: ['id', 'login'] }]);
				expect(await contacts.contacts.where(c => eq(c.name, 'alice')).select(c => ({ name: c.name, names: Object.keys(c) })).toList())
					.toMatchObject([{ name: 'alice', names: ['id', 'name'] }]);
			};

			MockRowCache.reset();
			MockRowCache.setEnabled(true);
			await readBoth();
			const { entries } = MockRowCache.diagnostics();
			await readBoth();
			await alice(new MemberDatabase(db.getClient()));
			expect(MockRowCache.diagnostics().entries).toBe(entries);

			// switched off, and on again: nothing of before is left
			MockRowCache.reset();
			await readBoth();
			expect(MockRowCache.diagnostics().entries).toBe(0);
			MockRowCache.setEnabled(true);
			await alice(members);
			expect(MockRowCache.diagnostics().entries).toBe(entries / 2);
		});
	});

	test('whole-reference selection (`author: p.user`) is identical with the cache OFF and ON', async () => {
		await withDatabase(async (db) => {
			await seedTestData(db);

			const runQuery = () => db.posts
				.select(p => ({
					title: p.title,
					author: p.user,
				}))
				.orderBy(p => p.title)
				.toList();

			MockRowCache.setEnabled(false);
			const off = await runQuery();

			MockRowCache.setEnabled(true);
			const on = await runQuery();

			expect(off.length).toBeGreaterThan(0);
			expect(off[0].author).toBeTruthy();
			expect(on).toEqual(off);
		});
	});
});
