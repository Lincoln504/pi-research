import * as http from 'node:http';
import * as crypto from 'node:crypto';
import { logger } from '../../logger.ts';
import { Utf8Body } from '../../utils/http-body.ts';
import type { SearchResult, ScrapeResult } from '../../web-research/types.ts';
import { isCloudflareBlockError, isPoolShutdownError, isBenignScrapeFailure } from './browser-error-utils.ts';

export interface BrowserServerOptions {
    onSearch: (query: string, signal?: AbortSignal) => Promise<SearchResult[]>;
    onScrape: (url: string, signal?: AbortSignal) => Promise<ScrapeResult>;
    onHealthCheck: (signal?: AbortSignal) => Promise<{ success: boolean }>;
}

/**
 * FIX (#21): Shared secret for authenticating local HTTP requests.
 * Generated once per server instance; clients must present it in the
 * `X-Browser-Auth` header. This prevents unauthorized local processes
 * from issuing search/scrape requests through the browser pool.
 */
let _authSecret: string | null = null;

function getOrCreateAuthSecret(): string {
  if (!_authSecret) {
    _authSecret = crypto.randomBytes(32).toString('hex');
  }
  return _authSecret;
}

export function getBrowserServerAuthSecret(): string {
  return getOrCreateAuthSecret();
}

export class BrowserServer {
    private server: http.Server | null = null;
    private port: number = 0;
    /**
     * Live client sockets. Tracked so teardown can tell whether anyone is still
     * attached (`hasActiveClients`) rather than guessing, and so drain has a
     * meaningful count to report.
     */
    private connections: Set<import('node:net').Socket> = new Set();
    private draining = false;
    /**
     * Why this server stopped accepting work. Reported to the client so a log line
     * says which teardown it hit — a lost election, an idle timeout, or process
     * shutdown all reach the same code path but are very different incidents.
     */
    private drainReason = 'shutting-down';

    constructor(private options: BrowserServerOptions) {}

    /**
     * Enter draining mode: every *subsequent* request is answered `503` instead of
     * being served or left to hit a closed socket. Requests already past this
     * check run to completion, so drain never truncates in-flight work.
     *
     * This exists for leadership-loss teardown. Without it a client that is
     * mid-conversation with a leader that just lost the election waits out a
     * connect timeout or gets a bare ECONNREFUSED/RST once the listener closes,
     * and only then re-elects. An explicit 503 turns that silent stall into an
     * immediate, unambiguous "this leader is gone — re-elect now".
     *
     * Idempotent: calling it while already draining is a no-op.
     */
    beginDrain(reason = 'shutting-down'): void {
        if (this.draining) return;
        this.draining = true;
        this.drainReason = reason;
        logger.log(`[BrowserServer] Draining (${reason}) — refusing new requests with 503 (${this.connections.size} client connection(s) attached).`);
    }

    /** True once {@link beginDrain} has been called. */
    isDraining(): boolean {
        return this.draining;
    }

    /** Whether any client socket is currently attached. */
    hasActiveClients(): boolean {
        return this.connections.size > 0;
    }

    /** Number of attached client sockets (observability / teardown decisions). */
    getConnectionCount(): number {
        return this.connections.size;
    }

