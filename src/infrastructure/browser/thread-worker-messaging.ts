/**
 * Thread Worker Messaging Logic
 *
 * Handles message processing and task execution for the thread worker.
 */

let workerId: string = '';

import { appendFileSync, promises as fsp } from 'node:fs';
import { redactSecrets } from '../../utils/log-utils.ts';
import { safeUnref } from '../../utils/safe-unref.ts';
import { MAX_HTML_SIZE, MAX_PDF_SIZE } from '../../web-research/scraper-types.ts';
import { isProxyHopAddress } from './proxy-prefs.ts';
import type { BrowserContext, Download, Page } from 'playwright-core';

/**
 * Mutex lock to serialize page creation. Playwright/Firefox can deadlock if newPage()
 * is called concurrently on the exact same context instance.
 */
let pageCreationLock = Promise.resolve();

/** How long createPageSafe() waits for a straggling newPage() before force-releasing
 * the mutex. Must stay well above the 60s soft timeout below — it exists only to
 * bound the pathological case where newPage() never settles at all (see comment below). */
const PAGE_CREATION_HARD_RELEASE_MS = 5 * 60 * 1000;

/** Set when a hard-release fires while its newPage() call is still pending —
 * identifies the context that call was creating a page on. A concurrent
 * newPage() on that SAME context is exactly what pageCreationLock exists to
 * prevent, so any call for this context is rejected fast (without ever
 * calling newPage()) until the stuck call actually settles and clears this. */
let wedgedContext: BrowserContext | null = null;

/** Exported for unit testing of the page-creation mutex's timeout behavior. */
export async function createPageSafe(context: BrowserContext): Promise<Page> {
  let release!: () => void;
  const nextLock = new Promise<void>(resolve => { release = resolve; });
  const currentLock = pageCreationLock;
  pageCreationLock = currentLock.then(() => nextLock);

  await currentLock;
  if (context === wedgedContext) {
    // Release immediately so the queue keeps flowing for OTHER contexts (or
    // this one, once the stuck call clears wedgedContext) instead of stalling
    // every future caller behind the still-pending call.
    release();
    throw new Error('Browser context is wedged from a prior page-creation call that never settled; a new browser context is required.');
  }
  const pagePromise = context.newPage();
  // Release the mutex once newPage() itself has actually settled — NOT when the
  // timeout race below settles. Releasing in an outer `finally` (the old shape)
  // fired as soon as the 60s timeout won the race, while newPage() was still
  // pending in the background — so the NEXT queued caller started its OWN
  // newPage() concurrently with this still-unsettled one, exactly the concurrent-
  // newPage() scenario this lock exists to prevent (see the comment above), and
  // it happens precisely when the browser is already under the stress that
  // causes 60s+ page-creation stalls in the first place. Attached before the
  // race starts so it's independent of which branch below returns/throws.
  //
  // A hard release timer bounds the case where newPage() never settles at all
  // (rather than just being slow) — without it, a single wedged newPage() call
  // would hold this lock forever and livelock every future createPageSafe() call
  // on this worker thread. It marks the context wedged rather than letting the
  // next caller straight through: a merely-slow (not hung) newPage() would
  // otherwise still be in flight when a new one starts on the same context.
  let hardReleased = false;
  const releaseOnce = (): void => {
    if (hardReleased) return;
    hardReleased = true;
    clearTimeout(hardReleaseTimer);
    release();
  };
  const hardReleaseTimer = setTimeout(() => {
    logToDebugFile('WARN', '[ThreadWorker] page-creation mutex force-released — newPage() did not settle within the hard timeout');
    wedgedContext = context;
    releaseOnce();
  }, PAGE_CREATION_HARD_RELEASE_MS);
  safeUnref(hardReleaseTimer);
  pagePromise.then(
    () => { if (wedgedContext === context) wedgedContext = null; releaseOnce(); },
    () => { if (wedgedContext === context) wedgedContext = null; releaseOnce(); },
  );
  pagePromise.catch((err: Error) => logToDebugFile('DEBUG', `[ThreadWorker] Background page creation rejection: ${err.message}`));

  let timeoutId: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      pagePromise,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('Browser page creation timed out after 60000ms')), 60000);
      })
    ]);
    if (timeoutId) clearTimeout(timeoutId);
    return result;
  } catch (err) {
    if (timeoutId) clearTimeout(timeoutId);
    // The timeout (or another error) won the race. If newPage() later resolves,
    // close that orphaned page so it doesn't accumulate in the long-lived context.
    pagePromise.then((p) => { try { void p.close().catch(() => {}); } catch { /* already gone */ } }).catch(() => {});
    throw err;
  }
}

/**
 * Set the worker ID for logging purposes
 */
export function setWorkerId(id: string): void {
  workerId = id;
}

/**
 * Parse a millisecond timeout from an env var. Uses Number() rather than
 * parseInt() so trailing garbage is REJECTED rather than silently truncated —
 * parseInt('1m', 10) === 1, which turned a plausible duration-shorthand typo
 * into a near-instant timeout instead of falling back to the default.
 */
function parseTimeoutMs(envVar: string | undefined, def: number): number {
  if (envVar === undefined || envVar.trim() === '') return def;
  const n = Number(envVar.trim());
  if (!Number.isFinite(n) || n < 0) {
    logToDebugFile('WARN', `[ThreadWorker] Invalid timeout value "${envVar}", using default: ${def}ms`);
    return def;
  }
  return n;
}

/**
 * Log to debug file
 */
function logToDebugFile(level: string, ...args: unknown[]): void {
  const logFile = process.env['PI_RESEARCH_LOG_FILE'];
  if (!logFile) return;
  // Match the main-process logger: WARN/ERROR are always recorded (crash diagnostics);
  // INFO/DEBUG only when verbose. Without this gate a non-verbose scaling run still
  // streamed thousands of worker DEBUG lines to PI_RESEARCH_LOG_FILE — often a tmpfs
  // (RAM) path — adding memory and I/O pressure for no benefit during sustained loops.
  if ((level === 'INFO' || level === 'DEBUG') && process.env['PI_RESEARCH_DEBUG'] !== 'true') return;

  try {
    const timestamp = new Date().toISOString();
    const entry = {
      timestamp,
      level,
      workerId,
      // Redact secrets + bound size; worker logs include full scrape/search
      // URLs, which can carry credentials in userinfo or query strings.
      message: redactSecrets(args.map(arg => {
        if (arg instanceof Error) return arg.stack || arg.message;
        if (typeof arg === 'object' && arg !== null) return JSON.stringify(arg);
        return String(arg);
      }).join(' '))
    };
    appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
  } catch {
    // ignore
  }
}

/**
 * Setup mocking for the browser context if configured via environment variables.
 * This is used in CI to make integration tests fast and reliable without hitting real networks.
 */
