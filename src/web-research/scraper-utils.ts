/**
 * Scraper Utilities
 */

import * as dns from 'node:dns/promises';
import * as dnsCb from 'node:dns';
import type { LookupFunction } from 'node:net';
import * as net from 'node:net';
import crypto from 'node:crypto';
import { NodeHtmlMarkdown } from 'node-html-markdown';
import { errorTracker } from '../utils/error-tracker.ts';
import { metrics } from '../utils/metrics.ts';
import { logger } from '../logger.ts';
import {
  USER_AGENTS,
  FILTERED_TAGS,
  IMAGE_LINK_PATTERN,
  MARKDOWN_IMAGE_PATTERN,
  EMPTY_FRAGMENT_LINK_PATTERN,
  BOT_PATTERNS,
  INTERNAL_NETWORK_PATTERNS,
  type NativeHtmlToMarkdownModule,
} from './scraper-types.ts';

/**
 * Re-exported from the browser error utilities, where it lives beside the three
 * predicates it delegates to. Kept exported here because this is where every scrape
 * caller already imports its error helpers from.
 */
export { isBenignScrapeFailure } from '../infrastructure/browser/browser-error-utils.ts';

/**
 * Get a random user agent
 */
export function getRandomUserAgent(): string {
  try {
    const index = crypto.randomInt(0, USER_AGENTS.length);
    const userAgent = USER_AGENTS[index];
    return userAgent ?? USER_AGENTS[0]!;
  } catch {
    return USER_AGENTS[0]!;
  }
}

/**
 * Extract domain from URL for error tracking
 */
export function extractDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return 'unknown';
  }
}

/**
 * Synchronous SSRF screen: protocol, localhost, internal-network patterns, and
 * IP-literal private/reserved ranges. Performs NO DNS resolution, so it is cheap
 * enough to run on every browser subresource request without adding latency.
 *
 * Returns `true` when the target was definitively ACCEPTED via the test-only
 * loopback affordance (the caller must do no further checks — a DNS pass would
 * reject localhost→127.0.0.1). Returns `false` when the URL passed the sync
 * screen but a DNS-resolution pass is still warranted (validateUrlForSSRF adds
 * it). Throws on a blocked target.
 */
export function validateUrlForSSRFSync(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (e) {
    metrics.increment('scrape_errors_total', 1, { error_type: 'invalid_url' });
    throw new Error(`Invalid URL: ${url}`, { cause: e });
  }

  // Strip the IPv6 literal brackets that `new URL` preserves ("[::1]" → "::1").
  // Without this every pattern/literal check below silently misses bracketed
  // IPv6 literals — e.g. http://[::1]/ and http://[::ffff:127.0.0.1]/ (which Node
  // normalizes to the hex form [::ffff:7f00:1]) would bypass the guard entirely.
  // A trailing dot makes a name a fully-qualified domain name ("localhost." resolves
  // to 127.0.0.1), so it must be stripped before the localhost/pattern checks — the
  // proxy's own guard in scripts/lib/private-addresses.mjs already does this.
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    metrics.increment('scrape_ssrf_blocks_total', 1, { block_type: 'invalid_protocol' });
    // The wording matters: isSsrfBlockError() classifies a block by the
    // "not allowed" wording all the sibling rejections share.
    throw new Error('Only HTTP/HTTPS URLs are allowed (this protocol is not allowed)');
  }

  // Test-only affordance: when PI_RESEARCH_ALLOW_LOOPBACK_SCRAPE=true, permit
  // LOOPBACK targets (127.0.0.0/8, ::1, *.localhost) so integration tests can
  // drive the real browser + scrape pipeline against a local HTTP server with
  // no external network dependency. Default off; never enabled in production.
  // Deliberately scoped to loopback ONLY — link-local 169.254.0.0/16 (cloud
  // metadata) and RFC1918 LAN ranges stay blocked even when this flag is set,
  // so the dangerous SSRF targets remain protected.
  if (process.env['PI_RESEARCH_ALLOW_LOOPBACK_SCRAPE'] === 'true') {
    const isLoopback =
      hostname === 'localhost' || hostname.endsWith('.localhost') ||
      /^127\./.test(hostname) || hostname === '::1' ||
      (net.isIPv6(hostname) && isPrivateIpv6(hostname) && isMappedLoopback(hostname));
    if (isLoopback) return true;
  }

  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    metrics.increment('scrape_ssrf_blocks_total', 1, { block_type: 'localhost' });
    throw new Error('Access to localhost is not allowed');
  }

  for (const pattern of INTERNAL_NETWORK_PATTERNS) {
    if (pattern.test(hostname)) {
      metrics.increment('scrape_ssrf_blocks_total', 1, { block_type: 'internal_network' });
      throw new Error('Access to internal networks is not allowed');
    }
  }

  // Direct IP-literal check. dns.resolve4/6 REJECT IP literals (EBADNAME), so a
  // raw-IP host would otherwise skip the resolved-address checks below and slip
  // through. This is the gate that actually blocks http://[::ffff:127.0.0.1]/ and
  // other IPv6 literals whose mapped IPv4 Node renders in hex.
  const literalKind = net.isIP(hostname);
  if (literalKind === 4 && isPrivateIp(hostname)) {
    metrics.increment('scrape_ssrf_blocks_total', 1, { block_type: 'ip_literal_v4' });
    throw new Error('Access to private/reserved IPv4 address is not allowed');
  }
  if (literalKind === 6 && isPrivateIpv6(hostname)) {
    metrics.increment('scrape_ssrf_blocks_total', 1, { block_type: 'ip_literal_v6' });
    throw new Error('Access to private/reserved IPv6 address is not allowed');
  }

  return false;
}

