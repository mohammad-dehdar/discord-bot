const { load } = require('cheerio');
const { fetchPublic, publicUrl } = require('./network');
const { NewsError, safeError } = require('./settings');

const maxBytes = 3000000;
const imageType = /^image\/(?:jpeg|png|gif|webp)$/i;
const generic = /(?:^|[\/_. -])(?:logos?|icons?|avatars?|placeholders?|default|fallback|pixels?|trackers?|spacers?|blank|transparent|favicon|tldr-share)(?:$|[\/_. -])/i;

function feedImages(item) {
  const groups = [item, ...(item['media:group'] || [])];
  const images = (nodes, origin) => nodes.flatMap(node => {
    const data = node.$ || {};
    const url = data.url || data.href;
    if (!url || (data.medium && data.medium !== 'image') ||
        (data.type && !imageType.test(data.type)) ||
        [data.width, data.height].some(value => value && Number(value) < 120)) return [];
    return [{ url, origin }];
  });
  return [
    ...images(groups.flatMap(group => group['media:content'] || []), 'media-content'),
    ...images([...(item.enclosure || []), ...(item.link || []).filter(link => link.$?.rel === 'enclosure')], 'enclosure'),
    ...images(groups.flatMap(group => group['media:thumbnail'] || []), 'thumbnail'),
  ].slice(0, 12);
}

function articleImages(html) {
  if (/"isAccessibleForFree"\s*:\s*(?:false|"false")/i.test(html)) return [];
  const $ = load(html);
  if ($('meta[property="article:content_tier"][content="locked"], [data-paywall], [data-testid="paywall"]').length) return [];
  const images = [];
  for (const [origin, selector] of [
    ['og', 'meta[property="og:image"], meta[property="og:image:secure_url"]'],
    ['twitter', 'meta[name="twitter:image"], meta[property="twitter:image"]'],
  ]) {
    $(selector).each((_, tag) => images.push({ url: $(tag).attr('content'), origin }));
  }
  $('script[type="application/ld+json"]').each((_, tag) => {
    let data;
    try { data = JSON.parse($(tag).text()); } catch { return; }
    for (const root of [data].flat()) {
      for (const entry of [root, ...(Array.isArray(root?.['@graph']) ? root['@graph'] : [])]) {
        if (![entry?.['@type']].flat().some(type => /Article$|^BlogPosting$/.test(type))) continue;
        for (const image of [entry.image].flat()) {
          images.push({ url: typeof image === 'string' ? image : image?.contentUrl || image?.url, origin: 'json-ld' });
        }
      }
    }
  });
  return images.slice(0, 12);
}

function imageUrl(raw, domains, base) {
  const url = publicUrl(raw, domains, base);
  const path = decodeURIComponent(url.pathname);
  if (url.hash || generic.test(path) || /\.(?:ico|svg)(?:$|\/)/i.test(path)) throw new NewsError('IMAGE_GENERIC_URL');
  return url.href;
}

function validImage(response) {
  return imageType.test((response.headers['content-type'] || '').split(';')[0].trim()) &&
    (response.headers['content-length'] === undefined ||
      (Number(response.headers['content-length']) > 0 && Number(response.headers['content-length']) <= maxBytes));
}

async function selectImage(article, source, config, fetcher = fetchPublic) {
  if (!source.image_policy) return { reason: 'IMAGE_DISABLED' };
  const domains = [...source.domains, ...(source.image_domains || [])];
  const deadline = Date.now() + Math.min(config.timeout, 8000);
  const options = () => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new NewsError('IMAGE_TIMEOUT');
    return { timeout, maxBytes };
  };
  let reason = 'IMAGE_NO_CANDIDATE';
  const seen = new Set();
  async function tryImages(candidates, base) {
    for (const { url: raw, origin } of candidates) {
      if (!raw) continue;
      try {
        const url = imageUrl(raw, domains, base);
        if (seen.has(url)) continue;
        if (seen.size >= 6) break;
        seen.add(url);
        let response;
        const validateUrl = target => imageUrl(target.href, domains);
        try {
          response = await fetcher(url, domains, { ...options(), validateUrl, method: 'HEAD' });
        } catch (error) {
          if (!['PUBLIC_HTTP_403', 'PUBLIC_HTTP_405', 'PUBLIC_HTTP_501'].includes(error.code)) throw error;
          response = await fetcher(url, domains, { ...options(), validateUrl });
        }
        if (!validImage(response)) throw new NewsError('IMAGE_INVALID_RESPONSE');
        return { url: imageUrl(response.url, domains), origin };
      } catch (error) { reason = safeError(error, 'IMAGE_REJECTED'); }
    }
  }
  const fromFeed = await tryImages(article.images || [], article.originalUrl);
  if (fromFeed) return fromFeed;
  if (source.image_policy === 'article') {
    try {
      const page = await fetcher(article.originalUrl, source.domains, {
        ...options(), compressed: true, headers: { 'accept-encoding': 'gzip, deflate, br' },
      });
      if (/^text\/html\b/i.test(page.headers['content-type'] || '')) {
        const fromArticle = await tryImages(articleImages(page.text), page.url);
        if (fromArticle) return fromArticle;
      }
    } catch (error) { reason = safeError(error, 'IMAGE_ARTICLE_FAILED'); }
  }
  return { reason };
}

module.exports = { feedImages, selectImage };
