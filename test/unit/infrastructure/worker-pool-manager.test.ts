/**
 * WorkerPoolManager unit tests
 *
 * Focused on the lifecycle correctness that caused the integration test suites
 * to be describe.skip'd:
 *
 *   Root cause: isShuttingDown was never reset after shutdown() completed.
 *   The service registry keeps the same WorkerPoolManager instance across
 *   scheduler restarts, so ensurePool() would permanently throw "Worker pool
 *   is shutting down" after the first stopBrowserManager() call.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Module-level mocks (must be declared before WorkerPoolManager is imported)
// ---------------------------------------------------------------------------

vi.mock('../../../src/logger.ts', () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), info: vi.fn() },
}));

vi.mock('../../../src/utils/metrics.ts', () => ({
  metrics: { increment: vi.fn(), setGauge: vi.fn(), observe: vi.fn(), session: { increment: vi.fn(), setGauge: vi.fn(), observe: vi.fn() }, },
}));

vi.mock('../../../src/config.ts', () => ({
  getConfig: vi.fn(() => ({ WORKER_CONCURRENCY: 1 })),
}));

// Consolidated mock for browser/config.ts (merged from browser-config.ts + browser-configuration.ts)
vi.mock('../../../src/infrastructure/browser/config.ts', () => ({
  ensureBrowserCacheDir: vi.fn(),
  getBrowserEnv: vi.fn(() => ({})),
  getBrowserCacheDir: vi.fn(() => '/tmp/test-browser-cache'),
  getBrowserProfileDir: vi.fn(() => '/tmp/test-browser-profiles'),
  getCamoufoxBinaryPath: vi.fn(() => '/tmp/test-browser-cache/camoufox'),
  getMaxWorkers: vi.fn(() => 2),
  generateSchedulerVersion: vi.fn(() => 'v1'),
  getSchedulerVersion: vi.fn(() => 'v1'),
  isBrowserAvailable: vi.fn(() => true),
}));

// Profile cleanup is fire-and-forget at pool init; stub it so the test never
// touches the real filesystem.
vi.mock('../../../src/infrastructure/browser/cleanup-utils.ts', () => ({
  cleanupStaleProfiles: vi.fn(async () => ({ removed: 0, errors: 0 })),
}));

// Browser provisioning + orphan sweep run inside ensurePool(); stub them so the
// init path is deterministic and offline. ensureBrowserInstalled is also the
// hook the resurrection test uses to hold the init mid-flight.
vi.mock('../../../src/infrastructure/browser/ensure-browser.ts', () => ({
  ensureBrowserInstalled: vi.fn(async () => {}),
}));
vi.mock('../../../src/infrastructure/browser/browser-cleanup.ts', () => ({
  cleanupOrphanedCamoufoxProcesses: vi.fn(async () => {}),
}));

// The bundle parse guard (execFileSync `node --check`): default no-op success;
// the corrupted-bundle test flips it to throw once.
vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
}));

// existsSync(workerPath) must be truthy so ensurePool() doesn't fail on the
// missing-worker-bundle guard.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: vi.fn(() => true) };
});

// ---------------------------------------------------------------------------
// Minimal FixedClusterPool stub — must use a regular function (not arrow) so
// that vitest allows `new FixedClusterPool(...)` to work.
// ---------------------------------------------------------------------------

const poolRegistry = vi.hoisted(() => ({ instances: [] as any[] }));

vi.mock('poolifier', () => {

  function FixedClusterPool(this: any, _size: number, _path: string, opts?: unknown) {
    const { EventEmitter } = require('node:events');
    this.emitter = new EventEmitter();
    this.execute = vi.fn().mockResolvedValue({});
    this.destroy = vi.fn().mockResolvedValue(undefined);
    this.opts = opts; // recorded so tests can assert what the pool was built with
    poolRegistry.instances.push(this);
    return this;
  }

  return {
    FixedClusterPool,
    WorkerChoiceStrategies: { ROUND_ROBIN: 'ROUND_ROBIN' },
  };
});

// ---------------------------------------------------------------------------
// Import under test (after mocks are registered)
// ---------------------------------------------------------------------------

import { WorkerPoolManager } from '../../../src/infrastructure/browser/worker-pool-manager.ts';
import { ensureBrowserInstalled } from '../../../src/infrastructure/browser/ensure-browser.ts';
import { execFileSync } from 'node:child_process';

const tick = () => new Promise((r) => setTimeout(r, 0));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WorkerPoolManager', () => {
  let manager: WorkerPoolManager;

  beforeEach(() => {
    vi.clearAllMocks();
    poolRegistry.instances.length = 0;
    manager = new WorkerPoolManager();
  });

  describe('isShuttingDown reset — the core regression guard', () => {
    it('resets isShuttingDown to false after shutdown() completes', async () => {
      // Create a pool first so there is something to destroy
      await manager.ensurePool();
      expect(manager.getPool()).not.toBeNull();

      // Shutdown should complete without keeping isShuttingDown = true
      await manager.shutdown();

      // After shutdown the pool reference is cleared
      expect(manager.getPool()).toBeNull();
      expect(manager.isPoolShuttingDown()).toBe(false);   // THE FIX
    });

    it('allows ensurePool() to succeed after a completed shutdown', async () => {
      await manager.ensurePool();
      await manager.shutdown();

      // Without the fix this would throw "Worker pool is shutting down"
      await expect(manager.ensurePool()).resolves.not.toBeNull();
    });

    it('allows multiple stop/start cycles on the same instance', async () => {
      for (let i = 0; i < 3; i++) {
        await manager.ensurePool();
        expect(manager.getPool()).not.toBeNull();

        await manager.shutdown();
        expect(manager.getPool()).toBeNull();
        expect(manager.isPoolShuttingDown()).toBe(false);
      }
    });
  });

  describe('consecutive-error decay (slow crash-loop recovery)', () => {
    it('decays the counter by one without zeroing it, so slow failures still accumulate', () => {
      // White-box: the leadership tick used to blind-reset this to 0 every ~5s,
      // which defeated auto-recovery for any crash-loop slower than 3-errors-per-tick.
      (manager as any).consecutiveErrors = 2;
      manager.decayConsecutiveErrors();
      expect((manager as any).consecutiveErrors).toBe(1);
      manager.decayConsecutiveErrors();
      expect((manager as any).consecutiveErrors).toBe(0);
      // Never goes negative.
      manager.decayConsecutiveErrors();
      expect((manager as any).consecutiveErrors).toBe(0);
    });

    it('resetConsecutiveErrors() still zeroes outright (used by schedule/shutdown paths)', () => {
      (manager as any).consecutiveErrors = 5;
      manager.resetConsecutiveErrors();
      expect((manager as any).consecutiveErrors).toBe(0);
    });
  });

  describe('fast-fail during active shutdown', () => {
    it('throws "Worker pool is shutting down" if ensurePool() is called while shutdown is still in progress (no pool)', async () => {
      // Start with no pool so ensurePool() enters the creation path (not the
      // fast-return-existing-pool path).  Then simulate mid-shutdown state by
      // setting isShuttingDown = true on the bare instance.
      (manager as any).pool = null;
      (manager as any).currentWorkerCount = null;
      (manager as any).isShuttingDown = true;

      await expect(manager.ensurePool()).rejects.toThrow('Worker pool is shutting down');

      // Clean up so subsequent tests are not affected
      (manager as any).isShuttingDown = false;
    });

    it('throws "Worker pool is shutting down" even when a pool reference exists (pool mid-destroy)', async () => {
      // This is the key regression guard: before the fix, ensurePool() had an
      // early return that handed out the cached pool without checking isShuttingDown.
      // If pool.destroy() was in progress the caller would receive a pool in
      // "destroying" state and poolifier would throw
      // "Cannot execute a task on destroying pool".
      const fakePool = {} as any; // simulate a non-null pool reference
      (manager as any).pool = fakePool;
      (manager as any).currentWorkerCount = 1; // same as default maxWorkers mock
      (manager as any).isShuttingDown = true;

      // Should throw even though pool is non-null and worker count matches.
      await expect(manager.ensurePool()).rejects.toThrow('Worker pool is shutting down');

      // Clean up
      (manager as any).pool = null;
      (manager as any).currentWorkerCount = null;
      (manager as any).isShuttingDown = false;
    });
  });

  describe('concurrent initialization coalescing', () => {
    it('returns the same pool for concurrent ensurePool() calls', async () => {
      const [p1, p2, p3] = await Promise.all([
        manager.ensurePool(),
        manager.ensurePool(),
        manager.ensurePool(),
      ]);
      expect(p1).toBe(p2);
      expect(p2).toBe(p3);
    });
  });

  describe('shutdown during in-flight init (resurrection + leak guard)', () => {
    it('tears down a pool built by an init that was in flight when shutdown ran', async () => {
      // Hold the init mid-flight at ensureBrowserInstalled (before the pool is
      // constructed), exactly the window where shutdown() used to skip teardown
      // (this.pool still null) and then reset isShuttingDown=false, letting the
      // init finish and leak a fully-referenced pool.
      let releaseInit!: () => void;
      const initGate = new Promise<void>((resolve) => { releaseInit = resolve; });
      vi.mocked(ensureBrowserInstalled).mockImplementationOnce(async () => { await initGate; });

      const ensurePromise = manager.ensurePool();
      await tick(); // let ensurePool enter the IIFE and block on ensureBrowserInstalled

      // Shutdown while the init is parked. It bumps the generation and awaits the
      // in-flight init rather than returning early.
      const shutdownPromise = manager.shutdown();
      await tick();

      // Let the init proceed: it builds the pool, sees the generation changed,
      // destroys it, and throws.
      releaseInit();
      await shutdownPromise;
      await expect(ensurePromise).rejects.toThrow(/shutting down/);

      // Exactly one pool was constructed, and it was destroyed — not leaked.
      expect(poolRegistry.instances.length).toBe(1);
      expect(poolRegistry.instances[0].destroy).toHaveBeenCalled();
      expect(manager.getPool()).toBeNull();
      expect(manager.isPoolShuttingDown()).toBe(false);

      // The instance is still reusable afterwards.
      await expect(manager.ensurePool()).resolves.not.toBeNull();
    });
  });

  describe('worker argv hygiene (research-query leakage)', () => {
    it('passes cluster settings.args=[] — the knob cluster pools actually honour', async () => {
      // Cluster pools fork via cluster.setupPrimary(opts.settings), where
      // settings.args defaults to process.argv.slice(2): without the override,
      // every forked worker exposes the full CLI (research query included) in
      // `ps`. The previously-passed workerOptions is a worker_threads-only knob
      // poolifier ignores for cluster pools — it must not linger and imply
      // coverage it never provided.
      await manager.ensurePool();

      const opts = poolRegistry.instances[0].opts as any;
      expect(opts.settings).toEqual({ args: [] });
      expect(opts.workerOptions).toBeUndefined();
    });
  });

  describe('idempotent shutdown', () => {
    it('second shutdown() call is a no-op', async () => {
      await manager.ensurePool();
      await manager.shutdown();
      // A second call should not throw
      await expect(manager.shutdown()).resolves.toBeUndefined();
    });
  });

  describe('dispose() delegates to shutdown()', () => {
    it('pool is null and isShuttingDown is false after dispose()', async () => {
      await manager.initialize();
      await manager.ensurePool();
      await manager.dispose();

      expect(manager.getPool()).toBeNull();
      expect(manager.isPoolShuttingDown()).toBe(false);
    });
  });

  describe('destroy serialization (auto-recovery timer vs shutdown race)', () => {
    it('auto-recovery timer and shutdown() share ONE destroy() call', async () => {
      const m = new WorkerPoolManager();
      await m.ensurePool();
      const pool = poolRegistry.instances[0];
      // Slow destroy so the shutdown call lands while it is in flight.
      pool.destroy = vi.fn().mockImplementation(() => new Promise<void>(r => setTimeout(r, 400)));

      // Trip the auto-recovery threshold via the pool's own exit handler
      // (3 non-zero worker exits).
      const opts = pool.opts as any;
      for (let i = 0; i < 3; i++) opts.exitHandler(1);

      // Let the 1 s reset timer fire: the destroy is now in flight.
      await new Promise(r => setTimeout(r, 1100));
      expect(pool.destroy).toHaveBeenCalledTimes(1);

      // shutdown() races the in-flight auto-recovery destroy. clearTimeout in
      // shutdown is a no-op here (the timer already fired), so without
      // destroyPoolOnce this is exactly the "Cannot destroy an already
      // destroying pool" double-destroy of the 2026-10-08 crash chain.
      await m.shutdown();

      // Exactly one destroy() for this pool — no second racing destroy.
      expect(pool.destroy).toHaveBeenCalledTimes(1);
      expect(m.getPool()).toBeNull();
      expect(m.isPoolShuttingDown()).toBe(false);
      // The instance is still reusable.
      await expect(m.ensurePool()).resolves.not.toBeNull();
    }, 15000);

    it('swallows "Cannot destroy an already destroying pool" rejections', async () => {
      const m = new WorkerPoolManager();
      await m.ensurePool();
      const pool = poolRegistry.instances[0];
      pool.destroy = vi.fn().mockRejectedValue(new Error('Cannot destroy an already destroying pool'));

      const opts = pool.opts as any;
      for (let i = 0; i < 3; i++) opts.exitHandler(1);
      // Wait for the reset timer to fire and the rejection to be swallowed.
      await new Promise(r => setTimeout(r, 1300));

      // Reset completed despite the rejection: state cleared, fresh pool builds
      // without a spurious "being reset" error.
      expect(m.getPool()).toBeNull();
      await expect(m.ensurePool()).resolves.not.toBeNull();
    }, 15000);
  });

  describe('PI_PROCESS_EXITING guard (process-group teardown noise)', () => {
    it('does not count non-zero worker exits as health faults while PI_PROCESS_EXITING is set', async () => {
      // A process-group signal (`timeout N` from a cron wrapper) SIGTERMs the
      // workers in the same instant the master runs its handler — BEFORE the
      // pool's own shutdown() sets isShuttingDown. The SDK signal handler sets
      // PI_PROCESS_EXITING synchronously as its first action, so exits arriving
      // after the flag is teardown noise on a dying process, not a fault.
      const m = new WorkerPoolManager();
      await m.ensurePool();
      const opts = poolRegistry.instances[0].opts as any;
      process.env['PI_PROCESS_EXITING'] = '1';
      try {
        // Three non-zero exits would normally trip the auto-recovery threshold.
        for (let i = 0; i < 3; i++) opts.exitHandler(1);
        expect((m as any).consecutiveErrors).toBe(0);
        // No auto-recovery destroy was queued for a healthy pool.
        expect(poolRegistry.instances[0].destroy).not.toHaveBeenCalled();
      } finally {
        delete process.env['PI_PROCESS_EXITING'];
      }
    });

    it('still counts non-zero exits when the flag is unset (baseline)', async () => {
      const m = new WorkerPoolManager();
      await m.ensurePool();
      const opts = poolRegistry.instances[0].opts as any;
      expect(process.env['PI_PROCESS_EXITING']).toBeUndefined();
      opts.exitHandler(1);
      expect((m as any).consecutiveErrors).toBe(1);
    });
  });

  describe('poolifier pool-emitter error sink', () => {
    it('attaches an error listener to the pool emitter, absorbing the re-emit that crashed the host', async () => {
      await manager.ensurePool();
      const pool = poolRegistry.instances.at(-1)!;
      expect(pool.emitter.listenerCount('error')).toBeGreaterThanOrEqual(1);
      const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      expect(() => pool.emitter.emit('error', err)).not.toThrow();
    });
  });

  describe('worker bundle parse guard', () => {
    it('fails loudly when the bundle does not parse (corrupted file)', async () => {
      const m = new WorkerPoolManager();
      vi.mocked(execFileSync).mockImplementationOnce(() => {
        throw new Error('SyntaxError: Unexpected token');
      });
      await expect(m.ensurePool()).rejects.toThrow(/does not parse/);
    });
  });
});
