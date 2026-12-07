const https = require('node:https');
const { lookup } = require('node:dns/promises');
const { isIP } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { gunzipSync, inflateSync, brotliDecompressSync } = require('node:zlib');
const ipaddr = require('ipaddr.js');
const { NewsError } = require('./settings');

function publicUrl(raw, domains, base) {
  let url;
  try { url = new URL(raw, base); } catch { throw new NewsError('INVALID_PUBLIC_URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !domains.includes(url.hostname) || isIP(url.hostname) || url.hostname.endsWith('.') ||
      String(raw).length > 2048 || url.href.length > 2048) {
    throw new NewsError('INVALID_PUBLIC_URL');
  }
  return url;
}

function isPublicAddress(address) {
  const ip = ipaddr.parse(address);
  // IPv4 only. Special-use, shared, multicast and private ranges are excluded.
  return ip.kind() === 'ipv4' && ip.range() === 'unicast' && !ip.match(ipaddr.parse('192.0.0.0'), 24);
}

async function request(url, { timeout, maxBytes, method = 'GET', headers = {}, body, compressed = false }) {
  const deadline = AbortSignal.timeout(timeout);
  let abortLookup;
  try {
    const lookupTimeout = new Promise((_, reject) => {
      abortLookup = () => reject(new NewsError('HTTP_TIMEOUT'));
      deadline.addEventListener('abort', abortLookup, { once: true });
    });
    const addresses = await Promise.race([lookup(url.hostname, { family: 4, all: true }), lookupTimeout]);
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      throw new NewsError('NON_PUBLIC_ADDRESS');
    }
    return await new Promise((resolve, reject) => {
      const req = https.request(url, {
        method, headers: { 'accept-encoding': 'identity', 'user-agent': 'Rond-Bazzar-News/1.0', ...headers },
        agent: false, signal: deadline, family: 4,
        lookup: (_hostname, options, callback) => {
          const { address, family } = addresses[0];
          if (options.all) callback(null, [{ address, family }]);
          else callback(null, address, family);
        },
      }, res => {
        const chunks = [];
        let size = 0;
        const encoding = res.headers['content-encoding'];
        const decompress = compressed && { gzip: gunzipSync, deflate: inflateSync, br: brotliDecompressSync }[encoding];
        res.on('error', reject);
        const discard = () => {
          reject(new NewsError('HTTP_BODY_LIMIT'));
          res.destroy();
        };
        if ((method !== 'HEAD' && Number(res.headers['content-length']) > maxBytes) ||
            (method !== 'HEAD' && ![undefined, 'identity'].includes(encoding) && typeof decompress !== 'function')) {
          discard();
          return;
        }
        res.on('data', chunk => {
          size += chunk.length;
          if (size > maxBytes) discard();
          else chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const buffer = Buffer.concat(chunks);
            const decoded = typeof decompress === 'function' && method !== 'HEAD' ?
              decompress(buffer, { maxOutputLength: maxBytes }) : buffer;
            resolve({ status: res.statusCode, headers: res.headers, text: decoded.toString('utf8') });
          } catch { reject(new NewsError('HTTP_BODY_LIMIT')); }
        });
      });
      req.on('error', reject);
      req.end(body);
    });
  } catch (error) {
    if (error instanceof NewsError) throw error;
    throw new NewsError(deadline.aborted ? 'HTTP_TIMEOUT' : 'HTTP_NETWORK_ERROR');
  } finally {
    deadline.removeEventListener('abort', abortLookup);
  }
}

async function fetchPublic(raw, domains, options, send = request) {
  let url = publicUrl(raw, domains);
  const deadline = Date.now() + options.timeout;
  for (let hop = 0; hop <= 2; hop += 1) {
    options.validateUrl?.(url);
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new NewsError('HTTP_TIMEOUT');
    const response = await send(url, { ...options, timeout });
    if (response.status === 200) return { ...response, url: url.href };
    if (![301, 302, 303, 307, 308].includes(response.status) || !response.headers.location) {
      throw new NewsError(`PUBLIC_HTTP_${response.status}`);
    }
    url = publicUrl(response.headers.location, domains, url);
  }
  throw new NewsError('PUBLIC_REDIRECT_LIMIT');
}

function retryDelay(response, attempt, millisecondsFromBody = 0, now = Date.now()) {
  const header = response?.headers['retry-after'];
  const retryAfter = header === undefined ? 0 : Number.isFinite(Number(header)) ? Number(header) * 1000 : Date.parse(header) - now;
  return Math.max(0, retryAfter || 0, millisecondsFromBody, 700 * 2 ** attempt) + Math.random() * 350;
}

function json(response) {
  try { return JSON.parse(response.text); } catch { return null; }
}

async function mapLimited(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  }));
  return results;
}

module.exports = { publicUrl, request, fetchPublic, retryDelay, json, mapLimited, delay, isPublicAddress };
