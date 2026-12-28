import type * as readline from 'readline';
import { DatabaseClient } from '../database/database-client.interface';
import type { QueryExecutionOptions, QueryResult } from '../database/database-client.interface';
import { LogLevel } from '../entity/db-context';
import { TableSchema, IndexMethod, IndexDefinition, ForeignKeyConstraint } from '../schema/table-builder';
import { ColumnConfig } from '../schema/column-builder';
import { EnumTypeRegistry } from '../types/enum-builder';
import { CollationRegistry, CollationDefinition } from '../types/collation-builder';
import { SequenceConfig, qualifiedSequenceName, renderCreateSequenceStatement } from '../schema/sequence-builder';
import { RawSql } from '../query/conditions';
import { sqlStateOf } from '../database/sql-state';
import {
  buildCreateIndexStatement,
  buildDropIndexStatement,
  compareIndexDefinition,
  canonicalDefsEquivalent,
} from './index-sql';
import { buildCreateStatisticsStatement } from './statistics-sql';
import { buildAddCheckConstraintStatement } from './check-constraint-sql';
import { buildSetDatabaseSettingStatement, parseDbRoleSettingEntry } from './dbsetting-sql';
import { buildPartitionByClause, validatePartitioningPrimaryKey } from './partition-sql';
import { buildCreateViewStatements, buildDropViewStatement, qualifiedViewName, viewMarker, ViewSqlSpec } from './view-sql';

/**
 * Database column information from pg
 */
interface DbColumnInfo {
  column_name: string;
  data_type: string;
  udt_name: string;
  character_maximum_length: number | null;
  numeric_precision: number | null;
  numeric_scale: number | null;
  is_nullable: 'YES' | 'NO';
  column_default: string | null;
  collation_name: string | null;
}

/**
 * Database index information
 */
interface DbIndexInfo {
  index_name: string;
  column_names: string[];
  /** Canonical `pg_get_indexdef(oid, 0, true)` output, for signature comparison. */
  canonical_def: string;
  /**
   * `pg_index.indisvalid`. False for an index a failed or cancelled `CREATE INDEX CONCURRENTLY` left
   * behind — PostgreSQL never uses it for reads — and for one still being built.
   */
  is_valid: boolean;
  /** `pg_index.indisready`: writes maintain the index — a unique one rejects duplicates, valid or not. */
  is_ready: boolean;
  is_unique: boolean;
  /** A partitioned index (relkind `I`): INVALID until every partition has an attached valid index. */
  is_partitioned: boolean;
  /** The constraint that requires the index (`pg_constraint.conindid`) and its table — PostgreSQL will not drop it. */
  required_by: { constraint: string; table: string } | null;
  /** INVALID only: an index build is running on the index's table (`pg_stat_progress_create_index`, `pg_locks`). */
  build_in_progress: boolean;
}

/** A row of `pg_stat_progress_create_index` for this database, with the tables its backend holds locks on. */
interface DbIndexBuild {
  relid: string | null;
  index_relid: string | null;
  locked_relations: string[];
}

/** An index to build, as the schema manager's create paths take it. */
interface IndexSpec {
  name: string;
  columns: string[];
  isUnique?: boolean;
  using?: IndexMethod;
  operatorClass?: string;
  concurrent?: boolean;
  expressions?: string[];
  where?: string;
  nullsNotDistinct?: boolean;
  include?: string[];
}

/**
 * Database foreign key information
 */
interface DbForeignKeyInfo {
  constraint_name: string;
  column_names: string[];
  referenced_table: string;
  referenced_column_names: string[];
  on_delete: string | null;
  on_update: string | null;
}

/**
 * Migration operation types - describes schema changes to be applied
 */
export type MigrationOperation =
  | { type: 'create_schema'; schemaName: string }
  | { type: 'create_collation'; collation: CollationDefinition }
  | { type: 'create_enum'; enumName: string; values: readonly string[] }
  | { type: 'add_enum_value'; enumName: string; values: string[] }
  | { type: 'create_sequence'; config: SequenceConfig }
  | { type: 'create_table'; tableName: string; schema: TableSchema }
  | { type: 'drop_table'; tableName: string }
  | { type: 'add_column'; tableName: string; schema?: string; columnName: string; config: ColumnConfig }
  | { type: 'drop_column'; tableName: string; schema?: string; columnName: string }
  | { type: 'alter_column'; tableName: string; schema?: string; columnName: string; from: DbColumnInfo; to: ColumnConfig }
  | { type: 'create_index'; tableName: string; schema?: string; indexName: string; columns: string[]; isUnique?: boolean; using?: IndexMethod; operatorClass?: string; concurrent?: boolean; expressions?: string[]; where?: string; nullsNotDistinct?: boolean; include?: string[] }
  | { type: 'recreate_index'; tableName: string; schema?: string; indexName: string; columns: string[]; isUnique?: boolean; using?: IndexMethod; operatorClass?: string; concurrent?: boolean; expressions?: string[]; where?: string; nullsNotDistinct?: boolean; include?: string[]; reason?: string; previousDef?: string }
  /** A model index present only INVALID (`previousDef`, e.g. left by a failed CREATE INDEX CONCURRENTLY): dropped and created again from the model. */
  | { type: 'repair_index'; tableName: string; schema?: string; indexName: string; columns: string[]; isUnique?: boolean; using?: IndexMethod; operatorClass?: string; concurrent?: boolean; expressions?: string[]; where?: string; nullsNotDistinct?: boolean; include?: string[]; previousDef?: string }
  | { type: 'drop_index'; tableName: string; schema?: string; indexName: string }
  | { type: 'create_statistics'; tableName: string; schema?: string; statisticsName: string; expressions: string[]; kinds?: Array<'ndistinct' | 'dependencies' | 'mcv'> }
  | { type: 'create_check_constraint'; tableName: string; schema?: string; constraintName: string; expression: string }
  | { type: 'set_database_setting'; name: string; value: string }
  | { type: 'create_foreign_key'; tableName: string; schema?: string; constraint: any }
  | { type: 'drop_foreign_key'; tableName: string; schema?: string; constraintName: string }
  | { type: 'create_view'; viewName: string; schema?: string; definition: string }
  | { type: 'drop_view'; viewName: string; schema?: string };

type IndexOperation = Extract<MigrationOperation, { type: 'create_index' | 'recreate_index' | 'repair_index' }>;
type RepairIndexOperation = Extract<MigrationOperation, { type: 'repair_index' }>;

/** A same-named index whose definition looks changed: the model's index, and the stored one as PostgreSQL prints it. */
type IndexChangeCandidate = { modelIndex: IndexDefinition; dbDef: string; reason?: string };

/** Sends a statement to ONE session: a transaction's query function, or the client of the caller's transaction. */
type SessionQuery = (sql: string, params?: any[], options?: QueryExecutionOptions) => Promise<QueryResult>;

/**
 * Numbers the mirror tables of the changed-index comparison (`_lkg_idxchk_<pid>_<n>`) across every schema manager of
 * the process: a name belongs to ONE comparison, whichever manager runs it.
 */
let indexCheckSeq = 0;

/** Inside the caller's transaction, the savepoint a comparison is rolled back to when it is over: set before its mirror. */
const INDEX_CHECK_SAVEPOINT = 'lkg_idxchk';

/** The savepoint a comparison goes on from when an index cannot be built: its mirror exists, with no index on it. */
const INDEX_CHECK_MIRROR_SAVEPOINT = 'lkg_idxchk_mirror';

/** One INVALID index `migrate()` could not repair, as an {@link IndexRepairError} lists it. */
export interface IndexRepairFailure {
  /** The model index that could not be repaired. */
  readonly indexName: string;
  /** Its table, as the model names it. */
  readonly tableName: string;
  /** The table's schema, when the model names one. */
  readonly schema?: string;
  /** The SQLSTATE of the database error that stopped the repair, if one did. */
  readonly code?: string;
  /** The error that stopped the repair, if one did. */
  readonly cause?: unknown;
  /** What went wrong: the database's message, DETAIL and HINT — or a failure no database error reported. */
  readonly reason: string;
}

/**
 * Thrown by `migrate()` when the repair of one or more INVALID indexes failed: a rebuild raised an error — a unique
 * index still over duplicate rows, an index expression that fails for a row, a lock or statement timeout, a model
 * index PostgreSQL cannot build — or left the index INVALID or missing. Repairs run last, after every other operation
 * of the migration, each on its own; the error is thrown once they have all run — after the post-migration hook — and
 * names every index that failed: the rest of the migration is done. A rebuild is never retried: fix the cause and run
 * the migration again.
 */
export class IndexRepairError extends Error {
  /** Every index that could not be repaired, in the order the repairs ran. */
  readonly failures: readonly IndexRepairFailure[];
  /** The first failure's index. */
  readonly indexName: string;
  /** The first failure's table, as the model names it. */
  readonly tableName: string;
  /** The first failure's schema, when the model names one. */
  readonly schema?: string;
  /** The first failure's SQLSTATE, if a database error stopped it. */
  readonly code?: string;
  /** The first failure's error, if one stopped it. */
  readonly cause?: unknown;

  constructor(failures: readonly IndexRepairFailure[]) {
    const on = (f: IndexRepairFailure) => `"${f.indexName}" on ${f.schema ? `"${f.schema}"."${f.tableName}"` : `"${f.tableName}"`}`;
    const sentence = (text: string) => `${text}${/[.!?]$/.test(text) ? '' : '.'}`;
    super(failures.length === 1
      ? `Could not repair INVALID index ${on(failures[0])}: ${sentence(failures[0].reason)} Fix the cause and run the migration again.`
      : `Could not repair ${failures.length} INVALID indexes: ${sentence(failures.map(f => `${on(f)}: ${f.reason.replace(/\.$/, '')}`).join('; '))} Fix the causes and run the migration again.`);
    this.name = 'IndexRepairError';
    this.failures = failures;
    this.indexName = failures[0].indexName;
    this.tableName = failures[0].tableName;
    this.schema = failures[0].schema;
    this.code = failures[0].code;
    this.cause = failures[0].cause;
    // Restore prototype chain so `instanceof` works when targeting ES5
    Object.setPrototypeOf(this, IndexRepairError.prototype);
  }

  /**
   * A failed repair: `cause` the error that stopped it, or `reason` a failure no database error reported.
   * @internal
   */
  static failure(indexName: string, tableName: string, schema: string | undefined, cause: unknown, reason?: string): IndexRepairFailure {
    return { indexName, tableName, schema, code: sqlStateOf(cause), cause, reason: reason ?? IndexRepairError.describe(cause) };
  }

  /** The database's message, with its DETAIL (the duplicated key of a unique index) and HINT when it has them. */
  private static describe(cause: unknown): string {
    const message = cause instanceof Error ? cause.message : String(cause);
    const extra = (field: 'detail' | 'hint') => {
      const value = (cause as Record<string, unknown> | null)?.[field];
      return typeof value === 'string' && value ? [value] : [];
    };

    return [message, ...extra('detail'), ...extra('hint')].join(' — ');
  }
}

/**
 * Database schema manager - handles schema creation, deletion, and automatic migrations
 */
export class DbSchemaManager {
  private logQueries: boolean;
  private logger: (message: string, level?: LogLevel) => void;
  private preMigrationHook?: (client: DatabaseClient) => Promise<void>;
  private postMigrationHook?: (client: DatabaseClient) => Promise<void>;
  private sequenceRegistry: Map<string, SequenceConfig>;
  private concurrentIndexes: boolean;
  private recreateChangedIndexes: boolean;
  private searchNormalizeRequired: boolean;
  private databaseSettings: Map<string, string>;
  /** Model-managed views (`model.view()`), in declaration order — never in `schemaRegistry`. */
  private views: ViewSqlSpec[];
  private rl: readline.Interface | null = null;

  constructor(
    private client: DatabaseClient,
    private schemaRegistry: Map<string, TableSchema>,
    options?: {
      logQueries?: boolean;
      logger?: (message: string, level?: LogLevel) => void;
      preMigrationHook?: (client: DatabaseClient) => Promise<void>;
      postMigrationHook?: (client: DatabaseClient) => Promise<void>;
      sequenceRegistry?: Map<string, SequenceConfig>;
      /**
       * When true, the `search_normalize` support objects (the `unaccent`
       * extension and `public.search_normalize(text)` function) are created
       * even if no `ixNormalized` index is present. Set via
       * `model.useSearchNormalize()` for query-only usage.
       */
      searchNormalizeRequired?: boolean;
      /**
       * Database-level settings declared via `model.hasDbSetting(...)`,
       * converged by `ensureCreated()` / `migrate()` through
       * `ALTER DATABASE <current> SET` (persisted in `pg_db_role_setting`).
       * Undeclared settings are never touched.
       */
      databaseSettings?: Map<string, string>;
      /**
       * When true, every index created by this schema manager uses
       * `CREATE INDEX CONCURRENTLY`, regardless of per-index `.concurrent()`.
       * Must not be used inside a transaction — PostgreSQL disallows it.
       */
      concurrentIndexes?: boolean;
      /**
       * When true (the default), automatic migration compares each model index
       * against the matching index already in the database and, when their
       * definitions differ (operator class, expressions, method, uniqueness,
       * columns, partial predicate) while the name is unchanged, drops and
       * recreates it. Set to false to keep the legacy name-only behavior, where
       * a same-named index is never touched.
       *
       * The recreate is non-blocking (`DROP/CREATE INDEX CONCURRENTLY`) when the
       * index is marked `.concurrent()` or `concurrentIndexes: true` is set.
       */
      recreateChangedIndexes?: boolean;
      /**
       * Model-managed views (`model.view()`), in declaration order. Kept OUT of
       * `schemaRegistry` so no table loop of this manager ever sees one.
       */
      views?: ViewSqlSpec[];
    }
  ) {
    this.logQueries = options?.logQueries ?? false;
    this.logger = options?.logger ?? console.log;
    this.preMigrationHook = options?.preMigrationHook;
    this.postMigrationHook = options?.postMigrationHook;
    this.sequenceRegistry = options?.sequenceRegistry ?? new Map();
    this.concurrentIndexes = options?.concurrentIndexes ?? false;
    this.recreateChangedIndexes = options?.recreateChangedIndexes ?? true;
    this.searchNormalizeRequired = options?.searchNormalizeRequired ?? false;
    this.databaseSettings = options?.databaseSettings ?? new Map();
    this.views = options?.views ?? [];
  }

  /**
   * Get or create readline interface for interactive prompts
   */
  private getReadlineInterface(): readline.Interface {
    if (!this.rl) {
      // node:readline is loaded by the first prompt, not by every import of the package
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const readlineModule = require('readline') as typeof readline;
      this.rl = readlineModule.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
    }
    return this.rl;
  }

  /**
   * Close readline interface if it exists
   */
  private closeReadlineInterface(): void {
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
  }

  /**
   * Get qualified table name with schema prefix if specified
   */
  private getQualifiedTableName(tableName: string, schema?: string): string {
    return schema ? `"${schema}"."${tableName}"` : `"${tableName}"`;
  }

  /**
   * Create all schemas used by tables
   */
  private async createSchemas(): Promise<void> {
    const schemas = new Set<string>();

    // Collect all unique schemas from tables
    for (const tableSchema of this.schemaRegistry.values()) {
      if (tableSchema.schema) {
        schemas.add(tableSchema.schema);
      }
    }

    if (schemas.size === 0) return;

    if (this.logQueries) {
      this.logger('Creating schemas...\n');
    }

    for (const schemaName of schemas) {
      const createSchemaSQL = `CREATE SCHEMA IF NOT EXISTS "${schemaName}"`;

      if (this.logQueries) {
        this.logger(`  Creating schema "${schemaName}"...`);
      }
      await this.client.query(createSchemaSQL);
      if (this.logQueries) {
        this.logger(`  ✓ Schema "${schemaName}" created\n`);
      }
    }
  }