/**
 * Validate URL to prevent SSRF attacks
 *
 * FIX (#8): In addition to hostname pattern checks, resolves the hostname
 * via DNS and rejects any address that resolves to a private/reserved IP.
 * This defends against DNS rebinding and AAAA-only private hosts. (Decimal/
 * octal/hex IP encodings are handled earlier: WHATWG URL parsing normalizes
 * them to dotted-quad, so the sync IP-literal gate blocks them — see the
 * comment on the DNS pass below.)
 */
export async function validateUrlForSSRF(url: string): Promise<void> {
  // Synchronous protocol/localhost/internal-pattern/IP-literal screen first.
  // A `true` return means the test-only loopback affordance accepted the target,
  // so the DNS pass (which would reject localhost→127.0.0.1) must be skipped.
  if (validateUrlForSSRFSync(url)) return;

  const hostname = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');

  // Resolve hostname via DNS (both IPv4 and IPv6) and check all resulting addresses.
  // This catches DNS rebinding, AAAA-only hosts (::1, fc00::/7) and other
  // hostname-based bypasses. (It does NOT catch numeric-encoding forms like
  // decimal 2130706433 — dns.resolve4/6 reject numeric hosts with EBADNAME — but
  // it doesn't need to: WHATWG URL parsing normalizes decimal/octal/hex IPv4
  // forms to dotted-quad before this function ever sees them, so the IP-literal
  // gate in validateUrlForSSRFSync blocks them. Pinned by a regression test.)
  const [v4Results, v6Results] = await Promise.allSettled([
    dns.resolve4(hostname),
    dns.resolve6(hostname),
  ]);

  const v4Addresses = v4Results.status === 'fulfilled' ? v4Results.value : [];
  const v6Addresses = v6Results.status === 'fulfilled' ? v6Results.value : [];

  for (const ip of v4Addresses) {
    if (isPrivateIp(ip)) {
      metrics.increment('scrape_ssrf_blocks_total', 1, { block_type: 'dns_rebinding_v4' });
      throw new Error('Hostname resolves to a private/reserved IPv4 address');
    }
  }
  for (const ip of v6Addresses) {
    if (isPrivateIpv6(ip)) {
      metrics.increment('scrape_ssrf_blocks_total', 1, { block_type: 'dns_rebinding_v6' });
      throw new Error('Hostname resolves to a private/reserved IPv6 address');
    }
  }
}

