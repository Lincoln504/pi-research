/**
 * Worker Pool Manager
 *
 * Manages the lifecycle of the worker pool for browser operations.
 * Extracted from BrowserTaskScheduler for better separation of concerns.
 */

import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FixedClusterPool, WorkerChoiceStrategies } from 'poolifier';
import { logger } from '../../logger.ts';
import { metrics } from '../../utils/metrics.ts';
import type { Config } from '../../config.ts';
import { getConfig } from '../../config.ts';
import { ensureBrowserCacheDir, getBrowserEnv, getBrowserProfileDir, getMaxWorkers } from './config.ts';
import { ensureBrowserInstalled } from './ensure-browser.ts';
import { cleanupStaleProfiles } from './cleanup-utils.ts';
import { cleanupOrphanedCamoufoxProcesses } from './browser-cleanup.ts';
import { setupMasterIpcErrorHandler, guardPoolEmitter, isBenignClusterIpcError } from './thread-worker-lifecycle.ts';
import { ServiceLifecycle, type IService } from '../../core/service-registry.ts';
import { raceWithDeadline } from '../../utils/safe-unref.ts';
import { ServiceNames } from '../../core/interfaces/service-names.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Worker pool manager for browser operations.
 */
/**
 * The pool's dispatch shape: how a worker is chosen, and how much each may hold.
 *
 * Separated out so it is testable. The claim this configuration makes is behavioural
 * — that no task is parked behind a busy worker while another idles — and the first
 * test written for it asserted that this file contained the string
 * "WorkerChoiceStrategies.LEAST_USED", which passes against an implementation that
 * dispatches nothing.
 *
 * LEAST_USED picks the node minimising executing + queued. ROUND_ROBIN is a bare
 * modular cursor whose only filter is a one-time `ready` flag — it cannot see load,
 * and poolifier consults per-node capacity only AFTER the strategy has chosen. A task
 * handed to a busy node is queued ON that node and never re-routed, so one degraded
 * worker takes a share of every burst with it: on 2026-08-15 a worker whose browser
 * launch hung was still handed roughly one turn in six, and the run lost exactly the
 * three queries that landed on it while five workers sat idle.
 *
 * The guarantee is conditional, not absolute, and worth stating precisely: a
 * load-reading strategy never parks a task WHILE A FREE NODE EXISTS. The
 * PriorityTaskQueue above normally makes sure one does, by capping in-flight work at
 * exactly WORKER_THREADS x WORKER_CONCURRENCY — which is why a WORKER_CONCURRENCY
 * change has to rebuild the pool, or the two layers disagree about capacity. But that
 * cap is released early when a caller aborts a task still running on a worker, and a
 * respawning worker is not `ready`, so there are windows where every node is genuinely
 * full. In those, ties resolve to the lowest-index node and a task does park.
 *
 * Which is also why poolifier's stolen-task accounting defect is made rare rather than
 * unreachable: stealing fires only when something is queued on a node, and a stolen
 * task's completion decrements the ORIGINAL node's executing count instead of the one
 * that ran it, freeing a slot on a worker that is still working. That produced 1,425
 * genuinely overlapping task pairs across 37 days at a configured concurrency of 1.
 *
 * LEAST_BUSY was the other candidate and is worse here: it minimises accumulated
 * run+wait time, which turns on per-task performance measurement for every task and
 * still lets a busy fast worker outrank an idle slow one. LEAST_USED overrides no
 * statistics requirements, so it costs nothing extra.
 */
export function buildWorkerPoolOptions(config: Config): {
    workerChoiceStrategy: typeof WorkerChoiceStrategies[keyof typeof WorkerChoiceStrategies];
    enableTasksQueue: boolean;
    tasksQueueOptions: { concurrency: number };
} {
    return {
        workerChoiceStrategy: WorkerChoiceStrategies.LEAST_USED,
        enableTasksQueue: true,
        tasksQueueOptions: { concurrency: config.WORKER_CONCURRENCY },
    };
}

export class WorkerPoolManager implements IService {
    readonly name = ServiceNames.WORKER_POOL_MANAGER;
    lifecycle = ServiceLifecycle.UNINITIALIZED;