  /**
   * Create all ENUM types used in the schema
   */
  private async createEnumTypes(): Promise<void> {
    const enums = EnumTypeRegistry.getAll();

    if (enums.size === 0) return;

    if (this.logQueries) {
      this.logger('Creating ENUM types...\n');
    }

    for (const [enumName, enumDef] of enums.entries()) {
      // Check if enum already exists
      const checkSQL = `
        SELECT EXISTS (
          SELECT 1 FROM pg_type WHERE typname = $1
        ) as exists
      `;
      const result = await this.client.query(checkSQL, [enumName]);
      const exists = result.rows[0]?.exists;

      if (!exists) {
        const values = enumDef.values.map(v => `'${v}'`).join(', ');
        const createEnumSQL = `CREATE TYPE "${enumName}" AS ENUM (${values})`;

        if (this.logQueries) {
          this.logger(`  Creating ENUM type "${enumName}"...`);
        }
        await this.client.query(createEnumSQL);
        if (this.logQueries) {
          this.logger(`  ✓ ENUM type "${enumName}" created\n`);
        }
      } else if (this.logQueries) {
        this.logger(`  ENUM type "${enumName}" already exists, skipping\n`);
      }
    }
  }

  /**
   * Create all COLLATION types used in the schema
   */
  private async createCollations(): Promise<void> {
    const collations = CollationRegistry.getAll();

    if (collations.size === 0) return;

    if (this.logQueries) {
      this.logger('Creating collations...\n');
    }

    for (const [collationName, collationDef] of collations.entries()) {
      const checkSQL = `
        SELECT EXISTS (
          SELECT 1 FROM pg_collation WHERE collname = $1
        ) as exists
      `;
      const result = await this.client.query(checkSQL, [collationName]);
      const exists = result.rows[0]?.exists;

      if (!exists) {
        const deterministic = collationDef.deterministic ? 'true' : 'false';
        const createSQL = `CREATE COLLATION "${collationName}" (provider = '${collationDef.provider}', locale = '${collationDef.locale}', deterministic = ${deterministic})`;

        if (this.logQueries) {
          this.logger(`  Creating collation "${collationName}"...`);
        }
        await this.client.query(createSQL);
        if (this.logQueries) {
          this.logger(`  ✓ Collation "${collationName}" created\n`);
        }
      } else if (this.logQueries) {
        this.logger(`  Collation "${collationName}" already exists, skipping\n`);
      }
    }
  }

  /**
   * Create all sequences registered in the schema
   */
  private async createSequences(): Promise<void> {
    if (this.sequenceRegistry.size === 0) return;

    if (this.logQueries) {
      this.logger('Creating sequences...\n');
    }

    for (const [_, config] of this.sequenceRegistry.entries()) {
      const qualifiedName = qualifiedSequenceName(config);

      // Check if sequence already exists
      const checkSQL = config.schema
        ? `SELECT EXISTS (
            SELECT 1 FROM information_schema.sequences
            WHERE sequence_schema = $1 AND sequence_name = $2
          ) as exists`
        : `SELECT EXISTS (
            SELECT 1 FROM information_schema.sequences
            WHERE sequence_name = $1 AND sequence_schema = 'public'
          ) as exists`;

      const checkParams = config.schema ? [config.schema, config.name] : [config.name];
      const result = await this.client.query(checkSQL, checkParams);
      const exists = result.rows[0]?.exists;

      if (!exists) {
        // Build CREATE SEQUENCE statement
        const createSQL = renderCreateSequenceStatement(config);

        if (this.logQueries) {
          this.logger(`  Creating sequence ${qualifiedName}...`);
        }
        await this.client.query(createSQL);
        if (this.logQueries) {
          this.logger(`  ✓ Sequence ${qualifiedName} created\n`);
        }
      } else if (this.logQueries) {
        this.logger(`  Sequence ${qualifiedName} already exists, skipping\n`);
      }
    }
  }

  /**
   * Create a single table
   * @param tableName - The table name
   * @param tableSchema - The table schema
   * @param options - Options for table creation
   * @param options.skipForeignKeys - If true, foreign keys will not be added (useful for deferred FK creation)
   * @param options.deferredForeignKeys - Names of foreign keys left out of the statement, to be added later
   *   (a column-level `references` goes by `fk_<table>_<column>`)
   */
  private async createTable(
    tableName: string,
    tableSchema: TableSchema,
    options?: { skipForeignKeys?: boolean; deferredForeignKeys?: ReadonlySet<string> }
  ): Promise<void> {
    const columnDefs: string[] = [];
    const primaryKeys: string[] = [];
    const pkColumnNames: string[] = [];
    const skipForeignKeys = options?.skipForeignKeys ?? false;

    for (const [colKey, colBuilder] of Object.entries(tableSchema.columns)) {
      const config = (colBuilder as any).build();
      let def = `"${config.name}" ${config.type}`;

      if (config.length) {
        def += `(${config.length})`;
      } else if (config.precision && config.scale) {
        def += `(${config.precision}, ${config.scale})`;
      } else if (config.precision) {
        def += `(${config.precision})`;
      }

      if (config.collation) {
        def += ` COLLATE "${config.collation}"`;
      }

      // Handle GENERATED ALWAYS AS IDENTITY
      if (config.identity) {
        def += ' GENERATED ALWAYS AS IDENTITY';

        // Add sequence options if specified
        const seqOptions: string[] = [];
        if (config.identity.startWith !== undefined) {
          seqOptions.push(`START WITH ${config.identity.startWith}`);
        }
        if (config.identity.incrementBy !== undefined) {
          seqOptions.push(`INCREMENT BY ${config.identity.incrementBy}`);
        }

        if (seqOptions.length > 0) {
          def += ` (${seqOptions.join(' ')})`;
        }
      }

      if (!config.nullable) {
        def += ' NOT NULL';
      }

      if (config.unique && !config.primaryKey) {
        def += ' UNIQUE';
      }

      if (config.default !== undefined && !config.identity) {
        def += ` DEFAULT ${this.formatDefaultValue(config.default)}`;
      }

      columnDefs.push(def);

      if (config.primaryKey) {
        primaryKeys.push(`"${config.name}"`);
        pkColumnNames.push(config.name);
      }
    }

    // Add primary key constraint
    if (primaryKeys.length > 0) {
      columnDefs.push(`PRIMARY KEY (${primaryKeys.join(', ')})`);
    }

    // Add foreign key constraints only if not skipped
    if (!skipForeignKeys) {
      // Add foreign key constraints from schema.foreignKeys (includes ON DELETE/ON UPDATE actions)
      const foreignKeys = tableSchema.foreignKeys || [];
      for (const fk of foreignKeys) {
        if (options?.deferredForeignKeys?.has(fk.name)) {
          continue;
        }
        const columnList = fk.columns.map(c => `"${c}"`).join(', ');
        const refColumnList = fk.referencedColumns.map(c => `"${c}"`).join(', ');

        // Find the referenced table's schema
        const referencedTableSchema = this.schemaRegistry.get(fk.referencedTable);
        const qualifiedReferencedTable = this.getQualifiedTableName(fk.referencedTable, referencedTableSchema?.schema);

        let fkDef = `CONSTRAINT "${fk.name}" FOREIGN KEY (${columnList}) REFERENCES ${qualifiedReferencedTable}(${refColumnList})`;

        if (fk.onDelete) {
          fkDef += ` ON DELETE ${fk.onDelete.toUpperCase()}`;
        }
        if (fk.onUpdate) {
          fkDef += ` ON UPDATE ${fk.onUpdate.toUpperCase()}`;
        }

        columnDefs.push(fkDef);
      }

      // Fallback: Add foreign key constraints from column references (for backward compatibility)
      // Only add if not already added via foreignKeys array
      const addedFkColumns = new Set(foreignKeys.flatMap(fk => fk.columns));
      for (const [colKey, colBuilder] of Object.entries(tableSchema.columns)) {
        const config = (colBuilder as any).build();
        if (config.references && !addedFkColumns.has(config.name) && !options?.deferredForeignKeys?.has(`fk_${tableName}_${config.name}`)) {
          columnDefs.push(
            `FOREIGN KEY ("${config.name}") REFERENCES "${config.references.table}"("${config.references.column}")`
          );
        }
      }
    }

    const qualifiedTableName = this.getQualifiedTableName(tableName, tableSchema.schema);

    // Declarative partitioning: append `PARTITION BY ...` AFTER the column list's
    // closing paren (PostgreSQL requires the partition key columns to be in the PK).
    let partitionByClause = '';
    if (tableSchema.partitioning) {
      validatePartitioningPrimaryKey(tableSchema.partitioning, pkColumnNames, tableName);
      partitionByClause = ` ${buildPartitionByClause(tableSchema.partitioning)}`;
    }

    const createTableSQL = `
      CREATE TABLE IF NOT EXISTS ${qualifiedTableName} (
        ${columnDefs.join(',\n        ')}
      )${partitionByClause}
    `;

    if (this.logQueries) {
      this.logger(`  Creating table ${qualifiedTableName}...`);
    }
    await this.client.query(createTableSQL);
    if (this.logQueries) {
      this.logger(`  ✓ Table ${qualifiedTableName} created\n`);
    }
  }

  /**
   * Add foreign key constraints to a table (used after all tables are created)
   */
  private async addForeignKeysToTable(tableName: string, tableSchema: TableSchema): Promise<void> {
    const qualifiedTableName = this.getQualifiedTableName(tableName, tableSchema.schema);

    // Add foreign key constraints from schema.foreignKeys
    const foreignKeys = tableSchema.foreignKeys || [];
    for (const fk of foreignKeys) {
      const columnList = fk.columns.map(c => `"${c}"`).join(', ');
      const refColumnList = fk.referencedColumns.map(c => `"${c}"`).join(', ');

      // Find the referenced table's schema
      const referencedTableSchema = this.schemaRegistry.get(fk.referencedTable);
      const qualifiedReferencedTable = this.getQualifiedTableName(fk.referencedTable, referencedTableSchema?.schema);

      let alterSQL = `ALTER TABLE ${qualifiedTableName} ADD CONSTRAINT "${fk.name}" FOREIGN KEY (${columnList}) REFERENCES ${qualifiedReferencedTable}(${refColumnList})`;

      if (fk.onDelete) {
        alterSQL += ` ON DELETE ${fk.onDelete.toUpperCase()}`;
      }
      if (fk.onUpdate) {
        alterSQL += ` ON UPDATE ${fk.onUpdate.toUpperCase()}`;
      }

      if (this.logQueries) {
        this.logger(`  Adding foreign key ${fk.name} to ${qualifiedTableName}...`);
      }
      await this.client.query(alterSQL);
      if (this.logQueries) {
        this.logger(`  ✓ Foreign key ${fk.name} added\n`);
      }
    }

    // Fallback: Add foreign key constraints from column references (for backward compatibility)
    const addedFkColumns = new Set(foreignKeys.flatMap(fk => fk.columns));
    for (const [colKey, colBuilder] of Object.entries(tableSchema.columns)) {
      const config = (colBuilder as any).build();
      if (config.references && !addedFkColumns.has(config.name)) {
        const fkName = `fk_${tableName}_${config.name}`;
        const alterSQL = `ALTER TABLE ${qualifiedTableName} ADD CONSTRAINT "${fkName}" FOREIGN KEY ("${config.name}") REFERENCES "${config.references.table}"("${config.references.column}")`;

        if (this.logQueries) {
          this.logger(`  Adding foreign key ${fkName} to ${qualifiedTableName}...`);
        }
        await this.client.query(alterSQL);
        if (this.logQueries) {
          this.logger(`  ✓ Foreign key ${fkName} added\n`);
        }
      }
    }
  }

  /**
   * Sort tables in dependency order (topological sort)
   * Tables with no foreign key dependencies come first
   */
  private sortTablesByDependency(): Array<[string, TableSchema]> {
    const tables = Array.from(this.schemaRegistry.entries());
    const tableNames = new Set(tables.map(([name]) => name));

    // Build dependency graph: tableName -> set of tables it depends on
    const dependencies = new Map<string, Set<string>>();

    for (const [tableName, tableSchema] of tables) {
      const deps = new Set<string>();

      // Check foreign keys defined in foreignKeys array
      const foreignKeys = tableSchema.foreignKeys || [];
      for (const fk of foreignKeys) {
        if (tableNames.has(fk.referencedTable) && fk.referencedTable !== tableName) {
          deps.add(fk.referencedTable);
        }
      }

      // Check column references (backward compatibility)
      for (const [_, colBuilder] of Object.entries(tableSchema.columns)) {
        const config = (colBuilder as any).build();
        if (config.references && tableNames.has(config.references.table) && config.references.table !== tableName) {
          deps.add(config.references.table);
        }
      }

      dependencies.set(tableName, deps);
    }

    // Topological sort using Kahn's algorithm
    // in-degree = number of dependencies a table has (tables it references)
    const sorted: Array<[string, TableSchema]> = [];
    const remaining = new Map<string, Set<string>>();

    // Copy dependencies
    for (const [tableName, deps] of dependencies) {
      remaining.set(tableName, new Set(deps));
    }

    // Find all tables with no dependencies
    const queue: string[] = [];
    for (const [tableName, deps] of remaining) {
      if (deps.size === 0) {
        queue.push(tableName);
      }
    }

    // Process tables in order
    while (queue.length > 0) {
      const tableName = queue.shift()!;
      const tableSchema = this.schemaRegistry.get(tableName)!;
      sorted.push([tableName, tableSchema]);

      // Remove this table from other tables' dependencies
      for (const [depTableName, deps] of remaining) {
        if (deps.has(tableName)) {
          deps.delete(tableName);
          if (deps.size === 0 && !sorted.some(([name]) => name === depTableName)) {
            queue.push(depTableName);
          }
        }
      }
    }

    // If we didn't process all tables, there's a circular dependency
    // Fall back to original order and let the database handle it
    if (sorted.length !== tables.length) {
      if (this.logQueries) {
        this.logger('Warning: Circular dependency detected in table foreign keys, using original order\n', 'warn');
      }
      return tables;
    }

    return sorted;
  }

  /**
   * Execute the pre-migration hook, if one is configured.
   *
   * Runs BEFORE any schema analysis or changes. Exposed publicly so the
   * MigrationRunner can fire it ahead of file-based migrations on an
   * existing database (where `migrate()` is not invoked). Safe to call when
   * no hook is configured — it is a no-op in that case.
   */
  async runPreMigrationHook(): Promise<void> {
    if (!this.preMigrationHook) return;

    if (this.logQueries) {
      this.logger('Executing pre-migration scripts...\n');
    }
    await this.preMigrationHook(this.client);
    if (this.logQueries) {
      this.logger('✓ Pre-migration scripts completed\n');
    }
  }

  /**
   * SQL body for the `public.search_normalize(text)` function. Uses the 2-arg
   * form of `unaccent` (explicit dictionary) so the function is IMMUTABLE and
   * therefore usable in expression indexes.
   *
   * The dictionary is schema-qualified (`'public.unaccent'`) on purpose:
   * PostgreSQL evaluates functional-index expressions with a restricted
   * `search_path`, so an unqualified `'unaccent'::regdictionary` would fail with
   * "text search dictionary unaccent does not exist" when the index is built.
   */
  private static readonly SEARCH_NORMALIZE_FUNCTION_SQL = `
CREATE OR REPLACE FUNCTION public.search_normalize(value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
RETURNS NULL ON NULL INPUT
AS $$
  SELECT lower(public.unaccent('public.unaccent', value))
$$`;

  /**
   * Whether any registered index uses an `ixNormalized` expression.
   */
  private hasNormalizedIndex(): boolean {
    for (const tableSchema of this.schemaRegistry.values()) {
      for (const index of tableSchema.indexes || []) {
        if (index.requiresSearchNormalize) return true;
      }
    }
    return false;
  }