/**
 * SSRF-safe DNS lookup for the connect layer.
 *
 * validateUrlForSSRF runs at request time, but Node's fetch independently
 * re-resolves the hostname when it opens the socket. A DNS-rebinding attacker
 * with a TTL-0 record can answer with a public IP during validation and a
 * private one (e.g. the cloud metadata endpoint 169.254.169.254) at connect —
 * a classic time-of-check/time-of-use gap. This lookup closes it: it is wired
 * into the undici connector (see getSsrfSafeDispatcher) so the address the
 * socket actually connects to is the address that gets validated. Any resolved
 * private/reserved address is filtered out, and a host that resolves ONLY to
 * private addresses is refused at connect time.
 */
export function ssrfSafeLookup(
  hostname: string,
  options: dnsCb.LookupAllOptions | dnsCb.LookupOneOptions | number | undefined,
  callback: (err: NodeJS.ErrnoException | null, address?: string | dnsCb.LookupAddress[], family?: number) => void,
  // Resolver is injectable for tests; undici calls with the standard 3 args.
  // `dnsCb.lookup` is an overload set; pin the all-lookup signature this
  // wrapper always invokes.
  resolveImpl: (hostname: string, opts: dnsCb.LookupAllOptions, cb: (err: NodeJS.ErrnoException | null, addresses: dnsCb.LookupAddress[]) => void) => void = dnsCb.lookup as (hostname: string, opts: dnsCb.LookupAllOptions, cb: (err: NodeJS.ErrnoException | null, addresses: dnsCb.LookupAddress[]) => void) => void,
): void {
  const family = typeof options === 'number' ? options : (options?.family ?? 0);
  const wantsAll = typeof options === 'object' && options?.all === true;
  // Mirror validateUrlForSSRF's loopback test affordance: when explicitly
  // enabled, integration tests resolve to 127.0.0.1/::1 and must be allowed to
  // connect. Scoped to loopback only — other private ranges stay blocked.
  const allowLoopback = process.env['PI_RESEARCH_ALLOW_LOOPBACK_SCRAPE'] === 'true';
  const isLoopback = (a: { address: string; family: number }): boolean =>
    a.family === 6
      ? (a.address.toLowerCase() === '::1' || isMappedLoopback(a.address))
      : /^127\./.test(a.address);
  resolveImpl(hostname, { all: true, verbatim: true, family }, (err, addresses) => {
    if (err) return callback(err);
    const list = Array.isArray(addresses) ? addresses : [];
    const safe = list.filter((a) => {
      if (!a) return false;
      if (allowLoopback && isLoopback(a)) return true;
      return a.family === 6 ? !isPrivateIpv6(a.address) : !isPrivateIp(a.address);
    });
    if (safe.length === 0) {
      metrics.increment('scrape_ssrf_blocks_total', 1, { block_type: 'connect_time_private' });
      return callback(
        Object.assign(new Error(`SSRF blocked: ${hostname} resolved only to private/reserved addresses at connect time`), { code: 'ESSRFBLOCKED' }),
      );
    }
    if (wantsAll) return callback(null, safe);
    return callback(null, safe[0]!.address, safe[0]!.family);
  });
}

/**
 * True when the error is one of our SSRF blocks — request-time validation
 * (message contains "not allowed") or the connect-time DNS pin (`ESSRFBLOCKED`).
 *
 * The connect-time error never surfaces directly: undici wraps it in
 * `TypeError: fetch failed` with the real error down the `cause` chain, so a
 * message check on the outer error alone files a connect-time block as a generic
 * fetch error. Walk the chain (bounded — causes can be cyclic) instead.
 */
