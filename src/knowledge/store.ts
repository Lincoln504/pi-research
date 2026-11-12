/**
 * Knowledge Store
 *
 * Vector database for storing and retrieving research documents using LanceDB.
 */

// Type-only import for lancedb types; runtime values (connect, Index,
// rerankers) are resolved lazily via getLancedb() so the native binding is not
// hoisted into the CLI bundle and loaded at startup. See ./lancedb-loader.ts.
import type * as lancedb from '@lancedb/lancedb';
import { getLancedb } from './lancedb-loader.ts';
import { sqlString } from './sql-utils.ts';
import { CircuitBreaker } from '../utils/circuit-breaker.ts';
import { logger } from '../logger.ts';
import { 
  IKnowledgeStore, 
  StoreDocument, 
  IEmbedder 
} from '../core/interfaces/knowledge-interfaces.ts';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { MigrationStrategy, MigrationResult } from './migration.ts';
import { metrics } from '../utils/metrics.ts';
import { createStoreTable, createBm25StoreTable, BM25_TABLE_NAME, CURRENT_SCHEMA_VERSION } from './store-schema.ts';
import { addDocumentsToStore, assertValidEmbeddingVectors, addDocumentsBm25ToStore, searchStore, searchStoreBm25, findDocumentsByUrl, findRelevantUrls, findRelevantUrlsBm25 } from './store-operations.ts';
import type { AddDocumentsOutcome } from './store-operations.ts';
import { isEmbedderUnreachable } from './embedder-utils.ts';
import { ServiceLifecycle } from '../core/service-registry.ts';
import { ServiceNames } from '../core/service-interfaces.ts';
import { normalizeWorkspacePath } from '../utils/text-utils.ts';

/**
 * Detect a LanceDB concurrent-write conflict — the class of error worth retrying
 * with backoff. LanceDB surfaces these as "Commit conflict for version N",
 * "Retryable commit conflict for version N" and "Too many concurrent writes,
 * please retry later:" — all three re-confirmed present in the 0.37.1 native
 * binary (`@lancedb/lancedb-<platform>`, NOT the `@lancedb/lancedb` JS package;
 * grepping the latter finds nothing and looks like a regression), as they were
 * in 0.29.0. The three legacy strings ("Version mismatch" / "Lock error" /
 * "Commit error") appear in neither and are kept as a safety net for other/older
 * Lance versions. Re-check these against the native binary on every upgrade: a
 * changed message silently turns a retryable conflict into a hard failure.
 */
export function isLanceCommitConflict(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /commit conflict/i.test(msg) ||
    /too many concurrent writes/i.test(msg) ||
    msg.includes('Version mismatch') ||
    msg.includes('Lock error') ||
    msg.includes('Commit error')
  );
}

export interface StoreOptions {
  dbDir: string;
  /** The embedding backend. REQUIRED in 'vector' (hybrid) retrieval mode; MUST be
   *  null in 'bm25' mode — this is the hard dependency boundary that keeps
   *  @huggingface/transformers out of the lexical path entirely (no resolution,
   *  no download, no initialization, no inference). */
  embedder: IEmbedder | null;
  modelName: string;
  /** Retrieval strategy. 'vector' (default) = today's hybrid dense+sparse search
   *  (embedding similarity + BM25/FTS fused via RRF). 'bm25' = pure lexical BM25
   *  over the Tantivy FTS indexes — no embedding model anywhere; uses a separate
   *  lexical table (BM25_TABLE_NAME) in the same dbDir so existing vector stores
   *  are untouched and no migration is needed in either direction. Optional and
   *  defaulting to 'vector' so constructors predating the retrieval axis (tests,
   *  external embedders of the class) keep the exact historical behavior. */
  retrieval?: 'vector' | 'bm25';
  migrationStrategy?: MigrationStrategy;
  /** Called when embedder connection fails — should return a fresh IEmbedder. */
  reconnectFactory?: () => Promise<IEmbedder>;
  /** Optional lock wrapper for multi-process safety during initialization and migration */
  withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  
  /** Scoping options for unified database */
  workspace?: string;
  knowledgeMode: 'none' | 'project' | 'global';
  /** Cache TTL in days for automatic eviction */
  ttlDays?: number;
  /** Max age (in days) a cached document may be served at read time. 0 (default)
   *  disables the read-time gate, preserving prior behaviour — eviction (ttlDays)
   *  still bounds the worst case. Set >0 for time-sensitive research to force a
   *  fresh scrape of anything older than this window. */
  maxServeAgeDays?: number;
}

export class KnowledgeStore implements IKnowledgeStore {
  readonly name = ServiceNames.KNOWLEDGE_STORE;
  lifecycle = ServiceLifecycle.UNINITIALIZED;

  private db: lancedb.Connection | null = null;
  private table: lancedb.Table | null = null;
  // Coalesces concurrent open() calls (see open()).
  private _openPromise: Promise<void> | null = null;
  private options: StoreOptions;
  private tableName: string;
  // The OTHER retrieval mode's active table name, preserved across manifest
  // save/load so the two modes can share one dbDir without clobbering each
  // other's migration-renamed tables ('vector' owns activeTableName,
  // 'bm25' owns activeBm25TableName).
  private otherModeTableName: string | null = null;
  private manifestPath: string;
  // The state of the manifest FILE at the last loadManifest(): 'absent' (no
  // file — no migration state is known), 'loaded' (parsed — the live table
  // name is positively identified), or 'corrupt' (the file EXISTS but did not
  // parse — the live table name is UNKNOWN, so consumers of it such as
  // pruneOrphanedMigrationDirs must treat the store's data layout as unknown
  // rather than as "no migration in flight").
  private manifestLoadState: 'absent' | 'loaded' | 'corrupt' = 'absent';
  private isClosing = false;
  private activeWrites = new Set<Promise<unknown>>();
  // Last recorded model/schema migration (persisted in the store manifest).
  // Compared against the incoming migration target to detect alternating-model
  // thrash against a shared dbDir (see the alternation warn in openInternal).
  private lastMigration: { model: string; ts: number } | null = null;
  // The migration BEFORE lastMigration — detects a RETURN to an earlier model
  // (A→B→A, the true ping-pong signature) while leaving a deliberate onward
  // change (A→B→C) quiet. Persisted alongside lastMigration.
  private prevMigration: { model: string; ts: number } | null = null;
  // LanceDB table version at the last successful FTS rebuild. rebuildFtsIndex() skips
  // when the version is unchanged: a research run that committed no new transactions
  // would otherwise create a fresh FTS index (and a new table version) on every cleanup,
  // the dominant driver of the unbounded _indices/_versions bloat seen on disk. Row
  // count is NOT a sufficient signal — a re-ingest of changed content deletes N rows and
  // adds N (writer-queue hash-change path), leaving the count identical while the indexed
  // row SET changed; the table version advances on every such transaction, so it is the
  // correct proxy and is cross-process-correct (getFreshTable re-opens at the latest version).
  private lastFtsVersion: number | null = null;
  private rrfReranker: lancedb.rerankers.RRFReranker | null = null;
  private circuitBreaker = new CircuitBreaker({
    failureThreshold: 3,
    resetTimeoutMs: 15000,
    name: 'KnowledgeStore'
  });

  constructor(options: StoreOptions) {
    this.options = options;
    this.tableName = this.retrieval === 'bm25' ? BM25_TABLE_NAME : 'knowledge';
    this.manifestPath = path.join(this.options.dbDir, 'store-manifest.json');
  }

  /** Normalized retrieval strategy: an unset option means the historical
   *  'vector' (hybrid) behavior, not bm25. Every mode check goes through this. */
  private get retrieval(): 'vector' | 'bm25' {
    return this.options.retrieval ?? 'vector';
  }

  /** The embedding backend. Only callable on the vector (hybrid) path — the
   *  single choke point that makes a null embedder in bm25 mode fail loud here
   *  instead of surfacing as a mysterious TypeError deep in an embed call. */
  private get embedder(): IEmbedder {
    if (this.retrieval === 'bm25' || !this.options.embedder) {
      throw new Error('[store] embedder accessed in bm25 (lexical) mode — internal invariant violated');
    }
    return this.options.embedder;
  }

  private getScopeFilter(): string {
    const ws = sqlString(this.getWorkspace());

    switch (this.options.knowledgeMode) {
      case 'project':
        return `workspace = ${ws}`;
      case 'global':
        return 'is_global = true';
      default: // 'none'
        return '1 = 0';
    }
  }

  private getWorkspace(): string {
    return normalizeWorkspacePath(this.options.workspace || process.cwd());
  }

  async initialize(): Promise<void> {
    this.lifecycle = ServiceLifecycle.INITIALIZING;
    await this.loadManifest();
    await this.open();
    this.lifecycle = ServiceLifecycle.INITIALIZED;
  }

  private async loadManifest(): Promise<void> {
    try {
      if (fs.existsSync(this.manifestPath)) {
        // Optimistically 'corrupt': a successful parse below flips it to
        // 'loaded'. A readFile/parse failure lands in the catch, which keeps
        // 'corrupt' — the file existed, so its contents are authoritative
        // evidence that a migration state may be persisted in there.
        this.manifestLoadState = 'corrupt';
        const content = await fsPromises.readFile(this.manifestPath, 'utf-8');
        const manifest = JSON.parse(content);
        const savedVectorTable = typeof manifest.activeTableName === 'string' ? manifest.activeTableName : null;
        const savedBm25Table = typeof manifest.activeBm25TableName === 'string' ? manifest.activeBm25TableName : null;
        this.otherModeTableName = this.retrieval === 'bm25' ? savedVectorTable : savedBm25Table;
        const savedOwnTable = this.retrieval === 'bm25' ? savedBm25Table : savedVectorTable;
        if (savedOwnTable) {
          this.tableName = savedOwnTable;
          logger.debug(`[store] Loaded active table name from manifest: ${this.tableName}`);
        }
        // Migration history is vector-only (bm25 has no model to migrate); the
        // values are loaded regardless and preserved verbatim by saveManifest so
        // a bm25 open never erases the vector mode's alternation detector.
        if (manifest.lastMigration && typeof manifest.lastMigration.model === 'string') {
          this.lastMigration = { model: manifest.lastMigration.model, ts: Number(manifest.lastMigration.ts) || 0 };
        }
        if (manifest.prevMigration && typeof manifest.prevMigration.model === 'string') {
          this.prevMigration = { model: manifest.prevMigration.model, ts: Number(manifest.prevMigration.ts) || 0 };
        }
        this.manifestLoadState = 'loaded';
      } else {
        this.manifestLoadState = 'absent';
      }
    } catch (err) {
      logger.warn('[store] Failed to load manifest, using default table name:', err);
    }
  }