  /**
   * Whether any registered `ixNormalized` index is a trigram GIN index, which
   * additionally needs the `pg_trgm` extension.
   */
  private needsPgTrgmForNormalized(): boolean {
    for (const tableSchema of this.schemaRegistry.values()) {
      for (const index of tableSchema.indexes || []) {
        if (index.requiresSearchNormalize && index.using === 'gin') return true;
      }
    }
    return false;
  }

  /**
   * Create the `search_normalize` support objects (the `unaccent` extension and
   * the `public.search_normalize(text)` function — plus `pg_trgm` when a
   * trigram GIN normalized index is present) when the model needs them.
   *
   * Runs before tables/indexes so that `ixNormalized` expression indexes can be
   * built. Idempotent — safe to run on every migration.
   */
  async ensureSearchNormalizeSupport(): Promise<void> {
    const needed = this.searchNormalizeRequired || this.hasNormalizedIndex();
    if (!needed) return;

    if (this.logQueries) {
      this.logger('Creating search_normalize support (unaccent extension + function)...\n');
    }

    await this.client.query(`CREATE EXTENSION IF NOT EXISTS unaccent`);

    if (this.needsPgTrgmForNormalized()) {
      await this.client.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
    }

    await this.client.query(DbSchemaManager.SEARCH_NORMALIZE_FUNCTION_SQL);

    if (this.logQueries) {
      this.logger('✓ search_normalize support created\n');
    }
  }

  /**
   * Create all tables in the database
   */
  async ensureCreated(): Promise<void> {
    // Run pre-migration hook before any schema work
    await this.runPreMigrationHook();

    if (this.logQueries) {
      this.logger('Creating database schema...\n');
    }

    // Create schemas first
    await this.createSchemas();

    // Create collations
    await this.createCollations();

    // Create enum types
    await this.createEnumTypes();

    // Create sequences
    await this.createSequences();

    // Create search_normalize support before tables/indexes that may use it
    await this.ensureSearchNormalizeSupport();

    // Create tables in dependency order
    const sortedTables = this.sortTablesByDependency();

    // An externally managed table that already exists belongs to its owner: CREATE TABLE
    // IF NOT EXISTS leaves it alone, and so must every pass after it.
    const preexistingExternal = new Set<string>();
    if (sortedTables.some(([, tableSchema]) => tableSchema.externallyManaged)) {
      const existingTables = await this.getExistingTables();
      for (const [tableName, tableSchema] of sortedTables) {
        const tableKey = tableSchema.schema && tableSchema.schema !== 'public' ? `${tableSchema.schema}.${tableName}` : tableName;
        if (tableSchema.externallyManaged && existingTables.has(tableKey)) {
          preexistingExternal.add(tableName);
        }
      }
    }
    const ownedTables = sortedTables.filter(([tableName]) => !preexistingExternal.has(tableName));

    // A table's UNIQUE indexes are built right after the table itself: a foreign key may
    // reference one (a composite key over `(id, kind)`, say), and the dependency order
    // creates the referencing table — with its inline FOREIGN KEY — only after this one.
    //
    // A foreign key goes inline into its CREATE TABLE only when the key it references exists at that point: the
    // referenced table is there (created before, or this very table for its primary key / a UNIQUE column) and the key
    // is its primary key, a UNIQUE column or one of its unique indexes. Any other — onto a table created later (a
    // cycle), onto this table's own unique index, onto a key nothing covers yet — is added with ALTER TABLE once every
    // table and its unique indexes exist.
    const presentTables = new Set<string>(preexistingExternal);
    const deferredForeignKeys: Array<{ tableName: string; tableSchema: TableSchema; constraint: ForeignKeyConstraint }> = [];
    for (const [tableName, tableSchema] of ownedTables) {
      const deferredNames = new Set<string>();
      for (const constraint of this.modelForeignKeys(tableName, tableSchema)) {
        if (!this.referencedKeyExists(tableName, constraint, presentTables)) {
          deferredNames.add(constraint.name);
          deferredForeignKeys.push({ tableName, tableSchema, constraint });
        }
      }
      await this.createTable(tableName, tableSchema, { deferredForeignKeys: deferredNames });
      presentTables.add(tableName);
      await this.createIndexes(tableName, tableSchema, 'unique');
    }

    // ensureCreated stays idempotent: a deferred foreign key a previous run added is left alone.
    const existingForeignKeyNames = new Map<string, Set<string>>();
    for (const { tableName, tableSchema, constraint } of deferredForeignKeys) {
      let existing = existingForeignKeyNames.get(tableName);
      if (!existing) {
        existing = new Set((await this.getExistingForeignKeys(tableName, tableSchema.schema)).map(fk => fk.constraint_name));
        existingForeignKeyNames.set(tableName, existing);
      }
      if (!existing.has(constraint.name)) {
        await this.executeCreateForeignKey(tableName, constraint, tableSchema.schema);
      }
    }

    // Create the remaining (non-unique) indexes
    for (const [tableName, tableSchema] of ownedTables) {
      await this.createIndexes(tableName, tableSchema, 'nonUnique');
    }

    // Create CHECK constraints (existence-guarded — no ADD CONSTRAINT IF NOT
    // EXISTS in PostgreSQL, and ensureCreated must stay idempotent)
    for (const [tableName, tableSchema] of ownedTables) {
      await this.createCheckConstraints(tableName, tableSchema);
    }

    // Create extended-statistics objects (after indexes so the ANALYZE they
    // trigger also refreshes freshly indexed expression columns)
    for (const [tableName, tableSchema] of ownedTables) {
      await this.createStatistics(tableName, tableSchema);
    }

    // Converge database-level settings last — they affect FUTURE sessions,
    // never the DDL above.
    await this.applyDatabaseSettings();

    // Model-managed views LAST — they read the tables above. Drop-then-create
    // keeps ensureCreated idempotent and converges a stale definition.
    await this.createViews();

    if (this.logQueries) {
      this.logger('✓ Database schema created successfully\n');
    }

    // Execute post-migration hook if provided
    if (this.postMigrationHook) {
      if (this.logQueries) {
        this.logger('Executing post-migration scripts...\n');
      }
      await this.postMigrationHook(this.client);
      if (this.logQueries) {
        this.logger('✓ Post-migration scripts completed\n');
      }
    }
  }

  /**
   * The foreign keys of a table's model: its `foreignKeys`, then each column-level `references` they do not cover
   * (named `fk_<table>_<column>`, as migrate() names it).
   */
  private modelForeignKeys(tableName: string, tableSchema: TableSchema): ForeignKeyConstraint[] {
    const foreignKeys = [...(tableSchema.foreignKeys || [])];
    const coveredColumns = new Set(foreignKeys.flatMap(fk => fk.columns));
    for (const colBuilder of Object.values(tableSchema.columns)) {
      const config = (colBuilder as any).build();
      if (config.references && !coveredColumns.has(config.name)) {
        foreignKeys.push({
          name: `fk_${tableName}_${config.name}`,
          columns: [config.name],
          referencedTable: config.references.table,
          referencedColumns: [config.references.column],
        });
      }
    }
    return foreignKeys;
  }

  /**
   * Whether the key a foreign key of `tableName` references exists while `tableName` is created: the referenced table
   * is present (`presentTables`, or `tableName` itself) and the key — as a set of columns — is its primary key, a
   * UNIQUE column, or (another table's) plain unique index, built right after that table. A table the model does not
   * know is taken as present, as before.
   */
  private referencedKeyExists(tableName: string, fk: ForeignKeyConstraint, presentTables: ReadonlySet<string>): boolean {
    const target = this.schemaRegistry.get(fk.referencedTable);
    if (!target) {
      return true;
    }
    const isSelf = fk.referencedTable === tableName;
    if (!isSelf && !presentTables.has(fk.referencedTable)) {
      return false;
    }
    const key = [...fk.referencedColumns].sort().join('\u0000');
    const configs = Object.values(target.columns).map(colBuilder => (colBuilder as any).build());
    const primaryKey = configs.filter(config => config.primaryKey).map(config => config.name as string);
    if (primaryKey.length > 0 && [...primaryKey].sort().join('\u0000') === key) {
      return true;
    }
    if (fk.referencedColumns.length === 1 && configs.some(config => config.unique && config.name === fk.referencedColumns[0])) {
      return true;
    }
    return !isSelf && (target.indexes || []).some(index =>
      index.isUnique && !index.where && !(index.expressions && index.expressions.length > 0)
      && [...index.columns].sort().join('\u0000') === key);
  }

  /**
   * Create the unique, or the non-unique, indexes of a table
   */
  private async createIndexes(tableName: string, tableSchema: TableSchema, which: 'unique' | 'nonUnique'): Promise<void> {
    const indexes = (tableSchema.indexes || []).filter(index => !!index.isUnique === (which === 'unique'));
    for (const index of indexes) {
      await this.executeCreateIndex(tableName, index, tableSchema.schema);
    }
  }

  /**
   * Create extended-statistics objects for a table
   */
  private async createStatistics(tableName: string, tableSchema: TableSchema): Promise<void> {
    const statistics = tableSchema.statistics || [];
    for (const spec of statistics) {
      await this.executeCreateStatistics(tableName, spec, tableSchema.schema);
    }
  }

  /**
   * Create the declared CHECK constraints of a table that are missing on it.
   * Reconciled by NAME (see check-constraint-sql.ts) — existing same-named
   * constraints are left untouched, so the pass is idempotent.
   */
  private async createCheckConstraints(tableName: string, tableSchema: TableSchema): Promise<void> {
    const checkConstraints = tableSchema.checkConstraints || [];
    if (checkConstraints.length === 0) {
      return;
    }

    const existing = await this.getExistingCheckConstraints(tableName, tableSchema.schema);
    for (const spec of checkConstraints) {
      if (!existing.includes(spec.name)) {
        await this.executeCreateCheckConstraint(tableName, spec, tableSchema.schema);
      }
    }
  }

  /**
   * Converge declared database-level settings (`model.hasDbSetting`) — apply
   * every declaration that is missing from `pg_db_role_setting` or whose
   * stored value drifted. Undeclared settings are never touched.
   */
  private async applyDatabaseSettings(): Promise<void> {
    for (const op of await this.analyzeDatabaseSettings()) {
      await this.executeSetDatabaseSetting(op as Extract<MigrationOperation, { type: 'set_database_setting' }>);
    }
  }

  /**
   * Diff declared database-level settings against the database-wide
   * (`setrole = 0`) entries of `pg_db_role_setting`.
   */
  private async analyzeDatabaseSettings(): Promise<MigrationOperation[]> {
    if (this.databaseSettings.size === 0) {
      return [];
    }

    const existing = await this.getExistingDatabaseSettings();
    const operations: MigrationOperation[] = [];
    for (const [name, value] of this.databaseSettings) {
      if (existing.get(name.toLowerCase()) !== value) {
        operations.push({ type: 'set_database_setting', name, value });
      }
    }
    return operations;
  }

  /**
   * Database-wide settings currently persisted for the connected database,
   * keyed by lower-cased parameter name (GUC names are case-insensitive).
   */
  private async getExistingDatabaseSettings(): Promise<Map<string, string>> {
    const result = await this.client.query(`
      SELECT entry
      FROM pg_db_role_setting, LATERAL unnest(setconfig) AS entry
      WHERE setrole = 0
        AND setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
    `);

    const settings = new Map<string, string>();
    for (const row of result.rows as Array<{ entry: string }>) {
      const parsed = parseDbRoleSettingEntry(row.entry);
      if (parsed) {
        settings.set(parsed.name.toLowerCase(), parsed.value);
      }
    }
    return settings;
  }

  /**
   * Execute one `ALTER DATABASE <current> SET name = value` (as a DO block —
   * see `dbsetting-sql.ts`). Requires the migrating role to own the database.
   */
  private async executeSetDatabaseSetting(operation: Extract<MigrationOperation, { type: 'set_database_setting' }>): Promise<void> {
    if (this.logQueries) {
      this.logger(`  Setting database parameter ${operation.name} = ${operation.value}\n`);
    }
    await this.client.query(buildSetDatabaseSettingStatement(operation.name, operation.value));
  }

  /**
   * Drop all tables
   */
  async ensureDeleted(): Promise<void> {
    if (this.logQueries) {
      this.logger('Dropping database schema...\n');
    }

    // Views first, in reverse declaration order (a view may read an earlier one).
    for (const view of [...this.views].reverse()) {
      await this.client.query(buildDropViewStatement(view, { cascade: true }));
    }

    for (const [tableName, tableSchema] of this.schemaRegistry.entries()) {
      const qualifiedTableName = this.getQualifiedTableName(tableName, tableSchema.schema);
      if (this.logQueries) {
        this.logger(`  Dropping table ${qualifiedTableName}...`);
      }
      await this.client.query(`DROP TABLE IF EXISTS ${qualifiedTableName} CASCADE`);
      if (this.logQueries) {
        this.logger(`  ✓ Table ${qualifiedTableName} dropped\n`);
      }
    }

    // Drop sequences
    if (this.sequenceRegistry.size > 0 && this.logQueries) {
      this.logger('Dropping sequences...\n');
    }

    for (const [_, config] of this.sequenceRegistry.entries()) {
      const qualifiedName = qualifiedSequenceName(config);

      if (this.logQueries) {
        this.logger(`  Dropping sequence ${qualifiedName}...`);
      }
      await this.client.query(`DROP SEQUENCE IF EXISTS ${qualifiedName} CASCADE`);
      if (this.logQueries) {
        this.logger(`  ✓ Sequence ${qualifiedName} dropped\n`);
      }
    }

    // Drop enum types
    const enums = EnumTypeRegistry.getAll();
    if (enums.size > 0 && this.logQueries) {
      this.logger('Dropping ENUM types...\n');
    }

    for (const [enumName, _] of enums.entries()) {
      if (this.logQueries) {
        this.logger(`  Dropping ENUM type "${enumName}"...`);
      }
      await this.client.query(`DROP TYPE IF EXISTS "${enumName}" CASCADE`);
      if (this.logQueries) {
        this.logger(`  ✓ ENUM type "${enumName}" dropped\n`);
      }
    }

    // Drop schemas (note: CASCADE will drop all objects in the schema)
    const schemas = new Set<string>();
    for (const tableSchema of this.schemaRegistry.values()) {
      if (tableSchema.schema) {
        schemas.add(tableSchema.schema);
      }
    }

    if (schemas.size > 0 && this.logQueries) {
      this.logger('Dropping schemas...\n');
    }

    for (const schemaName of schemas) {
      if (this.logQueries) {
        this.logger(`  Dropping schema "${schemaName}"...`);
      }
      await this.client.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      if (this.logQueries) {
        this.logger(`  ✓ Schema "${schemaName}" dropped\n`);
      }
    }

    if (this.logQueries) {
      this.logger('✓ Database schema dropped successfully\n');
    }
  }