export async function setupMocking(context: BrowserContext): Promise<void> {
  const mockSearch = process.env['PI_RESEARCH_MOCK_SEARCH'] === 'true';
  const mockScrape = process.env['PI_RESEARCH_MOCK_SCRAPE'] === 'true';

  if (!mockSearch && !mockScrape) return;

  logToDebugFile('INFO', `[Worker-${workerId}] Setting up browser mocking (Search: ${mockSearch}, Scrape: ${mockScrape})`);

  await context.route('**', (route, request) => {
    const urlStr = request.url();
    let url: URL;
    try {
      url = new URL(urlStr);
    } catch {
      route.continue();
      return;
    }

    const isDuckDuckGo = url.hostname === 'duckduckgo.com' || 
                         url.hostname === 'lite.duckduckgo.com' ||
                         url.hostname.endsWith('.duckduckgo.com');

    if (mockSearch && isDuckDuckGo) {
      logToDebugFile('DEBUG', `[Worker-${workerId}] Mocking search response for: ${urlStr}`);
      // When SCRAPE_SECOND_PAGE is on, the mock also exposes DDG's next-page
      // form (hidden `s`/`dc` offsets + a "Next" submit) and serves a DISTINCT
      // result set when a page-2 POST arrives — identified by the `s=2` form
      // field in the request body. This mirrors the real flow (page 1 = a GET,
      // page 2 = POST with `s`), so the second-page scrape is
      // end-to-end testable without a live network.
      const isSecondPageRequest = request.method() === 'POST' &&
        typeof request.postData() === 'string' &&
        /(?:^|&)s=2(?:&|$)/.test(request.postData()!);
      const mockResultsHtml = isSecondPageRequest
        ? `
            <table class="result-link">
              <tr>
                <td><a class="result-link" href="https://example.com/mock-result-3?uddg=https%3A%2F%2Fexample.com%2Ftarget-3">Mock Result 3</a></td>
              </tr>
              <tr>
                <td class="result-snippet">Page-two mocked search result snippet.</td>
              </tr>
              <tr>
                <td><a class="result-link" href="https://example.com/mock-result-4?uddg=https%3A%2F%2Fexample.com%2Ftarget-4">Mock Result 4</a></td>
              </tr>
              <tr>
                <td class="result-snippet">Another page-two mocked snippet to verify second-page extraction.</td>
              </tr>
            </table>
          `
        : `
            <table class="result-link">
              <tr>
                <td><a class="result-link" href="https://example.com/mock-result-1?uddg=https%3A%2F%2Fexample.com%2Ftarget-1">Mock Result 1</a></td>
              </tr>
              <tr>
                <td class="result-snippet">This is a mocked search result snippet for testing purposes.</td>
              </tr>
              <tr>
                <td><a class="result-link" href="https://example.com/mock-result-2?uddg=https%3A%2F%2Fexample.com%2Ftarget-2">Mock Result 2</a></td>
              </tr>
              <tr>
                <td class="result-snippet">Another mocked snippet to verify multiple result extraction.</td>
              </tr>
            </table>
            <form action="/lite/" method="post">
              <input type="hidden" name="q" value="">
              <input type="hidden" name="s" value="2">
              <input type="hidden" name="dc" value="3">
              <input type="submit" value="Next">
            </form>
          `;
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `
          <html><head><title>DuckDuckGo Lite</title></head><body>
            <form action="/lite/" method="post">
              <input name="q" type="text">
              <input type="submit" value="Search">
            </form>
            ${mockResultsHtml}
          </body></html>
        `
      });
      return;
    }

    if (mockScrape && !isDuckDuckGo) {
      logToDebugFile('DEBUG', `[Worker-${workerId}] Mocking scrape response for: ${urlStr}`);
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<html><body><h1>Mocked Page Content</h1><p>This content was mocked for ${url} during integration testing.</p></body></html>`
      });
      return;
    }

    route.continue();
  });
}

/**
 * Extract search results from DuckDuckGo Lite page
 */
/** One DuckDuckGo search result row. */
interface SearchHit {
  title: string;
  url: string;
  content: string;
}

async function extractSearchResults(page: Page): Promise<SearchHit[]> {
  return await page.evaluate(() => {
    const found: SearchHit[] = [];
    // document is available in browser context (callback runs in the page)
    // eslint-disable-next-line no-undef
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('a.result-link, a.result__a'));
    links.forEach((link) => {
      // lite layout: <a class="result-link"> inside a <tr>; the snippet lives in
      // the NEXT sibling <tr>'s td.result-snippet (each result is a two-row pair:
      // link row + snippet row). Fall back to inside-row for robustness.
      // html layout: <a class="result__a"> inside div.result; snippet in
      // a.result__snippet / .result__snippet inside the same container.
      const row = link.closest('tr') || link.closest('.result');
      const snippetEl =
        row?.querySelector('td.result-snippet') ||
        row?.querySelector('a.result__snippet') ||
        row?.querySelector('.result__snippet') ||
        row?.nextElementSibling?.querySelector('td.result-snippet');
      const snippet = snippetEl?.textContent?.trim() || '';
      const title = link.textContent?.trim() || '';
      let url = link.href;
      try {
        const u = new URL(url);
        // searchParams.get() already percent-decodes the redirect target once.
        // A second decodeURIComponent here double-decoded targets whose
        // canonical form itself contains escapes (%26/%3F in query values,
        // %2F path slashes, %27 in titles) — structurally corrupting them so
        // the later scrape fetched the wrong resource — and threw URIError on
        // a lone `%`, silently dropping the result via the hostname filter.
        const uddg = u.searchParams.get('uddg');
        if (uddg) url = uddg;
      } catch {
        // ignore
      }
      let urlHostname = '';
        try { urlHostname = new URL(url).hostname; } catch { /* ignore malformed */ }
        if (title && url && urlHostname !== 'duckduckgo.com' && !urlHostname.endsWith('.duckduckgo.com') && url.startsWith('http')) {
        found.push({ title, url, content: snippet });
      }
    });
    return found;
  });
}

/**
 * Execute a search task
 */
/**
 * Bind a task-timeout signal to the page it is bounding.
 *
 * `page.setDefaultTimeout` bounds Playwright's action and navigation verbs
 * individually; it does not bound their sum, and it does not bound a Response read
 * at all. Closing the page is what actually ends the work: any in-flight call
 * rejects with 'Target closed', which runTask's catch already maps back to the
 * task timeout. Fire-and-forget, `{ once }` so the listener cannot outlive the task.
 */
function bindTaskAbortToPage(page: Page, signal?: AbortSignal): void {
  if (!signal) return;
  const onAbort = () => { page.close().catch(() => {}); };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
}

export async function executeSearchTask(
  _context: BrowserContext,
  query: string,
  signal?: AbortSignal
): Promise<{ results: SearchHit[]; jitter: number }> {
  const page = await createPageSafe(_context);
  const SEARCH_TIMEOUT = parseTimeoutMs(process.env['PI_RESEARCH_SEARCH_TIMEOUT_MS'], 45000);
  page.setDefaultTimeout(SEARCH_TIMEOUT);
  page.setDefaultNavigationTimeout(SEARCH_TIMEOUT);

  // Same binding the scrape path has used all along, and for the same reason: the
  // worker's task deadline was armed but its signal was only ever handed to
  // executeScrapeTask, so on a search it fired into nothing. Playwright's own
  // per-action timeouts still bound each verb, but the sum of them plus the jitter
  // sleep can outlast the whole task budget — and poolifier keeps counting this node
  // as executing until the worker replies, so the node stays pinned long after the
  // caller was answered. Closing the page rejects whatever is in flight with
  // 'Target closed', which runTask's catch already recognises as the timeout.
  bindTaskAbortToPage(page, signal);

  try {
    logToDebugFile('DEBUG', `[Worker-${workerId}] Starting search for: ${query}`);
    
    // In mock mode, we jump directly to the results URL to avoid slow form-fill and 
    // interactability checks which can be brittle in CI environments.
    if (process.env['PI_RESEARCH_MOCK_SEARCH'] === 'true') {
      await page.goto(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, { waitUntil: 'domcontentloaded' });
    } else {
      // Direct GET with the query inline. The old path (goto the empty lite landing
      // → fill input[name=q] → Enter → waitForNavigation) broke when DDG changed the
      // landing interaction: the submit↔navigation race extract()ed the empty form
      // page, so EVERY search returned zero results for days while the same browsers
      // fetched real results via a plain ?q= GET (observed 2026-09-02..03). We drive
      // the html endpoint — its result__a markup is static in the initial HTML and is
      // what the extractor matches — and wait for the result anchors to actually be
      // in the DOM (domcontentloaded can fire before DDG paints them).
      const qurl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const nav = await page.goto(qurl, { waitUntil: 'domcontentloaded' });
      if ((!nav || (nav.status && nav.status() > 399)) && !(await page.$('a.result__a, a.result-link'))) {
        // HTTP error or no anchors: fall back to the lite endpoint (result-link
        // class, also directly GET-able).
        await page.goto(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, { waitUntil: 'domcontentloaded' });
      }
      try {
        await page.waitForSelector('a.result__a, a.result-link', { timeout: 8000 });
      } catch {
        // Results may legitimately be absent (anomaly/no-results page); extract
        // whatever is there (possibly nothing) rather than throwing.
      }
    }

    const results = await extractSearchResults(page);

    // Optional second results page (SCRAPE_SECOND_PAGE config setting, threaded
    // to workers as PI_RESEARCH_SCRAPE_SECOND_PAGE via getBrowserEnv). DuckDuckGo
    // paginates with a small POST form at the bottom of the results table
    // (hidden `s`/`dc` offsets plus a submit labelled "Next"); clicking THAT form
    // (rather than hand-building a page-2 URL) reuses the offsets the site itself
    // issued, so it stays correct whatever per-page count DDG currently serves.
    // If the primary endpoint doesn't serve the control (or the click fails),
    // page-2 degrades to page-1-only — see the failure policy below.
    // Failure policy: page-1 results are already in hand and fully usable, so any
    // page-2 problem (no next control, click/navigation timeout, abort-triggered
    // page close) degrades to returning page 1 alone with a WARN — it must never
    // fail a query that succeeded on page 1. Cross-page and cross-query dedup
    // happen upstream in performSearch's seenUrls set.
    const scrapeSecondPage = process.env['PI_RESEARCH_SCRAPE_SECOND_PAGE'] === 'true';
    if (scrapeSecondPage && results.length > 0) {
      try {
        const nextButton = page.locator('form input[type="submit"][value*="next" i]').first();
        if (await nextButton.count() > 0) {
          logToDebugFile('DEBUG', `[Worker-${workerId}] SCRAPE_SECOND_PAGE: fetching results page 2 for: ${query}`);
          await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
            nextButton.click(),
          ]);
          const seen = new Set(results.map((r) => r.url));
          for (const r of await extractSearchResults(page)) {
            if (!seen.has(r.url)) {
              seen.add(r.url);
              results.push(r);
            }
          }
        } else {
          logToDebugFile('DEBUG', `[Worker-${workerId}] SCRAPE_SECOND_PAGE: no next-page control (single page of results) for: ${query}`);
        }
      } catch (err: unknown) {
        logToDebugFile('WARN', `[Worker-${workerId}] SCRAPE_SECOND_PAGE: page-2 fetch failed (keeping page-1 results) for: ${query} — ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    await page.close();
    
    // Reduce jitter in CI/mock mode to speed up tests
    const jitterBase = process.env['PI_RESEARCH_MOCK_SEARCH'] === 'true' ? 10 : 500;
    const jitterRange = process.env['PI_RESEARCH_MOCK_SEARCH'] === 'true' ? 10 : 1000;
    const jitter = Math.floor(Math.random() * jitterRange) + jitterBase;
    await new Promise(r => setTimeout(r, jitter));

    return { results, jitter };
  } catch (error) {
    await page.close().catch((err: unknown) => logToDebugFile('DEBUG', `[ThreadWorker] Swallowed page close/wait error: ${err instanceof Error ? err.message : String(err)}`));
    throw error;
  }
}