    private pool: FixedClusterPool | null = null;
    private poolInitializationPromise: Promise<FixedClusterPool> | null = null;
    private currentWorkerCount: number | null = null;
    /** Per-worker task concurrency the LIVE pool was built with. Baked into
     *  poolifier's tasksQueueOptions at construction and not changeable after, so a
     *  change has to recreate the pool — the upper PriorityTaskQueue recomputes its
     *  own capacity from the same two values on every task, and the two disagreeing
     *  is what lets a task be queued on a worker that the queue believes is free. */
    private currentWorkerConcurrency: number | null = null;
    private consecutiveErrors: number = 0;
    private isShuttingDown: boolean = false;
    // Monotonic shutdown generation. Each shutdown() bumps it, so an in-flight
    // ensurePool() that started before the shutdown can detect it even after
    // isShuttingDown has been reset to false (shutdown resets it so the instance
    // is reusable). A bare boolean can't distinguish "no shutdown" from "a
    // shutdown already started AND finished while I was building the pool" —
    // exactly the window that let a freshly-built pool survive un-referenced.
    private generation: number = 0;
    // Monotonic per-pool-INSTANCE token. Bumped every time a new FixedClusterPool is
    // constructed (including a same-generation worker-count recreation, which `generation`
    // does NOT track). Each pool's error/exit handlers capture the epoch they belong to and
    // ignore events once it is superseded, so a trailing error from a destroyed pool's dying
    // worker cannot inflate the live pool's health counter and trip a spurious auto-recovery.
    private poolEpoch: number = 0;
    // FIX (#12): Flag to indicate a pool reset is in progress
    private _resetInProgress: boolean = false;
    // Handle for the schedulePoolReset() destroy timer, so shutdown() can cancel a pending
    // reset instead of letting it fire after teardown and clobber a freshly-rebuilt pool.
    private _resetTimer: ReturnType<typeof setTimeout> | null = null;
    // One in-flight destroy promise per pool instance. Both the auto-recovery timer
    // and shutdown() can try to destroy the same pool (observed 2026-10-08 during a
    // leader-handover storm: "Cannot destroy an already destroying pool"). A second
    // destroy() racing the first wipes worker listeners (terminate →
    // removeAllListeners) while the first is still sending kill messages — the fatal
    // IPC re-emit window. Sharing one promise per pool makes that race impossible.
    private _destroyInFlight: Map<object, Promise<void>> = new Map();