  /**
   * Analyze differences between current DB and model schema
   */
  async analyze(): Promise<MigrationOperation[]> {
    this.logger('🔍 Analyzing database schema...\n');

    const operations: MigrationOperation[] = [];

    // Check schemas
    const modelSchemas = new Set<string>();
    for (const tableSchema of this.schemaRegistry.values()) {
      if (tableSchema.schema) {
        modelSchemas.add(tableSchema.schema);
      }
    }

    // Add schema creation operations if needed
    for (const schemaName of modelSchemas) {
      const result = await this.client.query(`
        SELECT EXISTS (
          SELECT 1 FROM information_schema.schemata WHERE schema_name = $1
        ) as exists
      `, [schemaName]);

      if (!result.rows[0]?.exists) {
        operations.push({ type: 'create_schema', schemaName });
      }
    }

    // Check collations
    const modelCollations = CollationRegistry.getAll();
    for (const [collationName, collationDef] of modelCollations.entries()) {
      const result = await this.client.query(`
        SELECT EXISTS (
          SELECT 1 FROM pg_collation WHERE collname = $1
        ) as exists
      `, [collationName]);

      if (!result.rows[0]?.exists) {
        operations.push({ type: 'create_collation', collation: collationDef });
      }
    }

    // Check enums
    const modelEnums = EnumTypeRegistry.getAll();
    for (const [enumName, enumDef] of modelEnums.entries()) {
      const existing = await this.client.query<{ enumlabel: string }>(`
        SELECT e.enumlabel
        FROM pg_type t
        JOIN pg_enum e ON e.enumtypid = t.oid
        WHERE t.typname = $1
      `, [enumName]);

      if (existing.rows.length === 0) {
        // Enum type doesn't exist yet — create it with the full value set.
        operations.push({ type: 'create_enum', enumName, values: enumDef.values });
        continue;
      }

      // Enum already exists: append any model values missing from the database. This sync is
      // intentionally ADD-ONLY. Removing a value (ALTER TYPE ... DROP VALUE) is destructive —
      // it fails if any row still references the label — and callers frequently retain
      // historical/stale labels on purpose (PostgreSQL cannot drop an in-use enum value), so
      // pruning here would break otherwise-valid migrations. Removal stays a manual migration.
      const present = new Set(existing.rows.map(row => row.enumlabel));
      const missing = enumDef.values.filter(value => !present.has(value));

      if (missing.length > 0) {
        operations.push({ type: 'add_enum_value', enumName, values: missing });
      }
    }

    // Check sequences
    for (const [_, config] of this.sequenceRegistry.entries()) {
      const checkSQL = config.schema
        ? `SELECT EXISTS (
            SELECT 1 FROM information_schema.sequences
            WHERE sequence_schema = $1 AND sequence_name = $2
          ) as exists`
        : `SELECT EXISTS (
            SELECT 1 FROM information_schema.sequences
            WHERE sequence_name = $1 AND sequence_schema = 'public'
          ) as exists`;

      const checkParams = config.schema ? [config.schema, config.name] : [config.name];
      const result = await this.client.query(checkSQL, checkParams);

      if (!result.rows[0]?.exists) {
        operations.push({ type: 'create_sequence', config });
      }
    }

    // Get all existing tables
    const existingTables = await this.getExistingTables();
    const modelTables = new Set(this.schemaRegistry.keys());

    // Find tables to create
    for (const [tableName, schema] of this.schemaRegistry.entries()) {
      const tableKey = schema.schema && schema.schema !== 'public' ? `${schema.schema}.${tableName}` : tableName;
      if (!existingTables.has(tableKey)) {
        operations.push({ type: 'create_table', tableName, schema });
      }
    }

    // Foreign keys to add go after EVERY table's index operations: one may reference a unique
    // index of a table that comes later in the registry (a migration file scaffolded from
    // this list runs it in this order).
    const foreignKeyOperations: MigrationOperation[] = [];

    // Compare columns for existing tables — except an externally managed one, whose
    // owner decides its shape: it is created above when missing, never altered.
    for (const [tableName, schema] of this.schemaRegistry.entries()) {
      const tableKey = schema.schema && schema.schema !== 'public' ? `${schema.schema}.${tableName}` : tableName;
      if (existingTables.has(tableKey) && !schema.externallyManaged) {
        const existingColumns = await this.getExistingColumns(tableName, schema.schema);
        const modelColumns = new Map<string, ColumnConfig>();

        // Build model columns map
        for (const [colKey, colBuilder] of Object.entries(schema.columns)) {
          const config = (colBuilder as any).build();
          modelColumns.set(config.name, config);
        }

        // Find columns to add
        for (const [colName, config] of modelColumns.entries()) {
          if (!existingColumns.has(colName)) {
            operations.push({ type: 'add_column', tableName, schema: schema.schema, columnName: colName, config });
          }
        }

        // Find columns to alter
        for (const [colName, dbInfo] of existingColumns.entries()) {
          const modelConfig = modelColumns.get(colName);
          if (modelConfig && this.needsAlter(dbInfo, modelConfig)) {
            operations.push({ type: 'alter_column', tableName, schema: schema.schema, columnName: colName, from: dbInfo, to: modelConfig });
          }
        }

        // Compare indexes
        const existingIndexes = await this.getExistingIndexes(tableName, schema.schema);
        const modelIndexes = schema.indexes || [];

        // Find indexes to create, and collect same-named indexes whose
        // definition LOOKS changed (fast string comparison) as candidates for an
        // authoritative confirmation pass below.
        const recreateCandidates: IndexChangeCandidate[] = [];
        for (const modelIndex of modelIndexes) {
          const dbIndex = existingIndexes.find(d => d.index_name === modelIndex.name);
          if (!dbIndex) {
            operations.push({ type: 'create_index', ...this.indexOperationFields(tableName, schema.schema, modelIndex) });
          } else if (!dbIndex.is_valid) {
            // An INVALID index is MISSING — PostgreSQL never reads it, and CREATE INDEX … IF NOT EXISTS skips it —
            // so it is rebuilt from the model whatever recreateChangedIndexes says (a changed definition comes
            // with the rebuild), unless it must be left alone (leaveInvalidIndexAlone).
            const warning = await this.leaveInvalidIndexAlone(dbIndex, tableName, schema.schema);
            if (warning) {
              this.logger(warning, 'warn');
            } else {
              operations.push({ type: 'repair_index', ...this.indexOperationFields(tableName, schema.schema, modelIndex), previousDef: dbIndex.canonical_def });
            }
          } else if (this.recreateChangedIndexes) {
            const comparison = compareIndexDefinition(dbIndex.canonical_def, modelIndex);
            // `needsConfirmation`: equal only because a model CAST(…) was folded away — an added or moved cast
            // is invisible to the fast pass, so the mirror comparison below decides (it recreates nothing
            // that PostgreSQL deparses identically).
            if (comparison.changed || comparison.needsConfirmation) {
              recreateCandidates.push({
                modelIndex,
                dbDef: dbIndex.canonical_def,
                reason: comparison.reason ?? 'expression spelled with CAST(…) differs from the stored definition (confirmed against PostgreSQL)',
              });
            }
          }
        }

        // Authoritative confirmation: rebuild each candidate on an empty mirror
        // table and compare PostgreSQL's own canonical definitions, so an index
        // is recreated ONLY when its definition genuinely differs — never merely
        // because the model's SQL is spelled differently than PostgreSQL stores
        // it. Anything uncertain is left untouched (no needless rebuild).
        if (recreateCandidates.length > 0) {
          const qualifiedTable = this.getQualifiedTableName(tableName, schema.schema);
          const confirmed = await this.confirmIndexChanges(qualifiedTable, recreateCandidates);
          for (const cand of confirmed) {
            operations.push({
              type: 'recreate_index',
              ...this.indexOperationFields(tableName, schema.schema, cand.modelIndex),
              reason: cand.reason,
              previousDef: cand.dbDef,
            });
          }
        }

        // Compare extended-statistics objects — by NAME only (create missing;
        // never drop or rebuild — rename an object to change its definition).
        const existingStatistics = await this.getExistingStatistics(tableName, schema.schema);
        for (const modelStatistics of schema.statistics || []) {
          if (!existingStatistics.includes(modelStatistics.name)) {
            operations.push({
              type: 'create_statistics',
              tableName,
              schema: schema.schema,
              statisticsName: modelStatistics.name,
              expressions: modelStatistics.expressions,
              kinds: modelStatistics.kinds,
            });
          }
        }

        // Compare CHECK constraints — by NAME only (create missing; never
        // drop or rebuild — rename a constraint to change its definition).
        if ((schema.checkConstraints || []).length > 0) {
          const existingCheckConstraints = await this.getExistingCheckConstraints(tableName, schema.schema);
          for (const modelCheck of schema.checkConstraints || []) {
            if (!existingCheckConstraints.includes(modelCheck.name)) {
              operations.push({
                type: 'create_check_constraint',
                tableName,
                schema: schema.schema,
                constraintName: modelCheck.name,
                expression: modelCheck.expression,
              });
            }
          }
        }

        // Compare foreign key constraints
        const existingForeignKeys = await this.getExistingForeignKeys(tableName, schema.schema);
        const modelForeignKeys = schema.foreignKeys || [];

        // Find foreign keys to create
        for (const modelFk of modelForeignKeys) {
          const exists = existingForeignKeys.some(dbFk =>
            dbFk.constraint_name === modelFk.name
          );
          if (!exists) {
            foreignKeyOperations.push({
              type: 'create_foreign_key',
              tableName,
              schema: schema.schema,
              constraint: modelFk
            });
          }
        }
      }
    }

    operations.push(...foreignKeyOperations);

    // Database-level settings declared via `model.hasDbSetting(...)` —
    // converge-only (missing or drifted values; undeclared keys untouched).
    for (const settingOp of await this.analyzeDatabaseSettings()) {
      operations.push(settingOp);
    }

    // Model-managed views — planned AFTER every table operation, because a column
    // change forces them out of the way. Drops go FIRST (a file scaffold runs them
    // before its ALTERs), creates go LAST.
    const viewPlan = await this.analyzeViews(operations);
    operations.unshift(...viewPlan.drops);
    operations.push(...viewPlan.creates);

    return operations;
  }

  /**
   * The marker comment of every existing view in the schemas the model's views
   * live in, keyed `schema.name`. `null` = the view exists without a comment.
   */
  private async getExistingViewMarkers(): Promise<Map<string, string | null>> {
    const markers = new Map<string, string | null>();
    const schemas = new Set(this.views.map(view => view.schema ?? 'public'));
    for (const schemaName of schemas) {
      const result = await this.client.query(
        `SELECT c.relname AS name, obj_description(c.oid, 'pg_class') AS marker
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind = 'v' AND n.nspname = $1`,
        [schemaName]
      );
      for (const row of result.rows) {
        markers.set(`${schemaName}.${row.name}`, row.marker ?? null);
      }
    }
    return markers;
  }

  /**
   * Plan the model-managed views: create a missing one; drop + re-create one
   * whose marker differs from the model's definition; and when the plan alters,
   * drops or retypes a column or table, drop + re-create EVERY existing managed
   * view — PostgreSQL refuses `ALTER COLUMN … TYPE` / `DROP COLUMN` under a
   * dependent view, `migrate()` runs without a transaction, and the in-memory
   * engine has no `pg_depend`, so "drop all, recreate all" replaces dependency
   * tracking. For the same reason a view that is DROPPED takes every view
   * declared after it along (a view is declared after the views it reads, and
   * PostgreSQL refuses to drop a view another one depends on). Drops in reverse
   * declaration order, creates in declaration order.
   */
  private async analyzeViews(tableOperations: MigrationOperation[]): Promise<{ drops: MigrationOperation[]; creates: MigrationOperation[] }> {
    if (this.views.length === 0) {
      return { drops: [], creates: [] };
    }
    const existing = await this.getExistingViewMarkers();
    let dropAllFromHere = tableOperations.some(op =>
      op.type === 'alter_column' || op.type === 'drop_column' || op.type === 'drop_table');
    const drops: MigrationOperation[] = [];
    const creates: MigrationOperation[] = [];
    for (const view of this.views) {
      const key = `${view.schema ?? 'public'}.${view.name}`;
      const exists = existing.has(key);
      const stale = !exists || dropAllFromHere || existing.get(key) !== viewMarker(view.definition);
      if (exists && stale) {
        drops.push({ type: 'drop_view', viewName: view.name, schema: view.schema });
        dropAllFromHere = true;
      }
      if (stale) {
        creates.push({ type: 'create_view', viewName: view.name, schema: view.schema, definition: view.definition });
      }
    }
    return { drops: drops.reverse(), creates };
  }

  /** `ensureCreated()` half: (re)create every model-managed view. */
  private async createViews(): Promise<void> {
    for (const view of [...this.views].reverse()) {
      await this.client.query(buildDropViewStatement(view));
    }
    for (const view of this.views) {
      await this.executeCreateView(view);
    }
  }

  private async executeCreateView(view: ViewSqlSpec): Promise<void> {
    this.logger(`  Creating view ${qualifiedViewName(view)}...`);
    for (const statement of buildCreateViewStatements(view)) {
      await this.client.query(statement);
    }
    this.logger(`  ✓ View ${qualifiedViewName(view)} created\n`);
  }