    async start(): Promise<number> {
        return new Promise((resolve, reject) => {
            this.server = http.createServer(async (req, res) => {
                // FIX (#21): Validate auth token on every request
                const rawAuth = req.headers['x-browser-auth'];
                const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
                const expected = Buffer.from(getOrCreateAuthSecret(), 'utf8');
                const actual = Buffer.from(authHeader ?? '', 'utf8');
                if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
                    // Drain the request before answering (mirrors the embedding
                    // server's 403 path): without it a still-arriving body leaves
                    // the request half-read and Node destroys the socket after the
                    // response flush, so the client can see ECONNRESET instead of
                    // the status.
                    req.resume();
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Unauthorized' }));
                    return;
                }

                // Checked after auth so an unauthenticated caller cannot probe
                // leadership state, and before routing so no new work is started
                // against a pool that is being torn down. `Connection: close`
                // stops the client reusing this socket for a retry that would
                // only 503 again.
                if (this.draining) {
                    req.resume(); // drain before answering — see the 403 path
                    res.writeHead(503, {
                        'Content-Type': 'application/json',
                        'Connection': 'close',
                    });
                    res.end(JSON.stringify({ error: 'draining', reason: this.drainReason }));
                    return;
                }

                if (req.method !== 'POST') {
                    req.resume(); // drain before answering — see the 403 path
                    res.writeHead(405);
                    res.end('Method Not Allowed');
                    return;
                }

                // Follower cancellation must cross this HTTP hop: when the
                // client's socket dies before the response completes (the
                // follower aborted its request), the leader-side task previously
                // kept its queue slot and worker page until its full timeout.
                // Abort the task the moment the connection tears down. 'close'
                // also fires after a normally completed response, so gate on
                // writableEnded to abort only a premature teardown.
                const requestAbort = new AbortController();
                res.on('close', () => {
                    if (!res.writableEnded) requestAbort.abort();
                });

                // Decoded once at 'end' rather than per chunk: `body += chunk`
                // mangles any multi-byte character that straddles a chunk boundary.
                // See Utf8Body.
                const collected = new Utf8Body();
                let oversized = false;
                const MAX_BODY_SIZE = 10 * 1024 * 1024; // 10MB limit

                req.on('data', (chunk: Buffer) => {
                    collected.push(chunk);
                    if (collected.byteLength > MAX_BODY_SIZE) {
                        oversized = true;
                        req.destroy(new Error('Payload too large'));
                    }
                });

                req.on('error', (err) => {
                    logger.error('[BrowserServer] Request stream error:', err);
                    // req.destroy() on oversize emits 'error', not 'end', so no response
                    // would otherwise be sent. Reply 413 best-effort before the socket
                    // tears down so the client gets a clear status, not a bare reset.
                    if (oversized && !res.headersSent) {
                        try {
                            res.writeHead(413, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: 'Payload too large' }));
                        } catch { /* socket may already be gone */ }
                    }
                });

                req.on('end', async () => {
                    try {
                        const data = JSON.parse(collected.toString());
                        let result: unknown;

                        switch (req.url) {
                            case '/search':
                                result = await this.options.onSearch(data.query, requestAbort.signal);
                                break;
                            case '/scrape':
                                result = await this.options.onScrape(data.url, requestAbort.signal);
                                break;
                            case '/healthcheck':
                                result = await this.options.onHealthCheck(requestAbort.signal);
                                break;
                            default:
                                res.writeHead(404);
                                res.end('Not Found');
                                return;
                        }

                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(result));
                    } catch (error) {
                        // A Cloudflare/bot challenge is an EXPECTED scrape outcome, not a
                        // server fault — log it at WARN so it doesn't inflate ERROR counts.
                        // Everything else is a genuine request-handling error.
                        if (requestAbort.signal.aborted) {
                            // The client disconnected before completion; the abort above
                            // cancelled the leader-side task and nobody is waiting for
                            // this reply — expected teardown, not a server fault.
                            logger.debug('[BrowserServer] Client disconnected mid-request; task aborted:', error instanceof Error ? error.message : String(error));
                        } else if (isCloudflareBlockError(error)) {
                            logger.warn('[BrowserServer] Request blocked by bot protection:', error instanceof Error ? error.message : String(error));
                        } else if (isPoolShutdownError(error)) {
                            // Pool destroyed mid-request during quit/SIGTERM teardown — expected,
                            // not a server fault. DEBUG so a normal shutdown doesn't emit ERRORs.
                            logger.debug('[BrowserServer] Request abandoned during shutdown:', error instanceof Error ? error.message : String(error));
                        } else if (isBenignScrapeFailure(error)) {
                            // Per-URL outcomes the CLIENT side already classifies as routine —
                            // an HTTP 4xx/5xx, a navigation timeout, an oversized PDF, a blocked
                            // fetch. The leader saw the same failure first and logged it at ERROR
                            // regardless, so every one of those outcomes still produced exactly
                            // one false ERROR per URL despite the client's classification. Same
                            // predicate as web-scraper.ts, so the two layers agree.
                            logger.debug('[BrowserServer] Expected per-URL scrape outcome:', error instanceof Error ? error.message.split('\n')[0] : String(error));
                        } else {
                            logger.error('[BrowserServer] Error handling request:', error);
                        }

                        // Extract safe error message - first line only to prevent stack trace exposure
                        let errorMessage = 'Unknown error';
                        if (error instanceof Error && error.message) {
                            errorMessage = (error.message.split('\n')[0] || '').trim();
                        } else if (typeof error === 'string') {
                            errorMessage = (error.split('\n')[0] || '').trim();
                        }

                        // Headers may already be out (e.g. res.end() threw mid-response) —
                        // writeHead() would then throw ERR_HTTP_HEADERS_SENT inside this async
                        // handler and surface as an unhandledRejection in the leader process.
                        if (!res.headersSent) {
                            res.writeHead(500, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: errorMessage }));
                        } else {
                            res.destroy();
                        }
                    }
                });
            });

            this.server.on('connection', (socket) => {
                this.connections.add(socket);
                socket.on('close', () => {
                    this.connections.delete(socket);
                });
            });

            this.server.listen(0, '127.0.0.1', () => {
                const addr = this.server?.address();
                if (addr && typeof addr === 'object') {
                    this.port = addr.port;
                    logger.log(`[BrowserServer] Listening on http://127.0.0.1:${this.port}`);
                    resolve(this.port);
                } else {
                    reject(new Error('Failed to get server port'));
                }
            });

            this.server.on('error', (err) => {
                logger.error('[BrowserServer] Server error:', err);
                reject(err);
            });
        });
    }

    async stop(): Promise<void> {
        if (this.server) {
            this.server.closeAllConnections?.();
            return new Promise((resolve) => {
                this.server?.close(() => {
                    this.server = null;
                    this.connections.clear();
                    resolve();
                });
            });
        }
    }

    getPort(): number {
        return this.port;
    }
}