    /**
     * Serialize pool destruction: the first caller wins; later callers await the
     * same promise instead of racing a second destroy(). Rejections that merely
     * report a concurrent/finished destroy are treated as success — the pool is
     * gone either way, and re-throwing them would turn a benign race into a
     * logged (and potentially escalated) failure.
     */
    private destroyPoolOnce(deadPool: object): Promise<void> {
        let p = this._destroyInFlight.get(deadPool);
        if (!p) {
            p = (deadPool as { destroy: () => Promise<void> }).destroy().catch((e: unknown) => {
                if (e instanceof Error && /already (destroying|destroyed|starting)/i.test(e.message)) {
                    return;
                }
                throw new Error(`Worker pool destroy failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
            });
            void p.then(() => this._destroyInFlight.delete(deadPool));
            this._destroyInFlight.set(deadPool, p);
        }
        return p;
    }

    constructor(
        private readonly onPoolError?: (error: Error, consecutiveErrors: number) => void
    ) {}

    /**
     * Ensure the pool is initialized with the current config.
     * Recreates the pool if the worker count has changed.
     */
    async ensurePool(config?: Config): Promise<FixedClusterPool> {
        const maxWorkers = getMaxWorkers(config);

        // Fast-fail if a shutdown is in progress — the caller should retry after
        // the shutdown completes (isShuttingDown is reset to false on completion).
        // This check must come BEFORE the cached-pool fast-path below because
        // pool.destroy() may be in flight while this.pool is still non-null.
        // Returning a mid-destroy pool would cause poolifier to throw
        // "Cannot execute a task on destroying pool".
        if (this.isShuttingDown) {
            throw new Error('Worker pool is shutting down');
        }

        // FIX (#12): If a pool reset is in progress, wait briefly and retry
        // instead of creating a duplicate pool.
        if (this._resetInProgress) {
            const maxWait = 3000;
            const interval = 100;
            const deadline = Date.now() + maxWait;
            while (this._resetInProgress && Date.now() < deadline) {
                await new Promise(r => setTimeout(r, interval));
            }
            if (this._resetInProgress) {
                throw new Error('Worker pool is being reset, please retry');
            }
            // Reset complete — recurse once to get the fresh pool
            return this.ensurePool(config);
        }

        // If pool exists, worker count matches, and we are not shutting down,
        // return the existing pool immediately.
        const workerConcurrency = (config || getConfig()).WORKER_CONCURRENCY;
        if (this.pool && this.currentWorkerCount === maxWorkers && this.currentWorkerConcurrency === workerConcurrency) {
            return this.pool;
        }

        // Use a promise to coalesce concurrent initialization calls
        if (this.poolInitializationPromise) {
            return this.poolInitializationPromise;
        }

        // Snapshot the generation this init belongs to. If a shutdown bumps it
        // while we await below (ensureBrowserInstalled can be slow), the checks
        // after pool construction tear the new pool down instead of leaking it.
        const myGeneration = this.generation;
        this.poolInitializationPromise = (async () => {
            try {
                if (this.pool && (this.currentWorkerCount !== maxWorkers || this.currentWorkerConcurrency !== workerConcurrency)) {
                    logger.log(`[WorkerPoolManager] Pool shape changed (workers ${this.currentWorkerCount} -> ${maxWorkers}, concurrency ${this.currentWorkerConcurrency} -> ${workerConcurrency}), recreating pool...`);
                    this.poolEpoch++; // intentional destroy: silence the dying pool's exit events
                    await this.destroyPoolOnce(this.pool);
                    this.pool = null;
                }

                this.currentWorkerCount = maxWorkers;
                this.currentWorkerConcurrency = workerConcurrency;

                // Install the master-side IPC guard BEFORE any worker is forked, so a
                // `write EPIPE` on a closing worker channel (poolifier dispatch racing a
                // 429-driven respawn) is swallowed instead of crashing the pi host via an
                // unhandled cluster.Worker 'error'. Idempotent — only installs once.
                setupMasterIpcErrorHandler();

                logger.log(`[WorkerPoolManager] Initializing Unified FixedClusterPool (Size: ${maxWorkers}) on PID ${process.pid}`);

                ensureBrowserCacheDir();

                // Provision the camoufox browser if it is missing. This is a no-op
                // (cheap existsSync) when the browser is already installed — i.e. on
                // every install path whose postinstall ran (pi extension, plain npm).
                // It only does work on install flows that skip postinstall (e.g.
                // `npm install --ignore-scripts`), where the binary would
                // otherwise be absent and the first scrape would fail.
                await ensureBrowserInstalled();

                const browserEnv = getBrowserEnv(config);

                // Reclaim browser profiles leaked by a previously crashed run
                // (Playwright self-cleans on a normal browser.close(); only an
                // abnormal exit leaves them behind — and on a tmpfs /tmp that is
                // leaked RAM). Lock-aware, so profiles in use by this or a
                // concurrent instance are spared. Fire-and-forget: never block
                // or fail pool startup. Sweeps the dedicated profile dir plus
                // the legacy os.tmpdir() location for pre-upgrade leftovers.
                const STALE_PROFILE_MS = 60 * 60 * 1000; // 1 hour
                void cleanupStaleProfiles(getBrowserProfileDir(config), STALE_PROFILE_MS)
                    .catch((e) => logger.debug('[WorkerPoolManager] Profile sweep (profile dir) failed:', e));
                void cleanupStaleProfiles(undefined, STALE_PROFILE_MS)
                    .catch((e) => logger.debug('[WorkerPoolManager] Profile sweep (legacy tmp) failed:', e));

                // SIGKILL backstop: reap Camoufox processes orphaned by a PRIOR run that
                // died abruptly (kill -9, crash) before its graceful shutdown could fire.
                // The sweep is pi-research-specific (matches our camoufox-bin / profile
                // marker, never the user's system Firefox) and orphan-aware (only kills
                // processes whose parent is dead), so camoufox owned by THIS or a concurrent
                // live instance is spared. Fire-and-forget; never block pool startup.
                void cleanupOrphanedCamoufoxProcesses()
                    .catch((e) => logger.debug('[WorkerPoolManager] Startup orphan sweep failed:', e));


                // thread-worker.mjs is the esbuild-compiled bundle of thread-worker.ts and its
                // local imports. Using a pre-compiled JS file eliminates any TypeScript loading
                // concern in cluster child processes — no execArgv loader flags needed.
                const workerPath = join(__dirname, './thread-worker.mjs');

                // Fail loud and actionable if the worker bundle is missing. It is built by the
                // `prepare` lifecycle (scripts/build.cjs), not committed to git, so a clone that
                // skipped install scripts (or a partial install) leaves it absent. Without this
                // guard poolifier throws an opaque ERR_MODULE_NOT_FOUND for the worker FILE and
                // then respawns workers forever — the exact crash-loop that masks the real cause.
                if (!existsSync(workerPath)) {
                    throw new Error(
                        `Browser worker bundle is missing at ${workerPath}. ` +
                        `It is produced by the build step; reinstall the extension (e.g. \`pi update --extensions\`) ` +
                        `or run \`npm install\` in the extension directory so the prepare/build script regenerates it.`,
                    );
                }

                // A bundle that EXISTS but is corrupted (truncated or partially overwritten
                // file — observed 2026-10-08: a git checkout missing files) fails with a bare
                // SyntaxError in every forked worker — code-1 exits with no worker-side log,
                // the same silent churn signature as a missing bundle. Parse (not execute)
                // the source here so a corrupted bundle fails loudly at pool init instead of
                // masking as worker churn. `node --check` parses .mjs as ESM (~40 ms).
                try {
                    execFileSync(process.execPath, ['--check', workerPath], { stdio: 'pipe' });
                } catch (e) {
                    throw new Error(
                        `Browser worker bundle at ${workerPath} does not parse ` +
                        `(${e instanceof Error ? e.message : String(e)}). ` +
                        `Reinstall the extension (e.g. \`pi update --extensions\`) so the build step regenerates it.`,
                        { cause: e },
                    );
                }

                // Identity token for THIS pool instance. The handlers below compare it against
                // the live `this.poolEpoch` so a superseded pool's trailing events are ignored.
                const myEpoch = ++this.poolEpoch;
                this.pool = new FixedClusterPool(maxWorkers, workerPath, {
                    env: browserEnv,
                    // Prevent query leakage via process.argv in forked workers: cluster
                    // pools fork through cluster.setupPrimary(opts.settings), and
                    // cluster.settings.args defaults to process.argv.slice(2) — without
                    // this, every worker re-exposes the full CLI (research query
                    // included) in `ps`. NB `workerOptions` is a worker_threads-only
                    // poolifier knob; it is ignored by cluster pools.
                    settings: { args: [] },
                    errorHandler: (e: Error) => {
                        // Ignore events from a pool that has since been replaced/destroyed — a
                        // trailing error from an old pool's dying worker must not affect the live one.
                        if (this.poolEpoch !== myEpoch) return;
                        // A benign IPC teardown error (EPIPE/ECONNRESET/channel-closed) from a worker
                        // that is shutting down is not a health signal; counting it toward the
                        // consecutive-error threshold can trip auto-recovery on a healthy pool.
                        if (isBenignClusterIpcError(e)) {
                            logger.debug('[WorkerPoolManager] Ignoring benign cluster IPC error:', e);
                            return;
                        }
                        this.consecutiveErrors++;
                        // Session-scoped on purpose. This handler is installed on the pool,
                        // and the pool is built lazily inside whichever research run first
                        // needed a browser — so the run-registry context every later
                        // invocation inherits is that FIRST run's, long after it was
                        // discarded. Pool health is process state, not run accounting.
                        metrics.session.increment('browser_pool_errors_total', 1);
                        logger.error('[WorkerPoolManager] Cluster Error:', e);
                        if (this.consecutiveErrors >= 3) {
                            metrics.session.increment('browser_pool_unhealthy_events_total', 1);
                            logger.error(`[WorkerPoolManager] Worker pool may be unhealthy: ${this.consecutiveErrors} consecutive errors. Consider restarting.`);
                            if (this.onPoolError) {
                                this.onPoolError(e, this.consecutiveErrors);
                            }
                            this.schedulePoolReset();
                        }
                    },
                    exitHandler: (code: number) => {
                        // A worker we destroy on purpose exits with code null — but so does one
                        // the OOM killer SIGKILLs, and that is exactly the death mode that leaves
                        // in-flight execute() promises stranded (poolifier never settles them).
                        // Every intentional destroy bumps poolEpoch first, so a null-code exit
                        // that still matches the live epoch is an unexpected death and must count
                        // toward auto-recovery like any other abnormal exit.
                        //
                        // EXCEPT while this instance is mid-shutdown: the SIGTERM path tears the
                        // process down and workers die with code null while teardown (DAG disposal,
                        // server stop, browser kill) is still unwinding. Counting those deaths as
                        // health faults logged ERROR + scheduled a pointless auto-recovery on a
                        // dying process — every one of the 73 null-code exits across 15 pids in
                        // the 2026-09-01/02 logs coincided with SDK SIGTERM shutdown, tripping
                        // "3 consecutive exits → pool unhealthy" once per dying session. Not a
                        // queue-capacity or OOM problem: zero exits occurred during live research.
                        //
                        // The mid-shutdown flag alone does NOT cover process-GROUP signals: a cron
                        // wrapper like `timeout N` SIGTERMs the whole process group, so the
                        // workers die in the same instant as the master — BEFORE the pool's own
                        // shutdown() runs and sets isShuttingDown (the scheduler reaches
                        // workerPoolManager.shutdown() only after service lookups, a state read
                        // and server.stop()). The SDK signal handler sets PI_PROCESS_EXITING
                        // synchronously as its first action (sdk.ts _onSignal), before any
                        // teardown await, so any exit arriving after that flag is teardown
                        // noise on a dying process, not a health fault.
                        if (code !== 0 && !this.isShuttingDown && !process.env['PI_PROCESS_EXITING'] && this.poolEpoch === myEpoch) {
                            logger.error(`[WorkerPoolManager] Worker exited with code ${code}`);
                            this.consecutiveErrors++;
                            if (this.consecutiveErrors >= 3) {
                                logger.error(`[WorkerPoolManager] Worker pool unhealthy due to 3 consecutive exits. Scheduling auto-recovery...`);
                                if (this.onPoolError) {
                                    this.onPoolError(new Error(`Worker exited with code ${code}`), this.consecutiveErrors);
                                }
                                this.schedulePoolReset();
                            }
                        }
                    },
                    ...buildWorkerPoolOptions(config || getConfig()),
                });
                // poolifier emits PoolEvents.error on pool.emitter with no listener check
                // (its worker once-error handler runs inside the cluster.Worker error
                // dispatch). A listener-less EventEmitter throws, turning a benign
                // teardown EPIPE into an uncaughtException that exits the host. Absorb
                // the re-emit; error accounting stays in errorHandler above.
                guardPoolEmitter(this.pool.emitter);

                // Secondary race check: if a shutdown() was called concurrent with
                // the async pool construction above (between the early check and
                // here). Checking the generation — not just isShuttingDown — catches
                // a shutdown that has already STARTED AND FINISHED during our await
                // (which resets isShuttingDown back to false). shutdown() also awaits
                // this promise, so whichever side runs the destroy, the pool never
                // survives un-referenced.
                if (this.isShuttingDown || this.generation !== myGeneration) {
                    logger.warn('[WorkerPoolManager] Pool initialized but a shutdown intervened. Destroying...');
                    const built = this.pool;
                    // Only null the shared field if it still points at the pool we built —
                    // a concurrent path may already have moved on.
                    if (this.pool === built) this.pool = null;
                    this.poolEpoch++; // intentional destroy: silence the dying pool's exit events
                    await built.destroy().catch((err: unknown) => logger.debug('Swallowed pool destroy error:', err));
                    throw new Error('Worker pool is shutting down');
                }

                metrics.setGauge('browser_pool_workers', maxWorkers);
                metrics.increment('browser_pool_initializations_total', 1, { success: 'true' });

                if (this.lifecycle === ServiceLifecycle.UNINITIALIZED) {
                    this.lifecycle = ServiceLifecycle.INITIALIZED;
                }

                // Clear the coalescing promise on success too (not only on failure).
                // Leaving a resolved promise here means a later ensurePool() call with a
                // CHANGED worker count — which skips the line-79 fast path — would return
                // this stale promise and hand back the OLD pool, silently ignoring the new
                // count. Concurrent callers already hold their own reference to this promise,
                // so clearing it is safe.
                this.poolInitializationPromise = null;

                return this.pool;
            } catch (error) {
                metrics.increment('browser_pool_initializations_total', 1, { success: 'false' });
                // Clean up the promise ONLY on failure, so next caller can retry.
                // On success, we keep it so concurrent callers get the same resolution.
                this.poolInitializationPromise = null;
                throw error;
            }
        })();

        return this.poolInitializationPromise;
    }