  /**
   * Perform automatic migration - analyze and apply changes
   *
   * Tables are created first without foreign keys, then foreign keys are added
   * in a second pass. This ensures all referenced tables exist before FK constraints
   * are created.
   */
  async migrate(): Promise<void> {
    try {
      // Run pre-migration hook before any analysis or schema changes
      await this.runPreMigrationHook();

      // Ensure search_normalize support exists before any ixNormalized indexes
      // are (re)built in phase 3. Idempotent, so safe to run every migration.
      await this.ensureSearchNormalizeSupport();

      const operations = await this.analyze();

      if (operations.length === 0) {
        this.logger('✓ Database schema is already in sync with model\n');
        return;
      }

      // Separate operations into phases:
      // Phase 1: Schema, enum, table creation (without FKs), column additions
      // Phase 2: Unique index builds (created or recreated), then foreign key constraints (an FK may reference one)
      // Phase 3: Other indexes and other operations
      // Phase 4: Repairs of INVALID indexes
      const phase1Ops: MigrationOperation[] = [];
      const phase2Ops: MigrationOperation[] = [];
      const phase3Ops: MigrationOperation[] = [];
      // Views that would stand in the way of phase 1's column changes go FIRST;
      // views are created LAST, over the tables the phases shaped.
      const viewDropOps: MigrationOperation[] = [];
      const viewCreateOps: MigrationOperation[] = [];
      // Repairs run after everything else, each on its own: one that fails (a unique index
      // still over duplicate rows) leaves the rest of the migration done, not half done.
      const repairOps: RepairIndexOperation[] = [];
      // Index builds whose result is UNIQUE — a new unique index, or an index recreated as unique — open phase 2,
      // before the foreign keys: a foreign key may reference one (a composite key over `(id, kind)`, say;
      // PostgreSQL refuses the FK until a unique index covers exactly its referenced columns). Every other index
      // operation stays in phase 3. One pass, no per-index query.
      const uniqueIndexOps: MigrationOperation[] = [];
      const pushIndexPhaseOp = (op: MigrationOperation): void => {
        if ((op.type === 'create_index' || op.type === 'recreate_index') && op.isUnique) {
          uniqueIndexOps.push(op);
        } else {
          phase3Ops.push(op);
        }
      };

      // Track which tables are being created so we can add their FKs later
      const tablesToCreate = new Set<string>();

      for (const op of operations) {
        if (op.type === 'drop_view') {
          viewDropOps.push(op);
        } else if (op.type === 'repair_index') {
          repairOps.push(op);
        } else if (op.type === 'create_view') {
          viewCreateOps.push(op);
        } else if (op.type === 'create_schema' || op.type === 'create_collation' || op.type === 'create_enum' || op.type === 'add_enum_value' || op.type === 'create_sequence') {
          phase1Ops.push(op);
        } else if (op.type === 'create_table') {
          phase1Ops.push(op);
          tablesToCreate.add(op.tableName);
        } else if (op.type === 'add_column' || op.type === 'drop_column' || op.type === 'alter_column') {
          phase1Ops.push(op);
        } else if (op.type === 'create_foreign_key') {
          phase2Ops.push(op);
        } else if (op.type === 'drop_table' || op.type === 'drop_foreign_key') {
          // Destructive operations go first (before creating new things that might conflict)
          phase1Ops.unshift(op);
        } else {
          pushIndexPhaseOp(op);
        }
      }

      // For newly created tables, we need to add their FK constraints in phase 2
      // and their indexes in phase 3
      // Extract FK and index operations from create_table schemas
      for (const tableName of tablesToCreate) {
        const schema = this.schemaRegistry.get(tableName);
        if (schema) {
          const foreignKeys = schema.foreignKeys || [];
          for (const fk of foreignKeys) {
            phase2Ops.push({
              type: 'create_foreign_key',
              tableName,
              schema: schema.schema,
              constraint: fk
            });
          }

          // Also check column-level references
          const addedFkColumns = new Set(foreignKeys.flatMap(fk => fk.columns));
          for (const [_, colBuilder] of Object.entries(schema.columns)) {
            const config = (colBuilder as any).build();
            if (config.references && !addedFkColumns.has(config.name)) {
              phase2Ops.push({
                type: 'create_foreign_key',
                tableName,
                schema: schema.schema,
                constraint: {
                  name: `fk_${tableName}_${config.name}`,
                  columns: [config.name],
                  referencedTable: config.references.table,
                  referencedColumns: [config.references.column]
                }
              });
            }
          }

          // Add indexes for newly created tables to phase 3
          const indexes = schema.indexes || [];
          for (const index of indexes) {
            pushIndexPhaseOp({ type: 'create_index', ...this.indexOperationFields(tableName, schema.schema, index) });
          }

          // Add CHECK constraints for newly created tables to phase 3
          for (const check of schema.checkConstraints || []) {
            phase3Ops.push({
              type: 'create_check_constraint',
              tableName,
              schema: schema.schema,
              constraintName: check.name,
              expression: check.expression,
            });
          }
        }
      }

      phase2Ops.unshift(...uniqueIndexOps);

      const totalOps = viewDropOps.length + phase1Ops.length + phase2Ops.length + phase3Ops.length + viewCreateOps.length + repairOps.length;
      this.logger(`📋 Found ${totalOps} operations to perform:\n`);

      // Show all operations, in the order they run
      let opNum = 1;
      for (const op of [...viewDropOps, ...phase1Ops, ...phase2Ops, ...phase3Ops, ...viewCreateOps, ...repairOps]) {
        this.logger(`${opNum++}. ${this.describeOperation(op)}`);
      }
      this.logger('');

      if (viewDropOps.length > 0) {
        this.logger('🪟 Dropping model-managed views (re-created last)...\n');
        for (const operation of viewDropOps) {
          await this.executeOperation(operation);
        }
      }

      // Phase 1: Create schemas, enums, tables (without FKs), column changes
      if (phase1Ops.length > 0) {
        this.logger('📦 Phase 1: Creating schemas, enums, and tables...\n');
        for (const operation of phase1Ops) {
          await this.executeOperation(operation, { skipForeignKeys: tablesToCreate.has((operation as any).tableName) });
        }
      }

      // Phase 2: Add foreign key constraints
      if (phase2Ops.length > 0) {
        this.logger('🔗 Phase 2: Adding unique indexes and foreign key constraints...\n');
        for (const operation of phase2Ops) {
          await this.executeOperation(operation);
        }
      }

      // Phase 3: Create indexes and other operations
      if (phase3Ops.length > 0) {
        this.logger('📇 Phase 3: Creating indexes...\n');
        for (const operation of phase3Ops) {
          await this.executeOperation(operation);
        }
      }

      // Views last — they read the tables the phases above just shaped.
      if (viewCreateOps.length > 0) {
        this.logger('🪟 Creating model-managed views...\n');
        for (const operation of viewCreateOps) {
          await this.executeOperation(operation);
        }
      }

      // Phase 4: repairs, each on its own — their failures are thrown together, at the very end
      const repairFailures: IndexRepairFailure[] = [];
      if (repairOps.length > 0) {
        this.logger('🩹 Phase 4: Repairing INVALID indexes...\n');
        for (const operation of repairOps) {
          const failure = await this.executeRepairIndex(operation);
          if (failure) {
            repairFailures.push(failure);
          }
        }
      }

      this.logger(repairFailures.length === 0
        ? '\n✓ Migration completed successfully\n'
        : `\n⚠ Migration completed, except the repair of ${repairFailures.length} INVALID index${repairFailures.length === 1 ? '' : 'es'}\n`);

      // Execute post-migration hook if provided
      if (this.postMigrationHook) {
        if (this.logQueries) {
          this.logger('Executing post-migration scripts...\n');
        }
        await this.postMigrationHook(this.client);
        if (this.logQueries) {
          this.logger('✓ Post-migration scripts completed\n');
        }
      }

      if (repairFailures.length > 0) {
        throw new IndexRepairError(repairFailures);
      }
    } finally {
      this.closeReadlineInterface();
    }
  }

  /**
   * Execute a single migration operation
   */
  private async executeOperation(
    operation: MigrationOperation,
    options?: { skipForeignKeys?: boolean }
  ): Promise<void> {
    switch (operation.type) {
      case 'create_schema':
        await this.executeCreateSchema(operation.schemaName);
        break;

      case 'create_collation':
        await this.executeCreateCollation(operation.collation);
        break;

      case 'create_enum':
        await this.executeCreateEnum(operation.enumName, operation.values);
        break;

      case 'add_enum_value':
        await this.executeAddEnumValues(operation.enumName, operation.values);
        break;

      case 'create_sequence':
        await this.executeCreateSequence(operation.config);
        break;

      case 'create_table':
        await this.createTable(operation.tableName, operation.schema, { skipForeignKeys: options?.skipForeignKeys });
        break;

      case 'drop_table':
        if (await this.confirm(`Drop table "${operation.tableName}"? This will DELETE ALL DATA in the table.`)) {
          await this.executeDropTable(operation.tableName);
        } else {
          this.logger(`  ⊘ Skipped dropping table "${operation.tableName}"\n`, 'warn');
        }
        break;

      case 'add_column':
        await this.executeAddColumn(operation.tableName, operation.columnName, operation.config, operation.schema);
        break;

      case 'drop_column':
        if (await this.confirm(`Drop column "${operation.tableName}"."${operation.columnName}"? This will DELETE ALL DATA in the column.`)) {
          await this.executeDropColumn(operation.tableName, operation.columnName, operation.schema);
        } else {
          this.logger(`  ⊘ Skipped dropping column "${operation.tableName}"."${operation.columnName}"\n`, 'warn');
        }
        break;

      case 'alter_column':
        await this.executeAlterColumn(operation.tableName, operation.columnName, operation.from, operation.to, operation.schema);
        break;

      case 'create_index':
        await this.executeCreateIndex(operation.tableName, DbSchemaManager.indexSpecOf(operation), operation.schema);
        break;

      case 'recreate_index':
        await this.executeRecreateIndex(operation);
        break;

      case 'repair_index': {
        // migrate() runs repairs in a phase of their own; alone, a failure is thrown at once
        const failure = await this.executeRepairIndex(operation);
        if (failure) {
          throw new IndexRepairError([failure]);
        }
        break;
      }

      case 'drop_index':
        if (await this.confirm(`Drop index "${operation.indexName}"?`)) {
          await this.executeDropIndex(operation.indexName, operation.schema);
        } else {
          this.logger(`  ⊘ Skipped dropping index "${operation.indexName}"\n`, 'warn');
        }
        break;

      case 'create_statistics':
        await this.executeCreateStatistics(operation.tableName, {
          name: operation.statisticsName,
          expressions: operation.expressions,
          kinds: operation.kinds,
        }, operation.schema);
        break;

      case 'create_check_constraint':
        await this.executeCreateCheckConstraint(operation.tableName, {
          name: operation.constraintName,
          expression: operation.expression,
        }, operation.schema);
        break;

      case 'set_database_setting':
        await this.executeSetDatabaseSetting(operation);
        break;

      case 'create_foreign_key':
        await this.executeCreateForeignKey(operation.tableName, operation.constraint, operation.schema);
        break;

      case 'drop_foreign_key':
        if (await this.confirm(`Drop foreign key "${operation.constraintName}"?`)) {
          await this.executeDropForeignKey(operation.tableName, operation.constraintName, operation.schema);
        } else {
          this.logger(`  ⊘ Skipped dropping foreign key "${operation.constraintName}"\n`, 'warn');
        }
        break;

      case 'drop_view':
        await this.client.query(buildDropViewStatement({ name: operation.viewName, schema: operation.schema }));
        break;

      case 'create_view':
        await this.executeCreateView({ name: operation.viewName, schema: operation.schema, definition: operation.definition });
        break;
    }
  }