  /** @returns true if the manifest was durably written, false on failure (logged). */
  private async saveManifest(): Promise<boolean> {
    const tempPath = `${this.manifestPath}.tmp`;
    try {
      const content = JSON.stringify({
        activeTableName: this.retrieval === 'vector' ? this.tableName : this.otherModeTableName,
        // bm25 keeps its OWN manifest key so a lexical store can share the dbDir
        // with a vector store — neither mode's table renames (migrations,
        // backups) can strand the other's manifest pointer.
        activeBm25TableName: this.retrieval === 'bm25' ? this.tableName : this.otherModeTableName,
        // Record of the two most recent model/schema migrations. Read back on open
        // to detect ALTERNATION (two configurations sharing this dbDir each
        // migrating the table back and forth) — previously that thrash was
        // invisible outside a per-open WARN line, while every alternation
        // served an empty store.
        lastMigration: this.lastMigration,
        prevMigration: this.prevMigration,
      }, null, 2);
      await fsPromises.writeFile(tempPath, content, { encoding: 'utf-8', mode: 0o600 });
      await fsPromises.rename(tempPath, this.manifestPath);
      return true;
    } catch (err) {
      logger.warn('[store] Failed to save manifest:', err);
      if (fs.existsSync(tempPath)) {
        try { await fsPromises.unlink(tempPath); } catch { /* ignore */ }
      }
      return false;
    }
  }

  async open(): Promise<void> {
    if (this.db) return;
    // Load the manifest BEFORE anything reads this.tableName / otherModeTableName.
    // The service path reaches here via initialize() (which already loaded it —
    // this idempotent re-read is cheap), but direct open() callers previously
    // skipped the manifest entirely: with per-mode manifest keys, saving without
    // loading would overwrite the OTHER mode's table pointer with null and strand
    // its store. Loading here makes both entry points safe.
    await this.loadManifest();
    // close() is irreversible in this class (isClosing latches the operation
    // no-op path), so an open() after it must not "succeed" and hand back a
    // zombie whose every operation silently no-ops — the service layer always
    // constructs FRESH components after dispose, and this makes any deviation
    // fail loud at the call site instead of as mysterious empty results.
    if (this.isClosing) {
      throw new Error('KnowledgeStore.open() called after close() — construct a fresh store instead.');
    }

    // Coalesce concurrent opens in-process. withLock (when provided) is a
    // cross-process FILE lock, not an in-process mutex — and when it's absent there
    // is no serialization at all, so two concurrent open() calls would both run
    // lancedb.connect() and the second would overwrite this.db, leaking the first
    // connection's file handles. This sentinel makes all concurrent callers await
    // the same open.
    if (this._openPromise) return this._openPromise;

    this._openPromise = (async () => {
      try {
        if (this.options.withLock) {
          await this.options.withLock(() => this.openInternal());
        } else {
          await this.openInternal();
        }
      } finally {
        this._openPromise = null;
      }
    })();

    return this._openPromise;
  }

  private async openInternal(): Promise<void> {
    // Re-check after acquiring lock
    if (this.db) return;

    try {
      if (!fs.existsSync(this.options.dbDir)) {
        fs.mkdirSync(this.options.dbDir, { recursive: true, mode: 0o700 });
      }
      this.db = await (await getLancedb()).connect(this.options.dbDir);

      const tableNames = await this.db.tableNames();
      if (this.retrieval === 'bm25') {
        // Lexical mode: there is no embedding model here — no model/schema
        // migration machinery, no dimension seeding, no embedder warm-up. The
        // table's schema carries no vector column at all (see store-schema.ts);
        // lexical ranking comes entirely from the FTS indexes.
        if (tableNames.includes(this.tableName)) {
          this.table = await this.db.openTable(this.tableName);
        } else {
          this.table = await this.createTable();
        }
      } else if (tableNames.includes(this.tableName)) {
        this.table = await this.db.openTable(this.tableName);

        // Tracks whether we've moved past schema-reading into migration. A failure
        // while merely reading the schema is non-fatal (warn + skip). A failure
        // DURING migration is fatal and must escape — without this flag the outer
        // catch below mislabels it "Failed to read table schema" and the store
        // opens on a mismatched table instead of surfacing the corruption.
        let migrationInProgress = false;
        try {
          const schema = await this.table.schema();

          // Read the stored model/version FIRST so we know whether a migration is
          // imminent before deciding whether the old table's vector width is safe
          // to adopt.
          let storedModel = schema.metadata.get('embedding_model');
          let storedVersion = schema.metadata.get('schema_version');

          if (typeof storedModel === 'object' && storedModel !== null && 'byteLength' in (storedModel as object)) {
            storedModel = new TextDecoder().decode(storedModel as unknown as Uint8Array);
          }
          if (typeof storedVersion === 'object' && storedVersion !== null && 'byteLength' in (storedVersion as object)) {
            storedVersion = new TextDecoder().decode(storedVersion as unknown as Uint8Array);
          }

          const isModelMismatch = storedModel !== this.options.modelName;
          const isVersionMismatch = storedVersion !== CURRENT_SCHEMA_VERSION;

          // Seed the embedder dimension from the existing table ONLY when the model
          // is unchanged (same model ⇒ same vector width). On a model change the old
          // width is wrong for the new table; seeding it would make createTable()
          // build the new table at the old dimension and every insert would then
          // fail on an Arrow FixedSizeList width mismatch once the new model warms
          // up. In that case we leave the dimension unset and warm the new embedder
          // below before creating any table.
          if (!isModelMismatch) {
            const vectorField = schema.fields.find(f => f.name === 'vector');
            const vectorType = vectorField?.type as { constructor?: { name?: string }; listSize?: number } | undefined;
            if (vectorField && vectorType?.constructor?.name === 'FixedSizeList') {
              const dim = vectorType.listSize;
              if (typeof dim === 'number' && this.embedder.getDimension() === null) {
                this.embedder.setDimension(dim);
                logger.debug(`[store] Extracted dimension ${dim} from existing table schema`);
              }
            }
          }

          if (isModelMismatch || isVersionMismatch) {
            const reason = isModelMismatch ? 'Model change' : 'Schema version change';
            logger.warn(`[store] ${reason} detected: ${storedModel} (v${storedVersion}) → ${this.options.modelName} (v${CURRENT_SCHEMA_VERSION})`);
            const strategy = this.options.migrationStrategy || 'backup';

            migrationInProgress = true;
            // Ensure the embedder knows the NEW model's dimension before any
            // createTable() runs inside migration. On a model change the old width
            // was deliberately not seeded above, so getDimension() is null here; a
            // single real embed warms the model across every IEmbedder impl
            // (local Embedder, EmbeddingServer, EmbeddingClient) and makes
            // getDimension() report the correct new width. (re-embed needs the warm
            // embedder regardless.)
            if (this.embedder.getDimension() === null) {
              // Reconnect-wrapped: after a service re-scope this warm-up can be
              // the FIRST embed against a stale cached instance (a stepped-down
              // leader fast-fails with ECONNREFUSED); without the wrapper that
              // single fast-fail aborted the whole open, burning an init retry
              // per attempt against the same dead instance.
              await this.withEmbedderReconnect(embedder => embedder.embedMany([' ']));
            }
            try {
              await this.handleModelChange(storedModel || 'unknown', this.options.modelName, strategy);
            } catch (err) {
              const errorMsg = `Model migration failed using strategy '${strategy}': ${err instanceof Error ? err.message : String(err)}`;
              logger.error(`[store] ${errorMsg}`);

              if (strategy !== 'drop' && strategy !== 'backup') {
                logger.warn('[store] Falling back to backup strategy after migration failure');
                await this.handleModelChange(storedModel || 'unknown', this.options.modelName, 'backup');
              } else {
                // 'backup' failure must ABORT, never escalate to 'drop': backup is the
                // data-preserving strategy, and silently destroying every row after a
                // (possibly transient) failure is the opposite of what the user asked
                // for. The store stays on the old model; the next open() retries.
                // 'drop' failure has nowhere further to fall.
                throw new Error(errorMsg, { cause: err });
              }
            }

            // Alternation detector: the PREVIOUS migration moved this shared dbDir
            // to a model that is NOT the one being migrated to now — the A→B→A
            // thrash signature of two configurations (EMBEDDING_MODEL is
            // machine-scoped; one shell with an override is enough) fighting over
            // one table. Each alternation serves an EMPTY store and leans on the
            // newest backup for the other model's data; make that LOUD and
            // countable instead of a per-open WARN nobody correlates.
            const prev = this.lastMigration;
            const twoAgo = this.prevMigration;
            // Thrash = RETURN to the model from two migrations ago (A→B→A):
            // the ping-pong of two configurations sharing this dbDir. A first
            // migration (no history) and a deliberate onward change (A→B→C)
            // stay quiet; with two configs fighting, every leg after the first
            // round-trip IS a bounce-back, so the real case still fires on
            // every subsequent leg. (The prev.model check is kept even though a
            // real migration to a different target implies it — defense in
            // depth against a hand-edited manifest.)
            const isThrash =
              prev !== null && prev.model !== this.options.modelName &&
              twoAgo !== null && twoAgo.model === this.options.modelName;
            if (isThrash) {
              const ageHours = Math.max(0, Math.round((Date.now() - twoAgo!.ts) / 3_600_000));
              logger.warn(
                `[store] MODEL ALTERNATION on the shared table: '${this.options.modelName}' was already here ~${ageHours}h ago ` +
                `(migrations: '${twoAgo!.model}' → '${prev!.model}' → back to '${this.options.modelName}'). ` +
                `Two configurations sharing this dbDir are thrashing it — each open serves an empty store until re-ingest. ` +
                `Fix the EMBEDDING_MODEL drift, or give each model its own dbDir.`,
              );
              metrics.increment('knowledge_store_model_migration_total', 1, { alternation: 'true' });
            } else {
              metrics.increment('knowledge_store_model_migration_total', 1, { alternation: 'false' });
            }
            this.prevMigration = prev;
            this.lastMigration = { model: this.options.modelName, ts: Date.now() };
            // Persisted by the saveManifest() later in openInternal.
          }
        } catch (schemaErr) {
          // A migration failure is fatal — re-throw so the caller learns the store
          // could not be brought to a consistent state. Only a pure schema-read
          // failure (before migration began) is downgraded to a warning.
          if (migrationInProgress) throw schemaErr;
          logger.warn('[store] Failed to read table schema:', schemaErr);
        }
      } else {
        // Same warm-up as the migration branch above: createTable() throws
        // "embedder dimension unknown" on a never-initialized embedder. This
        // branch (no existing table — fresh dbDir or first-ever run) hit exactly
        // that when the embedding factory handed back its model-mismatch local
        // fallback, which is constructed but never initialize()d: every one of
        // the caller's init retries burned against the same cached instance.
        if (this.embedder.getDimension() === null) {
          await this.withEmbedderReconnect(embedder => embedder.embedMany([' ']));
        }
        this.table = await this.createTable();
      }

      await this.evictOldRecords();
      await this.pruneOrphanedMigrationDirs();

      // Persist manifest after every successful open so that table name
      // changes (from migration, re-embed rename, etc.) survive crashes.
      await this.saveManifest();
    } catch (err) {
      logger.error('[store] Failed to open database:', err);
      // Roll back a partial open: connect() may have succeeded (this.db set) before a
      // later step (createTable/migration/evict/saveManifest) threw. Leaving this.db set
      // makes a subsequent open() short-circuit on `if (this.db) return` and treat a
      // half-open store (this.table possibly null) as ready. Null both so the next open
      // genuinely retries.
      try { await this.db?.close(); } catch { /* best-effort */ }
      this.db = null;
      this.table = null;
      throw err;
    }
  }