    /**
     * Get the current pool instance.
     */
    getPool(): FixedClusterPool | null {
        return this.pool;
    }

    /**
     * Reset consecutive errors counter.
     */
    resetConsecutiveErrors(): void {
        this.consecutiveErrors = 0;
    }

    /**
     * Decay the consecutive-error counter by one. Called on each healthy leadership
     * tick so a single transient blip fades over time WITHOUT fully zeroing the
     * counter. Blind-resetting to zero every tick (the previous behavior) defeated
     * auto-recovery for any crash-loop slower than the threshold-per-tick window: a
     * worker dying once every few seconds never reached `consecutiveErrors >= 3`
     * because the ~5 s leadership tick kept resetting it. Decay lets a sustained slow
     * failure accumulate to the reset threshold while still forgiving isolated blips.
     */
    decayConsecutiveErrors(): void {
        if (this.consecutiveErrors > 0) this.consecutiveErrors--;
    }

    /**
     * Record how the pool is actually distributing work.
     *
     * The head-of-line failure this pool used to have was invisible to every metric
     * and every log line: tasks parked on one node while other nodes idled, and the
     * only trace was a PriorityTaskQueue reporting free slots and an empty backlog
     * while queries timed out. poolifier computes all of it on `pool.info` and
     * nothing read it.
     *
     * `browser_pool_parked_tasks` is the number that should stay at zero: a task
     * queued on a worker node while some other node is idle. Non-zero means the
     * choice strategy handed work to a busy node when a free one existed — which is
     * also the precondition for poolifier's task stealing, and therefore for its
     * stolen-task accounting defect. `stolenTasks` is recorded for the same reason.
     *
     * Two limits, stated because a gauge that reads zero is otherwise taken as proof:
     * `idleWorkerNodes` counts nodes that are READY and free, so during a respawn
     * window a genuinely parked task is attributed to legitimate saturation; and with
     * every node busy the figure is zero by construction, which is correct but is not
     * evidence the strategy is choosing well. `browser_pool_idle_workers` is exported
     * alongside so the denominator is visible rather than inferred.
     *
     * With no pool the gauges are ZEROED rather than left alone. Returning early held
     * the last live reading forever — so a burst that ended with tasks parked left a
     * standing non-zero gauge for a pool that no longer exists, and every later read
     * of it was a report about a dead process.
     *
     * Session-scoped, for the same reason as the pool's error counters above. The only
     * caller is the leader's 5s leadership tick — a self-rescheduling timer chain
     * started when this process won the election, i.e. inside whichever research run
     * first needed a browser. AsyncLocalStorage resolves at emit time from the async
     * resource that fired, so a plain `metrics.setGauge` here would write into that
     * FIRST run's registry for the life of the process: invisible to every later run's
     * summary, and holding a discarded registry reachable through the timer. The pool's
     * dispatch shape is process state, not run accounting.
     */
    recordDispatchHealth(): void {
        const info = (this.pool as unknown as { info?: Record<string, number> } | null)?.info;
        if (!info) {
            metrics.session.setGauge('browser_pool_parked_tasks', 0);
            metrics.session.setGauge('browser_pool_queued_tasks', 0);
            metrics.session.setGauge('browser_pool_idle_workers', 0);
            return;
        }
        const queued = info['queuedTasks'] ?? 0;
        const idle = info['idleWorkerNodes'] ?? 0;
        metrics.session.setGauge('browser_pool_parked_tasks', idle > 0 ? queued : 0);
        metrics.session.setGauge('browser_pool_queued_tasks', queued);
        metrics.session.setGauge('browser_pool_idle_workers', idle);
        // Cumulative, not a level: never zeroed on teardown, or a restart would read
        // as the defect having been fixed.
        metrics.session.setGauge('browser_pool_stolen_tasks', info['stolenTasks'] ?? 0);
    }

