import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import manifest from '../../package.json';
import tsconfig from '../../tsconfig.json';

/**
 * What the npm package hands to Bun's ahead-of-time compiler (`bun compile`, `--aot`; Bun 1.5).
 *
 * That compiler sets the export condition `aot`, and package.json maps it to the TypeScript source: compiled from
 * `dist/`, linkgress is plain JavaScript without types. Everything else loads `dist/`. Bun reads a package's compiler
 * options from `compilerOptions` in its package.json (never from a tsconfig), strict and with the class fields of
 * ES2022 unless they say otherwise.
 */
const ROOT = path.resolve(import.meta.dir, '../..');
// Under node_modules, so `pg` resolves as it does in an install.
const WORK = path.join(ROOT, 'node_modules', '.cache', 'linkgress-bun-aot', String(process.pid));
const COMPILES_AHEAD_OF_TIME = Bun.semver.satisfies(Bun.version, '>=1.5.0');

type Target = string | { aot: string; types: string; default: string };

const EXPORTS = manifest.exports as Record<string, Target>;
const CODE = Object.entries(EXPORTS).filter((entry): entry is [string, Exclude<Target, string>] => typeof entry[1] !== 'string');

describe('package.json for Bun\'s ahead-of-time compiler', () => {
  test('each code entry offers the source under `aot`, first, and dist/ to everyone else', () => {
    expect(CODE.length).toBeGreaterThan(0);

    for (const [entry, target] of CODE) {
      // conditions are tried in order: behind `default`, `aot` would never be reached
      expect([entry, Object.keys(target)]).toEqual([entry, ['aot', 'types', 'default']]);

      const module = target.aot.replace(/^\.\/src\//, '').replace(/\.ts$/, '');
      expect([entry, target]).toEqual([entry, { aot: `./src/${module}.ts`, types: `./dist/${module}.d.ts`, default: `./dist/${module}.js` }]);

      if (!module.includes('*')) {
        expect([entry, existsSync(path.join(ROOT, target.aot))]).toEqual([entry, true]);
      }
    }
  });

  test('each folder with an index has an entry: a pattern cannot map a folder to its index', () => {
    const folders = readdirSync(path.join(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
      .map(file => file.replaceAll('\\', '/'))
      .filter(file => file === 'index.ts' || file.endsWith('/index.ts'))
      .map(file => path.posix.join('dist', path.posix.dirname(file)));

    expect(folders).toContain('dist/memory/thread');
    expect(folders.filter(folder => EXPORTS[`./${folder}`] === undefined)).toEqual([]);
  });

  test('the source ships', () => {
    expect(manifest.files).toEqual(expect.arrayContaining(['dist', 'src']));
  });

  test('the source is compiled with the class fields of the build', () => {
    // An ES2020 build assigns class fields; ES2022 defines them, and a field declared without a value then hides the
    // one a base class set. The two settings change together.
    const { target, useDefineForClassFields } = tsconfig.compilerOptions as { target: string; useDefineForClassFields?: boolean };

    expect([target, useDefineForClassFields]).toEqual(['ES2020', undefined]);
    expect(manifest.compilerOptions).toEqual({ strict: true, useDefineForClassFields: false });
  });
});

const PROGRAM = `
import { DbColumn, DbContext, DbEntity, DbEntityTable, DbModelConfig, PgClient, createInMemoryDatabase, eq, gt, integer, sql, varchar } from 'linkgress-orm';
import { PgClient as FromFolder } from 'linkgress-orm/dist/database';
import { eq as fromDeepPath } from 'linkgress-orm/dist/query/conditions';
import { eq as fromDeepFile } from 'linkgress-orm/dist/query/conditions.js';

class Author extends DbEntity {
  id!: DbColumn<number>;
  name!: DbColumn<string>;
  books?: Book[];
}

class Book extends DbEntity {
  id!: DbColumn<number>;
  title!: DbColumn<string>;
  pages!: DbColumn<number>;
  authorId!: DbColumn<number>;
}

class Library extends DbContext {
  get authors(): DbEntityTable<Author> {
    return this.table(Author);
  }

  get books(): DbEntityTable<Book> {
    return this.table(Book);
  }

  protected override setupModel(model: DbModelConfig): void {
    model.entity(Author, entity => {
      entity.toTable('authors');
      entity.property(e => e.id).hasType(integer('id').primaryKey().generatedAlwaysAsIdentity());
      entity.property(e => e.name).hasType(varchar('name', 100)).isRequired();
      entity.hasMany(e => e.books, () => Book).withForeignKey(b => b.authorId).withPrincipalKey(a => a.id);
    });
    model.entity(Book, entity => {
      entity.toTable('books');
      entity.property(e => e.id).hasType(integer('id').primaryKey().generatedAlwaysAsIdentity());
      entity.property(e => e.title).hasType(varchar('title', 200)).isRequired();
      entity.property(e => e.pages).hasType(integer('pages')).isRequired();
      entity.property(e => e.authorId).hasType(integer('author_id')).isRequired();
    });
  }
}

const log = console.log;
console.log = () => {}; // the schema manager reports each table
const db = new Library(new PgClient(createInMemoryDatabase().pgPoolConfig()));
await db.getSchemaManager().ensureCreated();
const { id } = await db.authors.insert({ name: 'Ann' }).returning(a => ({ id: a.id }));
await db.books.insertBulk([{ title: 'Long', pages: 500, authorId: id }, { title: 'Short', pages: 40, authorId: id }]);
const authors = await db.authors
  .where(a => eq(a.name, 'Ann'))
  .select(a => ({ name: a.name, books: a.books!.count(), long: a.books!.where(b => gt(b.pages, 100)).select(b => ({ title: b.title })).toList('long') }))
  .toList();
log(JSON.stringify({
  authors,
  oneCopy: fromDeepPath === eq && fromDeepFile === eq && FromFolder === PgClient,
  declaredFieldIsOwnKey: 'readType' in sql\`1\`,
}));
process.exit(0);
`;

const PROGRAM_MODULE = `
import { PgClient } from 'linkgress-orm';

export const clientOfTheProgram = PgClient;
`;

const TEST_OF_THE_PROGRAM = `
import { expect, test } from 'bun:test';
import { PgClient } from 'linkgress-orm';
import { clientOfTheProgram } from './library';

test('one linkgress', () => {
  expect(PgClient === clientOfTheProgram).toBe(true);
});
`;

describe('a program compiled ahead of time', () => {
  beforeAll(() => {
    // the package as Bun's compiler needs it: without dist/, so a program that loads anything but the source fails
    const installed = path.join(WORK, 'node_modules', 'linkgress-orm');
    mkdirSync(installed, { recursive: true });
    cpSync(path.join(ROOT, 'package.json'), path.join(installed, 'package.json'));
    cpSync(path.join(ROOT, 'src'), path.join(installed, 'src'), { recursive: true });
    writeFileSync(path.join(WORK, 'package.json'), '{ "name": "library", "type": "module" }');
    writeFileSync(path.join(WORK, 'main.ts'), PROGRAM);
    writeFileSync(path.join(WORK, 'library.ts'), PROGRAM_MODULE);
    writeFileSync(path.join(WORK, 'library.test.ts'), TEST_OF_THE_PROGRAM);
  });

  afterAll(() => {
    rmSync(WORK, { recursive: true, force: true });
  });

  test.skipIf(!COMPILES_AHEAD_OF_TIME)('is compiled from the source, whichever path it imports, and reads the same rows', () => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['run', '--aot', './main.ts'], { cwd: WORK, encoding: 'utf8' });

    expect(status === 0 ? '' : stderr).toBe('');
    expect(JSON.parse(stdout)).toEqual({
      authors: [{ name: 'Ann', books: 2, long: [{ title: 'Long' }] }],
      // `linkgress-orm/dist/…` is the same module as the entry, not a second linkgress
      oneCopy: true,
      // `readType` is declared and not set: no own key, as in dist/
      declaredFieldIsOwnKey: false,
    });
  }, 60_000);

  test.skipIf(!COMPILES_AHEAD_OF_TIME)('shares its linkgress with the test file of a compiled test run', () => {
    // Bun prepares a whole test run for modules that load twice as soon as one file asks for it (TS100079), and then
    // resolves a test file's own imports without `aot`: the test would get dist/, the program the source.
    const { status, stdout, stderr } = spawnSync(process.execPath, ['test', '--aot', './library.test.ts'], { cwd: WORK, encoding: 'utf8' });

    expect(status === 0 ? '' : `${stdout}${stderr}`).toBe('');
    expect(stderr).not.toContain('TS100079');
    expect(stderr).toContain('1 pass');
  }, 60_000);
});
