const { createHash } = require('node:crypto');
const { load } = require('cheerio');
const { decodeHTML } = require('entities');
const { parseStringPromise } = require('xml2js');
const { NewsError, safeError } = require('./settings');
const { publicUrl, fetchPublic, mapLimited } = require('./network');
const { feedImages } = require('./images');

const hour = 3600000;
const tracking = new Set(['fbclid', 'gclid', 'mc_cid', 'mc_eid', 'igshid', 'msclkid']);
const stopwords = new Set(['and', 'for', 'the', 'with', 'from', 'that', 'this', 'into', 'its', 'now', 'your']);
const relevance = /\b(ai|artificial intelligence|ml|llm|models?|gemini|openai|claude|coding|developers?|software|programming|open.source|sdk|apis?|javascript|typescript|python|linux|github|react|next\.js|kubernetes|docker|wasm|rust|infrastructure|devops|security|vulnerability|cybersecurity|ransomware|cloud|chips?|computing|technology|startup|research|releases?|patch(?:es)?)\b/i;
const advert = /(?:^|\b)(?:sponsored (?:post|content|by)|paid (?:post|partnership)|advertorial|affiliate deal|promo code)(?:\b|$)/i;
const hash = input => createHash('sha256').update(input).digest('hex');
const text = value => typeof value === 'string' ? value : typeof value?._ === 'string' ? value._ : '';
const first = value => value?.[0];
const body = value => text(first(value));
const publisher = article => article.publisherId || article.sourceId || article.sourceName;
function spreadPublishers(items, articleOf, limit, cap = Infinity) {
  const counts = new Map();
  const rounds = [];
  for (const item of items) {
    const id = publisher(articleOf(item));
    const round = counts.get(id) || 0;
    if (round >= cap) continue;
    (rounds[round] ??= []).push(item);
    counts.set(id, round + 1);
  }
  return rounds.flat().slice(0, limit);
}
const markdownPunctuation = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;

function plain(html, max) {
  const $ = load(decodeHTML(html.slice(0, 24000)));
  $('script, style, template, iframe, noscript, svg').remove();
  $('p,br,li,div,h1,h2,h3').append(' ');
  return $.root().text().replace(markdownPunctuation, ' ').replace(/\s+/gu, ' ').trim().slice(0, max);
}

function canonical(url) {
  const result = new URL(url);
  result.hash = '';
  const query = result.search.slice(1).split('&').filter(parameter => {
    let key;
    try { key = decodeURIComponent(parameter.split('=', 1)[0]).toLowerCase(); } catch { return true; }
    return !/^utm_/.test(key) && !tracking.has(key);
  });
  result.search = query.join('&');
  return result.href;
}

function normalizeTitle(title) {
  return title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}.]+/gu, ' ').trim();
}

async function parseFeed(xml) {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw new NewsError('FEED_DTD_REJECTED');
  let root;
  try {
    root = await parseStringPromise(xml, {
      strict: true, explicitArray: true, xmlns: false, async: true,
      tagNameProcessors: [name => /^(?:media:|content:encoded$)/i.test(name) ? name.toLowerCase() : name.replace(/^.*:/, '').toLowerCase()],
    });
  } catch { throw new NewsError('FEED_INVALID_XML'); }
  const channel = first(root.rss?.channel);
  const info = channel || root.feed || root.rdf;
  if (!info) throw new NewsError('FEED_UNSUPPORTED_FORMAT');
  return (info.item || info.entry || []).slice(0, 100).filter(item => item && typeof item === 'object').map(item => ({
    title: body(item.title),
    url: text(first(item.link)) || item.link?.find(link => link.$?.href && (!link.$.rel || link.$.rel === 'alternate'))?.$.href,
    guid: body(item.guid) || body(item.id),
    published: body(item.pubdate) || body(item.published) || body(item.date) || body(item.isodate),
    excerpt: body(item.description) || body(item.summary) || body(item['content:encoded']) || body(item.encoded) || body(item.content),
    images: feedImages(item),
  }));
}

function publicationDate(value) {
  // Reject timezone-free or date-only values so deployment timezone cannot alter freshness.
  if (!/(?:Z|UTC|GMT|[+-]\d{2}:?\d{2})\s*$/i.test(value)) return NaN;
  return Date.parse(value);
}

function normalizeArticle(raw, source, feedUrl, now, lookbackHours) {
  const published = publicationDate(raw.published);
  if (!Number.isFinite(published) || published > now || published < now - lookbackHours * hour) return null;
  const title = plain(raw.title, 320);
  const excerpt = plain(raw.excerpt, 2000);
  if (!title || !relevance.test(`${title} ${excerpt.slice(0, 550)}`) || advert.test(`${title} ${excerpt.slice(0, 550)}`)) return null;
  let url;
  if (!raw.url) return null;
  try { url = publicUrl(raw.url, source.domains, feedUrl); } catch { return null; }
  if (url.pathname === '/' && !url.search) return null;
  const canonicalUrl = canonical(url);
  const normalized = normalizeTitle(title);
  return {
    id: hash(canonicalUrl), sourceId: source.id, sourceName: source.name, sourceType: source.source_type,
    priority: source.priority, publisherId: source.publisher_id || source.id, images: raw.images || [], originalUrl: url.href, canonicalUrl, title, normalized,
    fingerprint: hash(normalized), guid: raw.guid ? hash(`${source.id}:${raw.guid}`) : null,
    publishedAt: new Date(published).toISOString(), excerpt,
  };
}