    /**
     * Schedule an out-of-band pool reset. Called from poolifier event handlers
     * where destroying the pool synchronously would deadlock. Waits 1 s so the
     * current event-handler call-stack unwinds before the pool is destroyed.
     */
    private schedulePoolReset(): void {
        if (this.isShuttingDown) return;
        // Single-shot: poolifier fires BOTH errorHandler and exitHandler for the same
        // pool failure, and each call would overwrite this._resetTimer — orphaning the
        // first timer so shutdown() can no longer clear it (it then fires late and
        // re-destroys an already-dead pool or races a rebuilt one). Bail if a reset is
        // already pending; the flag is cleared once the reset completes.
        if (this._resetInProgress) return;
        const deadPool = this.pool;
        // FIX (#12): Don't nullify pool immediately — mark it as dead but keep the
        // reference so ensurePool() doesn't create a duplicate while the old one
        // is still being destroyed. Instead, use a flag to signal reset is in progress.
        this._resetInProgress = true;
        this.currentWorkerCount = null;
        this.currentWorkerConcurrency = null;
        this.consecutiveErrors = 0;
        // Pin the generation this reset belongs to. shutdown() bumps generation, so if a
        // shutdown (and a subsequent re-init) happens while this timer is pending, the
        // generation no longer matches and the timer must NOT touch the new pool's state.
        const myGen = this.generation;
        // Session-scoped: every caller of schedulePoolReset is one of the pool's own
        // lifecycle handlers, which carry the async context of pool construction.
        metrics.session.increment('browser_pool_auto_recoveries_total', 1);
        logger.info('[WorkerPoolManager] Pool scheduled for auto-recovery; next ensurePool() will wait for old pool destruction.');
        // Destroy the old pool asynchronously after the event handler returns.
        const t = setTimeout(async () => {
            try {
                // If shutdown() ran while this timer was pending it already destroyed the
                // pool (and bumped the generation), so skip — destroying again is spurious
                // and nulling shared state would clobber a pool rebuilt after the shutdown.
                if (this.isShuttingDown || this.generation !== myGen) return;
                this.poolEpoch++; // intentional destroy: silence the dying pool's exit events
                if (deadPool) await this.destroyPoolOnce(deadPool);
                logger.info('[WorkerPoolManager] Auto-recovery: old pool destroyed.');
            } catch (err) {
                logger.warn('[WorkerPoolManager] Auto-recovery: error destroying old pool:', err);
            } finally {
                this._resetTimer = null;
                // Only clear shared state if we still own this generation (re-check: the
                // await above could have straddled a shutdown).
                if (!this.isShuttingDown && this.generation === myGen) {
                    // Now nullify the dead pool and clear the flag
                    if (this.pool === deadPool) this.pool = null;
                    // Clear the cached init promise too — it still resolves to the now
                    // DESTROYED pool. Without this, the next ensurePool() skips the
                    // (null) fast-path and returns the stale promise, handing callers a
                    // dead pool ("Cannot execute a task on destroying pool"). shutdown()
                    // already clears it; auto-recovery must as well.
                    this.poolInitializationPromise = null;
                    this._resetInProgress = false;
                }
            }
        }, 1000);
        if (t.unref) t.unref();
        this._resetTimer = t;
    }