export function isSsrfBlockError(error: unknown): boolean {
  let e: unknown = error;
  for (let depth = 0; depth < 5 && e instanceof Error; depth++) {
    if ((e as NodeJS.ErrnoException).code === 'ESSRFBLOCKED' || e.message.includes('not allowed')) {
      return true;
    }
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/** A fetch-shaped callable plus the dispatcher it must be invoked with. */
export interface SsrfSafeFetcher {
  /** undici's own fetch — NOT the global one. See getSsrfSafeFetcher. */
  fetch: (url: string, init: Record<string, unknown>) => Promise<Response>;
  dispatcher: unknown;
}

// Cached after first construction. `undefined` = not yet attempted; the promise
// resolves to `null` when undici is unavailable (fall back to the global fetch
// with request-time validation only).
//
// The PROMISE is cached, not the resolved value. Caching the value left a window
// between the `undefined` check and the assignment — an `await import('undici')`
// wide — during which every concurrent first caller built its OWN Agent. Only the
// last assignment survived in the cache, so the others were handed live Agents
// that nothing tracked: they opened keep-alive sockets and no shutdown path could
// ever close them, which is precisely the leak disposeSsrfSafeFetcher exists to
// prevent. Scrapes run concurrently by design, so the very first burst hit this.
let cachedSsrfFetcher: Promise<SsrfSafeFetcher | null> | undefined = undefined;

/**
 * Build (once) an undici Agent whose connector resolves via ssrfSafeLookup, so
 * every scrape fetch — including each manually-followed redirect hop — connects
 * only to a validated public address, PAIRED with the fetch implementation that
 * can actually accept it.
 *
 * The pairing is the whole point. A dispatcher is only honoured by the undici
 * that created it: Node's global `fetch` is backed by the undici BUILT INTO the
 * runtime (6.21.0 on Node 22, 7.24.4 on Node 25), while this package depends on
 * undici 8.x. Handing a v8 `Agent` to the global fetch throws
 * `UND_ERR_INVALID_ARG: invalid onRequestStart method` on every request, on
 * every supported Node — which is exactly what it did: the entire fetch scrape
 * path failed instantly, every URL was retried once and then fell back to the
 * stealth browser (~4.5s per page against ~250ms), and the connect-time SSRF pin
 * this dispatcher exists for never engaged even once. The browser fallback made
 * it invisible: scrapes still succeeded, just 15-20x slower.
 *
 * Returning the two together makes the invalid combination unrepresentable —
 * a caller cannot end up holding a dispatcher without the fetch that honours it.
 * Returns null if undici can't be loaded; callers then use the global fetch with
 * no dispatcher (request-time validation still applies).
 */
export function getSsrfSafeFetcher(): Promise<SsrfSafeFetcher | null> {
  // Assigned before the first await, so concurrent callers all join this one
  // construction rather than each starting their own.
  cachedSsrfFetcher ??= (async () => {
    try {
      const { Agent, fetch: undiciFetch } = await import('undici');
      return {
        fetch: undiciFetch as unknown as SsrfSafeFetcher['fetch'],
        // node:net's LookupFunction pins the callback to `string | LookupAddress[]`
        // (no undefined); the wrapper's callback allows undefined for the single
        // resolution, so the two signatures differ by exactly that — a double cast.
        dispatcher: new Agent({ connect: { lookup: ssrfSafeLookup as unknown as LookupFunction } }),
      };
    } catch (e) {
      logger.warn(`[Scrapers] undici unavailable; connect-time SSRF pinning disabled (request-time validation still active): ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  })();
  return cachedSsrfFetcher;
}

/**
 * Close the cached SSRF Agent and drop the cache.
 *
 * The Agent is a process-lifetime singleton holding keep-alive sockets to every
 * host scraped so far. The CLI hard-exits so it never notices, but an embedding
 * host (the pi extension) keeps the process alive across SDK
 * init/shutdown cycles, where those sockets would linger past a teardown that
 * claims to have released everything.
 *
 * Clearing the cache is not optional: the SDK can be re-initialized in the same
 * process, and a closed Agent left in the cache would fail every subsequent
 * scrape. Resetting to `undefined` (not `null`) makes the next call rebuild it.
 */
export async function disposeSsrfSafeFetcher(): Promise<void> {
  const pending = cachedSsrfFetcher;
  cachedSsrfFetcher = undefined;
  if (pending === undefined) return;
  // Await the in-flight construction rather than skipping it: a dispose racing
  // the first getSsrfSafeFetcher() would otherwise leave the Agent it is still
  // building unreferenced and unclosed.
  const cached = await pending.catch(() => null);
  const closable = cached?.dispatcher as { close?: () => Promise<void> } | undefined;
  if (!closable?.close) return;
  try {
    await closable.close();
  } catch (e) {
    logger.debug(`[Scrapers] Error closing SSRF dispatcher: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Render an error for diagnostics, surfacing the swallowed underlying cause.
 *
 * Node's `fetch()`/undici wraps the real transport reason (ECONNRESET, ENOTFOUND,
 * a TLS error, UND_ERR_*, an AbortError) under `error.cause`, and the top-level
 * object is almost always the uninformative `TypeError: fetch failed`. Logging
 * only `String(err)` (or `err.message`) therefore records "fetch failed" and
 * discards the actual reason — which made the production scrape-failure spike
 * (212+ sub-5ms failures) impossible to diagnose from logs. This walks the
 * `cause` chain (bounded, mirroring `isTransientError`) and folds in any Node /
 * undici `.code`, so each "fetch failed" log line is self-diagnosing.
 *
 * Defensive against throwing getters and non-Error values: never throws.
 */
export function formatErrorWithCause(err: unknown): string {
  try {
    const parts: string[] = [];
    let current: unknown = err;
    for (let depth = 0; current !== null && current !== undefined && depth < 5; depth++) {
      let segment: string;
      if (current instanceof Error) {
        segment = current.message || current.name;
        const code = (current as { code?: unknown }).code;
        if (typeof code === 'string' && code && !segment.includes(code)) {
          segment = `${segment} [${code}]`;
        }
      } else if (typeof current === 'string') {
        segment = current;
      } else {
        segment = String(current);
      }
      if (segment && !parts.includes(segment)) parts.push(segment);
      const next = (current as { cause?: unknown }).cause;
      if (next === current) break; // defensive: self-referential cause
      current = next;
    }
    if (parts.length === 0) return String(err);
    return parts.length === 1 ? parts[0]! : parts.join(' ← ');
  } catch {
    return String(err);
  }
}

/**
 * Check if an IPv4 address is private/reserved/loopback.
 */
function isPrivateIp(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => isNaN(p))) return false;
  const [a, b, c] = parts;
  if (a === undefined || b === undefined) return false;
  // 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10 (RFC 6598 CGNAT / shared address space,
  // routinely routed to internal infra by cloud/hosting providers), 127.0.0.0/8,
  // 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4 (multicast),
  // 240.0.0.0/4 (reserved).
  // Also blocked: 198.18.0.0/15 (RFC 2544 benchmarking, sometimes routed by
  // broken tooling), 192.0.0.0/24 (RFC 6890 IETF protocol assignments) and the
  // three documentation ranges 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24
  // (TEST-NET-1/2/3, RFC 5737). None is a legitimate scrape target, and a
  // mis-issued NAT or a hostile page's SSRF probe can name them.
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

/**
 * Check if an IPv6 address is private/reserved/loopback.
 * Covers: ::1 (loopback), fc00::/7 (unique local), fe80::/10 (link-local),
 * ::ffff:0:0/96 (IPv4-mapped — blocked if the mapped address is private).
 */
function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '');
  // Loopback
  if (normalized === '::1') return true;
  // Unique local (fc00::/7 covers fc:: and fd::)
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  // Link-local (fe80::/10)
  if (normalized.startsWith('fe8') || normalized.startsWith('fe9') ||
      normalized.startsWith('fea') || normalized.startsWith('feb')) return true;
  // Deprecated site-local (fec0::/10, RFC 3879, deprecated 2004). No OS
  // auto-routes to it today, but it's still squarely "private/reserved"
  // address space — the sibling range immediately above this one.
  if (normalized.startsWith('fec') || normalized.startsWith('fed') ||
      normalized.startsWith('fee') || normalized.startsWith('fef')) return true;
  // IPv4-mapped ::ffff:x.x.x.x — check the embedded IPv4 part. The mapped tail
  // can arrive dotted-decimal (::ffff:127.0.0.1) OR hex (::ffff:7f00:1) — Node's
  // URL parser normalizes literals to the hex form — and the prefix can be
  // compressed (::ffff:) or full (0:0:0:0:0:ffff:). Decode all of them.
  const mapped = extractMappedIpv4(normalized);
  if (mapped) {
    return isPrivateIp(mapped);
  }
  // 6to4 (2002::/16) and Teredo (2001:0::/32) tunnel IPv4 inside the IPv6 address,
  // so a public-looking literal can carry a private/loopback IPv4 (e.g. 2002:7f00:1::
  // → 127.0.0.x). Both are deprecated transitional ranges (RFC 7526) with no
  // legitimate scrape target, so block the whole ranges rather than decode them.
  if (normalized.startsWith('2002:')) return true;
  if (/^2001:0{0,4}:/.test(normalized) || normalized.startsWith('2001::')) return true;
  // NAT64 well-known prefix (64:ff9b::/96, RFC 6052) also tunnels an IPv4
  // address, and unlike the transitional ranges above it's actively deployed
  // today (464XLAT on IPv6-only mobile/enterprise networks). A host whose
  // outbound path traverses a NAT64 gateway gets this transparently
  // translated to a direct connection to the embedded IPv4 (e.g. the cloud
  // metadata service) — block the whole prefix regardless of what it wraps,
  // same rationale as the 6to4/Teredo ranges just above.
  if (normalized.startsWith('64:ff9b:')) return true;
  // IPv4-COMPATIBLE ::/96 (RFC 4291 §2.5.5.1, deprecated) — the sibling of the
  // ::ffff:0:0/96 mapped range decoded above, and the last IPv4-in-IPv6 form
  // left open. `http://[::127.0.0.1]/` normalizes to `[::7f00:1]`, which matches
  // none of the checks above: not `::1`, no `fc`/`fd`/`fe8x` prefix, no `::ffff:`
  // prefix for extractMappedIpv4 to decode, and not one of the tunnel prefixes.
  // Whether it reaches the embedded IPv4 depends on the OS, an intervening
  // proxy, and NAT64 translation — the same "depends on the path" property that
  // made 6to4/Teredo/NAT64 whole-range blocks the right call, so block the whole
  // /96 rather than decode it. Deprecated with no legitimate scrape target.
  // Matched structurally (top 96 bits zero => at most two groups after `::`),
  // which is why it cannot swallow `::ffff:7f00:1` (three groups, ffff set).
  if (/^::(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]{1,4}(?::[0-9a-f]{1,4})?)$/.test(normalized)) return true;
  // All-zeros (unspecified address)
  if (normalized === '::' || normalized === '0:0:0:0:0:0:0:0') return true;
  return false;
}

/**
 * Decode the embedded IPv4 of an IPv4-mapped IPv6 address (::ffff:0:0/96) to
 * dotted-decimal, accepting dotted-decimal or hex tails and compressed or full
 * prefixes. Returns null when `ip` is not an IPv4-mapped address.
 */
function extractMappedIpv4(ip: string): string | null {
  // ::ffff: prefix, compressed or full (0:0:0:0:0:ffff:). Anchor once at the
  // start: a `^` inside the {5} group would only match the first repetition,
  // making the full-form alternative dead.
  const prefix = /^(?:::ffff:|(?:0:){5}ffff:)/i;
  if (!prefix.test(ip)) return null;
  const tail = ip.replace(prefix, '');
  // Dotted-decimal tail: ::ffff:127.0.0.1
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(tail)) return tail;
  // Hex tail: ::ffff:7f00:1  (two 16-bit groups → four octets)
  const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hex && hex[1] && hex[2]) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

/** True when the address is an IPv4-mapped IPv6 whose embedded IPv4 is loopback. */
function isMappedLoopback(ip: string): boolean {
  const mapped = extractMappedIpv4(ip.toLowerCase().replace(/^\[|\]$/g, ''));
  return mapped !== null && /^127\./.test(mapped);
}

/**
 * Drop empty same-page links (`[](#cb2-1)`): per-line code anchors and heading
 * anchors that documentation generators emit. They carry no text, but repeat on
 * every code line and every heading, so they cost tokens and add noise to the
 * knowledge store index. Links with text, and empty links to other pages, stay.
 */
export function stripEmptyFragmentLinks(markdown: string): string {
  return markdown.replace(EMPTY_FRAGMENT_LINK_PATTERN, '');
}

/**
 * Front-matter keys kept by trimFrontMatter, one slot per piece of information;
 * the first key present in a slot wins (the native converter prefixes <meta>
 * names with `meta-`, keeping Open Graph / Dublin Core / citation prefixes).
 */
const FRONT_MATTER_SLOTS: ReadonlyArray<readonly string[]> = [
  ['title', 'meta-og:title', 'meta-citation_title'],
  ['meta-description', 'description', 'meta-og:description', 'meta-twitter:description'],
  ['meta-author', 'meta-article:author', 'meta-citation_author', 'meta-dc.creator', 'meta-dcterms.creator'],
  ['meta-article:published_time', 'meta-citation_publication_date', 'meta-citation_date', 'meta-dcterms.date',
    'meta-dc.date', 'meta-date', 'meta-dcterms.created'],
  ['meta-article:modified_time', 'meta-dcterms.modified'],
];
/** Front matter longer than this is not the converter's (e.g. a Markdown file's own); leave it. */
const MAX_FRONT_MATTER_CHARS = 20_000;
/** A front-matter entry starts with `key:`; other lines continue the previous value. */
const FRONT_MATTER_KEY = /^([\w.:-]+):(?:\s|$)/;

/**
 * Trim the front matter the native converter builds from <meta> tags to the
 * lines a reader can use: title, description, author, publication and
 * modification date. The rest (analytics and error-reporting URLs, verification
 * hashes, nonces, app ids, Open Graph / Twitter duplicates of the title and
 * description, viewport, robots…) is noise: 54 lines on a GitHub page. Nothing
 * in pi-research parses these lines. The block is dropped when none of the kept
 * keys is present.
 */
export function trimFrontMatter(markdown: string): string {
  if (!markdown.startsWith('---\n')) return markdown;
  const close = markdown.indexOf('\n---\n', 3);
  if (close === -1 || close > MAX_FRONT_MATTER_CHARS) return markdown;

  const entries: Array<{ key: string; lines: string[] }> = [];
  for (const line of markdown.slice(4, close).split('\n')) {
    const m = FRONT_MATTER_KEY.exec(line);
    if (m) entries.push({ key: m[1]!.toLowerCase(), lines: [line] });
    else if (entries.length) entries[entries.length - 1]!.lines.push(line);
  }
  const kept: string[] = [];
  for (const slot of FRONT_MATTER_SLOTS) {
    const entry = slot.map((key) => entries.find((e) => e.key === key)).find((e) => e !== undefined);
    if (entry) kept.push(...entry.lines);
  }
  const rest = markdown.slice(close + 5).replace(/^\n+/, '');
  return kept.length ? `---\n${kept.join('\n')}\n---\n\n${rest}` : rest;
}

/**
 * Converter post-processing, shared by the native and the JS converter. The
 * front matter is trimmed first. Images go before empty links: a heading anchor
 * often wraps an icon (GitHub: `[![](link.svg)](#title)`) and only becomes an
 * empty link once the image is gone. Removing a link that stood on its own line
 * leaves extra blank lines, so they are collapsed again.
 */
export function cleanConvertedMarkdown(markdown: string): string {
  return collapseBlankLines(stripEmptyFragmentLinks(stripImageLinks(trimFrontMatter(markdown)))).trim();
}

/** Opening/closing fence of a fenced code block (CommonMark: up to 3 spaces, 3+ backticks or tildes). */
const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Collapse runs of blank lines to one, EXCEPT inside fenced code blocks, where
 * blank lines are content (PEP 8 spacing, Makefiles, ASCII art). An unclosed
 * fence runs to the end of the document, as in CommonMark.
 */
export function collapseBlankLines(markdown: string): string {
  if (!markdown.includes('\n\n\n')) return markdown;
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split('\n')) {
    const m = CODE_FENCE.exec(line);
    if (fence === null) {
      if (m) fence = m[1]!;
    } else if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length && line.slice(m[0].length).trim() === '') {
      fence = null;
    }
    if (fence === null && line === '' && out.length > 0 && out[out.length - 1] === '') continue;
    out.push(line);
  }
  return out.join('\n');
}