/**
 * Short-TTL, per-worker cache of per-hostname DNS-aware SSRF verdicts for
 * SUBRESOURCE requests. Subresources previously got only the synchronous
 * literal/pattern screen (no DNS), so a hostile page — whose own navigation
 * DNS-validated as public — could fetch() a hostname that resolves to a
 * private/link-local/metadata address (TTL-0 DNS rebinding) and read the
 * response into the DOM that page.content() returns. Every http(s) subresource
 * hostname now gets the same DNS-aware validateUrlForSSRF as navigations; this
 * cache keeps that to ONE resolution per hostname per TTL (the sync screen's
 * whole purpose was avoiding per-asset DNS stalls — a page with 40 assets on
 * one CDN host costs one lookup, not 40, and same-origin assets are seeded by
 * the navigation's own validation). The TTL is deliberately short so a verdict
 * cannot stay stale for long, and this pre-validation is only the first layer:
 * DNS pre-checks are inherently TOCTOU-racy against a rebinding resolver
 * (Firefox resolves independently at connect time; camoufox has no connect-time
 * IP pinning), so the response-side serverAddr() backstop in executeScrapeTask
 * is the authoritative rebinding defense.
 */
const SUBRESOURCE_DNS_VERDICT_TTL_MS = 15_000;
const SUBRESOURCE_DNS_VERDICT_MAX_ENTRIES = 256;
const subresourceDnsVerdicts = new Map<string, { expires: number; verdict: Promise<Error | null> }>();