  /**
   * Execute create schema
   */
  private async executeCreateSchema(schemaName: string): Promise<void> {
    this.logger(`  Creating schema "${schemaName}"...`);
    await this.client.query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);
    this.logger(`  ✓ Schema "${schemaName}" created\n`);
  }

  /**
   * Execute create enum
   */
  private async executeCreateCollation(collation: CollationDefinition): Promise<void> {
    this.logger(`  Creating collation "${collation.name}"...`);
    const deterministic = collation.deterministic ? 'true' : 'false';
    await this.client.query(`CREATE COLLATION IF NOT EXISTS "${collation.name}" (provider = '${collation.provider}', locale = '${collation.locale}', deterministic = ${deterministic})`);
    this.logger(`  ✓ Collation "${collation.name}" created\n`);
  }

  private async executeCreateEnum(enumName: string, values: readonly string[]): Promise<void> {
    this.logger(`  Creating ENUM type "${enumName}"...`);
    const valueList = values.map(v => `'${v}'`).join(', ');
    await this.client.query(`CREATE TYPE "${enumName}" AS ENUM (${valueList})`);
    this.logger(`  ✓ ENUM type "${enumName}" created\n`);
  }

  private async executeAddEnumValues(enumName: string, values: string[]): Promise<void> {
    // Each ADD VALUE is its own statement (PostgreSQL only accepts one new label per
    // ALTER TYPE). IF NOT EXISTS keeps it idempotent and safe under concurrent migrations;
    // values are appended at the end of the enum. Run in autocommit (the migrate() phases
    // are not wrapped in a transaction), so each added label is usable by later operations.
    for (const value of values) {
      this.logger(`  Adding value '${value}' to ENUM "${enumName}"...`);
      await this.client.query(`ALTER TYPE "${enumName}" ADD VALUE IF NOT EXISTS '${value}'`);
      this.logger(`  ✓ Value '${value}' added to ENUM "${enumName}"\n`);
    }
  }

  /**
   * Execute create sequence
   */
  private async executeCreateSequence(config: SequenceConfig): Promise<void> {
    const qualifiedName = qualifiedSequenceName(config);

    this.logger(`  Creating sequence ${qualifiedName}...`);

    // Build CREATE SEQUENCE statement
    const createSQL = renderCreateSequenceStatement(config);

    await this.client.query(createSQL);
    this.logger(`  ✓ Sequence ${qualifiedName} created\n`);
  }

  /**
   * Execute drop table
   */
  private async executeDropTable(tableName: string): Promise<void> {
    this.logger(`  Dropping table "${tableName}"...`);
    await this.client.query(`DROP TABLE "${tableName}" CASCADE`);
    this.logger(`  ✓ Table "${tableName}" dropped\n`);
  }

  /**
   * Execute add column
   */
  private async executeAddColumn(tableName: string, columnName: string, config: ColumnConfig, schema?: string): Promise<void> {
    const qualifiedTableName = this.getQualifiedTableName(tableName, schema);
    this.logger(`  Adding column ${qualifiedTableName}."${columnName}"...`);

    let def = `${config.type}`;

    if (config.length) {
      def += `(${config.length})`;
    } else if (config.precision && config.scale) {
      def += `(${config.precision}, ${config.scale})`;
    } else if (config.precision) {
      def += `(${config.precision})`;
    }

    if (config.collation) {
      def += ` COLLATE "${config.collation}"`;
    }

    if (!config.nullable) {
      def += ' NOT NULL';
    }

    if (config.unique) {
      def += ' UNIQUE';
    }

    if (config.default !== undefined) {
      def += ` DEFAULT ${this.formatDefaultValue(config.default)}`;
    }

    const sql = `ALTER TABLE ${qualifiedTableName} ADD COLUMN "${columnName}" ${def}`;
    await this.client.query(sql);
    this.logger(`  ✓ Column ${qualifiedTableName}."${columnName}" added\n`);
  }

  /**
   * Execute drop column
   */
  private async executeDropColumn(tableName: string, columnName: string, schema?: string): Promise<void> {
    const qualifiedTableName = this.getQualifiedTableName(tableName, schema);
    this.logger(`  Dropping column ${qualifiedTableName}."${columnName}"...`);
    await this.client.query(`ALTER TABLE ${qualifiedTableName} DROP COLUMN "${columnName}"`);
    this.logger(`  ✓ Column ${qualifiedTableName}."${columnName}" dropped\n`);
  }

  /**
   * Execute alter column
   */
  private async executeAlterColumn(tableName: string, columnName: string, from: DbColumnInfo, to: ColumnConfig, schema?: string): Promise<void> {
    const qualifiedTableName = this.getQualifiedTableName(tableName, schema);
    this.logger(`  Altering column ${qualifiedTableName}."${columnName}"...`);
    this.logger(`    From: ${this.describeDbColumn(from)}`);
    this.logger(`    To:   ${this.describeModelColumn(to)}`);

    // PostgreSQL requires separate ALTER COLUMN commands for different changes

    // Change type if needed - resolve ARRAY/USER-DEFINED via udt_name before normalizing
    const fromType = this.normalizeType(this.resolveDbType(from));
    const toType = this.normalizeType(to.type);
    if (fromType !== toType) {
      const typeDef = this.buildTypeDefinition(to);
      await this.client.query(`ALTER TABLE ${qualifiedTableName} ALTER COLUMN "${columnName}" TYPE ${typeDef} USING "${columnName}"::${typeDef}`);
      this.logger(`    ✓ Type changed from ${fromType} to ${toType}`);
    }

    // Change nullability if needed
    const fromNullable = from.is_nullable === 'YES';
    const toNullable = to.nullable;
    if (fromNullable !== toNullable) {
      if (toNullable) {
        await this.client.query(`ALTER TABLE ${qualifiedTableName} ALTER COLUMN "${columnName}" DROP NOT NULL`);
        this.logger(`    ✓ Nullability changed to NULLABLE`);
      } else {
        await this.client.query(`ALTER TABLE ${qualifiedTableName} ALTER COLUMN "${columnName}" SET NOT NULL`);
        this.logger(`    ✓ Nullability changed to NOT NULL`);
      }
    }

    // Change collation if needed
    const fromCollation = from.collation_name;
    const toCollation = to.collation || null;
    if (toCollation && fromCollation !== toCollation) {
      const typeDef = this.buildTypeDefinition(to);
      await this.client.query(`ALTER TABLE ${qualifiedTableName} ALTER COLUMN "${columnName}" TYPE ${typeDef} COLLATE "${toCollation}"`);
      this.logger(`    ✓ Collation changed to "${toCollation}"`);
    }

    // Change default if needed
    const fromDefault = from.column_default;
    const toDefault = to.default !== undefined ? this.formatDefaultValue(to.default) : null;
    if (fromDefault !== toDefault) {
      if (toDefault !== null) {
        await this.client.query(`ALTER TABLE ${qualifiedTableName} ALTER COLUMN "${columnName}" SET DEFAULT ${toDefault}`);
        this.logger(`    ✓ Default changed to ${toDefault}`);
      } else {
        await this.client.query(`ALTER TABLE ${qualifiedTableName} ALTER COLUMN "${columnName}" DROP DEFAULT`);
        this.logger(`    ✓ Default removed`);
      }
    }

    this.logger(`  ✓ Column ${qualifiedTableName}."${columnName}" altered\n`);
  }

  /**
   * Execute create index
   */
  private static readonly VALID_INDEX_METHODS: ReadonlySet<string> = new Set(['btree', 'gin', 'gist', 'hash', 'brin', 'spgist']);
  private static readonly VALID_OPERATOR_CLASS = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
  /** Access methods whose indexes can store INCLUDE (non-key) columns. */
  private static readonly INCLUDE_INDEX_METHODS: ReadonlySet<string> = new Set(['btree', 'gist', 'spgist']);

  /** Refuse a model index PostgreSQL cannot build — before anything is created, or dropped to make way for it. */
  private static validateIndexSpec(index: IndexSpec): void {
    if (index.include && index.include.length > 0 && index.using && !DbSchemaManager.INCLUDE_INDEX_METHODS.has(index.using)) {
      throw new Error(`Index "${index.name}" cannot use INCLUDE with USING ${index.using}: PostgreSQL stores INCLUDE columns only in ${[...DbSchemaManager.INCLUDE_INDEX_METHODS].join(', ')} indexes. Drop .include() or pick one of those methods.`);
    }
    if (index.using && !DbSchemaManager.VALID_INDEX_METHODS.has(index.using)) {
      throw new Error(`Invalid index method: "${index.using}". Must be one of: ${[...DbSchemaManager.VALID_INDEX_METHODS].join(', ')}`);
    }
    if (index.operatorClass && !DbSchemaManager.VALID_OPERATOR_CLASS.test(index.operatorClass)) {
      throw new Error(`Invalid operator class: "${index.operatorClass}". Must be a valid PostgreSQL identifier.`);
    }
    if (index.isUnique && index.using === 'gin') {
      throw new Error(`Index "${index.name}" cannot be both UNIQUE and a GIN index. GIN does not support unique constraints — drop .isUnique() or remove the GIN option (e.g. \`ixNormalized(col, { gin: true })\`).`);
    }
  }

  private async executeCreateIndex(tableName: string, index: IndexSpec, schema?: string): Promise<void> {
    DbSchemaManager.validateIndexSpec(index);

    const uniqueStr = index.isUnique ? 'UNIQUE ' : '';
    const useConcurrent = index.concurrent || this.concurrentIndexes;
    const concurrentStr = useConcurrent ? 'CONCURRENTLY ' : '';
    const qualifiedTableName = this.getQualifiedTableName(tableName, schema);
    this.logger(`  Creating ${uniqueStr}${concurrentStr}index "${index.name}" on ${qualifiedTableName}...`);

    const sql = buildCreateIndexStatement(index, qualifiedTableName, {
      concurrent: useConcurrent,
      ifNotExists: true,
    });

    await this.client.query(sql);
    this.logger(`  ✓ ${uniqueStr}${concurrentStr}Index "${index.name}" created\n`);
  }

  /**
   * Recreate an index whose definition changed while its name stayed the same (`recreate_index`): drop the existing
   * one, then create it from the model. Both use `CONCURRENTLY` when the index opted into it (`.concurrent()` or the
   * schema manager's `concurrentIndexes` option), making the change non-blocking — outside a transaction; otherwise
   * it is a plain (briefly locking) recreate. The model index is validated first, so an invalid one never costs the
   * existing index.
   */
  private async executeRecreateIndex(operation: Extract<MigrationOperation, { type: 'recreate_index' }>): Promise<void> {
    const spec = DbSchemaManager.indexSpecOf(operation);
    DbSchemaManager.validateIndexSpec(spec);
    const useConcurrent = operation.concurrent || this.concurrentIndexes;

    this.logger(`  Recreating index "${operation.indexName}"${operation.reason ? ` (changed: ${operation.reason})` : ''}...\n`);

    // A foreign key may rest on the existing index — only a UNIQUE one can carry one — and PostgreSQL refuses to
    // drop it then (2BP01). Those foreign keys are dropped and added back around the rebuild, all in ONE transaction:
    // either they end up on the new index or (it no longer covers their key: 42830) nothing changed at all.
    const previouslyUnique = operation.previousDef === undefined || /^CREATE UNIQUE /i.test(operation.previousDef);
    const dependentForeignKeys = previouslyUnique ? await this.getForeignKeysOnIndex(operation.indexName, operation.schema) : [];
    if (dependentForeignKeys.length > 0) {
      const names = dependentForeignKeys.map(fk => `"${fk.constraint_name}"`).join(', ');
      if (useConcurrent) {
        this.logger(`    (blocking recreate: foreign key${dependentForeignKeys.length === 1 ? '' : 's'} ${names} rest on the index — PostgreSQL drops it only with them, so they are moved over in one transaction)\n`, 'warn');
      }
      await this.client.transaction(async query => {
        for (const fk of dependentForeignKeys) {
          await query(`ALTER TABLE ${this.getQualifiedTableName(fk.table_name, fk.table_schema)} DROP CONSTRAINT "${fk.constraint_name}"`);
        }
        await query(buildDropIndexStatement(this.qualifiedIndexName(operation.indexName, operation.schema), { concurrent: false, ifExists: true }));
        await query(buildCreateIndexStatement(spec, this.getQualifiedTableName(operation.tableName, operation.schema), { concurrent: false, ifNotExists: false }));
        for (const fk of dependentForeignKeys) {
          await query(`ALTER TABLE ${this.getQualifiedTableName(fk.table_name, fk.table_schema)} ADD CONSTRAINT "${fk.constraint_name}" ${fk.definition}`);
        }
      });
      this.logger(`  ✓ ${spec.isUnique ? 'UNIQUE ' : ''}Index "${operation.indexName}" recreated, foreign key${dependentForeignKeys.length === 1 ? '' : 's'} ${names} kept on it\n`);
      return;
    }

    if (!useConcurrent) {
      this.logger(`    (blocking recreate — enable concurrentIndexes or .concurrent() for non-blocking)\n`, 'warn');
    }

    await this.client.query(buildDropIndexStatement(this.qualifiedIndexName(operation.indexName, operation.schema), {
      concurrent: useConcurrent,
      ifExists: true,
    }));
    // Reuse executeCreateIndex for concurrent + IF NOT EXISTS.
    await this.executeCreateIndex(operation.tableName, spec, operation.schema);
  }

  /**
   * Repair an INVALID index — what a failed or cancelled CREATE INDEX CONCURRENTLY leaves behind, never used for reads
   * and skipped by every CREATE INDEX … IF NOT EXISTS — by building it again from the model. Returns the failure, or
   * null when the index was repaired or left alone; migrate() throws the failures together, after everything else.
   *
   * The model index is validated first. Then the repair reads the index again, as time may have passed since the plan:
   * one that is no longer INVALID (rebuilt or validated meanwhile), or that must now be left alone (an index build
   * running on its table, …: leaveInvalidIndexAlone), is left alone with a warning; one dropped meanwhile is created.
   *
   * - `.concurrent()` (or `concurrentIndexes`): `DROP INDEX CONCURRENTLY … IF EXISTS`, then `CREATE INDEX
   *   CONCURRENTLY … IF NOT EXISTS` — neither blocks writes. A build that fails leaves an INVALID index of its own
   *   under the name, which the next migration repairs again (or leaves alone, if it failed while validating a unique
   *   index: see leaveInvalidIndexAlone).
   * - otherwise the model's index is built first, under a temporary name (`<name>_lkgnew`), and swapped in only once
   *   built — DROP of the INVALID index and RENAME, in one transaction. The build blocks writes, as any CREATE INDEX;
   *   one that fails leaves nothing, so the INVALID index is as it was, and the next migration fails the same way.
   *
   * A rebuild that leaves the index INVALID or missing is a failure too. A repair is never retried.
   */
  private async executeRepairIndex(operation: RepairIndexOperation): Promise<IndexRepairFailure | null> {
    const spec = DbSchemaManager.indexSpecOf(operation);
    const table = this.getQualifiedTableName(operation.tableName, operation.schema);
    const failure = (cause: unknown, reason?: string) => IndexRepairError.failure(operation.indexName, operation.tableName, operation.schema, cause, reason);
    try {
      DbSchemaManager.validateIndexSpec(spec);

      const current = (await this.getExistingIndexes(operation.tableName, operation.schema)).find(index => index.index_name === operation.indexName);
      if (current?.is_valid) {
        this.logger(`  ⊘ Index "${operation.indexName}" on ${table} is no longer INVALID (rebuilt or validated since the migration was planned): left alone.\n`, 'warn');
        return null;
      }
      const warning = current ? await this.leaveInvalidIndexAlone(current, operation.tableName, operation.schema) : null;
      if (warning) {
        this.logger(warning, 'warn');
        return null;
      }

      this.logger(`  Repairing INVALID index "${operation.indexName}" on ${table}...\n`);
      const useConcurrent = operation.concurrent || this.concurrentIndexes;
      if (!useConcurrent) {
        this.logger(`    (blocking repair — enable concurrentIndexes or .concurrent() for non-blocking)\n`, 'warn');
      }
      if (useConcurrent) {
        await this.client.query(buildDropIndexStatement(this.qualifiedIndexName(operation.indexName, operation.schema), { concurrent: true, ifExists: true }));
        await this.executeCreateIndex(operation.tableName, spec, operation.schema);
      } else if (current) {
        await this.rebuildBeside(operation, spec);
      } else {
        // dropped since the plan: create it
        await this.executeCreateIndex(operation.tableName, spec, operation.schema);
      }

      const rebuilt = (await this.getExistingIndexes(operation.tableName, operation.schema)).find(index => index.index_name === operation.indexName);
      return rebuilt?.is_valid ? null : failure(undefined, `the index is ${rebuilt ? 'still INVALID' : 'missing'} after the rebuild`);
    } catch (error) {
      return failure(error);
    }
  }

  /**
   * The blocking repair: build the model's index beside the INVALID one under a temporary name, then — only once it is
   * built — drop the INVALID index and give the new one its name, in one transaction. A failed build leaves nothing
   * behind (a blocking CREATE INDEX is one statement); if the swap fails, the new index is dropped again.
   */
  private async rebuildBeside(operation: RepairIndexOperation, spec: IndexSpec): Promise<void> {
    const temporary = DbSchemaManager.repairBuildName(operation.indexName);
    const qualifiedTable = this.getQualifiedTableName(operation.tableName, operation.schema);
    const qualifiedTemporary = this.qualifiedIndexName(temporary, operation.schema);
    this.logger(`  Building ${spec.isUnique ? 'UNIQUE ' : ''}index "${temporary}" on ${qualifiedTable}, to replace "${operation.indexName}"...`);
    await this.client.query(buildCreateIndexStatement({ ...spec, name: temporary }, qualifiedTable, { concurrent: false, ifNotExists: false }));
    try {
      await this.client.transaction(async query => {
        await query(buildDropIndexStatement(this.qualifiedIndexName(operation.indexName, operation.schema), { concurrent: false, ifExists: true }));
        await query(`ALTER INDEX ${qualifiedTemporary} RENAME TO "${operation.indexName}"`);
      });
    } catch (error) {
      try {
        await this.client.query(buildDropIndexStatement(qualifiedTemporary, { concurrent: false, ifExists: true }));
      } catch {
        // the swap's error is the one to report
      }
      throw error;
    }
    this.logger(`  ✓ ${spec.isUnique ? 'UNIQUE ' : ''}Index "${operation.indexName}" rebuilt\n`);
  }

  /**
   * The name a blocking repair builds under: `<name>_lkgnew`, the name shortened by whole characters so that it fits
   * PostgreSQL's 63 bytes.
   */
  private static repairBuildName(indexName: string): string {
    const suffix = '_lkgnew';
    const encoder = new TextEncoder();
    const characters = Array.from(indexName);
    while (encoder.encode(characters.join('') + suffix).length > 63) {
      characters.pop();
    }

    return characters.join('') + suffix;
  }

  /**
   * Why an INVALID model index is left alone rather than repaired — the warning to log — or null to repair it:
   * - an index build is running on its table (the index's own concurrent build, a REINDEX CONCURRENTLY of it, or any
   *   other build, also one another role runs): dropping would wait behind the build and lock the table out, or
   *   deadlock with it;
   * - it is a partitioned index: INVALID by design until every partition has an attached valid index — PostgreSQL's
   *   online procedure (CREATE INDEX … ON ONLY, then each partition's index, attached one by one);
   * - a constraint requires it: PostgreSQL refuses to drop it;
   * - it is unique and still ready: it keeps rejecting duplicates, which dropping it to rebuild would stop.
   */
  private async leaveInvalidIndexAlone(index: DbIndexInfo, tableName: string, schema?: string): Promise<string | null> {
    const table = this.getQualifiedTableName(tableName, schema);
    const qualifiedIndex = this.qualifiedIndexName(index.index_name, schema);
    if (index.build_in_progress) {
      return `  ⊘ INVALID index "${index.index_name}" on ${table} left alone: an index is being built on ${table} (pg_stat_progress_create_index) — run the migration again once that build has finished.\n`;
    }
    if (index.is_partitioned) {
      const missing = await this.partitionsWithoutAttachedValidIndex(tableName, schema, index.index_name);
      return `  ⊘ INVALID partitioned index "${index.index_name}" on ${table} left alone: the migration never rebuilds a partitioned index — it turns valid once every partition has an attached valid index (partitions without one: ${missing.length > 0 ? missing.map(name => `"${name}"`).join(', ') : 'none'}); create those CONCURRENTLY and attach them with ALTER INDEX ${qualifiedIndex} ATTACH PARTITION.\n`;
    }
    if (index.required_by) {
      return `  ⊘ INVALID index "${index.index_name}" on ${table} left alone: constraint "${index.required_by.constraint}" on "${index.required_by.table}" requires it, so it cannot be dropped — rebuild it in place with REINDEX INDEX CONCURRENTLY ${qualifiedIndex}.\n`;
    }
    if (index.is_unique && index.is_ready) {
      return `  ⊘ INVALID unique index "${index.index_name}" on ${table} left alone: it is still ready (indisready), so it keeps rejecting duplicates, and dropping it to rebuild would stop that — rebuild it in place with REINDEX INDEX CONCURRENTLY ${qualifiedIndex} (remove duplicate rows first if that fails).\n`;
    }

    return null;
  }

  /** The partitions of a partitioned table without a valid index attached to its partitioned index `indexName`. */
  private async partitionsWithoutAttachedValidIndex(tableName: string, schema: string | undefined, indexName: string): Promise<string[]> {
    const result = await this.client.query(`
      SELECT c.relname
        FROM pg_inherits pt
        JOIN pg_class c ON c.oid = pt.inhrelid
       WHERE pt.inhparent = to_regclass($1)
         AND NOT EXISTS (
           SELECT 1 FROM pg_inherits pi JOIN pg_index x ON x.indexrelid = pi.inhrelid
            WHERE pi.inhparent = to_regclass($2) AND x.indrelid = c.oid AND x.indisvalid)
       ORDER BY c.relname
    `, [this.getQualifiedTableName(tableName, schema), this.qualifiedIndexName(indexName, schema)]);

    return result.rows.map(row => row.relname);
  }

  private qualifiedIndexName(indexName: string, schema?: string): string {
    return schema ? `"${schema}"."${indexName}"` : `"${indexName}"`;
  }

  /** A model index as the fields of the operation that creates, recreates or repairs it. */
  private indexOperationFields(tableName: string, schema: string | undefined, index: IndexDefinition) {
    return {
      tableName,
      schema,
      indexName: index.name,
      columns: index.columns,
      isUnique: index.isUnique,
      using: index.using,
      operatorClass: index.operatorClass,
      concurrent: index.concurrent,
      expressions: index.expressions,
      where: index.where,
      nullsNotDistinct: index.nullsNotDistinct,
      include: index.include,
    };
  }

  /** The index an index operation builds, as `executeCreateIndex` takes it. */
  private static indexSpecOf(operation: IndexOperation) {
    return {
      name: operation.indexName,
      columns: operation.columns,
      isUnique: operation.isUnique,
      using: operation.using,
      operatorClass: operation.operatorClass,
      concurrent: operation.concurrent,
      expressions: operation.expressions,
      where: operation.where,
      nullsNotDistinct: operation.nullsNotDistinct,
      include: operation.include,
    };
  }

  /**
   * Execute drop index
   */
  private async executeDropIndex(indexName: string, schema?: string): Promise<void> {
    const qualifiedIndexName = schema ? `"${schema}"."${indexName}"` : `"${indexName}"`;
    this.logger(`  Dropping index ${qualifiedIndexName}...`);
    await this.client.query(`DROP INDEX ${qualifiedIndexName}`);
    this.logger(`  ✓ Index ${qualifiedIndexName} dropped\n`);
  }

  /**
   * Create an extended-statistics object and immediately `ANALYZE` its table
   * so the statistics take effect without waiting for autovacuum. Idempotent
   * (`IF NOT EXISTS`), mirroring `executeCreateIndex`.
   */
  private async executeCreateStatistics(
    tableName: string,
    spec: { name: string; expressions: string[]; kinds?: Array<'ndistinct' | 'dependencies' | 'mcv'> },
    schema?: string
  ): Promise<void> {
    if (!spec.expressions || spec.expressions.length === 0) {
      throw new Error(`Statistics "${spec.name}" has no ON entries. Declare columns via the hasStatistics() selector and/or expressions via .withExpression().`);
    }
    if (spec.kinds && spec.kinds.length > 0 && spec.expressions.length < 2) {
      throw new Error(`Statistics "${spec.name}" sets kinds (${spec.kinds.join(', ')}) with a single ON entry. PostgreSQL rejects a kinds list on univariate expression statistics — add a second entry or drop .withKinds().`);
    }

    const qualifiedTableName = this.getQualifiedTableName(tableName, schema);
    this.logger(`  Creating statistics "${spec.name}" on ${qualifiedTableName}...`);

    await this.client.query(buildCreateStatisticsStatement(spec, qualifiedTableName, { ifNotExists: true }));
    // Populate the new statistics right away — plans depend on them, and the
    // per-table ANALYZE is cheap relative to a schema migration.
    await this.client.query(`ANALYZE ${qualifiedTableName}`);

    this.logger(`  ✓ Statistics "${spec.name}" created (table analyzed)\n`);
  }

  /**
   * Names of the extended-statistics objects defined on a table, resolved via
   * the table's namespace so the lookup is independent of search_path.
   */
  private async getExistingStatistics(tableName: string, schemaName?: string): Promise<string[]> {
    const result = await this.client.query(`
      SELECT s.stxname
      FROM pg_statistic_ext s
      JOIN pg_class c ON c.oid = s.stxrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1
        AND c.relname = $2
    `, [schemaName || 'public', tableName]);

    return result.rows.map((row: { stxname: string }) => row.stxname);
  }

  /**
   * Add a CHECK constraint, guarded by a fresh existence lookup (PostgreSQL
   * has no ADD CONSTRAINT IF NOT EXISTS) so replays stay idempotent.
   * PostgreSQL validates existing rows as part of the ALTER — a table holding
   * violating rows fails the statement loudly; backfill data first.
   */
  private async executeCreateCheckConstraint(
    tableName: string,
    spec: { name: string; expression: string },
    schema?: string
  ): Promise<void> {
    if (!spec.expression || spec.expression.trim().length === 0) {
      throw new Error(`Check constraint "${spec.name}" has no expression. Pass the raw SQL boolean expression as the second argument of hasCheckConstraint().`);
    }

    const existing = await this.getExistingCheckConstraints(tableName, schema);
    if (existing.includes(spec.name)) {
      return;
    }

    const qualifiedTableName = this.getQualifiedTableName(tableName, schema);
    this.logger(`  Adding check constraint "${spec.name}" to ${qualifiedTableName}...`);

    await this.client.query(buildAddCheckConstraintStatement(spec, qualifiedTableName));

    this.logger(`  ✓ Check constraint "${spec.name}" added
`);
  }

  /**
   * Names of the CHECK constraints (`contype = 'c'`) defined on a table,
   * resolved via the table's namespace so the lookup is independent of
   * search_path. Includes column NOT NULL-style checks PostgreSQL stores as
   * table constraints, which is fine — reconciliation only tests declared
   * names for membership.
   */
  private async getExistingCheckConstraints(tableName: string, schemaName?: string): Promise<string[]> {
    const result = await this.client.query(`
      SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1
        AND c.relname = $2
        AND con.contype = 'c'
    `, [schemaName || 'public', tableName]);

    return result.rows.map((row: { conname: string }) => row.conname);
  }

  /**
   * Execute create foreign key
   */
  private async executeCreateForeignKey(tableName: string, constraint: any, schema?: string): Promise<void> {
    const qualifiedTableName = this.getQualifiedTableName(tableName, schema);
    const referencedTableSchema = this.schemaRegistry?.get(constraint.referencedTable);
    const qualifiedReferencedTable = this.getQualifiedTableName(constraint.referencedTable, referencedTableSchema?.schema);

    this.logger(`  Creating foreign key constraint "${constraint.name}" on ${qualifiedTableName}...`);

    const columnList = constraint.columns.map((col: string) => `"${col}"`).join(', ');
    const refColumnList = constraint.referencedColumns.map((col: string) => `"${col}"`).join(', ');

    let sql = `ALTER TABLE ${qualifiedTableName} ADD CONSTRAINT "${constraint.name}" `;
    sql += `FOREIGN KEY (${columnList}) `;
    sql += `REFERENCES ${qualifiedReferencedTable} (${refColumnList})`;

    if (constraint.onDelete) {
      sql += ` ON DELETE ${constraint.onDelete.toUpperCase()}`;
    }

    if (constraint.onUpdate) {
      sql += ` ON UPDATE ${constraint.onUpdate.toUpperCase()}`;
    }

    await this.client.query(sql);
    this.logger(`  ✓ Foreign key constraint "${constraint.name}" created\n`);
  }

  /**
   * Execute drop foreign key
   */
  private async executeDropForeignKey(tableName: string, constraintName: string, schema?: string): Promise<void> {
    const qualifiedTableName = this.getQualifiedTableName(tableName, schema);
    this.logger(`  Dropping foreign key constraint "${constraintName}" from ${qualifiedTableName}...`);
    await this.client.query(`ALTER TABLE ${qualifiedTableName} DROP CONSTRAINT "${constraintName}"`);
    this.logger(`  ✓ Foreign key constraint "${constraintName}" dropped\n`);
  }

  /**
   * Get all existing tables in the database across all schemas used by the model.
   *
   * Read from `pg_class`, not `information_schema.tables`: the latter lists only the tables
   * the current role owns or holds a privilege on, so a table another role created without
   * granting this one anything — typically an externally managed one — looked MISSING, and
   * `migrate()` then planned its CREATE TABLE and every index of it against a table it may
   * not alter ("must be owner of table …"). `relkind` r / p is what information_schema calls
   * a BASE TABLE.
   */
  private async getExistingTables(): Promise<Map<string, true>> {
    // Collect all schemas used by the model
    const schemas = new Set<string>();
    for (const [, schema] of this.schemaRegistry.entries()) {
      schemas.add(schema.schema || 'public');
    }

    const tables = new Map<string, true>();
    for (const schemaName of schemas) {
      const result = await this.client.query(`
        SELECT c.relname AS table_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')
      `, [schemaName]);

      for (const row of result.rows) {
        // Use composite key for non-public schemas to avoid collisions
        const key = schemaName === 'public' ? row.table_name : `${schemaName}.${row.table_name}`;
        tables.set(key, true);
      }
    }
    return tables;
  }

  /**
   * Get all columns for a table
   */
  private async getExistingColumns(tableName: string, schemaName?: string): Promise<Map<string, DbColumnInfo>> {
    const result = await this.client.query<DbColumnInfo>(`
      SELECT
        column_name,
        data_type,
        udt_name,
        character_maximum_length,
        numeric_precision,
        numeric_scale,
        is_nullable,
        column_default,
        collation_name
      FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
      ORDER BY ordinal_position
    `, [schemaName || 'public', tableName]);

    const columns = new Map<string, DbColumnInfo>();
    for (const row of result.rows) {
      columns.set(row.column_name, row);
    }
    return columns;
  }

  /**
   * Get all indexes for a table
   */
  private async getExistingIndexes(tableName: string, schemaName?: string): Promise<DbIndexInfo[]> {
    // `pg_get_indexdef(oid, 0, true)` yields the canonical, pretty-printed
    // CREATE INDEX statement (no CONCURRENTLY / IF NOT EXISTS, redundant parens
    // stripped), which the signature comparison parses to detect changes.
    // `indisvalid` is false for an index a failed or cancelled CREATE INDEX
    // CONCURRENTLY left behind, and for one still being built. The column names
    // come as JSON, which every driver decodes to an array (pg returns a native
    // name[] as its literal text).
    const result = await this.client.query(`
      SELECT
        i.relname as index_name,
        pg_get_indexdef(i.oid, 0, true) as canonical_def,
        (
          SELECT COALESCE(json_agg(a.attname ORDER BY k.ord), '[]'::json)
          FROM unnest(ix.indkey) WITH ORDINALITY k(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
        ) as column_names,
        ix.indisvalid as is_valid,
        ix.indisready as is_ready,
        ix.indisunique as is_unique,
        i.relkind as relkind,
        (
          SELECT json_build_object('constraint', con.conname, 'table', ct.relname)
          FROM pg_constraint con
          JOIN pg_class ct ON ct.oid = con.conrelid
          WHERE con.conindid = ix.indexrelid
          ORDER BY con.contype = 'f', con.conname
          LIMIT 1
        ) as required_by,
        ix.indexrelid::text as index_oid,
        t.oid::text as table_oid
      FROM pg_index ix
      JOIN pg_class t ON t.oid = ix.indrelid
      JOIN pg_class i ON i.oid = ix.indexrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE
        n.nspname = $1
        AND t.relname = $2
        AND NOT ix.indisprimary
    `, [schemaName || 'public', tableName]);

    // only an explicit false is INVALID: an index is never rebuilt on a flag that could not be read
    const invalid = (row: { is_valid: unknown }) => row.is_valid === false;
    const builds = result.rows.some(invalid) ? await this.readIndexBuilds() : [];

    return result.rows.map(row => ({
      index_name: row.index_name,
      column_names: row.column_names,
      canonical_def: row.canonical_def,
      is_valid: !invalid(row),
      is_ready: row.is_ready !== false,
      is_unique: row.is_unique === true,
      is_partitioned: row.relkind === 'I',
      required_by: row.required_by ?? null,
      // a build of this index, or any build on its table — also one whose progress hides the table (another role's),
      // found through the locks its backend holds on the table
      build_in_progress: invalid(row) && builds.some(build =>
        build.index_relid === row.index_oid
        || build.relid === row.table_oid
        || (build.relid === null && build.locked_relations.includes(row.table_oid))),
    }));
  }

  /**
   * The index builds running in this database: `pg_stat_progress_create_index`, with the tables each build's backend
   * holds locks on (`pg_locks`). A role sees `relid` / `index_relid` only for builds run by roles it belongs to (or
   * with pg_read_all_stats); the locks show every build's table to every role.
   */
  private async readIndexBuilds(): Promise<DbIndexBuild[]> {
    const result = await this.client.query(`
      SELECT
        p.relid::text as relid,
        p.index_relid::text as index_relid,
        COALESCE((
          SELECT json_agg(l.relation::text)
          FROM pg_locks l
          WHERE l.pid = p.pid AND l.locktype = 'relation' AND l.database = p.datid
        ), '[]'::json) as locked_relations
      FROM pg_stat_progress_create_index p
      WHERE p.datid = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database())
    `);

    return result.rows.map(row => ({
      relid: row.relid ?? null,
      index_relid: row.index_relid ?? null,
      locked_relations: row.locked_relations ?? [],
    }));
  }

  /**
   * Authoritatively confirm which candidate indexes have genuinely changed by
   * asking PostgreSQL to canonicalize the model's intended definition the exact
   * same way it canonicalized the stored one — then comparing the two canonical
   * forms.
   *
   * Each candidate's index is rebuilt on a throwaway **empty** mirror table
   * (`CREATE TEMP TABLE ... (LIKE realTable)`), which makes the build instant
   * regardless of how much data the real table holds. PostgreSQL's
   * `pg_get_indexdef()` of that rebuild is the canonical form of the *model*; the
   * stored index already gives the canonical form of the *database*. If they are
   * equal, the index is unchanged — no matter how differently the model's SQL was
   * spelled (timestamp-literal expansion, re-parenthesization, `IN`→`ANY`, casts,
   * …). This is what makes a needless recreate impossible.
   *
   * One comparison runs on ONE session — a TEMP table lives in the session that created it, and a pool hands each
   * statement to whichever connection is free:
   * - on a pool, in a transaction of its own, which pins a connection on every driver (and through a
   *   transaction-mode pooler); the mirror is `ON COMMIT DROP`, so it ends with that transaction;
   * - inside the caller's transaction — that session already — between a savepoint and the rollback to it: the
   *   mirror is gone at once, and a comparison that fails does not cost the caller its transaction (PostgreSQL
   *   refuses every statement after a failed one until the transaction rolls back, to a savepoint or as a whole).
   *
   * Defensive by construction: if the mirror table or any rebuild can't be made
   * (e.g. a read-only session, missing `search_normalize` support, lacking TEMP
   * privilege), that candidate is treated as **unchanged** and left alone, so the
   * worst case is a missed change — never a churning rebuild.
   */
  private async confirmIndexChanges(
    qualifiedTable: string,
    candidates: IndexChangeCandidate[]
  ): Promise<IndexChangeCandidate[]> {
    // What the comparison found. It only reads, so its answers stand however the transaction it ran in ends.
    const found: { confirmed?: IndexChangeCandidate[] } = {};

    try {
      if (this.client.isInTransaction()) {
        const query: SessionQuery = (sql, params, options) => this.client.query(sql, params, options);

        await query(`SAVEPOINT ${INDEX_CHECK_SAVEPOINT}`);
        try {
          // `recoverable`: a statement that fails here is recovered from, and the transaction is not this method's
          found.confirmed = await this.compareOnMirror(query, qualifiedTable, candidates, { recoverable: true });
        } finally {
          await query(`ROLLBACK TO SAVEPOINT ${INDEX_CHECK_SAVEPOINT}`);
          await query(`RELEASE SAVEPOINT ${INDEX_CHECK_SAVEPOINT}`);
        }
      } else {
        // Its own transaction, so nothing is marked `recoverable`: postgres.js ends it with ROLLBACK and the error of
        // an index that could not be built, although the comparison went on from it — `found` holds the answers.
        await this.client.transaction(async query => {
          found.confirmed = await this.compareOnMirror(query, qualifiedTable, candidates);
        });
      }
    } catch (err: any) {
      if (!found.confirmed) {
        // Could not create the mirror table — conservatively leave every candidate
        // untouched rather than risk recreating an unchanged index.
        this.logger(`  ⓘ Could not verify index changes on ${qualifiedTable} (${err?.message ?? err}); leaving indexes unchanged.\n`, 'warn');
        return [];
      }
    }

    return found.confirmed ?? [];
  }

  /**
   * The comparison itself, on the ONE session `query` sends to, inside a transaction: create the mirror, build each
   * candidate's index on it, and compare PostgreSQL's canonical form of it with the stored one. The mirror and the
   * indexes on it go with what the comparison ran in: its transaction's end, or the rollback to a savepoint set
   * before it. `mayFail`: the options of the statements that may fail — the mirror's creation, each index build.
   */
  private async compareOnMirror(
    query: SessionQuery,
    qualifiedTable: string,
    candidates: IndexChangeCandidate[],
    mayFail?: QueryExecutionOptions
  ): Promise<IndexChangeCandidate[]> {
    const confirmed: IndexChangeCandidate[] = [];
    // Named per comparison, not per manager: no two comparisons of a process build the same name.
    const tmpTable = `_lkg_idxchk_${process.pid}_${++indexCheckSeq}`;

    await query(`CREATE TEMP TABLE "${tmpTable}" (LIKE ${qualifiedTable}) ON COMMIT DROP`, undefined, mayFail);
    // Where the comparison goes on from when an index cannot be built: the transaction refuses every statement
    // after a failed one until it rolls back.
    await query(`SAVEPOINT ${INDEX_CHECK_MIRROR_SAVEPOINT}`);

    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      const tmpIndexName = `${tmpTable}_ix${i}`;
      try {
        const createSql = buildCreateIndexStatement(
          { ...cand.modelIndex, name: tmpIndexName },
          `"${tmpTable}"`,
          { concurrent: false, ifNotExists: false }
        );
        await query(createSql, undefined, mayFail);

        const defResult = await query(
          `SELECT pg_get_indexdef(to_regclass($1)::oid, 0, true) AS d`,
          [tmpIndexName]
        );
        const modelCanonical: string | undefined = defResult.rows[0]?.d;

        if (!modelCanonical) {
          this.logger(`  ⓘ Could not verify index "${cand.modelIndex.name}"; leaving unchanged.\n`, 'warn');
          continue;
        }
        if (!canonicalDefsEquivalent(modelCanonical, cand.dbDef)) {
          confirmed.push(cand); // PostgreSQL confirms the definitions differ.
        }
        // Equivalent canonical forms → the difference was only cosmetic; skip.
      } catch (err: any) {
        // Could not rebuild this one (e.g. missing function) — leave it alone.
        this.logger(`  ⓘ Could not verify index "${cand.modelIndex.name}" (${err?.message ?? err}); leaving unchanged to avoid a needless rebuild.\n`, 'warn');
        await query(`ROLLBACK TO SAVEPOINT ${INDEX_CHECK_MIRROR_SAVEPOINT}`);
      }
    }

    return confirmed;
  }

  /**
   * Get all foreign key constraints for a table
   */
  /** The foreign keys that rest on an index (`pg_constraint.conindid`), each with its definition as PostgreSQL deparses it. */
  private async getForeignKeysOnIndex(
    indexName: string,
    schemaName?: string
  ): Promise<Array<{ constraint_name: string; definition: string; table_schema: string; table_name: string }>> {
    const result = await this.client.query(`
      SELECT con.conname AS constraint_name, pg_get_constraintdef(con.oid) AS definition,
        n.nspname AS table_schema, cr.relname AS table_name
      FROM pg_constraint con
      JOIN pg_class cr ON cr.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = cr.relnamespace
      WHERE con.contype = 'f' AND con.conindid = to_regclass($1)
      ORDER BY con.conname
    `, [this.qualifiedIndexName(indexName, schemaName)]);
    return result.rows;
  }

  private async getExistingForeignKeys(tableName: string, schemaName?: string): Promise<DbForeignKeyInfo[]> {
    // The column lists come as JSON, which every driver decodes to an array: an
    // array_agg of information_schema's identifiers is a name[], which the pg
    // driver hands back as its literal text ('{book_id}').
    const result = await this.client.query(`
      SELECT
        tc.constraint_name,
        json_agg(kcu.column_name ORDER BY kcu.ordinal_position) as column_names,
        ccu.table_name AS referenced_table,
        json_agg(ccu.column_name ORDER BY kcu.ordinal_position) as referenced_column_names,
        rc.delete_rule as on_delete,
        rc.update_rule as on_update
      FROM information_schema.table_constraints AS tc
      JOIN information_schema.key_column_usage AS kcu
        ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage AS ccu
        ON ccu.constraint_name = tc.constraint_name
        AND ccu.table_schema = tc.table_schema
      JOIN information_schema.referential_constraints AS rc
        ON rc.constraint_name = tc.constraint_name
        AND rc.constraint_schema = tc.table_schema
      WHERE
        tc.table_schema = $1
        AND tc.table_name = $2
        AND tc.constraint_type = 'FOREIGN KEY'
      GROUP BY tc.constraint_name, ccu.table_name, rc.delete_rule, rc.update_rule
    `, [schemaName || 'public', tableName]);

    return result.rows.map(row => ({
      constraint_name: row.constraint_name,
      column_names: row.column_names,
      referenced_table: row.referenced_table,
      referenced_column_names: row.referenced_column_names,
      on_delete: row.on_delete,
      on_update: row.on_update
    }));
  }

  /**
   * Check if a column needs to be altered
   */
  private needsAlter(dbInfo: DbColumnInfo, modelConfig: ColumnConfig): boolean {
    // Compare type - resolve ARRAY/USER-DEFINED via udt_name before normalizing
    const dbType = this.normalizeType(this.resolveDbType(dbInfo));
    const modelType = this.normalizeType(modelConfig.type);
    if (dbType !== modelType) {
      return true;
    }

    // Compare nullability
    const dbNullable = dbInfo.is_nullable === 'YES';
    const modelNullable = modelConfig.nullable;
    if (dbNullable !== modelNullable) {
      return true;
    }

    // Compare collation (only when model specifies one)
    if (modelConfig.collation) {
      if (dbInfo.collation_name !== modelConfig.collation) {
        return true;
      }
    }

    // Compare default (normalize for comparison)
    const dbDefault = this.normalizeDefault(dbInfo.column_default);
    const modelDefault = modelConfig.default !== undefined
      ? this.normalizeDefault(this.formatDefaultValue(modelConfig.default))
      : null;

    if (dbDefault !== modelDefault) {
      return true;
    }

    return false;
  }

  /**
   * Normalize default values for comparison
   */
  private normalizeDefault(value: string | null): string | null {
    if (value === null) return null;

    let normalized = value.toLowerCase().trim();

    // Remove type casts like ::character varying, ::regclass
    normalized = normalized.replace(/::[a-z_]+(\s+varying)?/g, '');

    // Remove function call parentheses for comparison
    normalized = normalized.replace(/\(\)/g, '');

    // Remove single quotes around strings for comparison
    normalized = normalized.replace(/^'(.*)'$/, '$1');

    // Normalize nextval sequences
    if (normalized.includes('nextval')) {
      return 'auto'; // Treat all nextval as equivalent
    }

    return normalized;
  }

  /**
   * Resolve the effective type from database column info.
   * Handles ARRAY and USER-DEFINED types by using udt_name.
   */
  private resolveDbType(dbInfo: DbColumnInfo): string {
    const dataType = dbInfo.data_type;

    // For array types, data_type is 'ARRAY' and udt_name has underscore prefix (e.g. '_int4')
    if (dataType === 'ARRAY' && dbInfo.udt_name) {
      const baseType = dbInfo.udt_name.replace(/^_/, '');
      const resolved = this.udtToSqlType(baseType);
      return `${resolved}[]`;
    }

    // For custom/enum types, data_type is 'USER-DEFINED' and udt_name has the actual type name
    if (dataType === 'USER-DEFINED' && dbInfo.udt_name) {
      return dbInfo.udt_name;
    }

    return dataType;
  }

  /**
   * Map PostgreSQL internal udt names to SQL type names
   */
  private udtToSqlType(udtName: string): string {
    const map: Record<string, string> = {
      'int4': 'integer',
      'int2': 'smallint',
      'int8': 'bigint',
      'float4': 'real',
      'float8': 'double precision',
      'bool': 'boolean',
      'varchar': 'varchar',
      'text': 'text',
      'numeric': 'decimal',
      'timestamptz': 'timestamptz',
      'timestamp': 'timestamp',
    };
    return map[udtName] || udtName;
  }

  /**
   * Normalize PostgreSQL type names for comparison
   */
  private normalizeType(type: string): string {
    const normalized = type.toLowerCase().trim();

    // Handle array types - normalize the base type and preserve []
    if (normalized.endsWith('[]')) {
      const baseType = normalized.slice(0, -2);
      return this.normalizeType(baseType) + '[]';
    }

    // Map common variations
    const typeMap: Record<string, string> = {
      'character varying': 'varchar',
      'character': 'char',
      'integer': 'int',
      'bigint': 'int8',
      'smallint': 'int2',
      'double precision': 'float8',
      'real': 'float4',
      'timestamp without time zone': 'timestamp',
      'timestamp with time zone': 'timestamptz',
      'time without time zone': 'time',
      'time with time zone': 'timetz',
      'serial': 'int',
      'bigserial': 'int8',
      'smallserial': 'int2',
      'numeric': 'decimal',
    };

    return typeMap[normalized] || normalized;
  }

  /**
   * Build type definition for ALTER COLUMN TYPE
   */
  private buildTypeDefinition(config: ColumnConfig): string {
    let type = config.type;
    if (type === 'serial') type = 'integer';
    if (type === 'bigserial') type = 'bigint';
    if (type === 'smallserial') type = 'smallint';

    let def = type;

    if (config.length) {
      def += `(${config.length})`;
    } else if (config.precision && config.scale) {
      def += `(${config.precision}, ${config.scale})`;
    } else if (config.precision) {
      def += `(${config.precision})`;
    }

    return def;
  }

  /**
   * Describe a database column
   */
  private describeDbColumn(col: DbColumnInfo): string {
    let desc = col.data_type;
    if (col.character_maximum_length) {
      desc += `(${col.character_maximum_length})`;
    } else if (col.numeric_precision) {
      desc += `(${col.numeric_precision}${col.numeric_scale ? ',' + col.numeric_scale : ''})`;
    }
    desc += col.is_nullable === 'YES' ? ' NULL' : ' NOT NULL';
    if (col.column_default) {
      desc += ` DEFAULT ${col.column_default}`;
    }
    return desc;
  }

  /**
   * Describe a model column
   */
  private describeModelColumn(config: ColumnConfig): string {
    let desc = config.type;
    if (config.length) {
      desc += `(${config.length})`;
    } else if (config.precision) {
      desc += `(${config.precision}${config.scale ? ',' + config.scale : ''})`;
    }
    desc += config.nullable ? ' NULL' : ' NOT NULL';
    if (config.default !== undefined) {
      desc += ` DEFAULT ${this.formatDefaultValue(config.default)}`;
    }
    return desc;
  }

  /**
   * Describe a migration operation
   */
  private describeOperation(operation: MigrationOperation): string {
    switch (operation.type) {
      case 'create_schema':
        return `Create schema "${operation.schemaName}"`;
      case 'create_collation':
        return `Create collation "${operation.collation.name}" (provider=${operation.collation.provider}, locale=${operation.collation.locale}, deterministic=${operation.collation.deterministic})`;
      case 'create_enum':
        return `Create ENUM type "${operation.enumName}" (${operation.values.join(', ')})`;
      case 'add_enum_value':
        return `Add value(s) to ENUM "${operation.enumName}" (${operation.values.join(', ')})`;
      case 'create_sequence':
        const seqName = operation.config.schema
          ? `"${operation.config.schema}"."${operation.config.name}"`
          : `"${operation.config.name}"`;
        return `Create sequence ${seqName}`;
      case 'create_table':
        return `Create table "${operation.tableName}"`;
      case 'drop_table':
        return `Drop table "${operation.tableName}" (DESTRUCTIVE)`;
      case 'add_column':
        return `Add column "${operation.tableName}"."${operation.columnName}" (${this.describeModelColumn(operation.config)})`;
      case 'drop_column':
        return `Drop column "${operation.tableName}"."${operation.columnName}" (DESTRUCTIVE)`;
      case 'alter_column':
        return `Alter column "${operation.tableName}"."${operation.columnName}"`;
      case 'create_index':
        const uniquePrefix = operation.isUnique ? 'unique ' : '';
        const concurrentDesc = operation.concurrent ? ' CONCURRENTLY' : '';
        const usingDesc = operation.using ? ` USING ${operation.using}` : '';
        const idxCols = operation.expressions && operation.expressions.length > 0
          ? operation.expressions.join(', ')
          : operation.columns.join(', ');
        const includeDesc = operation.include && operation.include.length > 0
          ? ` INCLUDE (${operation.include.join(', ')})`
          : '';
        const whereDesc = operation.where ? ` WHERE ${operation.where}` : '';
        return `Create ${uniquePrefix}index${concurrentDesc} "${operation.indexName}" on "${operation.tableName}"${usingDesc} (${idxCols})${includeDesc}${whereDesc}`;
      case 'recreate_index':
        return `Recreate index "${operation.indexName}" on "${operation.tableName}"${operation.reason ? ` (changed: ${operation.reason})` : ''}`;
      case 'repair_index':
        return operation.concurrent || this.concurrentIndexes
          ? `Repair INVALID index "${operation.indexName}" on "${operation.tableName}" (drop + create CONCURRENTLY from the model)`
          : `Repair INVALID index "${operation.indexName}" on "${operation.tableName}" (build from the model as "${DbSchemaManager.repairBuildName(operation.indexName)}", then swap it in)`;
      case 'drop_index':
        return `Drop index "${operation.indexName}" (DESTRUCTIVE)`;
      case 'create_statistics': {
        const kindsDesc = operation.kinds && operation.kinds.length > 0 ? ` (${operation.kinds.join(', ')})` : '';
        return `Create statistics "${operation.statisticsName}"${kindsDesc} on "${operation.tableName}" (${operation.expressions.join(', ')})`;
      }
      case 'create_check_constraint':
        return `Add check constraint "${operation.constraintName}" on "${operation.tableName}" CHECK (${operation.expression})`;
      case 'set_database_setting':
        return `Set database parameter ${operation.name} = ${operation.value} (ALTER DATABASE ... SET, persists for new sessions)`;
      case 'create_foreign_key':
        const fk = operation.constraint;
        let desc = `Create foreign key "${fk.name}" on "${operation.tableName}" (${fk.columns.join(', ')}) references "${fk.referencedTable}" (${fk.referencedColumns.join(', ')})`;
        if (fk.onDelete || fk.onUpdate) {
          const actions = [];
          if (fk.onDelete) actions.push(`ON DELETE ${fk.onDelete.toUpperCase()}`);
          if (fk.onUpdate) actions.push(`ON UPDATE ${fk.onUpdate.toUpperCase()}`);
          desc += ` [${actions.join(', ')}]`;
        }
        return desc;
      case 'drop_foreign_key':
        return `Drop foreign key "${operation.constraintName}" (DESTRUCTIVE)`;
      case 'create_view':
        return `Create view "${operation.viewName}"`;
      case 'drop_view':
        return `Drop view "${operation.viewName}" (re-created from the model)`;
    }
  }

  /**
   * Ask user for confirmation (CLI prompt)
   */
  private async confirm(question: string): Promise<boolean> {
    // If not running in a TTY (like in tests), default to NO for destructive operations
    if (!process.stdin.isTTY) {
      this.logger(`\n⚠️  ${question} [y/N]: N (non-interactive mode, defaulting to NO)`, 'warn');
      return false;
    }

    const rl = this.getReadlineInterface();
    return new Promise((resolve) => {
      rl.question(`\n⚠️  ${question} [y/N]: `, (answer) => {
        resolve(answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes');
      });
    });
  }

  /**
   * Format default value for SQL
   * Accepts RawSql to pass through raw SQL without formatting
   */
  private formatDefaultValue(value: any): string {
    if (value === null) return 'NULL';
    // RawSql passes through without any formatting
    if (value instanceof RawSql) return value.value;
    if (typeof value === 'string') {
      if (value === '') return "''";
      return value;
    }
    if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
    if (value instanceof Date) return `'${value.toISOString()}'`;
    return String(value);
  }

  /**
   * Close the schema manager and any open resources
   */
  close(): void {
    if (this.rl) {
      this.rl.close();
    }
  }
}
