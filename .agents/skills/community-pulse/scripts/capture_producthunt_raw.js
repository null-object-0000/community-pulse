#!/usr/bin/env node
/**
 * Capture Product Hunt GraphQL Post nodes into immutable Beijing-day files.
 *
 * GraphQL has no implicit "whole object": `records` preserves each Post node
 * exactly as returned for the explicit SOURCE_FIELDS projection below. No
 * normalization, enrichment, deduplication, ranking, or truncation is applied.
 * The featured subset is projected one step wider (FEATURED_FIELDS: + thumbnail,
 * media) so product marks and launch galleries stay available offline; use
 * `--refresh-featured` to add them to days captured before that projection.
 * That refresh is incremental: a day whose featured projection already carries
 * the media fields is skipped, so a rate-limit restart resumes instead of
 * redoing days it already upgraded.
 *
 * Usage:
 *   node scripts/capture_producthunt_raw.js --start 2026-01-01 --end 2026-09-07
 *   node scripts/capture_producthunt_raw.js --resume --end 2026-09-07
 *   node scripts/capture_producthunt_raw.js --date 2026-09-07
 *
 * Requires PRODUCT_HUNT_TOKEN. Completed days are checkpointed independently,
 * so a rate-limit failure can be resumed without rewriting earlier days.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync, spawn } = require('child_process');

const SOURCE_ID = 'producthunt';
const SOURCE_NAME = 'Product Hunt 新品';
const ENDPOINT = 'https://api.producthunt.com/v2/api/graphql';
const PRODUCT_PAGE_ORIGIN = 'https://www.producthunt.com';
const TIMEZONE = 'Asia/Shanghai';
const DEFAULT_START = '2026-01-01';
// Product Hunt currently returns at most 20 posts even when a larger `first`
// value is requested. Keep the request and cursor semantics aligned with that
// observed server-side limit.
const DEFAULT_PAGE_SIZE = 20;
// At 20 posts per page, the old 100-page cap restarted a sweep before
// reaching the tail of days with more than 2,000 posts.
const MAX_PAGES_PER_SWEEP = 200;
// Bound repeated sweeps when overlapping pages prevent complete coverage.
const MAX_PASSES_PER_DAY = 4;
const VAULT = path.resolve(__dirname, '..', '..', '..', '..');
const DEFAULT_OUT_ROOT = path.join(VAULT, '知识', '大家都在做什么', 'source-raw', SOURCE_ID);
const PROXY = process.env.COMMUNITY_PULSE_PROXY === undefined
  ? 'http://127.0.0.1:7890'
  : process.env.COMMUNITY_PULSE_PROXY;

// These fields are known to exist in the API used by the current collector.
// Keeping the projection explicit makes schema changes reviewable and avoids
// presenting a normalized downstream record as source-native data.
// Include every source field used by downstream reporting. Older schemaVersion 1
// files used the first six fields only and remain readable; new captures also
// preserve official feature time and engagement metrics so normalization never
// needs a second API request.
const SOURCE_FIELDS = [
  'id', 'name', 'tagline', 'url', 'createdAt', 'description',
  'featuredAt', 'votesCount', 'commentsCount',
  'website', 'productLinks',
];
const SOURCE_PROJECTION = SOURCE_FIELDS
  .map((field) => field === 'productLinks' ? 'productLinks { type url }' : field)
  .join(' ');
// Product Hunt keeps two media kinds on Post: `thumbnail` is the product mark and
// `media` is the launch gallery (Media.url is the image, or the generated video
// cover when videoUrl is set). Only the featured subset is projected with them:
// it is capped at ~20 posts/day, while the full-day sweep returns 800+ posts and
// would grow the daily file for no downstream benefit.
const MEDIA_FIELDS = ['thumbnail', 'media'];
const FEATURED_FIELDS = [...SOURCE_FIELDS, ...MEDIA_FIELDS];
const FEATURED_PROJECTION = `${SOURCE_PROJECTION} thumbnail { type url } media { type url videoUrl }`;

function value(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : null;
}

function beijingDateStr(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function parseArgs(argv) {
  const date = value(argv, '--date');
  const pageSize = Number(value(argv, '--page-size') || DEFAULT_PAGE_SIZE);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 20) {
    throw new Error('--page-size must be an integer between 1 and 20');
  }
  return {
    start: date || value(argv, '--start') || DEFAULT_START,
    end: date || value(argv, '--end') || beijingDateStr(new Date(Date.now() - 86400000)),
    outRoot: path.resolve(value(argv, '--out-root') || DEFAULT_OUT_ROOT),
    pageSize,
    resume: argv.includes('--resume'),
    replace: argv.includes('--replace'),
    waitOnRateLimit: argv.includes('--wait-on-rate-limit'),
    refreshFeatured: argv.includes('--refresh-featured'),
    refreshLinks: argv.includes('--refresh-links'),
    refreshPages: argv.includes('--refresh-pages'),
    capturePages: process.env.PRODUCT_HUNT_PAGE_CAPTURE === '1' || argv.includes('--refresh-pages'),
    reverse: argv.includes('--reverse'),
    stopOnRateLimit: argv.includes('--stop-on-rate-limit'),
  };
}

function assertDate(input, name) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) throw new Error(`${name} must be YYYY-MM-DD: ${input}`);
  const parsed = new Date(`${input}T00:00:00+08:00`);
  if (Number.isNaN(parsed.getTime()) || beijingDateStr(parsed) !== input) {
    throw new Error(`${name} is not a valid calendar date: ${input}`);
  }
}

function eachDate(start, end) {
  const dates = [];
  const cursor = new Date(`${start}T00:00:00+08:00`);
  const last = new Date(`${end}T00:00:00+08:00`);
  while (cursor <= last) {
    dates.push(beijingDateStr(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

function digest(records) {
  return crypto.createHash('sha256').update(JSON.stringify(records)).digest('hex');
}

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(temporary, content);
  fs.renameSync(temporary, file);
}

function orderedDates(start, end, reverse) {
  const dates = eachDate(start, end);
  return reverse ? dates.reverse() : dates;
}

function firstMissingDate(outRoot, start, end, reverse) {
  for (const targetDate of orderedDates(start, end, reverse)) {
    if (!fs.existsSync(path.join(outRoot, `${targetDate}.json`))) return targetDate;
  }
  return null;
}

function escapeGraphQLString(input) {
  return JSON.stringify(input);
}

function requestGraphQL(query) {
  const ph = require('./ph_tokens');
  const tokens = ph.getTokens();
  if (!tokens.length) throw new Error('PRODUCT_HUNT_TOKEN is required');
  const marker = `__PRODUCT_HUNT_HTTP_META_${crypto.randomBytes(8).toString('hex')}__`;

  let lastError;
  // 每个 token 最多试 3 次(网络瞬断重试), 429 标记冷却并换下一个
  for (let round = 0; round < tokens.length; round += 1) {
    const token = ph.nextToken();
    if (!token) break; // 全部冷却中
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const args = [
        '-sS', '--max-time', '45', '-X', 'POST', ENDPOINT,
        '-H', `Authorization: Bearer ${token}`,
        '-H', 'Content-Type: application/json',
        '-H', 'Accept: application/json',
        '-H', 'User-Agent: community-pulse-source-capture/1',
        '-d', JSON.stringify({ query }),
        '-w', `\n${marker}%{http_code}|%header{x-rate-limit-limit}|%header{x-rate-limit-remaining}|%header{x-rate-limit-reset}`,
      ];
      if (PROXY) args.push('-x', PROXY);
      else args.push('--noproxy', '*');
      try {
        const output = execFileSync('curl', args, {
          encoding: 'utf8',
          maxBuffer: 30 * 1024 * 1024,
          timeout: 50000,
        });
        const markerIndex = output.lastIndexOf(`\n${marker}`);
        if (markerIndex < 0) throw new Error('curl response is missing its HTTP status marker');
        const body = output.slice(0, markerIndex);
        const meta = output.slice(markerIndex + marker.length + 1).trim().split('|');
        const status = Number(meta[0]);
        const rateLimit = {
          limit: Number(meta[1]) || null,
          remaining: Number(meta[2]) || null,
          resetSeconds: Number(meta[3]) || null,
          credentialIndex: tokens.indexOf(token) + 1,
        };
        let payload;
        try {
          payload = JSON.parse(body);
        } catch (error) {
          throw new Error(`HTTP ${status}: response is not JSON (${error.message})`);
        }
        if (status === 429) {
          ph.markCooldown(token, rateLimit.resetSeconds || Number(payload.errors?.[0]?.details?.reset_in) || 900);
          const rateError = new Error('PH_API_RATE_LIMITED: HTTP 429');
          rateError.code = 'PH_API_RATE_LIMITED';
          rateError.retryAfterSeconds = rateLimit.resetSeconds || Number(payload.errors?.[0]?.details?.reset_in) || 900;
          rateError.rateLimit = rateLimit;
          throw rateError;
        }
        if (status < 200 || status >= 300) throw new Error(`HTTP ${status}: ${body.slice(0, 300)}`);
        if (Array.isArray(payload.errors) && payload.errors.length) {
          const serialized = JSON.stringify(payload.errors);
          if (/rate.?limit/i.test(serialized)) {
            ph.markCooldown(token, rateLimit.resetSeconds || Number(payload.errors[0]?.details?.reset_in) || 900);
            const rateError = new Error(`PH_API_RATE_LIMITED: ${serialized.slice(0, 300)}`);
            rateError.code = 'PH_API_RATE_LIMITED';
            rateError.retryAfterSeconds = rateLimit.resetSeconds || Number(payload.errors[0]?.details?.reset_in) || 900;
            rateError.rateLimit = rateLimit;
            throw rateError;
          }
          throw new Error(`PH_API_ERROR: ${serialized.slice(0, 500)}`);
        }
        if (!payload.data) throw new Error('GraphQL response is missing data');
        return { data: payload.data, rateLimit };
      } catch (error) {
        // execFileSync may echo argv in its error message. Never allow the
        // Authorization token to reach logs, even on curl failures.
        const safeMessage = require('./ph_tokens').redact(String(error.message || error), tokens);
        lastError = new Error(safeMessage);
        lastError.code = error.code;
        lastError.retryAfterSeconds = error.retryAfterSeconds;
        lastError.rateLimit = error.rateLimit;
        if (/PH_API_RATE_LIMITED/.test(safeMessage)) break; // 429 → 换下一个 token
        if (/PH_API_ERROR/.test(safeMessage)) break;
        if (attempt < 3) execFileSync('sleep', [String(attempt)]);
      }
    }
  }
  if (lastError?.code === 'PH_API_RATE_LIMITED' && lastError.rateLimit) {
    const rate = lastError.rateLimit;
    lastError.message += ` (credential ${rate.credentialIndex}, remaining ${rate.remaining ?? '?'}/${rate.limit ?? '?'}, reset ${rate.resetSeconds ?? '?'}s)`;
  }
  throw lastError;
}

function waitForRateLimit(error, targetDate) {
  let remaining = Math.max(1, Math.ceil(Number(error.retryAfterSeconds) || 900)) + 2;
  console.error(`[producthunt] ${targetDate}: rate limited; waiting ${remaining}s before retry`);
  while (remaining > 0) {
    const interval = Math.min(60, remaining);
    execFileSync('sleep', [String(interval)]);
    remaining -= interval;
    if (remaining > 0) console.error(`[producthunt] ${targetDate}: rate-limit wait ${remaining}s remaining`);
  }
}

function productPageUrl(post) {
  try {
    const url = new URL(post.url || '');
    const match = url.pathname.match(/^\/products\/([^/]+)/);
    return match ? `${PRODUCT_PAGE_ORIGIN}/products/${match[1]}` : '';
  } catch (_) {
    return '';
  }
}

function requestProductPage(url) {
  const marker = `__PRODUCT_HUNT_PAGE_META_${crypto.randomBytes(8).toString('hex')}__`;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const args = [
      '-sS', '-L', '--max-time', '45', url,
      '-H', 'Accept: text/html',
      '-H', 'User-Agent: community-pulse-source-capture/1',
      '-w', `\n${marker}%{http_code}|%{content_type}|%{url_effective}`,
    ];
    if (PROXY) args.push('-x', PROXY);
    else args.push('--noproxy', '*');
    try {
      const output = execFileSync('curl', args, {
        encoding: 'utf8',
        maxBuffer: 30 * 1024 * 1024,
        timeout: 50000,
      });
      const markerIndex = output.lastIndexOf(`\n${marker}`);
      if (markerIndex < 0) throw new Error('curl response is missing its HTTP status marker');
      const body = output.slice(0, markerIndex);
      const [statusText, contentType, effectiveUrl] = output
        .slice(markerIndex + marker.length + 1).trim().split('|');
      const status = Number(statusText);
      if (status < 200 || status >= 300) throw new Error(`HTTP ${status}`);
      if (!/text\/html/i.test(contentType || '') || !/<html\b/i.test(body)) {
        throw new Error(`unexpected content type ${contentType || '(missing)'}`);
      }
      return { body, status, contentType, effectiveUrl };
    } catch (error) {
      lastError = error;
      if (attempt < 3) execFileSync('sleep', [String(attempt)]);
    }
  }
  throw new Error(`${url}: ${lastError?.message || 'product page request failed'}`);
}

function captureProductPages(records) {
  const pages = [];
  const failures = [];
  const seen = new Set();
  const urls = [...new Set(records.map(productPageUrl).filter(Boolean))];
  for (const url of urls) {
    if (seen.has(url)) continue;
    seen.add(url);
    // 单个产品页失败(如 403/404/超时)不应拖垮整天的采集:
    // 记录失败项, 继续抓其余页面, 由 validate 判定 complete。
    let response;
    try {
      response = requestProductPage(url);
    } catch (error) {
      failures.push({
        url,
        postIds: records.filter((item) => productPageUrl(item) === url).map((item) => String(item.id)),
        error: String(error?.message || error).slice(0, 500),
        failedAt: new Date().toISOString(),
      });
      console.error(`[producthunt] product page FAILED ${failures.length}: ${url} (${error?.message || error})`);
      continue;
    }
    const fetchedAt = new Date().toISOString();
    pages.push({
      url,
      postIds: records.filter((item) => productPageUrl(item) === url).map((item) => String(item.id)),
      fetchedAt,
      request: { method: 'GET', accept: 'text/html' },
      response: {
        status: response.status,
        contentType: response.contentType,
        effectiveUrl: response.effectiveUrl,
        byteLength: Buffer.byteLength(response.body),
        contentSha256: digest(response.body),
        bodyEncoding: 'gzip-base64',
        body: zlib.gzipSync(response.body).toString('base64'),
      },
    });
    console.error(`[producthunt] product page ${pages.length}/${urls.length}: ${url}`);
  }
  return { pages, failures, attempted: urls.length };
}

function attachProductPages(document, records) {
  const captured = captureProductPages(records);
  const { pages, failures, attempted } = captured;
  document.productPages = {
    complete: failures.length === 0,
    itemCount: pages.length,
    failureCount: failures.length,
    attemptedCount: attempted,
    contentSha256: digest({ pages, failures }),
    fetchedAt: new Date().toISOString(),
    pages,
    failures,
  };
}

// Only HTTP(S) URLs without credentials are accepted. External URLs are never fetched.
function linkUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('invalid HTTP(S) URL');
  }
  return url;
}
function isProductHunt(url) {
  return url.hostname === 'producthunt.com' || url.hostname.endsWith('.producthunt.com');
}
function collectProductLinks(records) {
  return [...new Set(records.flatMap((record) => [record.website,
    ...(Array.isArray(record.productLinks) ? record.productLinks.map((link) => link?.url) : []),
  ]).filter((url) => typeof url === 'string' && url.length))];
}

// No -L: inspect each Location ourselves. On GET, terminate curl as soon as
// final response headers arrive; do not wait for or store the response body.
function requestLinkHeaders(url, method) {
  return new Promise((resolve, reject) => {
    const args = ['-q', '-sS', '--max-time', '12', '--connect-timeout', '5',
      '--suppress-connect-headers', '--proto', '=http,https', '-D', '-', '-o', '/dev/null'];
    if (method === 'HEAD') args.push('--head');
    else args.push('--max-filesize', '1'); // Bound transfer even before the kill is scheduled.
    if (PROXY) args.push('-x', PROXY);
    else args.push('--noproxy', '*');
    args.push(url);
    const child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let buffer = '';
    let settled = false;
    const timer = setTimeout(() => finish(new Error('header timeout')), 14000);
    function finish(error, response) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error); else resolve(response);
    }
    child.stderr.resume();
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 65536) return finish(new Error('headers too large'));
      let end;
      while ((end = buffer.indexOf('\r\n\r\n')) >= 0) {
        const rawHeaders = buffer.slice(0, end + 4);
        buffer = buffer.slice(end + 4);
        const status = Number(rawHeaders.match(/^HTTP\/\S+\s+(\d+)/)?.[1]);
        if (status >= 100 && status < 200) continue;
        if (!status) return finish(new Error('invalid HTTP headers'));
        const location = rawHeaders.match(/^location:\s*(.*)$/im)?.[1].trim() || null;
        finish(null, { status, location, rawHeaders });
        return;
      }
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => finish(new Error(`curl exited ${code} before response headers`)));
  });
}

async function resolveProductLinks(records, { existing, refresh = false, request = requestLinkHeaders } = {}) {
  const urls = collectProductLinks(records);
  // Failures are immutable attempted snapshots too: retry only on --refresh-links.
  const cached = new Map((existing?.links || []).map((link) => [link.originalUrl, link]));
  const links = new Array(urls.length);
  let cursor = 0;
  async function worker() {
    while (cursor < urls.length) {
      const index = cursor++;
      const originalUrl = urls[index];
      if (!refresh && cached.has(originalUrl)) {
        links[index] = cached.get(originalUrl);
        continue;
      }
      const started = Date.now();
      const result = { originalUrl, resolvedUrl: null, chain: [], ok: false,
        error: null, elapsedMs: 0, fetchedAt: new Date().toISOString(), verified: false };
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          let current = linkUrl(originalUrl);
          const visited = new Set();
          for (let hop = 0; ; hop += 1) {
            if (!isProductHunt(current)) {
              result.resolvedUrl = current.href;
              result.ok = true;
              result.error = null;
              break;
            }
            if (hop >= 5) throw new Error('redirect limit (5)');
            if (visited.has(current.href)) throw new Error('redirect loop');
            visited.add(current.href);
            let response;
            for (const method of ['HEAD', 'GET']) {
              try {
                response = await request(current.href, method);
                result.chain.push({ url: current.href, method, attempt, ...response });
                if (response.status >= 300 && response.status < 400 && response.location) break;
              } catch (error) {
                result.chain.push({ url: current.href, method, attempt, status: null,
                  location: null, error: String(error.message || error).slice(0, 500) });
                if (method === 'GET') throw error;
              }
            }
            if (!(response?.status >= 300 && response.status < 400 && response.location)) {
              throw new Error(`no external redirect (HTTP ${response?.status || '?'})`);
            }
            current = linkUrl(new URL(response.location, current).href);
          }
          break;
        } catch (error) {
          result.error = String(error.message || error).slice(0, 500);
          if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
      result.elapsedMs = Date.now() - started;
      links[index] = result;
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, urls.length) }, worker));
  return { complete: true, itemCount: links.length, failureCount: links.filter((link) => !link.ok).length,
    contentSha256: digest(links), fetchedAt: new Date().toISOString(), links };
}

async function attachEnhancements(document, records, options, newDocument = false) {
  document.linkResolution = await resolveProductLinks(records, {
    existing: document.linkResolution, refresh: options.refreshLinks,
  });
  if (options.capturePages && (newDocument || options.refreshPages)) attachProductPages(document, records);
}

function queryForWindow({ start, end }, after, pageSize, featuredOnly) {
  // Ask one millisecond beyond the lower boundary and through the next day's
  // midnight, then assign locally. This avoids depending on whether the API's
  // postedAfter/postedBefore comparisons are inclusive.
  const postedAfter = new Date(start - 1).toISOString();
  const postedBefore = new Date(end).toISOString();
  const afterArgument = after ? `, after: ${escapeGraphQLString(after)}` : '';
  const featuredArgument = featuredOnly ? ', featured: true' : '';
  // Ranking changes while votes arrive, which makes offset cursors overlap
  // heavily during a long sweep. Historical NEWEST has tied timestamps, but in
  // practice its source ordering is substantially more stable than RANKING.
  const order = 'NEWEST';
  return `{
    posts(
      order: ${order},
      first: ${pageSize}${afterArgument}${featuredArgument},
      postedAfter: ${escapeGraphQLString(postedAfter)},
      postedBefore: ${escapeGraphQLString(postedBefore)}
    ) {
      edges {
        node { ${featuredOnly ? FEATURED_PROJECTION : SOURCE_PROJECTION} }
      }
      totalCount
      pageInfo { hasNextPage endCursor }
    }
  }`;
}

function fetchDay(targetDate, pageSize, waitOnRateLimit, featuredOnly = false) {
  const start = Date.parse(`${targetDate}T00:00:00+08:00`);
  const end = start + 86400000;
  return fetchWindow(targetDate, pageSize, waitOnRateLimit, featuredOnly, { start, end }, !featuredOnly);
}

function fetchWindow(targetDate, pageSize, waitOnRateLimit, featuredOnly, window, allowSplit = false) {
  const records = [];
  const ids = new Set();
  const seenReturnedIds = new Set();
  const excludedAdjacentIds = new Set();
  const pages = [];
  let duplicateEdgeCount = 0;
  let reportedTotalCount = null;

  for (let pass = 1; pass <= MAX_PASSES_PER_DAY; pass += 1) {
    let after = null;
    const cursors = new Set();
    for (let pageInPass = 1; pageInPass <= MAX_PAGES_PER_SWEEP; pageInPass += 1) {
      let data;
      let response;
      while (!data) {
        try {
          response = requestGraphQL(queryForWindow(window, after, pageSize, featuredOnly));
          data = response.data;
        } catch (error) {
          if (waitOnRateLimit && error.code === 'PH_API_RATE_LIMITED') {
            // Keep the pages already fetched for this day in memory and retry
            // the same cursor after reset.
            waitForRateLimit(error, targetDate);
            continue;
          }
          throw error;
        }
      }
      const connection = data.posts;
      if (!connection || !Array.isArray(connection.edges) || !connection.pageInfo) {
        throw new Error(`${targetDate} pass ${pass} page ${pageInPass}: malformed posts connection`);
      }
      if (!Number.isInteger(connection.totalCount) || connection.totalCount < 0) {
        throw new Error(`${targetDate} pass ${pass} page ${pageInPass}: invalid posts.totalCount`);
      }
      if (reportedTotalCount === null) {
        reportedTotalCount = connection.totalCount;
        // Deep offset pagination repeats posts on large days, even across sweeps.
        if (allowSplit && reportedTotalCount > 2000) {
          return fetchSplitDay(targetDate, pageSize, waitOnRateLimit, window, reportedTotalCount);
        }
      } else if (reportedTotalCount !== connection.totalCount) {
        throw new Error(`${targetDate}: totalCount changed during pagination`);
      }
      const pageInfo = connection.pageInfo;
      if (typeof pageInfo.hasNextPage !== 'boolean') {
        throw new Error(`${targetDate} pass ${pass} page ${pageInPass}: missing pageInfo.hasNextPage`);
      }

      let acceptedCount = 0;
      let newUniqueReturnedCount = 0;
      let pageDuplicateCount = 0;
      for (const [index, edge] of connection.edges.entries()) {
        const record = edge?.node;
        if (!record || typeof record !== 'object' || Array.isArray(record)) {
          throw new Error(`${targetDate} pass ${pass} page ${pageInPass} edge ${index}: node is not an object`);
        }
        if (!record.id) throw new Error(`${targetDate} pass ${pass} page ${pageInPass} edge ${index}: node has no id`);
        const id = String(record.id);
        if (seenReturnedIds.has(id)) {
          duplicateEdgeCount += 1;
          pageDuplicateCount += 1;
          continue;
        }
        seenReturnedIds.add(id);
        newUniqueReturnedCount += 1;
        const createdAt = new Date(record.createdAt);
        if (Number.isNaN(createdAt.getTime())) throw new Error(`${targetDate} post ${record.id}: invalid createdAt`);
        if (createdAt.getTime() < window.start || createdAt.getTime() >= window.end) {
          excludedAdjacentIds.add(id);
          continue;
        }
        if (ids.has(id)) throw new Error(`${targetDate}: internal duplicate post id ${record.id}`);
        ids.add(id);
        records.push(record);
        acceptedCount += 1;
      }
      pages.push({
        number: pages.length + 1,
        pass,
        pageInPass,
        returnedEdgeCount: connection.edges.length,
        newUniqueReturnedCount,
        duplicateEdgeCount: pageDuplicateCount,
        acceptedRecordCount: acceptedCount,
        hasNextPage: pageInfo.hasNextPage,
        endCursor: pageInfo.endCursor || null,
        rateLimitAfter: response.rateLimit,
      });
      const kind = featuredOnly ? 'featured' : 'all';
      const rate = response.rateLimit;
      console.error(
        `[producthunt] ${targetDate} ${kind} pass ${pass} page ${pageInPass}: `
        + `${seenReturnedIds.size}/${reportedTotalCount} unique; credential ${rate.credentialIndex}; `
        + `remaining ${rate.remaining ?? '?'}/${rate.limit ?? '?'}, reset ${rate.resetSeconds ?? '?'}s`,
      );

      if (!pageInfo.hasNextPage) {
        if (seenReturnedIds.size === reportedTotalCount) {
          return {
            records,
            pages,
            excludedAdjacentDayCount: excludedAdjacentIds.size,
            reportedTotalCount,
            uniqueReturnedCount: seenReturnedIds.size,
            duplicateEdgeCount,
            passCount: pass,
            featuredOnly,
            returnedIds: seenReturnedIds,
          };
        }
        // Offset cursors can overlap when equal-ranked rows drift. Start a
        // fresh sweep and union by ID until the API-reported total is covered.
        break;
      }
      if (!pageInfo.endCursor) throw new Error(`${targetDate} pass ${pass} page ${pageInPass}: hasNextPage without endCursor`);
      if (!connection.edges.length) throw new Error(`${targetDate} pass ${pass} page ${pageInPass}: empty page has a next page`);
      if (cursors.has(pageInfo.endCursor)) throw new Error(`${targetDate} pass ${pass}: pagination cursor loop`);
      cursors.add(pageInfo.endCursor);
      after = pageInfo.endCursor;
    }
  }
  throw new Error(`${targetDate}: only found ${seenReturnedIds.size}/${reportedTotalCount} unique posts after ${MAX_PASSES_PER_DAY} passes`);
}

function fetchSplitDay(targetDate, pageSize, waitOnRateLimit, day, reportedTotalCount) {
  const records = [];
  const pages = [];
  const returnedIds = new Set();
  const windows = [];
  const duration = (day.end - day.start) / 4;
  for (let end = day.end; end > day.start; end -= duration) {
    const start = end - duration;
    const capture = fetchWindow(targetDate, pageSize, waitOnRateLimit, false, { start, end });
    windows.push({
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      reportedTotalCount: capture.reportedTotalCount,
      pageCount: capture.pages.length,
    });
    for (const id of capture.returnedIds) returnedIds.add(id);
    records.push(...capture.records);
    for (const page of capture.pages) pages.push({ ...page, number: pages.length + 1, window: windows.length });
  }
  if (returnedIds.size !== reportedTotalCount) {
    throw new Error(`${targetDate}: window captures covered ${returnedIds.size}/${reportedTotalCount} unique posts for the day`);
  }
  return {
    records,
    pages,
    windows,
    reportedTotalCount,
    uniqueReturnedCount: returnedIds.size,
    excludedAdjacentDayCount: returnedIds.size - records.length,
    duplicateEdgeCount: pages.reduce((sum, page) => sum + page.returnedEdgeCount, 0) - returnedIds.size,
    passCount: Math.max(...pages.map((page) => page.pass)),
  };
}

function buildFeaturedSection(options, targetDate, capture) {
  const fetchedAt = new Date().toISOString();
  return {
    filter: { featured: true },
    complete: true,
    itemCount: capture.records.length,
    contentSha256: digest(capture.records),
    fetchedAt,
    capture: {
      id: `producthunt-featured-${targetDate}-${fetchedAt.replace(/[-:.]/g, '')}`,
      endpoint: ENDPOINT,
      apiVersion: 'v2 GraphQL',
      sourceFields: FEATURED_FIELDS,
      order: 'NEWEST',
      pageSize: options.pageSize,
      pageCount: capture.pages.length,
      returnedEdgeCount: capture.pages.reduce((sum, page) => sum + page.returnedEdgeCount, 0),
      reportedTotalCount: capture.reportedTotalCount,
      uniqueReturnedCount: capture.uniqueReturnedCount,
      duplicateEdgeCount: capture.duplicateEdgeCount,
      passCount: capture.passCount,
      excludedAdjacentDayCount: capture.excludedAdjacentDayCount,
      stoppedBecause: 'hasNextPage=false',
      pages: capture.pages,
    },
    records: capture.records,
  };
}

async function updateFeaturedSection(options, targetDate, featuredCapture) {
  const file = path.join(options.outRoot, `${targetDate}.json`);
  const document = JSON.parse(fs.readFileSync(file, 'utf8'));
  const allIds = new Set((document.records || []).map((record) => String(record.id)));
  for (const record of featuredCapture.records) {
    if (!allIds.has(String(record.id))) throw new Error(`${targetDate}: featured post ${record.id} is absent from all posts`);
  }
  document.officialFeatured = buildFeaturedSection(options, targetDate, featuredCapture);
  await attachEnhancements(document, featuredCapture.records, options);
  atomicWrite(file, `${JSON.stringify(document, null, 2)}\n`);
}

async function writeDay(options, targetDate, capture, featuredCapture) {
  const file = path.join(options.outRoot, `${targetDate}.json`);
  const contentSha256 = digest(capture.records);
  if (fs.existsSync(file) && !options.replace) {
    const existing = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (existing.contentSha256 !== contentSha256) {
      throw new Error(`${file} already exists with different content; use --replace only after review`);
    }
    return 'unchanged';
  }
  const fetchedAt = new Date().toISOString();
  const document = {
    schemaVersion: 1,
    sourceId: SOURCE_ID,
    sourceName: SOURCE_NAME,
    targetDate,
    timezone: TIMEZONE,
    status: capture.records.length ? 'ok' : 'empty',
    complete: true,
    itemCount: capture.records.length,
    contentSha256,
    fetchedAt,
    capture: {
      id: `producthunt-${targetDate}-${fetchedAt.replace(/[-:.]/g, '')}`,
      mode: options.start === options.end ? 'daily-finalized-date' : 'historical-reconstruction',
      endpoint: ENDPOINT,
      apiVersion: 'v2 GraphQL',
      sourceFields: SOURCE_FIELDS,
      order: 'NEWEST',
      pageSize: options.pageSize,
      pageCount: capture.pages.length,
      returnedEdgeCount: capture.pages.reduce((sum, page) => sum + page.returnedEdgeCount, 0),
      reportedTotalCount: capture.reportedTotalCount,
      uniqueReturnedCount: capture.uniqueReturnedCount,
      duplicateEdgeCount: capture.duplicateEdgeCount,
      passCount: capture.passCount,
      excludedAdjacentDayCount: capture.excludedAdjacentDayCount,
      stoppedBecause: 'hasNextPage=false',
      ...(capture.windows && { windows: capture.windows }),
      pages: capture.pages,
    },
    officialFeatured: buildFeaturedSection(options, targetDate, featuredCapture),
    records: capture.records,
  };
  await attachEnhancements(document, featuredCapture.records, options, true);
  atomicWrite(file, `${JSON.stringify(document, null, 2)}\n`);
  return 'written';
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  assertDate(options.start, '--start');
  assertDate(options.end, '--end');
  if (options.start > options.end) throw new Error('--start must not be after --end');

  if (options.resume && !options.refreshLinks && !options.refreshPages && !options.refreshFeatured) {
    const missingDate = firstMissingDate(options.outRoot, options.start, options.end, options.reverse);
    if (!missingDate) {
      console.log(JSON.stringify({
        sourceId: SOURCE_ID, start: options.start, end: options.end,
        outRoot: options.outRoot, resumed: true, noOp: true,
        reason: 'all daily files already exist',
      }, null, 2));
      return;
    }
    if (options.reverse) options.end = missingDate;
    else options.start = missingDate;
  }

  let written = 0;
  let unchanged = 0;
  let totalRecords = 0;
  let pagesFetched = 0;
  let stoppedAt = null;
  for (const targetDate of orderedDates(options.start, options.end, options.reverse)) {
    try {
      const file = path.join(options.outRoot, `${targetDate}.json`);
      if (fs.existsSync(file) && !options.replace) {
        const existing = JSON.parse(fs.readFileSync(file, 'utf8'));
        const existingFeaturedFields = existing.officialFeatured?.capture?.sourceFields;
        const missingFeaturedMedia = MEDIA_FIELDS.some((field) => !(Array.isArray(existingFeaturedFields)
          ? existingFeaturedFields.includes(field) : false));
        if ((options.refreshFeatured && missingFeaturedMedia) || !existing.officialFeatured) {
          const featuredCapture = fetchDay(targetDate, options.pageSize, options.waitOnRateLimit, true);
          await updateFeaturedSection(options, targetDate, featuredCapture);
          console.error(`[producthunt] ${targetDate}: added ${featuredCapture.records.length} official featured records`);
          written += 1;
          pagesFetched += featuredCapture.pages.length;
          continue;
        }
        if (options.refreshPages || options.refreshLinks || !existing.linkResolution?.complete) {
          await attachEnhancements(existing, existing.officialFeatured.records, options);
          atomicWrite(file, `${JSON.stringify(existing, null, 2)}\n`);
          written += 1;
          continue;
        }
        unchanged += 1;
        continue;
      }
      const capture = fetchDay(targetDate, options.pageSize, options.waitOnRateLimit);
      const featuredCapture = fetchDay(targetDate, options.pageSize, options.waitOnRateLimit, true);
      const outcome = await writeDay(options, targetDate, capture, featuredCapture);
      if (outcome === 'written') written += 1;
      else unchanged += 1;
      totalRecords += capture.records.length;
      pagesFetched += capture.pages.length + featuredCapture.pages.length;
      console.error(`[producthunt] ${targetDate}: ${capture.records.length} all, ${featuredCapture.records.length} official featured`);
    } catch (error) {
      if (options.stopOnRateLimit && error.code === 'PH_API_RATE_LIMITED') {
        stoppedAt = targetDate;
        console.error(`[producthunt] ${targetDate}: rate limited; stopping cleanly before writing this day`);
        break;
      }
      throw error;
    }
  }

  console.log(JSON.stringify({
    sourceId: SOURCE_ID,
    start: options.start,
    end: options.end,
    outRoot: options.outRoot,
    resumed: options.resume,
    pageSize: options.pageSize,
    reverse: options.reverse,
    written,
    unchanged,
    totalRecords,
    pagesFetched,
    stoppedAt,
    stoppedBecause: stoppedAt ? 'rate-limit' : null,
  }, null, 2));
}

module.exports = { resolveProductLinks, requestGraphQL, waitForRateLimit, atomicWrite, digest };
if (require.main === module) main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