function getCachedSubresourceVerdict(
  reqUrl: string,
  validate: (u: string) => Promise<void>,
): Promise<Error | null> {
  let hostname: string;
  try {
    hostname = new URL(reqUrl).hostname.toLowerCase();
  } catch (e) {
    return Promise.resolve(e instanceof Error ? e : new Error(String(e)));
  }
  const now = Date.now();
  const cached = subresourceDnsVerdicts.get(hostname);
  if (cached && cached.expires > now) return cached.verdict;
  // Store the SETTLED outcome (null = allowed, Error = blocked) instead of a
  // rejecting promise so a cached denial can never surface as an unhandled
  // rejection, and concurrent requests for the same hostname share one lookup.
  const verdict = validate(reqUrl).then(
    () => null,
    (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
  );
  if (subresourceDnsVerdicts.size >= SUBRESOURCE_DNS_VERDICT_MAX_ENTRIES) {
    for (const [key, entry] of subresourceDnsVerdicts) {
      if (entry.expires <= now) subresourceDnsVerdicts.delete(key);
    }
    // Still full after dropping expired entries: evict oldest-inserted.
    while (subresourceDnsVerdicts.size >= SUBRESOURCE_DNS_VERDICT_MAX_ENTRIES) {
      const oldest = subresourceDnsVerdicts.keys().next().value;
      if (oldest === undefined) break;
      subresourceDnsVerdicts.delete(oldest);
    }
  }
  subresourceDnsVerdicts.set(hostname, { expires: now + SUBRESOURCE_DNS_VERDICT_TTL_MS, verdict });
  return verdict;
}

/** Seed the subresource verdict cache with a PASS for a hostname whose full DNS-aware validation just succeeded (the navigation), so same-origin assets don't pay a second resolution. */
function seedSubresourceVerdict(validatedUrl: string): void {
  try {
    const hostname = new URL(validatedUrl).hostname.toLowerCase();
    subresourceDnsVerdicts.set(hostname, {
      expires: Date.now() + SUBRESOURCE_DNS_VERDICT_TTL_MS,
      verdict: Promise.resolve(null),
    });
  } catch {
    /* unparseable URLs are rejected by the validator itself */
  }
}

/**
 * True when Firefox has discarded a response body it once held, so `response.body()`
 * can never succeed for that response again. Distinct from every other body failure —
 * a closed target, an aborted task — which must keep their original error.
 */
function isEvictedBodyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /was evicted|Response body is unavailable/i.test(msg);
}

/** Upper bound on the PDF re-fetch below. A 14MB PDF measured ~20s on a normal link. */
const PDF_REFETCH_TIMEOUT_MS = 90_000;

/**
 * Re-request a PDF whose navigation body Firefox has already discarded.
 *
 * Uses the browser context's own request API rather than a bare fetch so the retry
 * carries the same cookies, headers, proxy and TLS profile the navigation used — the
 * reason this URL reached the stealth-browser fallback in the first place is usually
 * that a plain fetch does not get served.
 *
 * SSRF: this is the one request in the scrape path that does NOT pass through
 * `page.route` or fire `page.on('response')`, so neither the request-time DNS check
 * nor the serverAddr rebinding backstop covers it. Three things stand in for them:
 * the URL is re-validated here with the same DNS-aware check the route guard uses;
 * it is the FINAL navigation URL, whose actually-connected IP the caller validated
 * via `response.serverAddr()` seconds earlier; and redirects are refused outright, so
 * the re-fetch cannot be walked to an unvalidated host. What remains is a TTL-0
 * rebind landing inside the seconds between the navigation and this retry, on a host
 * that already answered from a public address — strictly narrower than the
 * subresource TOCTOU window the request-time check already accepts.
 */
async function refetchPdfBody(
  page: Page,
  url: string,
  validateForWorker: (u: string) => Promise<unknown>,
  signal?: AbortSignal,
): Promise<Buffer> {
  await validateForWorker(url);
  if (signal?.aborted) throw new Error('Aborted');

  // Raced against the task signal, not merely checked before starting. Playwright's
  // request API takes no AbortSignal, and closing the page does not cancel it — so
  // without this race a slow retry would hold the poolifier worker slot for up to
  // PDF_REFETCH_TIMEOUT_MS past the deadline that was supposed to free it. The request
  // itself is left to settle and be discarded; what matters is that the slot is not
  // pinned waiting for it.
  const requestPromise = page.context().request.get(url, {
    maxRedirects: 0,
    timeout: PDF_REFETCH_TIMEOUT_MS,
  });
  requestPromise.catch(() => {});
  const response = await (signal
    ? Promise.race([
        requestPromise,
        new Promise<never>((_, reject) => {
          if (signal.aborted) return reject(new Error('Aborted'));
          signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
        }),
      ])
    : requestPromise);
  const status = Number(response.status?.() ?? 0);
  // A 3xx here means the server wants to send us somewhere maxRedirects:0 refused to
  // follow — report it as the HTTP outcome it is rather than reading a redirect body.
  if (!response.ok?.()) throw new Error(`HTTP ${status}`);

  const declared = parseInt(String((await response.headersArray?.() ?? []).find?.((h) => String(h.name).toLowerCase() === 'content-length')?.value ?? ''), 10);
  if (Number.isFinite(declared) && declared > MAX_PDF_SIZE) {
    throw new Error(`PDF too large (${Math.round(declared / 1024 / 1024)}MB, max 100MB)`);
  }

  const buffer: Buffer = await response.body();
  if (buffer.byteLength > MAX_PDF_SIZE) {
    throw new Error(`PDF too large (${Math.round(buffer.byteLength / 1024 / 1024)}MB, max 100MB)`);
  }
  logToDebugFile('DEBUG', `[Worker-${workerId}] Re-fetched evicted PDF body (${buffer.byteLength} bytes) for: ${url}`);
  return buffer;
}

/**
 * Finish a scrape from a Download the navigation turned into.
 *
 * A server that sends a PDF with `Content-Disposition: attachment` never produces a
 * document for Playwright to inspect — Firefox hands the response to the download
 * manager and `page.goto()` rejects with "Download is starting". The bytes have
 * already arrived at that point, so the URL is recoverable; before this path existed
 * every such source (vendor datasheets, standards-body PDFs, several journal hosts)
 * was reported as an outright scrape failure.
 *
 * The SSRF guarantees are the ones the normal PDF branch relies on: the download's
 * response passed through the same `page.on('response')` inspection, so settling
 * `pendingAddrChecks` and re-checking the poison gate before returning bytes is
 * equivalent here.
 */
async function readPdfDownload(
  download: Download,
  url: string,
  page: Page,
  pendingAddrChecks: Array<Promise<void>>,
  getPoisonedError: () => Error | null,
): Promise<{ contentType: string; bufferB64: string; jitter: number }> {
  const failure = await download.failure?.().catch(() => null);
  if (failure) throw new Error(`Fetch blocked: download failed (${failure})`);

  // Only PDFs are usable as binary content downstream; anything else (zip, csv, xlsx)
  // is a routine unsupported-target outcome for this URL, not a fault.
  const suggested = String(download.suggestedFilename?.() ?? '');
  const downloadUrl = String(download.url?.() ?? url);
  const looksLikePdf =
    suggested.toLowerCase().endsWith('.pdf') || downloadUrl.toLowerCase().split('?')[0]!.endsWith('.pdf');
  if (!looksLikePdf) {
    throw new Error(`Unsupported download: ${suggested || downloadUrl} is not a PDF`);
  }

  const filePath = await download.path();
  if (!filePath) throw new Error('Fetch blocked: download produced no readable file');

  // Same 100MB policy cap the PDF branch enforces, checked from the file size so the
  // bytes are never read into the worker at all when the file is over the limit.
  //
  // The size is measured on an OPEN HANDLE and the bytes are read back through that
  // same handle, so the check and the read cannot land on two different files: a
  // stat-by-path followed by a read-by-path is a time-of-check/time-of-use gap, and
  // the download directory is a path the browser process is still writing to.
  const handle = await fsp.open(filePath, 'r');
  let buffer: Buffer;
  try {
    const { size } = await handle.stat();
    if (size > MAX_PDF_SIZE) {
      const sizeMB = Math.round(size / 1024 / 1024);
      throw new Error(`PDF too large (${sizeMB}MB, max 100MB)`);
    }
    buffer = await handle.readFile();
  } finally {
    await handle.close().catch(() => {});
  }

  await Promise.allSettled(pendingAddrChecks);
  const poisoned = getPoisonedError();
  if (poisoned) throw poisoned;

  // Delete before the page closes: the context's download directory is removed on
  // context close, but a worker's context is reused across tasks, so an undeleted
  // file would accumulate for the life of the worker.
  await download.delete?.().catch(() => {});
  await page.close();
  logToDebugFile('DEBUG', `[Worker-${workerId}] Recovered attachment-served PDF (${buffer.byteLength} bytes) for: ${url}`);
  return { contentType: 'application/pdf', bufferB64: buffer.toString('base64'), jitter: 0 };
}