function sameEvent(left, right) {
  if (left.id === right.id || (left.guid && left.guid === right.guid) || left.fingerprint === right.fingerprint) return true;
  if (Math.abs(Date.parse(left.publishedAt) - Date.parse(right.publishedAt)) > 48 * hour) return false;
  const tokens = title => new Set((title.match(/[\p{L}\p{N}]+(?:\.\d+)*/gu) || []).filter(token => !stopwords.has(token)));
  const a = tokens(left.normalized);
  const b = tokens(right.normalized);
  const versions = set => [...set].filter(token => /\d/.test(token)).sort().join(',');
  if (versions(a) && versions(b) && versions(a) !== versions(b)) return false;
  const common = [...a].filter(token => b.has(token)).length;
  return common >= 5 && common / (a.size + b.size - common) >= 0.65;
}

function groupArticles(articles, history, limit, lastRunAt) {
  const groups = [];
  const quality = article => Math.min(article.excerpt.length, 700) + article.priority * 50 + (article.sourceType === 'independent_media' ? 40 : 0);
  const ordered = [...articles].sort((a, b) => quality(b) - quality(a) || b.publishedAt.localeCompare(a.publishedAt));
  for (const article of ordered) {
    if (history.some(previous => sameEvent(article, previous))) continue;
    const existing = groups.find(group => sameEvent(article, group.primary));
    if (existing) {
      if (![existing.primary, ...existing.aliases].some(alias => alias.id === article.id && alias.guid === article.guid && alias.fingerprint === article.fingerprint)) {
        existing.aliases.push(article);
      }
    } else groups.push({ primary: article, aliases: [] });
  }
  const fresh = group => Number(!lastRunAt || group.primary.publishedAt > lastRunAt);
  groups.sort((a, b) => fresh(b) - fresh(a) || quality(b.primary) - quality(a.primary) ||
    b.primary.publishedAt.localeCompare(a.primary.publishedAt));
  return spreadPublishers(groups, group => group.primary, limit);
}

function validateSources(sources) {
  if (!Array.isArray(sources) || sources.length > 12) throw new NewsError('INVALID_SOURCE_LIST');
  const ids = new Set(), urls = new Set();
  for (const source of sources) {
    if (!source || !/^[a-z0-9-]{1,40}$/.test(source.id) || ids.has(source.id) || urls.has(source.feed_url) ||
        typeof source.name !== 'string' || !/^[\p{L}\p{N} .&'()-]{1,80}$/u.test(source.name) ||
        !['official', 'independent_media'].includes(source.source_type) || typeof source.enabled !== 'boolean' ||
        !Number.isInteger(source.priority) || source.priority < 1 || source.priority > 5 ||
        !Array.isArray(source.domains) || source.domains.some(domain => !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(domain)) ||
        (source.publisher_id !== undefined && !/^[a-z0-9-]{1,40}$/.test(source.publisher_id)) ||
        (source.image_policy !== undefined && !['feed', 'article'].includes(source.image_policy)) ||
        (source.image_domains !== undefined && (!Array.isArray(source.image_domains) || source.image_domains.some(domain => !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(domain)))) ||
        (source.article_selector !== undefined && (typeof source.article_selector !== 'string' || source.article_selector.length > 120))) {
      throw new NewsError('INVALID_SOURCE_CONFIG');
    }
    publicUrl(source.feed_url, source.domains);
    ids.add(source.id);
    urls.add(source.feed_url);
  }
  return sources;
}

async function loadFeeds(sources, config, now, fetcher = fetchPublic) {
  return mapLimited(sources, 3, async source => {
    try {
      const feed = await fetcher(source.feed_url, source.domains, {
        timeout: Math.min(config.timeout, 12000), maxBytes: 2000000, compressed: true,
        headers: { 'accept-encoding': 'gzip, deflate, br' },
      });
      const entries = await parseFeed(feed.text);
      const dated = entries.map(entry => publicationDate(entry.published)).filter(value => Number.isFinite(value) && value <= now);
      if (entries.length && !dated.length) throw new NewsError('FEED_NO_VERIFIABLE_DATES');
      return { id: source.id, count: entries.length, checkedUrl: feed.url, newest: dated.length ? new Date(Math.max(...dated)).toISOString() : null,
        articles: entries.map(raw => normalizeArticle(raw, source, feed.url, now, config.lookbackHours)).filter(Boolean) };
    } catch (error) {
      return { id: source.id, count: 0, articles: [], error: safeError(error, 'FEED_FAILED') };
    }
  });
}

async function enrich(group, source, { timeout }, fetcher = fetchPublic) {
  const article = group.primary;
  if (!source.article_selector || article.excerpt.length >= 450) return;
  try {
    const page = await fetcher(article.originalUrl, source.domains, { timeout: Math.min(timeout, 6000), maxBytes: 900000 });
    if (!/^text\/html\b/i.test(page.headers['content-type'] || '')) return;
    if (/"isAccessibleForFree"\s*:\s*(?:false|"false")/i.test(page.text)) return;
    const $ = load(page.text);
    if ($('meta[property="article:content_tier"][content="locked"], [data-paywall], [data-testid="paywall"]').length) return;
    const content = plain($(source.article_selector).first().html() || '', 2400);
    if (content.length > article.excerpt.length) article.excerpt = content;
  } catch { /* The feed excerpt remains available. */ }
}

module.exports = { hash, parseFeed, normalizeArticle, groupArticles, validateSources, loadFeeds, enrich, publisher, spreadPublishers };
