/**
 * Thread-worker lifecycle IPC-guard tests.
 *
 * Covers the crash-class defenses added for the 2026-10-08 pi-host crash:
 *   1. worker-side benign-IPC swallow (EPIPE/ECONNRESET/channel-closed) — stops
 *      the code-1 churn feedback that fed the worker storm;
 *   2. the guardClusterWorker re-attach patch — poolifier's terminate() calls
 *      worker.removeAllListeners(); the patched method re-arms the guard so the
 *      cluster.Worker is never listener-less;
 *   3. the Worker.prototype.emit last-resort guard — no cluster.Worker can ever
 *      emit 'error' without a listener, whatever path wiped its listeners;
 *   4. the worker bootstrap marker — a non-zero exit without the marker line is
 *      a pre-handler (top-level-evaluation) death, visible in post-mortems.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter, EventEmitterAsyncResource } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// Mutable cluster mock: the module under test imports `cluster` as a default
// import and reads isWorker / worker / workers / on / Worker off it.
const clusterMock = vi.hoisted(() => ({
    isWorker: false,
    worker: null as any,
    workers: {} as Record<string, any>,
    on: vi.fn(),
    Worker: undefined as any,
}));

vi.mock('node:cluster', () => ({
    default: clusterMock,
}));

import {
    setupIpcErrorHandler,
    setupMasterIpcErrorHandler,
    guardPoolEmitter,
    guardWorkerEmitReemit,
    markWorkerBootstrap,
    __resetMasterIpcGuardForTests,
    __resetWorkerEmitGuardForTests,
    isBenignClusterIpcError,
} from '../../../../src/infrastructure/browser/thread-worker-lifecycle.ts';

const makeErr = (message: string, code?: string): Error =>
    Object.assign(new Error(message), code ? { code } : {});

describe('thread-worker-lifecycle IPC guards', () => {
    beforeEach(() => {
        __resetMasterIpcGuardForTests();
        __resetWorkerEmitGuardForTests();
        vi.clearAllMocks();
    });

    afterEach(() => {
        delete process.env['PI_RESEARCH_LOG_FILE'];
    });

    describe('isBenignClusterIpcError (shared classification)', () => {
        it('classifies the teardown-IPC codes benign', () => {
            expect(isBenignClusterIpcError(makeErr('x', 'EPIPE'))).toBe(true);
            expect(isBenignClusterIpcError(makeErr('x', 'ECONNRESET'))).toBe(true);
            expect(isBenignClusterIpcError(makeErr('x', 'ERR_IPC_CHANNEL_CLOSED'))).toBe(true);
        });

        it('classifies other errors non-benign', () => {
            expect(isBenignClusterIpcError(makeErr('boom'))).toBe(false);
            expect(isBenignClusterIpcError(null)).toBe(false);
        });
    });

    describe('worker-side setupIpcErrorHandler (widened swallow)', () => {
        let fakeWorker: EventEmitter;

        beforeEach(() => {
            fakeWorker = new EventEmitter();
            clusterMock.isWorker = true;
            clusterMock.worker = fakeWorker;
            setupIpcErrorHandler();
        });

        afterEach(() => {
            clusterMock.isWorker = false;
            clusterMock.worker = null;
        });

        it('swallows EPIPE (the churn-feedback code the old narrow check re-threw)', () => {
            expect(() => fakeWorker.emit('error', makeErr('write EPIPE', 'EPIPE'))).not.toThrow();
        });

        it('swallows ECONNRESET and ERR_IPC_CHANNEL_CLOSED', () => {
            expect(() => fakeWorker.emit('error', makeErr('x', 'ECONNRESET'))).not.toThrow();
            expect(() => fakeWorker.emit('error', makeErr('x', 'ERR_IPC_CHANNEL_CLOSED'))).not.toThrow();
        });

        it('still re-throws genuinely non-benign errors (uncaught handler logs + exits by design)', () => {
            expect(() => fakeWorker.emit('error', makeErr('boom'))).toThrow('boom');
        });
    });

    describe('guardClusterWorker re-attach patch (via setupMasterIpcErrorHandler)', () => {
        it('reattaches the guard after poolifier-style removeAllListeners()', () => {
            clusterMock.isWorker = false;
            const fakeWorker = new EventEmitter();
            // The fork listener is the first cluster.on call made by the guard.
            setupMasterIpcErrorHandler();
            const forkListener = vi.mocked(clusterMock.on).mock.calls.find((c) => c[0] === 'fork')?.[1];
            expect(typeof forkListener).toBe('function');
            forkListener(fakeWorker);

            expect(fakeWorker.listenerCount('error')).toBeGreaterThanOrEqual(1);

            // poolifier's terminate() wipes ALL listeners on the Worker.
            fakeWorker.removeAllListeners();
            // The patched method must have re-armed the guard.
            expect(fakeWorker.listenerCount('error')).toBeGreaterThanOrEqual(1);

            // A benign re-emit after the wipe is handled, not thrown.
            expect(() => fakeWorker.emit('error', makeErr('x', 'ERR_IPC_CHANNEL_CLOSED'))).not.toThrow();
        });
    });

    describe('Worker.prototype.emit last-resort guard', () => {
        it('makes a listener-less error emit non-fatal', () => {
            clusterMock.isWorker = false;
            // Stand-in for the cluster.Worker class: the patch only touches
            // prototype.emit / listenerCount / on — plain EventEmitter behaves
            // identically for this purpose (EventEmitter throws on 'error' with
            // no listeners).
            clusterMock.Worker = EventEmitter;
            guardWorkerEmitReemit();

            const w = new (clusterMock.Worker)();
            expect(w.listenerCount('error')).toBe(0);

            // The exact fatal state from 2026-10-08: 'error' emitted on a
            // listener-less Worker.
            expect(() => w.emit('error', makeErr('ERR_IPC_CHANNEL_CLOSED', 'ERR_IPC_CHANNEL_CLOSED'))).not.toThrow();
            expect(w.listenerCount('error')).toBe(1);

            // Non-benign listener-less errors are handled (logged), not thrown.
            expect(() => w.emit('error', makeErr('boom'))).not.toThrow();
        });

        it('without the patch, a listener-less error emit throws (control)', () => {
            clusterMock.isWorker = false;
            clusterMock.Worker = EventEmitter;
            // Patch deliberately NOT installed.
            const w = new (clusterMock.Worker)();
            expect(() => w.emit('error', makeErr('x', 'ERR_IPC_CHANNEL_CLOSED'))).toThrow();
        });
    });

    describe('poolifier pool-emitter error sink (2026-12-23 EPIPE crash)', () => {
        it('absorbs poolifier\'s re-emit chain that an unguarded EventEmitterAsyncResource throws', () => {
            const emitter = new EventEmitterAsyncResource({ name: 'poolifier:test' });
            const err = makeErr('write EPIPE', 'EPIPE');

            // poolifier 6.1.2's worker once-error handler does `emitter.emit('error', t)`
            // with no listener check; Node throws the error back out of the emit.
            expect(() => emitter.emit('error', err)).toThrow('write EPIPE');

            guardPoolEmitter(emitter);
            expect(() => emitter.emit('error', err)).not.toThrow();
        });

        it('handles a non-benign pool error without throwing (pool errorHandler owns accounting)', () => {
            const emitter = new EventEmitterAsyncResource({ name: 'poolifier:test' });
            guardPoolEmitter(emitter);
            expect(() => emitter.emit('error', makeErr('boom'))).not.toThrow();
        });

        it('is a no-op for a missing emitter or one without on()', () => {
            expect(() => guardPoolEmitter(undefined)).not.toThrow();
            expect(() => guardPoolEmitter(null)).not.toThrow();
            expect(() => guardPoolEmitter({} as any)).not.toThrow();
        });
    });

    describe('markWorkerBootstrap', () => {
        it('writes an always-recorded (WARN) startup marker line', async () => {
            const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'twl-test-'));
            const logFile = path.join(dir, 'worker.log');
            process.env['PI_RESEARCH_LOG_FILE'] = logFile;

            markWorkerBootstrap('ab12');

            // fs.appendFile is fire-and-forget: poll instead of sleeping a fixed tick,
            // so a loaded worker pool cannot read a partially written line.
            await vi.waitFor(async () => {
                expect(await fs.readFile(logFile, 'utf8')).toContain('Bootstrap complete');
            }, { timeout: 2000 });

            const contents = await fs.readFile(logFile, 'utf8');
            expect(contents).toContain('Bootstrap complete');
            expect(contents).toContain('ab12');
            expect(contents).toContain(`pid ${process.pid}`);
            expect(JSON.parse(contents.trim().split('\n').pop() as string)).toMatchObject({ level: 'WARN' });
        });

        it('writes nothing when PI_RESEARCH_LOG_FILE is unset', async () => {
            const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'twl-unset-'));
            const logFile = path.join(dir, 'worker.log');
            try {
                // First call with the variable set writes the marker.
                process.env['PI_RESEARCH_LOG_FILE'] = logFile;
                markWorkerBootstrap('before-unset');
                await vi.waitFor(async () => {
                    expect(await fs.readFile(logFile, 'utf8')).toContain('before-unset');
                }, { timeout: 2000 });

                // With the variable unset, the next call must not append anything.
                delete process.env['PI_RESEARCH_LOG_FILE'];
                markWorkerBootstrap('after-unset');
                await new Promise((r) => setTimeout(r, 50));
                expect(await fs.readFile(logFile, 'utf8')).not.toContain('after-unset');
            } finally {
                delete process.env['PI_RESEARCH_LOG_FILE'];
            }
        });
    });
});