/**
 * Execute a scrape task
 */
export async function executeScrapeTask(
  _context: BrowserContext,
  url: string,
  signal?: AbortSignal
): Promise<{ contentType: string; html?: string; bufferB64?: string; jitter: number }> {
  const page = await createPageSafe(_context);
  const SCRAPE_TIMEOUT = parseTimeoutMs(process.env['PI_RESEARCH_SCRAPE_TIMEOUT_MS'], 15000);
  page.setDefaultTimeout(SCRAPE_TIMEOUT);
  page.setDefaultNavigationTimeout(SCRAPE_TIMEOUT);

  // Bind the task-timeout signal to this page: page.setDefaultTimeout only bounds
  // Playwright's action/navigation verbs, NOT Response reads — a large/slow PDF's
  // response.body() (or a slowloris trickle) has no ceiling and would pin the poolifier
  // worker slot indefinitely past the task deadline. Closing the page on abort rejects
  // any in-flight body()/content()/goto with 'Target closed', which the catch below
  // handles, freeing the slot at the deadline. Fire-and-forget close; { once } so the
  // listener is auto-removed.
  const onAbort = () => { page.close().catch(() => {}); };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  // Set by the response-side SSRF backstop (see page.on('response') below) when
  // ANY response was served from a private/reserved address: the scrape is
  // poisoned and must fail without returning content. Declared outside the try
  // so the catch can surface it instead of the secondary 'Target closed' error
  // produced by the poison-triggered page.close().
  let poisonedError: Error | null = null;
  const pendingAddrChecks: Array<Promise<void>> = [];

  // Set by the response-side early-abort check (see page.on('response') below) when the
  // main-frame document's OWN headers already declare a PDF larger than MAX_PDF_SIZE.
  // Declared outside the try for the same reason as poisonedError: the catch below needs
  // to surface this instead of the secondary 'Target closed' error the triggering
  // page.close() produces.
  let oversizedPdfError: Error | null = null;

  // Set when the navigation turns into a download instead of a document. A server that
  // sends the PDF with Content-Disposition: attachment makes Firefox hand the response
  // to the download manager, and page.goto() then rejects with "Download is starting" —
  // the PDF branch below was never reached and the document was lost even though the
  // bytes had already arrived. Captured here so the goto catch can finish the scrape
  // from the downloaded file instead of failing the URL.
  let pendingDownload: Download | null = null;

  try {
    logToDebugFile('DEBUG', `[Worker-${workerId}] Starting scrape for: ${url}`);

    // Intercept EVERY request and validate it against SSRF rules: navigations
    // (server 3xx AND client-side meta-refresh / window.location / form submit)
    // get the full DNS-aware check; subresources (img/script/xhr/fetch) get the
    // SAME DNS-aware check, deduplicated per hostname by a short-TTL verdict
    // cache so a page full of same-host assets costs one resolution, not one
    // per asset. Without the DNS pass on subresources, a hostile page could
    // fetch() a TTL-0 rebinding hostname that resolves to an internal IP /
    // cloud metadata and read the response into the DOM that page.content()
    // serializes into the research report.
    // Must use page.route (a BLOCKING intercept), NOT page.on('request') — the
    // latter does not pause navigation, so the abort raced the redirect and the
    // metadata endpoint could be reached before it fired. route.fallback() defers
    // to the next handler (the CI mock context.route) or the network, so this
    // preserves mocking while actually gating each request.
    const { validateUrlForSSRF: validateForWorker, validateUrlForSSRFSync: validateForWorkerSync } =
      await import('../../web-research/scraper-utils.ts');
    await page.route('**', async (route, req) => {
      const reqUrl: string = req.url();
      // Only http(s) requests can reach a private host over the network; in-page
      // data:/blob:/about: schemes are not an SSRF vector and must pass through
      // untouched (else pages using data: images/fonts would break).
      if (/^https?:/i.test(reqUrl)) {
        try {
          if (req.isNavigationRequest()) {
            // ANY navigation — a server 3xx redirect OR a client-side hop (meta
            // refresh, window.location, form submit). Full DNS-aware check;
            // navigations are infrequent so the resolution cost is negligible.
            // Closes full-content SSRF exfil where a page redirects itself to
            // 169.254.169.254 / an internal host and the rendered body is returned.
            await validateForWorker(reqUrl);
            // Same-origin assets of a just-validated document ride this verdict.
            seedSubresourceVerdict(reqUrl);
          } else {
            // Subresource (img/script/style/xhr/fetch). Synchronous literal/
            // pattern screen first: it is free, and a `true` return means the
            // test-only loopback affordance definitively accepted the target
            // (a DNS pass would wrongly reject localhost→127.0.0.1).
            const loopbackAccepted = validateForWorkerSync(reqUrl);
            if (!loopbackAccepted) {
              // DNS-aware pass, one resolution per hostname per short TTL.
              // Same-origin subresources are a cache hit (seeded by the
              // navigation) — for those, the rebinding TOCTOU window is closed
              // by the response-side serverAddr() backstop below, not here.
              const verdictError = await getCachedSubresourceVerdict(reqUrl, validateForWorker);
              if (verdictError) throw verdictError;
            }
          }
        } catch (_ssrfErr: unknown) {
          await route.abort('blockedbyclient').catch(() => {});
          return;
        }
      }
      await route.fallback().catch(() => {});
    });

    // Track the ACTUAL connected IP of each main-frame document response. The post-goto check below
    // only re-validates the initial navigation; a page that passes it can then client-navigate
    // (window.location / meta-refresh / form submit) to a TTL-0 host that rebinds to a private /
    // metadata IP. Re-validating the FINAL main-frame document's serverAddr before its body is
    // returned closes that second-hop DNS-rebind window.
    //
    // ADDITIONALLY: response-side rebinding backstop for EVERY response. The request-time DNS
    // pass above is inherently TOCTOU-racy — Firefox resolves hostnames itself at connect time
    // (camoufox has no connect-time IP pinning), so a TTL-0 resolver can answer public during
    // validation and private at connect. Firefox's juggler reports the IP each network-served
    // response ACTUALLY came from via serverAddr() (null for cached/route-fulfilled responses).
    // If any response arrived from a private/loopback/link-local/metadata address that wasn't
    // explicitly allowed (loopback test flag), internal data may already be in the DOM — poison
    // the scrape: close the page (aborting the load) and fail with a 'Fetch blocked:' error,
    // which isBenignScrapeFailure classifies as an expected per-URL outcome (debug, not ERROR).
    let finalMainFrameAddr: Promise<{ ipAddress?: string } | null> = Promise.resolve(null);
    page.on('response', (resp) => {
      try {
        if (resp.request().resourceType() === 'document' && resp.frame() === page.mainFrame()) {
          finalMainFrameAddr = resp.serverAddr().catch(() => null);

          // Early-abort a declared-oversized PDF as soon as its headers arrive, rather
          // than waiting for page.goto() to finish downloading the whole thing first.
          // 'response' fires on headers-received, well before the body is fully
          // transferred — for a direct navigation to a PDF URL, Playwright's goto()
          // does not resolve until the download completes, so without this the full
          // (possibly multi-hundred-MB) body is pulled into the browser process before
          // the PDF branch below ever gets to check Content-Length.
          //
          // This closes the gap only for a server that HONESTLY declares an oversized
          // Content-Length up front. A chunked-transfer response (no Content-Length) or
          // one that understates its length and then sends far more cannot be caught
          // this way — Playwright's public API exposes no incremental
          // bytes-received/streaming hook to abort mid-body on either engine. That
          // residual case is bounded instead by the task's own SCRAPE_TIMEOUT_MS +
          // BROWSER_TASK_TIMEOUT_MS deadline (see the onAbort/page.close() wiring
          // above), which forcibly closes the page — and with it any in-flight
          // download — once the task's time budget is exhausted, converting an
          // otherwise-unbounded read into one bounded by (bandwidth x that budget).
          const check2: Promise<void> = Promise.resolve(resp.headerValue('content-type'))
            .then(async (ct: string | null) => {
              // Matches the PDF branch below AND the fetch layer's own detection
              // (web-scraper.ts): a server can mislabel or omit content-type, so a
              // `.pdf` URL extension is an equally-trusted signal, not just the header.
              // resp.url() — THIS response's URL, not the original task URL: goto()
              // follows redirects, and a download endpoint without `.pdf` that
              // redirects to the real `.pdf` file must still arm the early abort
              // (same redirect-aware fix the fetch layer got via currentUrl).
              const looksLikePdf = ct?.includes('application/pdf') || String(resp.url()).toLowerCase().endsWith('.pdf');
              if (!looksLikePdf || oversizedPdfError || poisonedError) return;
              const declared = parseInt((await resp.headerValue('content-length').catch(() => null)) || '', 10);
              if (Number.isFinite(declared) && declared > MAX_PDF_SIZE) {
                const sizeMB = Math.round(declared / 1024 / 1024);
                oversizedPdfError = new Error(`PDF too large (${sizeMB}MB, max 100MB)`);
                logToDebugFile('DEBUG', `[Worker-${workerId}] Aborting oversized PDF (${sizeMB}MB declared) before download completes: ${url}`);
                page.close().catch(() => {});
              }
            })
            .catch(() => {});
          pendingAddrChecks.push(check2);
        }
        const check: Promise<void> = Promise.resolve(resp.serverAddr())
          .then((addr: { ipAddress?: string } | null) => {
            const ip = addr?.ipAddress;
            if (!ip || poisonedError) return;
            // Through the configured SOCKS proxy Firefox reports the proxy hop
            // (`0.0.0.0`), not the origin — validating that as if it were the
            // origin condemned every proxied scrape. See isProxyHopAddress.
            if (isProxyHopAddress(ip)) return;
            try {
              validateForWorkerSync(ip.includes(':') ? `http://[${ip}]/` : `http://${ip}/`);
            } catch (cause: unknown) {
              poisonedError = new Error(
                'Fetch blocked: a response was served from a private/reserved address (SSRF DNS-rebinding defense)',
                { cause },
              );
              logToDebugFile('WARN', `[Worker-${workerId}] SSRF rebinding defense: a response connected to a private/reserved address; poisoning scrape of ${url}`);
              // Abort the in-flight load; goto/content() reject with 'Target
              // closed', and the catch below surfaces poisonedError instead.
              page.close().catch(() => {});
            }
          })
          .catch(() => {});
        pendingAddrChecks.push(check);
      } catch {
        /* frame detached / teardown — ignore */
      }
    });

    // A navigation the server marks as an attachment never becomes a document: Firefox
    // routes it to the download manager and goto() rejects. Record the Download object
    // so the goto catch below can read the bytes that already arrived.
    page.on('download', (d) => { pendingDownload ??= d; });

    // High-fidelity wait: try domcontentloaded first for speed
    let response;
    try {
      response = await page.goto(url, { waitUntil: 'domcontentloaded' });
    } catch (navErr: unknown) {
      // Only the download case is recoverable here; everything else (timeout, DNS,
      // 'Target closed' from an abort/poison) must keep its original error.
      const navMsg = navErr instanceof Error ? navErr.message : String(navErr);
      const isDownloadNav = /download is starting/i.test(navMsg);
      if (!isDownloadNav) throw navErr;
      // The 'download' event and the goto rejection are not ordered relative to each
      // other, so give the event a brief moment to land before giving up on it.
      if (!pendingDownload) {
        await Promise.race([
          page.waitForEvent('download', { timeout: 5000 }).catch(() => null),
          new Promise(r => setTimeout(r, 5000)),
        ]);
      }
      if (!pendingDownload) throw navErr;
      return await readPdfDownload(pendingDownload, url, page, pendingAddrChecks, () => poisonedError);
    }

    // DNS-rebinding defense-in-depth. The page.route guard's validateForWorker resolves the
    // hostname independently of the browser's own connect-time resolution, so a TTL-0 rebind can
    // pass validation yet have the browser connect to a private/metadata IP (169.254.169.254 /
    // RFC1918). The browser reports the IP it ACTUALLY connected to via serverAddr — re-check it
    // against the same SSRF policy and refuse to return the body if it is internal. This does not
    // prevent the TCP connection itself, but it stops the rendered response (e.g. cloud IAM
    // credentials) from being exfiltrated to the researcher/report, which is the real harm here.
    const serverAddr = await response?.serverAddr().catch(() => null);
    if (serverAddr?.ipAddress && !isProxyHopAddress(serverAddr.ipAddress)) {
      const ip: string = serverAddr.ipAddress;
      validateForWorkerSync(ip.includes(':') ? `http://[${ip}]/` : `http://${ip}/`);
    }

    const contentType = (await response?.headerValue('content-type')) || '';
    // HTTP status of the final navigation response. Never consulting it let
    // 404/500/403 pages return as normal {contentType, html} results — major
    // sites' rich error pages cleared the stub gate, were cached as scrape
    // SUCCESS, and became citable. The fetch layer enforces !response.ok; this
    // layer must match it (`HTTP <status>` is benign-classified per URL). The
    // one legitimate exception is a Cloudflare challenge, which arrives with
    // 403/503 — the HTML branch defers to the challenge wait below for that.
    const status = response?.status?.() ?? 0;

    // `.pdf` extension is an equally-trusted signal alongside the header (matches
    // the fetch layer's own detection in web-scraper.ts): a server that mislabels
    // or omits content-type would otherwise fall into the HTML branch below, whose
    // page.content() would serialize Firefox's PDF-viewer chrome instead of
    // extracting the document — a silent content loss for exactly the URLs this
    // feature advertises as supported, and specifically for the malformed/oddly-
    // served PDFs most likely to reach this browser fallback in the first place.
    // response.url(), NOT the original task `url`: goto() follows redirects, so
    // classification must use the URL that actually answered — a download
    // endpoint without `.pdf` redirecting to the real `.pdf` file must take the
    // PDF branch, and a `.pdf` task URL redirecting to an HTML page must NOT
    // (same two-sided redirect-aware fix the fetch layer got via currentUrl,
    // and the early-abort check above already applies via resp.url()).
    const finalUrl = String(response?.url?.() ?? url);
    if (contentType.includes('application/pdf') || finalUrl.toLowerCase().endsWith('.pdf')) {
      if (!response) throw new Error(`[Worker] No response received for PDF URL: ${url}`);
      // An errored "PDF" is an error page: fail BEFORE buffering its body.
      if (status >= 400) throw new Error(`HTTP ${status}`);
      // Enforce the parent's PDF cap HERE, not only after the IPC transfer:
      // buffering a multi-hundred-MB PDF (plus the base64 copy below) in the
      // worker can OOM-kill the process — stranding every sibling task — or hit
      // ERR_STRING_TOO_LONG. Content-Length first (free when present, and it
      // skips the read entirely)...
      const declaredLength = parseInt((await response.headerValue('content-length').catch(() => null)) || '', 10);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_PDF_SIZE) {
        const sizeMB = Math.round(declaredLength / 1024 / 1024);
        throw new Error(`PDF too large (${sizeMB}MB, max 100MB)`);
      }
      // The response-side early-abort check above (page.on('response')) may already have
      // decided this and be in the middle of closing the page — skip the (redundant,
      // about-to-fail) download attempt rather than race it.
      if (oversizedPdfError) throw oversizedPdfError;
      let buffer: Buffer;
      try {
        buffer = await response.body();
      } catch (bodyErr) {
        // Firefox drops large navigation response bodies from its juggler-side cache,
        // after which response.body() can only ever fail. Measured against a 13.9MB
        // TU Delft lecture PDF: the body is unavailable whether it is requested at
        // headers-received time or after the load settles, so this is not a race that
        // asking earlier can win — the bytes are simply no longer held for us.
        if (!isEvictedBodyError(bodyErr)) throw bodyErr;
        buffer = await refetchPdfBody(page, finalUrl, validateForWorker, signal);
      }
      // ...then the actual bytes: the header is advisory and absent on chunked
      // responses, so the byte count is the check that actually bounds memory.
      // Checked BEFORE toString('base64') doubles the allocation.
      if (buffer.byteLength > MAX_PDF_SIZE) {
        const sizeMB = Math.round(buffer.byteLength / 1024 / 1024);
        throw new Error(`PDF too large (${sizeMB}MB, max 100MB)`);
      }
      // Discard the bytes if any observed response came from a private address.
      await Promise.allSettled(pendingAddrChecks);
      if (poisonedError) throw poisonedError;
      await page.close();
      // Base64, never a raw Buffer: this result crosses the poolifier cluster IPC
      // channel (default JSON serialization), where a Buffer arrives as
      // {type:'Buffer',data:[...]} — and the follower path adds a second JSON hop
      // through the leader's browser-server. A base64 string survives both hops
      // verbatim (and is ~3x smaller on the wire than the data-array form).
      return { contentType, bufferB64: buffer.toString('base64'), jitter: 0 };
    }

    // If it's HTML, check if we need to wait longer (JS-heavy sites)
    let html = await page.content();

    // DETECT CLOUDFLARE CHALLENGE
    const cfPatterns = ['_cf_chl_', 'cdn-cgi/challenge-platform', 'cf_chl_opt', 'Just a moment...', 'Checking your browser before accessing'];
    const hasCloudflare = cfPatterns.some((pattern: string) => html.includes(pattern));

    // HTTP-error enforcement for HTML (see the PDF branch above). A Cloudflare
    // challenge legitimately arrives with 403/503 and the wait below may clear
    // it to the real page, so a challenged response defers to that wait — whose
    // failure path already throws its own 'Fetch blocked:' error. Everything
    // else with a 4xx/5xx status is an error page, not content.
    if (status >= 400 && !hasCloudflare) {
      throw new Error(`HTTP ${status}`);
    }

    if (hasCloudflare) {
      logToDebugFile('WARN', `[Worker-${workerId}] Cloudflare challenge detected for: ${url}`);

      // Wait up to 5 seconds for challenge to resolve
      try {
        await page.waitForFunction(
          () => {
            // document is available in browser context (callback runs in the page)
            // eslint-disable-next-line no-undef
            const body = document.body.innerHTML;
            return !body.includes('_cf_chl_') &&
                   !body.includes('cdn-cgi/challenge-platform') &&
                   !body.includes('cf_chl_opt') &&
                   !body.includes('Just a moment...') &&
                   !body.includes('Checking your browser before accessing') &&
                   body.length > 200; // Ensure content loaded
          },
          { timeout: 5000 }
        );

        // Challenge resolved, get updated content
        html = await page.content();
        logToDebugFile('INFO', `[Worker-${workerId}] Cloudflare challenge resolved for: ${url}`);
      } catch (_waitError: unknown) {
        // A Cloudflare challenge that doesn't clear is an expected block, not a worker
        // fault (the thrown 'Fetch blocked' is demoted to WARN at the server boundary
        // via isCloudflareBlockError). Label the debug-file line WARN to match.
        logToDebugFile('WARN', `[Worker-${workerId}] Cloudflare challenge failed for: ${url}`);
        const error = new Error('Fetch blocked: Cloudflare challenge');
        error.cause = _waitError;
        throw error;
      }
    }

    // Check if we need to wait longer for JS-heavy sites
    const needsWait = html.length < 5000 ||
                      html.includes('id="root"') ||
                      html.includes('id="app"') ||
                      html.includes('<noscript>');

    if (needsWait) {
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch((err: unknown) => logToDebugFile('DEBUG', `[ThreadWorker] Swallowed page close/wait error: ${err instanceof Error ? err.message : String(err)}`));
      html = await page.content();
    }

    // Enforce the parent's rendered-HTML cap worker-side, BEFORE the string
    // crosses JSON IPC (and, for followers, a second JSON hop through the
    // leader's browser-server). The parent's identical check in web-scraper.ts
    // runs only after the transfer — too late to protect this process from a
    // pathological/hostile page ballooning worker memory. Same error wording.
    if (html.length > MAX_HTML_SIZE) {
      const sizeMB = Math.round(html.length / 1024 / 1024);
      throw new Error(`Browser HTML too large (${sizeMB}MB, max 25MB)`);
    }

    // Skip jitter in mock mode; in real browsing, add 500–1500ms to mimic human behavior
    const jitter = process.env['PI_RESEARCH_MOCK_SCRAPE'] === 'true'
      ? 0
      : Math.floor(Math.random() * 1000) + 500;
    if (jitter > 0) await new Promise(r => setTimeout(r, jitter));

    // Re-validate the final rendered main-frame document's connected IP (catches a client-side
    // navigation to a DNS-rebinding host that occurred after the initial goto passed).
    const finalAddr = await finalMainFrameAddr;
    if (finalAddr?.ipAddress && !isProxyHopAddress(finalAddr.ipAddress)) {
      const fip: string = finalAddr.ipAddress;
      validateForWorkerSync(fip.includes(':') ? `http://[${fip}]/` : `http://${fip}/`);
    }

    // Response-side SSRF backstop: settle every serverAddr() inspection recorded
    // so far and refuse to return the captured HTML if any response — main frame
    // OR subresource (the same-origin fetch() rebinding case) — was served from
    // a private/reserved address.
    await Promise.allSettled(pendingAddrChecks);
    if (poisonedError) throw poisonedError;

    await page.close();
    return { contentType, html, jitter };
  } catch (error) {
    await page.close().catch((err: unknown) => logToDebugFile('DEBUG', `[ThreadWorker] Swallowed page close/wait error: ${err instanceof Error ? err.message : String(err)}`));
    // An early-abort-triggered page.close() (oversized PDF, or SSRF poisoning) makes
    // the in-flight goto/content()/body() reject with 'Target closed'; report the
    // actual reason (a benign-classified failure) instead of that secondary teardown
    // error. oversizedPdfError takes priority since it can only be set on the PDF path,
    // where poisonedError (an HTML-only DOM-exfil concern) is not meaningful.
    if (oversizedPdfError) throw oversizedPdfError;
    if (poisonedError) throw poisonedError;
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

// Primary health probe target: the live search provider. Verifying it is the most
// representative precondition for research, but DDG is also the endpoint most prone
// to bot-blocking/rate-limiting automated browser traffic — so a failure here is NOT
// proof the web is unreachable.
const HEALTH_PRIMARY_URL = 'https://lite.duckduckgo.com/lite/';
// Neutral, automation-tolerant reachability fallback (IANA-operated, no bot
// protection, returns a stable non-empty title). A successful load here proves the
// browser CAN reach the open web, which disambiguates "the search provider blocked
// or hiccupped" from a genuine connectivity outage.
const HEALTH_FALLBACK_URL = 'https://example.com/';

/**
 * Execute a health check attempt against a given URL (defaults to the search provider).
 */
async function executeHealthCheckAttempt(
  _context: BrowserContext,
  navTimeoutMs: number,
  url: string = HEALTH_PRIMARY_URL,
  signal?: AbortSignal
): Promise<{ success: boolean; navMs: number }> {
  const page = await createPageSafe(_context);
  page.setDefaultTimeout(navTimeoutMs);
  page.setDefaultNavigationTimeout(navTimeoutMs);
  // See executeSearchTask: the probe runs twice (primary then fallback), so its own
  // nav timeout bounds each attempt but not the pair.
  bindTaskAbortToPage(page, signal);

  try {
    const navStart = Date.now();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const navMs = Date.now() - navStart;

    if (navMs > 3000) {
      logToDebugFile('WARN', `[Worker-${workerId}] Health navigation to ${url} was slow: ${navMs}ms (expected <1s). Possible rate-limit or network congestion.`);
    }

    const title = await page.title();
    await page.close();
    return { success: !!title, navMs };
  } catch (error) {
    await page.close().catch((err: unknown) => logToDebugFile('DEBUG', `[ThreadWorker] Swallowed page close/wait error: ${err instanceof Error ? err.message : String(err)}`));
    throw error;
  }
}

/**
 * Execute a health check task
 */
export async function executeHealthCheck(
  _context: BrowserContext,
  initMs: number,
  signal?: AbortSignal
): Promise<{ success: boolean; navMs: number }> {
  // Nav timeout: read from env (passed through getBrowserEnv), floor at 10s.
  // The outer BrowserTaskScheduler.runHealthCheck() has its own 45s hard deadline.
  const configuredMs = parseTimeoutMs(process.env['PI_RESEARCH_HEALTH_CHECK_TIMEOUT_MS'], 0);
  const HEALTH_TIMEOUT = configuredMs > 0 ? Math.max(10000, configuredMs) : 10000;

  if (initMs > 3000) {
    logToDebugFile('WARN', `[Worker-${workerId}] Browser init was slow: ${initMs}ms — leaving less headroom for DDG navigation.`);
  }

  try {
    return await executeHealthCheckAttempt(_context, HEALTH_TIMEOUT, HEALTH_PRIMARY_URL, signal);
  } catch (firstError: unknown) {
    // One retry: if the first attempt fails, the page may have been in a bad state
    // (challenge redirect, partial load, transient network blip). A second attempt
    // on a fresh page helps distinguish a real outage from a one-off failure.
    logToDebugFile('WARN', `[Worker-${workerId}] Health check attempt 1 failed: ${firstError instanceof Error ? firstError.message : String(firstError)}. Retrying once...`);
    try {
      return await executeHealthCheckAttempt(_context, HEALTH_TIMEOUT, HEALTH_PRIMARY_URL, signal);
    } catch (retryError: unknown) {
      const retryMsg = retryError instanceof Error ? retryError.message : String(retryError);
      // A TIMEOUT is left to propagate: upstream (isBusyPoolHealthFailure) already
      // treats timed-out probes as a congested-but-live pool and proceeds, and
      // re-probing would only add latency to an already-slow path.
      const isTimeout = /tim(e|ed)\s*out|timeout/i.test(retryMsg);
      if (!isTimeout) {
        // The search provider failed twice with a non-timeout (e.g. net::ERR*) error.
        // That is most often DDG-specific bot-blocking, NOT a dead connection — the
        // observed false negative where the open web was fully reachable yet research
        // aborted with "check your internet". Confirm raw web reachability against a
        // neutral endpoint before declaring failure; if it loads, the browser is
        // healthy enough to research (search has its own retries/fallbacks downstream).
        logToDebugFile('WARN', `[Worker-${workerId}] Search-provider health probe failed twice (${retryMsg}); verifying open-web reachability via fallback endpoint...`);
        try {
          const fallback = await executeHealthCheckAttempt(_context, HEALTH_TIMEOUT, HEALTH_FALLBACK_URL, signal);
          logToDebugFile('WARN', `[Worker-${workerId}] Fallback endpoint reachable — open web is up, search provider is degraded. Proceeding with research.`);
          return fallback;
        } catch (fallbackError: unknown) {
          logToDebugFile('ERROR', `[Worker-${workerId}] Health check failed after retry + fallback probe: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
          throw retryError;
        }
      }
      logToDebugFile('ERROR', `[Worker-${workerId}] Health check failed after retry: ${retryMsg}`);
      throw retryError;
    }
  }
}

/**
 * Check if browser error requires reset
 */
export function shouldResetBrowser(errorMsg: string): boolean {
  return errorMsg.includes('Target closed') ||
         errorMsg.includes('browser has disconnected') ||
         errorMsg.includes('Protocol error') ||
         errorMsg.includes('Session closed');
}