/**
 * Strip image links from markdown
 */
export function stripImageLinks(markdown: string): string {
  return collapseBlankLines(
    markdown
      .replace(MARKDOWN_IMAGE_PATTERN, '')
      .replace(IMAGE_LINK_PATTERN, '$1'),
  ).trim();
}

/**
 * Create native HTML to markdown converter
 */
export function createNativeMarkdownConverter(
  nativeModule: NativeHtmlToMarkdownModule | undefined,
): (html: string) => Promise<string> {
  return async (html: string): Promise<string> => {
    if (!nativeModule || !nativeModule.convert || !nativeModule.HeadingStyle || !nativeModule.CodeBlockStyle) {
      throw new Error('Native markdown converter not properly initialized');
    }
    const result = nativeModule.convert(html, {
      headingStyle: nativeModule.HeadingStyle.Atx,
      codeBlockStyle: nativeModule.CodeBlockStyle.Backticks,
      wrap: false,
    });
    return cleanConvertedMarkdown(result.content ?? '');
  };
}

/**
 * Create JS HTML to markdown converter (fallback)
 */
export function createJsMarkdownConverter(): (html: string) => Promise<string> {
  const converter = new NodeHtmlMarkdown({
    codeBlockStyle: 'fenced',
    textReplace: [[/\u00a0/g, ' ']],
    ignore: [...FILTERED_TAGS],
  });

  return async (html: string): Promise<string> => {
    const markdown = converter.translate(html);
    return cleanConvertedMarkdown(markdown);
  };
}