  private async handleModelChange(oldModel: string, newModel: string, strategy: MigrationStrategy): Promise<MigrationResult> {
    logger.info(`[store] Executing migration strategy: ${strategy}`);
    logger.info(`[store] Old model: ${oldModel}, New model: ${newModel}`);

    switch (strategy) {
      case 'drop':
        return this.migrationDrop(oldModel, newModel);
      case 're-embed':
        return this.migrationReEmbed(oldModel, newModel);
      case 'backup':
        return this.migrationBackup(oldModel, newModel);
      default:
        logger.warn(`[store] Unknown migration strategy '${strategy}', falling back to 'backup'`);
        return this.migrationBackup(oldModel, newModel);
    }
  }

  private async migrationBackup(_oldModel: string, newModel: string): Promise<MigrationResult> {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupTableName = `${this.tableName}_backup_${timestamp}`;
    logger.warn(`[store] Backing up table to ${backupTableName} and recreating with model ${newModel}`);

    if (!this.table || !this.db) {
      throw new Error('Table not connected');
    }

    // Best-effort: the count is only used for logging and the result summary, so a
    // transient countRows() failure must not abort the backup (previously it threw
    // while the fallback ladder could still escalate to a data-destroying drop).
    let count = -1;
    try {
      count = await this.table.countRows();
    } catch (err) {
      logger.warn(`[store] countRows failed before backup (continuing): ${err instanceof Error ? err.message : String(err)}`);
    }

    // Close current table handle
    this.table = null;
    
    // In LanceDB, tables are directories. Rename the .lance directory.
    const oldDir = path.join(this.options.dbDir, `${this.tableName}.lance`);
    const backupDir = path.join(this.options.dbDir, `${backupTableName}.lance`);
    
    try {
      if (fs.existsSync(oldDir)) {
        await fsPromises.rename(oldDir, backupDir);
        logger.info(`[store] Successfully backed up database directory to ${backupDir}`);
      }
    } catch (err) {
      logger.error(`[store] Atomic backup failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }

    // Create fresh table
    this.table = await this.createTable();
    // Table name unchanged (still canonical 'knowledge'), but persist to be safe.
    await this.saveManifest();
    logger.info(`[store] Migration complete: ${count >= 0 ? count : 'unknown count of'} documents backed up, fresh table created with model ${newModel}`);

    return { strategy: 'backup', success: true, documentsProcessed: Math.max(0, count) };
  }

  private async migrationDrop(_oldModel: string, newModel: string): Promise<MigrationResult> {
    logger.warn(`[store] Dropping table and recreating with model ${newModel} (data will be lost)`);

    if (!this.table || !this.db) {
      throw new Error('Table not connected');
    }

    const count = await this.table.countRows();
    logger.warn(`[store] Deleting ${count} existing documents`);

    await this.db.dropTable(this.tableName);
    this.table = await this.createTable();
    // Table name unchanged (still canonical 'knowledge'), but persist to be safe.
    await this.saveManifest();

    logger.info(`[store] Migration complete: ${count} documents removed, table recreated with model ${newModel}`);

    return { strategy: 'drop', success: true, documentsProcessed: count };
  }

  private async migrationReEmbed(_oldModel: string, newModel: string): Promise<MigrationResult> {
    logger.info(`[store] Re-embedding documents with model ${newModel} (data will be preserved)`);

    if (!this.table || !this.db) {
      throw new Error('Table not connected');
    }

    const totalDocs = await this.table.countRows();
    logger.info(`[store] Processing ${totalDocs} documents for re-embedding...`);

    let embedded = 0;
    const batchSize = 50;
    const tempTableName = `${this.tableName}_migration_${Date.now()}`;

    try {
      // Create new table BEFORE dropping the old one to prevent data loss on failure
      logger.info(`[store] Creating new table ${tempTableName} for migration...`);
      const newTable = await this.createTable(tempTableName);

      for (let i = 0; i < totalDocs; i += batchSize) {
        const batchRows = await this.table.query().limit(batchSize).offset(i).toArray();

        const batchDocs = batchRows.flatMap(row => {
          let metadata: Record<string, unknown> = {};
          try { metadata = JSON.parse(row.metadata as string); } catch {
            logger.warn('[store] Skipping row with corrupted metadata during re-embed migration');
          }
          return [{
            url: row.url as string,
            text: row.text as string,
            content: row.content as string | undefined,
            metadata,
            workspace: (row.workspace as string) || 'global',
            is_global: !!row.is_global,
            ingestion_type: (row.ingestion_type as string) || metadata['ingestionType'] || 'synthesis-description',
            timestamp: Number(row.timestamp),
          }];
        });

        const texts = batchDocs.map(d => d.text);
        // Reconnect-wrapped like the warm-up embed in openInternal: a re-embed
        // migration is a LONG operation, exactly when a leader idle-dispose /
        // step-down (ECONNREFUSED fast-fail) is most likely — and any throw
        // here escalates through openInternal's fallback ladder to the 'backup'
        // strategy, which replaces the fully-intact table with an EMPTY one.
        // One transient blip must not convert "preserve my data" into that.
        const vectors = await this.withEmbedderReconnect(embedder => embedder.embedMany(texts));
        // Same last-gate integrity check as addDocumentsToStore: this path
        // writes vectors through its own table handle and previously had none.
        assertValidEmbeddingVectors(vectors, batchDocs.length, this.embedder.getDimension?.());

        const records = batchDocs.map((doc, idx) => ({
          vector: Array.from(vectors[idx]!),
          url: doc.url,
          text: doc.text,
          content: doc.content || null,
          metadata: JSON.stringify(doc.metadata),
          workspace: doc.workspace,
          is_global: doc.is_global,
          ingestion_type: doc.ingestion_type,
          timestamp: BigInt(doc.timestamp),
        }));

        await newTable.add(records);
        embedded += batchDocs.length;

        if (embedded % 100 === 0 || embedded === totalDocs) {
          logger.info(`[store] Re-embedded ${embedded}/${totalDocs} documents`);
        }
      }

      // Only drop old table after successful completion
      logger.info(`[store] Migration successful, dropping old table ${this.tableName}...`);
      const canonicalName = 'knowledge'; // We try to return to the canonical name if possible
      const oldTableName = this.tableName;

      // Crash-ordering constraint: point the manifest at the fully populated
      // temp table BEFORE dropping the old one. If the process dies between the
      // drop and the post-rename manifest save below, the next startup would
      // otherwise open the (now-dropped) old name, create an empty table under
      // it, and pruneOrphanedMigrationDirs would reap the temp dir — the only
      // remaining copy of the data. With this save, a manifest referencing a
      // table that contains the data exists at every instant, and prune never
      // touches the manifest-referenced dir. If the save fails, abort while the
      // old table is still intact.
      this.tableName = tempTableName;
      if (!(await this.saveManifest())) {
        this.tableName = oldTableName;
        throw new Error(`Cannot persist manifest for ${tempTableName}; aborting before dropping ${oldTableName}`);
      }
      await this.db.dropTable(oldTableName);

      // LanceDB has no rename API, but its tables are plain directories on disk.
      // Rename the temp directory to the canonical table name so that the next
      // process start finds 'knowledge' (not 'knowledge_migration_<ts>').
      logger.info(`[store] Renaming ${tempTableName} to ${canonicalName}...`);
      try {
        const tempDir = path.join(this.options.dbDir, `${tempTableName}.lance`);
        const canonicalDir = path.join(this.options.dbDir, `${canonicalName}.lance`);
        
        // If canonical name was already something else and it still exists, 
        // we might need to handle it. But we just dropped it above.
        await fsPromises.rename(tempDir, canonicalDir);

        this.tableName = canonicalName;
        if (await this.saveManifest()) {
          // Reopen the canonical table so this.table reflects the renamed path
          this.table = await this.db.openTable(this.tableName);
        } else {
          // The directory rename to the canonical name already happened on disk,
          // but the manifest still says tempTableName (persisted successfully
          // above, before the old table was dropped). Left as-is, the next
          // process start would read that stale name, find no such directory
          // (renamed away), and silently CREATE A NEW EMPTY TABLE under it —
          // stranding every re-embedded document in the now-unreferenced
          // canonical directory with no recovery path (pruneOrphanedMigrationDirs
          // doesn't recognize a bare 'knowledge.lance' as orphaned migration
          // material). Revert the rename so the manifest (still correctly
          // pointing at tempTableName, from the pre-drop save above) and the
          // on-disk layout agree again — the data stays fully intact and
          // accessible under its temp name either way. Deliberately NOT thrown:
          // the migration itself fully succeeded and the in-memory handle is
          // fine, so surfacing this as a migration failure would trip the
          // caller's re-embed-failed fallback to the 'backup' strategy, which
          // would needlessly rename this perfectly good, fully re-embedded data
          // out of the way and start a fresh empty table over one manifest
          // write hiccup.
          logger.error('[store] Failed to persist canonical table name after rename — reverting to keep manifest and disk in sync.');
          try {
            await fsPromises.rename(canonicalDir, tempDir);
            this.tableName = tempTableName;
            this.table = await this.db.openTable(this.tableName);
            logger.info(`[store] Migrated data remains safe and accessible as ${tempTableName}; canonical rename deferred to a future successful manifest save.`);
          } catch (revertErr) {
            // The revert itself failed too. fs.rename is atomic on a single
            // filesystem — a failed rename never leaves data half-moved — so
            // the data is still fully at canonicalDir, not tempDir. The outer
            // catch below was written for a DIFFERENT case (the first rename
            // never happening at all) and would wrongly point the manifest at
            // tempTableName, whose directory no longer exists on disk. Instead,
            // try to persist a manifest against the name that actually matches
            // disk right now, so the mismatch this whole branch exists to avoid
            // doesn't reappear one level deeper.
            logger.error(`[store] Revert rename also failed; data remains on disk at ${canonicalDir}: ${revertErr}`);
            // Everything from here on is wrapped in its OWN try/catch and never
            // rethrows: a third compounding failure (e.g. openTable() itself
            // throwing, on the same underlying disk fault that already broke
            // two renames) must not escape to the outer catch (renameErr)
            // either — that one assumes data is still at tempDir, which by
            // this point is doubly false.
            // The manifest repair is deliberately NOT gated behind the table
            // reopen: saveManifest depends only on writeFile/rename, not on an
            // open table, so a reopen-only failure (a LanceDB-level fault on an
            // otherwise-writable filesystem) must not skip a repair the code can
            // still make — a skipped repair leaves the persisted manifest
            // pointing at the nonexistent temp name, which is the next-restart
            // empty-table hazard this whole branch exists to prevent.
            this.tableName = canonicalName;
            let reopened = false;
            try {
              this.table = await this.db.openTable(this.tableName);
              reopened = true;
            } catch (openErr) {
              // A third compounding failure: even reopening the table at its
              // actual on-disk location failed. This process has no working
              // table handle for it, but the data itself should still be
              // physically intact at canonicalDir (only the rename and its
              // revert have run, and neither drops data — they only move a
              // directory or fail outright). The manifest repair below still
              // proceeds, so a future restart can find the data even though
              // this process cannot serve it.
              logger.error(`[store] CRITICAL: could not reopen the table at '${canonicalName}' after a failed rename revert (${openErr}). Data should still be intact on disk at ${canonicalDir}, but this process has no working table handle for it. Attempting the manifest repair anyway so a restart can find the data; verify ${canonicalDir} exists if problems persist.`);
            }
            try {
              if (await this.saveManifest()) {
                logger.warn(`[store] Recovered: manifest now points at '${canonicalName}', matching the data's actual on-disk location${reopened ? '' : ' (this process still has no working table handle — restart to serve it)'}.`);
              } else {
                // Both the revert and this recovery manifest save failed. The
                // on-disk manifest (last persisted pointing at tempTableName,
                // before the old table was dropped) now disagrees with disk.
                // Fail loud rather than let a future restart silently create
                // an empty table under the stale name.
                logger.error(`[store] CRITICAL: could not persist a manifest matching disk after a failed rename revert. Data is intact on disk at ${canonicalDir} (table '${canonicalName}'), but the persisted manifest is stale and points at '${tempTableName}', which no longer exists. If this process exits before a future successful manifest save, the next start will not find the data automatically — manually repair the manifest to point at '${canonicalName}' before restarting.`);
              }
            } catch (manifestErr) {
              logger.error(`[store] CRITICAL: manifest repair threw after a failed rename revert (${manifestErr}). Data is intact on disk at ${canonicalDir} (table '${canonicalName}'), but the persisted manifest is stale and points at '${tempTableName}'. Manually repair the manifest to point at '${canonicalName}' before restarting.`);
            }
          }
        }
      } catch (renameErr) {
        // If rename fails (cross-device, permissions, etc.) we keep the temp name
        // but CRITICALLY we now persist it in the manifest so future sessions
        // will find it automatically.
        logger.warn(`[store] Directory rename failed, persisting temp table name in manifest: ${renameErr}`);
        this.tableName = tempTableName;
        await this.saveManifest();
        
        this.table = newTable;
        logger.info(`[store] Migrated data is safe in ${tempTableName} and tracked via manifest.`);
      }

      logger.info(`[store] Migration complete: ${embedded} documents re-embedded with model ${newModel}`);

      return { strategy: 're-embed', success: true, documentsProcessed: embedded };
    } catch (error) {
      logger.error(`[store] Migration failed at ${embedded}/${totalDocs}:`, error);
      logger.error(`[store] Original data is still intact in table ${this.tableName}`);
      throw error;
    }
  }

  private async createTable(name: string = this.tableName): Promise<lancedb.Table> {
    if (!this.db) throw new Error('Database not connected');
    if (this.retrieval === 'bm25') {
      return createBm25StoreTable(this.db, name);
    }
    const dim = this.embedder.getDimension();
    if (dim === null) throw new Error('[store] Cannot create table: embedder dimension unknown (not yet initialized)');
    return createStoreTable(this.db, name, dim, this.options.modelName);
  }

  private async withEmbedderReconnect<T>(fn: (embedder: IEmbedder) => Promise<T>): Promise<T> {
    if (this.retrieval === 'bm25' || !this.options.embedder) {
      throw new Error('[store] withEmbedderReconnect called without an embedder (bm25 mode?) — internal invariant violated');
    }
    try {
      return await fn(this.options.embedder);
    } catch (err) {
      if (isEmbedderUnreachable(err) && this.options.reconnectFactory) {
        logger.warn('[store] Embedder server unreachable, reconnecting and retrying...');
        this.options.embedder = await this.options.reconnectFactory();
        return fn(this.options.embedder);
      }
      throw err;
    }
  }

  /**
   * Internal helper to get a fresh table handle, ensuring we see the latest
   * documents added by other processes. Re-opening a table in LanceDB is 
   * a cheap manifest re-read.
   */
  private async getFreshTable(): Promise<lancedb.Table> {
    return (await this.openFreshTable()).table;
  }

  /**
   * Re-open the table and report whether the returned handle is a genuinely fresh
   * re-open (`stale=false`) or a fallback to the previously-cached handle after a
   * transient re-open failure (`stale=true`). The FTS skip-guards must reason about
   * the freshness of the handle THEY hold, not a shared field a concurrent op can
   * reset out from under them — so staleness is returned per-call, not stored.
   */
  private async openFreshTable(): Promise<{ table: lancedb.Table; stale: boolean }> {
    if (!this.db) throw new Error('Store not open');
    try {
      this.table = await this.db.openTable(this.tableName);
      return { table: this.table, stale: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // If the table genuinely no longer exists (dropped/renamed by another
      // process's migration), do NOT serve a stale handle that points at a gone
      // table — invalidate and surface the error so callers fail clearly.
      if (/not found|does not exist|no such table/i.test(msg)) {
        this.table = null;
        throw err;
      }
      if (!this.table) throw err;
      // Transient (lock/IO) refresh failure: keep using the existing handle, but
      // log at WARN so the degraded path is visible rather than silent, and report
      // the handle as stale so version-based skip guards fail safe (rebuild, don't skip).
      logger.warn(`[store] Failed to refresh table handle, using existing: ${msg}`);
      return { table: this.table, stale: true };
    }
  }

  /**
   * Run a table operation under the same close-coordination guard addDocuments uses:
   * register into activeWrites BEFORE checking isClosing (so close() can't observe an
   * empty set and tear down the connection mid-flight), and skip cleanly if the store
   * is already closing. Compaction (optimize/rebuildFtsIndex) runs in the background
   * right after a run completes — exactly when a Ctrl+C-driven close() is most likely
   * to race it — so both must be tracked, not just writes.
   */
  private async trackOperation<T>(label: string, whenClosing: T, fn: () => Promise<T>): Promise<T> {
    let resolveWrite!: () => void;
    const writePromise = new Promise<void>((resolve) => { resolveWrite = resolve; });
    this.activeWrites.add(writePromise);
    try {
      if (this.isClosing) {
        logger.debug(`[store] Skipping ${label} — store is closing`);
        return whenClosing;
      }
      return await fn();
    } finally {
      this.activeWrites.delete(writePromise);
      resolveWrite();
    }
  }

  async addDocuments(docs: StoreDocument[]): Promise<void> {
    // FIX (#3): Register the write promise BEFORE checking isClosing to prevent
    // close() from reading an empty activeWrites set and closing the DB.
    let writeResolve: () => void;
    const writePromise = new Promise<void>((resolve) => { writeResolve = resolve; });
    this.activeWrites.add(writePromise);

    try {
      // Now check isClosing after registering
      if (this.isClosing) {
        logger.warn(`[store] Skipping addDocuments — store is closing`);
        metrics.increment('knowledge_store_add_documents_total', 1, { status: 'ignored_closing' });
        return;
      }

      let table = await this.getFreshTable();
      const workspace = this.getWorkspace();

      // The write attempt (with its Lance commit-conflict retry loop) is shared
      // by both retrieval modes; only the embedding step differs. bm25 mode runs
      // it WITHOUT the embedder-reconnect wrapper — there is no embedder there.
      const runWriteAttempt = async (): Promise<AddDocumentsOutcome> => {
        let retryCount = 0;
        const MAX_RETRIES = 5;
        const BASE_DELAY = 100;

        while (retryCount <= MAX_RETRIES) {
          try {
            const isGlobal = this.options.knowledgeMode === 'global';
            if (this.retrieval === 'bm25') {
              return await addDocumentsBm25ToStore(
                table,
                docs,
                () => this.isClosing,
                workspace,
                isGlobal
              );
            }
            return await addDocumentsToStore(
              table,
              docs,
              this.embedder,
              () => this.isClosing,
              workspace,
              isGlobal
            );
          } catch (err) {
            // Detect commit conflicts typical of cross-process write contention
            if (isLanceCommitConflict(err)) {
              retryCount++;
              if (retryCount > MAX_RETRIES) throw err;

              // Exponential backoff with jitter
              const delay = Math.floor(Math.random() * (BASE_DELAY * Math.pow(2, retryCount - 1)));
              logger.debug(`[store] Write contention detected, retrying ${retryCount}/${MAX_RETRIES} after ${delay}ms...`);
              await new Promise(r => setTimeout(r, delay));

              // Refresh the table handle AND rebind the local so the retry writes
              // against the latest committed version. Discarding this return (the prior
              // bug) left every retry re-running against the same version-pinned snapshot,
              // so a Version-mismatch conflict re-failed all 5 attempts and the batch was
              // silently dropped under concurrent cross-process writes.
              table = await this.getFreshTable();
              continue;
            }
            throw err;
          }
        }
        // Unreachable: the loop only exits via return or throw. Present so the
        // outcome type stays non-optional for the accounting below.
        throw new Error('[store] addDocuments retry loop exited without result');
      };

      const outcome = this.retrieval === 'bm25'
        ? await runWriteAttempt()
        : await this.withEmbedderReconnect<AddDocumentsOutcome>(runWriteAttempt);

      // Exactly one outcome per logical addDocuments call. Attempts that failed and
      // were then recovered by the reconnect/conflict retries are not counted here
      // and are not logged at ERROR — only a write that is actually abandoned is.
      // An empty batch is a no-op and is not counted at all, as before.
      if (outcome !== 'empty') {
        metrics.increment('knowledge_store_add_documents_total', 1, {
          status: outcome === 'ignored_closing' ? 'ignored_closing' : 'success',
        });
      }
    } catch (err) {
      metrics.increment('knowledge_store_add_documents_total', 1, { status: 'error' });
      logger.error('[store] Failed to add documents:', err);
      throw err;
    } finally {
      this.activeWrites.delete(writePromise);
      writeResolve!();
    }
  }

  private async getReranker(): Promise<lancedb.rerankers.RRFReranker> {
    if (!this.rrfReranker) {
      this.rrfReranker = await (await getLancedb()).rerankers.RRFReranker.create();
    }
    return this.rrfReranker;
  }

  async search(query: string, options: { limit?: number } = {}): Promise<StoreDocument[]> {
    // Coordinate with close(): register in activeWrites and skip cleanly if the store is
    // closing, so a teardown (Ctrl+C / dispose) can't run db.close() while this query is
    // executing against the connection (use-after-close on the native handle).
    return this.trackOperation('search', [] as StoreDocument[], async () => {
      const table = await this.getFreshTable();
      const scopeFilter = this.getScopeFilter();
      if (this.retrieval === 'bm25') {
        // Pure lexical: BM25 over the FTS index — no embed, no RRF fusion, no
        // embedder reconnect (there is no embedding signal to fuse with).
        return this.circuitBreaker.execute(() => searchStoreBm25(table, query, options.limit ?? 5, scopeFilter));
      }
      return this.circuitBreaker.execute(() =>
        this.withEmbedderReconnect(embedder =>
          searchStore(table, embedder, query, this.getReranker.bind(this), options.limit ?? 5, scopeFilter)
        )
      );
    });
  }

  async deleteByUrl(url: string): Promise<void> {
    // Coordinate the delete with close() (register in activeWrites, skip if closing) so a
    // teardown can't run db.close() while this mutation executes against the connection.
    return this.trackOperation('deleteByUrl', undefined, () => this.deleteByUrlInner(url));
  }

  private async deleteByUrlInner(url: string): Promise<void> {
    let retryCount = 0;
    const MAX_RETRIES = 5;
    const BASE_DELAY = 100;
    const scopeFilter = this.getScopeFilter();

    while (retryCount <= MAX_RETRIES) {
      const table = await this.getFreshTable();
      const startTime = Date.now();
      try {
        const escapedUrl = sqlString(url);
        await table.delete(`url = ${escapedUrl} AND (${scopeFilter})`);
        const duration = Date.now() - startTime;
        metrics.observe('knowledge_store_delete_duration_ms', duration);
        metrics.increment('knowledge_store_delete_total', 1, { operation: 'by_url', status: 'success' });
        logger.log(`[store] Deleted chunks for ${url} (scoped)`);
        return;
      } catch (err) {
        if (isLanceCommitConflict(err)) {
          retryCount++;
          if (retryCount > MAX_RETRIES) throw err;
          const delay = Math.floor(Math.random() * (BASE_DELAY * Math.pow(2, retryCount - 1)));
          logger.debug(`[store] Delete contention detected for ${url}, retrying ${retryCount}/${MAX_RETRIES} after ${delay}ms...`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        
        const duration = Date.now() - startTime;
        metrics.observe('knowledge_store_delete_duration_ms', duration, { status: 'error' });
        metrics.increment('knowledge_store_delete_total', 1, { operation: 'by_url', status: 'error' });
        throw err;
      }
    }
  }

  /**
   * @param olderThan When set, only rows with `timestamp < olderThan` are removed.
   *   This is what lets a refresh write the replacement chunks FIRST and prune the
   *   superseded ones after, instead of deleting first and losing the entry
   *   outright if the insert then fails. `timestamp` is used as the discriminator
   *   because it is a real (indexed) column — `contentHash` lives inside the
   *   JSON-encoded `metadata` blob and cannot be filtered on.
   */
  async deleteByUrlAndType(url: string, ingestionType: string, olderThan?: number): Promise<void> {
    // Coordinate with close() — see deleteByUrl. The closing-skip is surfaced
    // rather than silently resolving: a prune skipped because the store is
    // closing (a post-run background ingest racing a Ctrl+C close) leaves
    // duplicates exactly like a failed prune does, but resolved cleanly, so the
    // writer-queue's failed-prune accounting never saw its most common cause.
    if (this.isClosing) {
      logger.warn(`[store] Prune of ${ingestionType} chunks for ${url} skipped — store is closing; superseded duplicates remain until the next refresh.`);
      metrics.increment('knowledge_store_delete_total', 1, { operation: 'by_url_and_type', status: 'skipped_closing' });
    }
    return this.trackOperation('deleteByUrlAndType', undefined, () => this.deleteByUrlAndTypeInner(url, ingestionType, olderThan));
  }

  private async deleteByUrlAndTypeInner(url: string, ingestionType: string, olderThan?: number): Promise<void> {
    let retryCount = 0;
    const MAX_RETRIES = 5;
    const BASE_DELAY = 100;
    const scopeFilter = this.getScopeFilter();

    while (retryCount <= MAX_RETRIES) {
      const table = await this.getFreshTable();
      const startTime = Date.now();
      try {
        const escapedUrl = sqlString(url);
        const escapedType = sqlString(ingestionType);
        // Integer-coerced so the predicate can never carry anything but digits.
        const ageClause = Number.isFinite(olderThan as number)
          ? ` AND timestamp < ${Math.floor(olderThan as number)}`
          : '';
        await table.delete(`url = ${escapedUrl} AND ingestion_type = ${escapedType} AND (${scopeFilter})${ageClause}`);
        const duration = Date.now() - startTime;
        metrics.observe('knowledge_store_delete_duration_ms', duration, { operation: 'by_url_and_type' });
        metrics.increment('knowledge_store_delete_total', 1, { operation: 'by_url_and_type', status: 'success' });
        logger.log(`[store] Deleted ${ingestionType} chunks for ${url} (scoped)${ageClause ? ' older than the replacement' : ''}`);
        return;
      } catch (err) {
        if (isLanceCommitConflict(err)) {
          retryCount++;
          if (retryCount > MAX_RETRIES) throw err;
          const delay = Math.floor(Math.random() * (BASE_DELAY * Math.pow(2, retryCount - 1)));
          logger.debug(`[store] Delete-by-type contention detected for ${url}, retrying ${retryCount}/${MAX_RETRIES} after ${delay}ms...`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }

        const duration = Date.now() - startTime;
        metrics.observe('knowledge_store_delete_duration_ms', duration, { operation: 'by_url_and_type', status: 'error' });
        metrics.increment('knowledge_store_delete_total', 1, { operation: 'by_url_and_type', status: 'error' });
        throw err;
      }
    }
  }

  /**
   * Refresh the timestamp of one CURRENT generation for url+type — the
   * revalidation "touch" for the writer-queue's content-unchanged skip. Without
   * it a stable page kept its original timestamp forever: with
   * KNOWLEDGE_STORE_MAX_SERVE_AGE_DAYS set, the serve-age gate then treated the
   * entry as permanently stale (a live re-scrape on every run, for exactly the
   * content that never changes), and TTL eviction eventually deleted an entry
   * that had been re-verified byte-identical possibly hours earlier.
   */
  async touchByUrlAndType(url: string, ingestionType: string, generationTs: number, newTs: number): Promise<void> {
    return this.trackOperation('touchByUrlAndType', undefined, async () => {
      let retryCount = 0;
      const MAX_RETRIES = 5;
      const BASE_DELAY = 100;
      const scopeFilter = this.getScopeFilter();
      while (retryCount <= MAX_RETRIES) {
        const table = await this.getFreshTable();
        try {
          const escapedUrl = sqlString(url);
          const escapedType = sqlString(ingestionType);
          // valuesSql with integer-coerced literals: timestamp is an Int64 column,
          // and both inputs are integer-coerced so the SQL can never carry
          // anything but digits.
          await table.update({
            where: `url = ${escapedUrl} AND ingestion_type = ${escapedType} AND timestamp = ${Math.floor(generationTs)} AND (${scopeFilter})`,
            valuesSql: { timestamp: String(Math.floor(newTs)) },
          });
          logger.log(`[store] Refreshed timestamp for unchanged ${ingestionType} chunks of ${url}`);
          return;
        } catch (err) {
          if (isLanceCommitConflict(err)) {
            retryCount++;
            if (retryCount > MAX_RETRIES) throw err;
            const delay = Math.floor(Math.random() * (BASE_DELAY * Math.pow(2, retryCount - 1)));
            await new Promise(r => setTimeout(r, delay));
            continue;
          }
          throw err;
        }
      }
    });
  }

  async findDocumentsByUrl(url: string): Promise<StoreDocument[]> {
    // Coordinate with close(): findByUrl runs via the writer-queue in the post-run
    // background window (link-description storage), exactly when a Ctrl+C-driven
    // close() is most likely to race it — read against a freed native handle otherwise.
    return this.trackOperation('findDocumentsByUrl', [] as StoreDocument[], async () => {
      const table = await this.getFreshTable();
      const scopeFilter = this.getScopeFilter();
      return findDocumentsByUrl(table, url, scopeFilter);
    });
  }

  async exportForWeb(outputPath: string): Promise<void> {
    // Reachable from the public SDK (exportKnowledge()) at any time — coordinate with
    // close() like the other reads so a concurrent teardown can't free the native handle
    // mid-query and surface a use-after-close to the caller.
    return this.trackOperation('exportForWeb', undefined, async () => {
    const table = await this.getFreshTable();
    const scopeFilter = this.getScopeFilter();

    logger.info(`[store] Exporting knowledge store for web to: ${outputPath} (scope=${scopeFilter})`);

    // 1. Fetch all synthesis-description entries
    // We only want the high-quality summaries and their vectors for semantic search in the UI.
    const results = await table
      .query()
      .where(`ingestion_type = 'synthesis-description' AND (${scopeFilter})`)
      .toArray();

    // 2. Format for web
    // We use a compact format to keep the JSON size manageable
    const exportData = results.map(r => {
      let metadata: Record<string, unknown> = {};
      try {
        metadata = JSON.parse(r.metadata as string);
      } catch {
        logger.debug('[store] Corrupted metadata for row in rebuildDocument');
        // Fallback for corrupted metadata
      }
      
      return {
        url: r.url as string,
        // The text is the summary/description
        text: r.text as string,
        // The vector is the model-dimension embedding — vector/hybrid mode only;
        // a bm25 store has no vector column, so the export omits it entirely.
        ...(this.retrieval === 'vector'
          ? { v: Array.from(r.vector as Float32Array) }
          : {}),
        // Minimal metadata needed for the UI
        m: {
          d: metadata['description'] || '',
          t: Number(r.timestamp),
        }
      };
    });

    // 3. Save to file
    try {
      const dir = path.dirname(outputPath);
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(outputPath, JSON.stringify(exportData), 'utf-8');
      logger.info(`[store] Successfully exported ${exportData.length} entries to ${outputPath}`);
    } catch (err) {
      logger.error(`[store] Failed to export knowledge store for web:`, err);
      throw err;
    }
    });
  }

  async findByUrl(url: string): Promise<StoreDocument[]> {
    return this.findDocumentsByUrl(url);
  }

  async rebuildDocument(url: string): Promise<{ text: string; description: string | null; metadata: Record<string, unknown>; ageDays?: number } | null> {
    // Runs mid-research (scrape cache lookup); coordinate with close() so a teardown
    // can't free the native handle while this query is in flight.
    return this.trackOperation('rebuildDocument', null, async () => {
    const table = await this.getFreshTable();
    const scopeFilter = this.getScopeFilter();

    const startTime = Date.now();
    const escapedUrl = sqlString(url);

    // limit > 1 deliberately: after a failed prune two generations of this URL can
    // coexist, and LanceDB's fragment-scan order typically returns the OLDEST row
    // first — limit(1) would serve the superseded content (and feed its older
    // timestamp to the serve-age gate) until the next successful ingest.
    const whereClause = `url = ${escapedUrl} AND ingestion_type = 'synthesis-description' AND (${scopeFilter})`;
    let results = await table
      .query()
      .where(whereClause)
      .limit(16)
      .toArray();
    if (results.length === 16) {
      // Cap hit: the OLD generation alone may have filled all 16 slots (a long
      // description chunks into many rows), leaving the newest generation
      // entirely outside the fragment-scan window — the sort below would then
      // pick "newest of the stale". Re-fetch with a bound two generations of
      // one URL cannot plausibly reach.
      results = await table
        .query()
        .where(whereClause)
        .limit(1024)
        .toArray();
    }

    const duration = Date.now() - startTime;
    metrics.observe('knowledge_store_query_duration_ms', duration, { operation: 'rebuild_document' });
    metrics.increment('knowledge_store_query_total', 1, { operation: 'rebuild_document' });

    if (results.length === 0) {
      metrics.increment('knowledge_store_cache_hits_total', 1, { status: 'miss' });
      return null;
    }
    // Newest generation wins, never row order. Ties (multiple chunk rows from
    // the same write batch share one timestamp — see writer-queue.ts's
    // insertedAt) break on chunkIndex ascending: only the chunk-0 row carries
    // the complete `content` field this method promises callers ("...→
    // unfragmented original markdown, not stitched vector chunks" per
    // rebuildDocuments()'s doc comment in research-knowledge-search.ts).
    // LanceDB's fragment-scan order is not insertion order, so without this a
    // non-zero chunk sorting first would silently return just that one
    // chunk's own fragment in place of the full document.
    const chunkIndexOf = (row: { metadata?: unknown; timestamp?: unknown }): number => {
      try {
        const parsed = JSON.parse(row.metadata as string);
        return typeof parsed.chunkIndex === 'number' ? parsed.chunkIndex : 0;
      } catch {
        return 0;
      }
    };
    results.sort((a: { metadata?: unknown; timestamp?: unknown }, b: { metadata?: unknown; timestamp?: unknown }) => {
      const tsDiff = Number(b.timestamp) - Number(a.timestamp);
      return tsDiff !== 0 ? tsDiff : chunkIndexOf(a) - chunkIndexOf(b);
    });

    const r = results[0];
    // Read-time freshness. The stored timestamp (ms) is otherwise discarded here;
    // compute the row's age so we can (a) optionally treat an over-age row as a
    // cache miss and (b) surface the age to callers so it never reaches the model
    // as timeless/authoritative content.
    const rawAgeMs = Date.now() - Number(r.timestamp);
    // Guard against a missing/corrupt timestamp: Math.max does NOT sanitize NaN, and an
    // undefined ageDays cleanly omits the age label rather than surfacing "~NaN day(s)".
    const hasAge = Number.isFinite(rawAgeMs);
    const ageMs = hasAge ? Math.max(0, rawAgeMs) : 0;
    const ageDays = hasAge ? Math.floor(ageMs / 86_400_000) : undefined;
    const maxServeAgeDays = this.options.maxServeAgeDays ?? 0;
    if (maxServeAgeDays > 0 && hasAge && ageMs > maxServeAgeDays * 86_400_000) {
      metrics.increment('knowledge_store_cache_hits_total', 1, { status: 'stale' });
      logger.log(`[store] Cache stale for ${url} (${ageDays}d > ${maxServeAgeDays}d serve limit) — treating as miss`);
      return null;
    }
    try {
      const metadata = JSON.parse(r.metadata as string);
      const description: string | null = typeof metadata.description === 'string' ? metadata.description : null;
      // description is complete on every chunk row (spread verbatim from
      // item.metadata at ingest time — see writer-queue.ts's docs.map), unlike
      // r.text, which is only that ONE row's own chunk fragment. Prefer it
      // over r.text so a selected non-content, non-chunk-0 row still returns
      // a complete (if shorter) document instead of a silently truncated one.
      const textToReturn = (r.content as string) || description || (r.text as string) || '';
      metrics.increment('knowledge_store_cache_hits_total', 1, { status: 'hit' });
      logger.log(`[store] Cache hit: synthesis-description for ${url} (${textToReturn.length} chars, ~${ageDays ?? '?'}d old)`);
      return { text: textToReturn, description, metadata, ageDays };
    } catch {
      logger.debug(`[store] Parse error reading cached content for ${url}`);
      metrics.increment('knowledge_store_cache_hits_total', 1, { status: 'parse_error' });
      return null;
    }
    });
  }

  async findRelevantUrls(query: string, options: { limit?: number } = {}): Promise<{ url: string; description: string; provenance?: string }[]> {
    // Runs mid-research from both orchestrators + the knowledge-search tool. Keep the
    // circuitBreaker/embedder-reconnect INSIDE the tracked fn so a clean close-skip
    // returns [] rather than surfacing a use-after-close error that trips the breaker.
    return this.trackOperation('findRelevantUrls', [] as { url: string; description: string; provenance?: string }[], async () => {
      const table = await this.getFreshTable();
      const scopeFilter = this.getScopeFilter();
      if (this.retrieval === 'bm25') {
        // Pure lexical: BM25 over the FTS index — no embed, no RRF fusion, no
        // embedder reconnect (there is no embedding signal to fuse with).
        return this.circuitBreaker.execute(() => findRelevantUrlsBm25(table, query, options.limit ?? 20, scopeFilter));
      }
      return this.circuitBreaker.execute(() =>
        this.withEmbedderReconnect(embedder =>
          findRelevantUrls(table, embedder, query, this.getReranker.bind(this), options.limit ?? 20, scopeFilter)
        )
      );
    });
  }

  async rebuildFtsIndex(): Promise<boolean> {
    return this.trackOperation('FTS index rebuild', false, () => this._rebuildFtsIndex());
  }

  private async _rebuildFtsIndex(): Promise<boolean> {
    // Serialize under the same cross-process lock optimize() uses. rebuildFtsIndex and
    // optimize are a matched pair that both commit new manifest versions; two processes
    // finishing runs against a shared store could otherwise race two createIndex() calls,
    // wasting a full rebuild (LanceDB's optimistic commit surfaces the loser as a conflict).
    return this.options.withLock ? this.options.withLock(() => this._rebuildFtsIndexInner()) : this._rebuildFtsIndexInner();
  }

  private async _rebuildFtsIndexInner(): Promise<boolean> {
    const { table, stale } = await this.openFreshTable();
    try {
      const count = await table.countRows();
      if (count === 0) {
        logger.debug('[store] Skipping FTS index rebuild (table is empty)');
        return false;
      }
      // Skip when the table version is unchanged since our last rebuild: the existing
      // FTS index already covers exactly these rows, so a rebuild would only churn out a
      // new index version for no search benefit. The version advances on EVERY committed
      // transaction (add/delete/optimize), so unlike row count it detects an equal-count
      // re-ingest (delete N + add N) that changes the indexed row set — the case that would
      // otherwise silently leave new content out of the keyword/BM25 index.
      const version = await table.version();
      // Only trust the skip when we hold a genuinely fresh handle. If getFreshTable
      // fell back to a stale cached handle, version() may read an old snapshot that
      // happens to equal lastFtsVersion — skipping a rebuild that new content needs.
      // Fail safe: rebuild.
      if (!stale && this.lastFtsVersion === version) {
        logger.debug(`[store] Skipping FTS index rebuild (table version unchanged at ${version})`);
        return false;
      }
      logger.info('[store] Rebuilding FTS indexes...');
      const { Index } = await getLancedb();
      // FTS on 'text' — synthesis descriptions (for semantic/hybrid search)
      await table.createIndex('text', {
        config: Index.fts(),
        replace: true,
      });
      // FTS on 'content' — full article markdown (for keyword/BM25 grep)
      await table.createIndex('content', {
        config: Index.fts(),
        replace: true,
      });
      // Record the post-rebuild baseline from THIS handle, whose version() is
      // checkout-stable: it advances with our own createIndex commits but not with
      // commits from other handles/processes. Re-reading through a fresh handle
      // here (the old code) read the LATEST version instead — addDocuments takes
      // no lock, so rows committed DURING the rebuild were absorbed into the
      // baseline as already-indexed and stayed out of the BM25 leg until an
      // unrelated later commit. Each createIndex commits exactly one version
      // (measured on lancedb 0.29 and re-measured on 0.37.1 — vector index, FTS
      // index and a `replace: true` rebuild each advance version() by exactly
      // 1); anything beyond
      // version+2 means a concurrent commit rebased beneath our index commits, so
      // fall back to the conservative pre-rebuild baseline — the next cleanup
      // sees version > baseline and rebuilds over the missed rows.
      const postVersion = await table.version();
      this.lastFtsVersion = postVersion <= version + 2 ? postVersion : version;
      logger.info('[store] FTS indexes rebuilt (text + content).');
      return true;
    } catch (err) {
      logger.warn('[store] FTS index rebuild failed:', err);
      return false;
    }
  }

  /**
   * Compact the table and prune stale versions/indices.
   *
   * LanceDB is append-/copy-on-write: every addDocuments, delete, and
   * createIndex (FTS rebuild) writes a new manifest version and leaves the old
   * data/index files behind. Nothing reclaims them automatically, so the store
   * grew to ~924 MB on disk for ~21 MB of live data (1939 manifest versions,
   * 752 MB of orphaned FTS indices). table.optimize() merges data fragments and
   * removes versions older than `cleanupOlderThan`.
   *
   * Defaults are conservative for a possibly-shared store: deleteUnverified stays
   * false so files younger than LanceDB's in-flight-transaction window are never
   * removed, and the call is wrapped in withLock (when provided) so a concurrent
   * process isn't mid-write. The `deleteUnverified`/`cleanupOlderThan` options are a
   * reserved knob for a future maintenance path that could reclaim aggressively once
   * the caller guarantees no other instance is running; no command exposes it today,
   * so every production call uses the conservative defaults.
   *
   * Returns true if optimize ran, false if it was skipped (closing/disabled).
   */
  async optimize(options: { cleanupOlderThan?: Date; deleteUnverified?: boolean } = {}): Promise<boolean> {
    return this.trackOperation('optimize', false, () => this._optimize(options));
  }

  private async _optimize(options: { cleanupOlderThan?: Date; deleteUnverified?: boolean } = {}): Promise<boolean> {
    if (this.options.knowledgeMode === 'none') return false;

    const run = async (): Promise<boolean> => {
      const { table, stale } = await this.openFreshTable();
      const startTime = Date.now();
      try {
        // optimize() commits a new manifest version (compaction) but never changes the
        // logical row set, so an FTS index that covered all rows before this call still
        // covers them after. Record whether our rebuild baseline was current going in: if
        // so, we advance it past optimize's version bump below. Otherwise rebuildFtsIndex's
        // unchanged-version skip guard is defeated and every steady-state run needlessly
        // rebuilds + re-optimizes (the disk-bloat regression). A stale baseline (index not
        // current, or never built) is left untouched so the next rebuild still detects the
        // pending change.
        // The row count is sampled BEFORE the version read: since optimize never changes
        // the row set, a same-handle count that differs after the call proves rows were
        // committed DURING optimize's window (rebased beneath its compaction commits) —
        // rows the FTS index does not cover, which the baseline advance below must skip.
        const rowCountBefore = !stale && this.lastFtsVersion !== null ? await table.countRows() : null;
        const wasFtsIndexCurrent = rowCountBefore !== null && this.lastFtsVersion === await table.version();
        // cleanupOlderThan defaults to now: prune every prunable old version. The
        // current version is always retained, and (with deleteUnverified=false)
        // physical files inside LanceDB's safety window are kept regardless.
        const cleanupOlderThan = options.cleanupOlderThan ?? new Date();
        const stats = await table.optimize({
          cleanupOlderThan,
          deleteUnverified: options.deleteUnverified ?? false,
        });
        const duration = Date.now() - startTime;
        metrics.observe('knowledge_store_optimize_duration_ms', duration);
        metrics.increment('knowledge_store_optimize_total', 1);
        const removed = stats?.prune?.oldVersionsRemoved ?? 0;
        const bytesRemoved = stats?.prune?.bytesRemoved ?? 0;
        logger.info(`[store] Optimize complete: removed ${removed} old version(s), reclaimed ${bytesRemoved} bytes (${duration}ms).`);
        // Keep the FTS skip-guard baseline in sync with optimize's layout-only version bump
        // so the next rebuildFtsIndex correctly skips when no content changed. Stamp from
        // THIS handle (checkout-stable: it advances with optimize's own commits but not
        // with foreign ones — a fresh re-open here read the latest version and absorbed
        // concurrent commits), and only when the row count is unchanged: a differing count
        // means an addDocuments landed inside optimize's window and must not be recorded
        // as already-indexed (the baseline stays put, so the next rebuild catches it).
        if (wasFtsIndexCurrent && (await table.countRows()) === rowCountBefore) {
          this.lastFtsVersion = await table.version();
        }
        return true;
      } catch (err) {
        logger.warn('[store] Optimize failed:', err);
        return false;
      }
    };

    return this.options.withLock ? this.options.withLock(run) : run();
  }

  private async evictOldRecords(): Promise<void> {
    const table = await this.getFreshTable();

    try {
      const scopeFilter = this.getScopeFilter();
      // knowledgeMode='none' means no store is active — nothing to evict.
      if (scopeFilter === '1 = 0') return;

      const ttlDays = this.options.ttlDays ?? 30;
      // Math.trunc: ttlDays is schema-typed as a plain number (fractional values
      // are accepted), and BigInt() throws a RangeError on a non-integer — which
      // would otherwise silently disable eviction entirely for this run (caught
      // by the catch below and only logged) whenever the configured value or the
      // current timestamp happens to leave a fractional cutoff.
      const cutoffTimestamp = Math.trunc(Date.now() - (ttlDays * 24 * 60 * 60 * 1000));
      // Scope eviction to this workspace only — do not evict other projects' data.
      await table.delete(`timestamp < ${BigInt(cutoffTimestamp)} AND (${scopeFilter})`);
      logger.log(`[store] Ran eviction for records older than ${ttlDays} days [scope: ${scopeFilter}]`);
    } catch (err) {
      logger.warn('[store] Failed to evict old records:', err);
    }
  }

  private async pruneOrphanedMigrationDirs(): Promise<void> {
    // Only prune once the canonical table is confirmed open. If it failed to
    // open, the real data may still live in a `_migration_`/`_backup_` dir that
    // the manifest points at — never reap dirs when we can't positively
    // establish which one is live.
    if (!this.table) return;
    // A manifest that EXISTS but failed to parse means the live table name is
    // unknown: loadManifest fell back to the default, so an orphan scan would
    // classify the real live `knowledge_migration_<ts>` dir (the persisted
    // re-embed rename-failure state) as garbage and delete it. Skip pruning
    // entirely in that state; the dirs can be reaped once a valid manifest is
    // back (the next successful open rewrites it).
    if (this.manifestLoadState === 'corrupt') {
      logger.warn('[store] Skipping migration-dir pruning: the manifest exists but is unparseable, so the live table cannot be positively identified.');
      return;
    }
    try {
      // The dir the manifest currently points at is the live table — NEVER
      // delete it, even if its name contains `_migration_`/`_backup_` (a
      // persisted re-embed rename-failure leaves the live data in a temp dir).
      const activeDir = `${this.tableName}.lance`;
      const entries = await fsPromises.readdir(this.options.dbDir, { withFileTypes: true });

      const migrationDirs: string[] = [];
      const backupDirs: string[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const name = entry.name;
        if (name === activeDir || !name.endsWith('.lance')) continue;
        // Check `_backup_` FIRST: a re-embed rename-failure can leave the table
        // named `..._migration_<ts>`, and a later backup of it produces
        // `..._migration_<ts>_backup_<ts2>` — an intentional, recoverable backup
        // that must NOT be misclassified as a reapable migration temp.
        if (name.includes('_backup_')) backupDirs.push(name);
        else if (name.includes('_migration_')) migrationDirs.push(name);
      }

      // `_migration_` dirs are transient temp tables from an interrupted
      // re-embed; the live one is excluded above, so the rest are safe garbage.
      for (const name of migrationDirs) {
        const fullPath = path.join(this.options.dbDir, name);
        logger.info(`[store] Removing orphaned migration temp directory: ${name}`);
        await fsPromises.rm(fullPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }

      // `_backup_` dirs are intentional, user-recoverable snapshots from the
      // 'backup' migration strategy. RETAIN the most recent one (deleting it
      // would make 'backup' silently equivalent to 'drop'); prune only older,
      // superseded backups so they don't accumulate. Rank by the trailing
      // `_backup_<timestamp>` suffix, NOT by whole-name sort: the prefix is the
      // table name AT BACKUP TIME — legitimately `knowledge` OR
      // `knowledge_migration_<ts>` (persisted re-embed rename failure) — and
      // `knowledge_b…` < `knowledge_m…` lexicographically, so a whole-name sort
      // retained an OLD migration-named backup while deleting a NEWER
      // `knowledge_backup_*`.
      if (backupDirs.length > 1) {
        const ranked = await Promise.all(
          backupDirs.map(async name => ({ name, ts: await this.backupDirTimestamp(name) }))
        );
        ranked.sort((a, b) => a.ts - b.ts);
        // Retain older backups until they age past the store's own TTL, not just
        // the single newest one. Two sessions configured with DIFFERENT embedding
        // models alternate migrations against the shared table (each open sees
        // "wrong model" → backup → fresh table), and keep-only-newest deleted the
        // only surviving copy of the first model's data after just two
        // alternations — silent, permanent loss. A backup older than ttlDays holds
        // only rows eviction would have deleted anyway, so time-based retention
        // matches the store's own data-retention contract.
        const ttlDays = this.options.ttlDays ?? 30;
        const backupCutoff = Math.trunc(Date.now() - (ttlDays * 24 * 60 * 60 * 1000));
        for (const { name, ts } of ranked.slice(0, -1)) {
          if (ts >= backupCutoff) continue;
          const fullPath = path.join(this.options.dbDir, name);
          logger.info(`[store] Removing superseded backup directory: ${name}`);
          await fsPromises.rm(fullPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }
    } catch (err) {
      logger.warn('[store] Failed to prune orphaned migration directories:', err);
    }
  }

  /**
   * Creation time of a backup dir, for retention ranking in
   * pruneOrphanedMigrationDirs. Parses the trailing `_backup_<timestamp>` suffix
   * (an ISO timestamp with `:`/`.` mapped to `-`, exactly as migrationBackup
   * writes it); falls back to directory mtime for names that don't parse, and to
   * 0 (ranked oldest, pruned first) if even stat fails.
   */
  private async backupDirTimestamp(name: string): Promise<number> {
    const m = name.match(/_backup_(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.lance$/);
    if (m) {
      const parsed = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
      if (!Number.isNaN(parsed)) return parsed;
    }
    try {
      const stat = await fsPromises.stat(path.join(this.options.dbDir, name));
      return stat.mtimeMs;
    } catch {
      return 0;
    }
  }

  async count(): Promise<number> {
    if (!this.db) return 0;
    // Track against close() — this read had no try/catch, so a teardown racing db.close()
    // here would surface as an uncaught use-after-close. trackOperation makes close() wait.
    return this.trackOperation('count', 0, async () => {
      const table = await this.getFreshTable();
      const scopeFilter = this.getScopeFilter();
      const count = await table.countRows(scopeFilter);
      metrics.setGauge('knowledge_store_total_documents', count);
      return count;
    });
  }

  /**
   * Get granular counts for local vs global entries.
   * @param workspace - Optional workspace to filter project-specific counts.
   *                    Defaults to the store's configured workspace.
   */
  async countScoped(workspace?: string): Promise<{ local: number; global: number; projects: number }> {
    if (!this.db) return { local: 0, global: 0, projects: 0 };

    // Coordinate with close() — runs from healthcheck + research-config status display.
    // Keep the contention-retry loop INSIDE the tracked fn so a clean close-skip returns
    // zeroed counts rather than throwing a non-retryable use-after-close.
    return this.trackOperation('countScoped', { local: 0, global: 0, projects: 0 }, async () => {
      let retryCount = 0;
      const MAX_RETRIES = 5;
      const BASE_DELAY = 100;

      while (retryCount <= MAX_RETRIES) {
        try {
          const table = await this.getFreshTable();
          const ws = normalizeWorkspacePath(workspace || this.getWorkspace());
          const escaped = sqlString(ws);

          const [local, global] = await Promise.all([
            table.countRows(`workspace = ${escaped}`),
            table.countRows(`is_global = true`)
          ]);

          const allWorkspaces = await table.query()
            .select(['workspace'])
            .toArray();

          const uniqueWorkspaces = new Set<string>();
          for (const row of allWorkspaces) {
            if (row.workspace) uniqueWorkspaces.add(row.workspace as string);
          }

          return { local, global, projects: uniqueWorkspaces.size };
        } catch (err) {
          if (isLanceCommitConflict(err)) {
            retryCount++;
            if (retryCount > MAX_RETRIES) throw err;
            const delay = Math.floor(Math.random() * (BASE_DELAY * Math.pow(2, retryCount - 1)));
            logger.debug(`[store] Read contention detected in countScoped, retrying ${retryCount}/${MAX_RETRIES} after ${delay}ms...`);
            await new Promise(r => setTimeout(r, delay));
            continue;
          }
          throw err;
        }
      }
      return { local: 0, global: 0, projects: 0 }; // Should not be reached
    });
  }

  async clear(filter?: string): Promise<void> {
    if (!this.db) throw new Error('Store not open');
    // Coordinate with close() — see deleteByUrl.
    return this.trackOperation('clear', undefined, () => this.clearInner(filter));
  }

  private async clearInner(filter?: string): Promise<void> {
    let retryCount = 0;
    const MAX_RETRIES = 5;
    const BASE_DELAY = 100;

    while (retryCount <= MAX_RETRIES) {
      try {
        const table = await this.getFreshTable();
        const scopeFilter = filter || this.getScopeFilter();
        const startTime = Date.now();

        // Scoped clear instead of dropping table to preserve other workspace data
        await table.delete(scopeFilter);

        const duration = Date.now() - startTime;
        metrics.observe('knowledge_store_clear_duration_ms', duration);
        metrics.increment('knowledge_store_clear_total', 1, { status: 'success' });
        // Report what is actually left in THIS store's scope. A caller-supplied `filter`
        // clears only part of it, so a hard-coded 0 here made the gauge claim an empty
        // store while rows remained (count() refreshes it, but only when next called).
        // Best-effort: a failed recount must not turn a successful clear into an error.
        try {
          metrics.setGauge('knowledge_store_total_documents', await table.countRows(this.getScopeFilter()));
        } catch {
          // gauge stays at its previous value until the next count()
        }
        logger.info(`[store] Knowledge store cleared for scope: ${scopeFilter}`);
        return;
      } catch (err) {
        if (isLanceCommitConflict(err)) {
          retryCount++;
          if (retryCount > MAX_RETRIES) {
            metrics.increment('knowledge_store_clear_total', 1, { status: 'error' });
            throw err;
          }
          const delay = Math.floor(Math.random() * (BASE_DELAY * Math.pow(2, retryCount - 1)));
          logger.debug(`[store] Write contention detected in clear, retrying ${retryCount}/${MAX_RETRIES} after ${delay}ms...`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        metrics.increment('knowledge_store_clear_total', 1, { status: 'error' });
        logger.error('[store] Failed to clear knowledge store:', err);
        throw err;
      }
    }
  }

  isStoreClosed(): boolean {
    return this.isClosing;
  }

  async close(): Promise<void> {
    this.isClosing = true;

    if (this.activeWrites.size > 0) {
      const maxWaitMs = 10000;
      const writesCount = this.activeWrites.size;
      let timeoutId: NodeJS.Timeout | undefined;
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error('Close timeout')), maxWaitMs);
        });
        // We don't need a .catch() on Promise.allSettled because it never rejects,
        // but we DO need to ensure the timeoutPromise rejection is caught if it fires AFTER the race.
        timeoutPromise.catch((err: Error) => logger.debug(`[store] Background timeout rejection: ${err.message}`));
        
        await Promise.race([
          Promise.allSettled(Array.from(this.activeWrites)),
          timeoutPromise
        ]);
      } catch (_err) {
        logger.warn(`[store] Closing with ${this.activeWrites.size} pending operations after timeout (started with ${writesCount})`);
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    }

    try {
      this.table = null;
      this.rrfReranker = null;
      if (this.db) {
        // close() is typed void, but the native LanceDB binding may dispatch
        // file-descriptor/manifest-flush teardown asynchronously. Await it (via
        // Promise.resolve so a sync void return is fine too) before dropping the
        // reference, so a rapid close→reconnect can't observe a half-flushed manifest.
        await Promise.resolve(this.db.close());
        this.db = null;
      }
    } catch (err) {
      logger.error('[store] Error during close:', err);
    }
  }
}