    /**
     * Check if the pool is shutting down.
     */
    isPoolShuttingDown(): boolean {
        return this.isShuttingDown;
    }

    /**
     * Destroy the pool and clean up resources.
     */
    async shutdown(): Promise<void> {
        if (this.isShuttingDown) return;
        this.isShuttingDown = true;
        // Invalidate any in-flight ensurePool() so the pool it builds is torn down
        // by its own generation check rather than surviving past this shutdown.
        this.generation++;
        // Cancel a pending auto-recovery destroy timer: with the generation now bumped it
        // would no-op anyway, but cancelling frees the handle immediately and avoids a
        // late destroy() racing this teardown.
        if (this._resetTimer) { clearTimeout(this._resetTimer); this._resetTimer = null; }

        // Await an in-flight initialization before tearing down. Without this, a
        // pool whose construction had not yet assigned this.pool when we entered
        // would be built AFTER we returned and leak (cluster workers + Camoufox).
        // The init either self-destroys (generation check) or assigns this.pool,
        // which we then destroy below. Its rejection from the generation check is
        // expected — swallow it.
        const initInFlight = this.poolInitializationPromise;
        if (initInFlight) {
            await initInFlight.catch(() => { /* generation-aborted or failed init — nothing to keep */ });
        }

        if (this.pool) {
            try {
                // Use a timeout for pool destruction. Workers run async browser teardown
                // in their killHandler (context.close / browser.close via Playwright), so
                // allow enough time for those to complete before the IPC channel closes.
                this.poolEpoch++; // intentional destroy: silence the dying pool's exit events
                // Shared promise: if the auto-recovery timer is already destroying this pool
                // (it fired before shutdown cleared the handle), await that destroy instead of
                // racing a second one — the double-destroy race of the 2026-10-08 crash chain.
                const destroyPromise = this.destroyPoolOnce(this.pool);
                destroyPromise.catch((err: Error) => logger.debug(`[WorkerPoolManager] Background pool destroy rejection: ${err.message}`));
                await raceWithDeadline(destroyPromise, 5000);
            } catch (e) {
                logger.warn('[WorkerPoolManager] Pool destruction error:', e);
            }
            // Allow a brief moment for IPC channels and worker browser teardown to complete.
            // Reduced from 1500ms to 200ms because browser processes are now also
            // explicitly cleaned up by the scheduler via killBrowserProcesses.
            await new Promise(resolve => setTimeout(resolve, 200));
            this.pool = null;
        }

        this.poolInitializationPromise = null;
        this.currentWorkerCount = null;
        this.currentWorkerConcurrency = null;
        this.consecutiveErrors = 0;
        // Clear any in-flight auto-recovery flag too: if a schedulePoolReset() timer
        // was pending when shutdown ran, leaving this true makes the next ensurePool()
        // needlessly busy-wait (up to 3 s) and possibly throw "being reset" even though
        // the pool is ready to re-init.
        this._resetInProgress = false;
        // Reset so this instance can be re-used after shutdown — the service
        // registry keeps the same WorkerPoolManager instance across scheduler
        // restarts, so without this reset ensurePool() would permanently throw.
        this.isShuttingDown = false;
    }

    async initialize(): Promise<void> {
        if (this.lifecycle === ServiceLifecycle.INITIALIZED) {
            return;
        }
        this.lifecycle = ServiceLifecycle.INITIALIZING;
        logger.debug('[WorkerPoolManager] Initializing...');
        this.lifecycle = ServiceLifecycle.INITIALIZED;
        logger.debug('[WorkerPoolManager] Initialized');
    }

    async dispose(): Promise<void> {
        if (this.lifecycle === ServiceLifecycle.DISPOSED) {
            return;
        }
        this.lifecycle = ServiceLifecycle.DISPOSING;
        logger.debug('[WorkerPoolManager] Disposing...');
        await this.shutdown();
        this.lifecycle = ServiceLifecycle.DISPOSED;
        logger.debug('[WorkerPoolManager] Disposed');
    }
}