/**
 * Validate scraped content
 */
export function validateContent(html: string, markdown: string, url: string): void {
  const htmlLow = html.toLowerCase();
  for (const [pattern, reason] of BOT_PATTERNS) {
    // Compare against the lowercased pattern: htmlLow is already lowercased, so a
    // mixed-case pattern (e.g. 'Just a moment...') would otherwise never match.
    if (htmlLow.includes(pattern.toLowerCase())) {
      metrics.increment('scrape_errors_total', 1, { error_type: 'bot_protection' });
      const error = new Error(`Fetch blocked: ${reason}`);
      errorTracker.trackError(error, {
        component: 'scrapers',
        operation: 'validate',
        url,
        domain: extractDomain(url),
        errorType: 'bot_protection',
      });
      throw error;
    }
  }

  const words = markdown.trim().split(/\s+/).filter(w => w.length > 0);
  // Space-less scripts (Chinese/Japanese/Thai) have no inter-word whitespace, so a real article
  // yields very few whitespace tokens. Gate the stub check on BOTH a low word count AND a low
  // non-whitespace character count — otherwise a genuine CJK page was thrown away as a "stub",
  // silently biasing research away from the non-Latin web. A true stub (nav-only / a few words)
  // is short by both measures; a real CJK article clears the character threshold.
  const charCount = markdown.replace(/\s+/g, '').length;
  let stubCheckHostname = '';
  try { stubCheckHostname = new URL(url).hostname; } catch { /* ignore */ }
  if (words.length < 50 && charCount < 200 && stubCheckHostname !== 'example.com') {
    metrics.increment('scrape_errors_total', 1, { error_type: 'stub_content' });
    const error = new Error(`Fetch returned stub: only ${words.length} words / ${charCount} chars found.`);
    errorTracker.trackError(error, {
      component: 'scrapers',
      operation: 'validate',
      url,
      domain: extractDomain(url),
      errorType: 'stub_content',
    });
    throw error;
  }
}