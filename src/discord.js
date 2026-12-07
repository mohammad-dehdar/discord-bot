const { NewsError, slotNames } = require('./settings');
const { request, json, retryDelay, delay } = require('./network');
const { publisher } = require('./articles');

const categories = {
  AI_MODELS: 'مدل‌های هوش مصنوعی', FREE_AI: 'مدل‌ها و APIهای رایگان', DEV_TOOLS: 'ابزارهای توسعه',
  PROGRAMMING: 'مهندسی نرم‌افزار', OPEN_SOURCE: 'متن‌باز', AI_TOOLS: 'ابزارهای هوش مصنوعی',
  AI_RESEARCH: 'پژوهش هوش مصنوعی', CYBER_SECURITY: 'امنیت سایبری', TECHNOLOGY: 'فناوری', STARTUP: 'استارتاپ',
};
const field = (name, value, inline = false) => ({ name, value, inline });
const clean = value => value.replace(/[*_~|\\#]/g, '').trim();
const snowflake = value => typeof value === 'string' && /^\d{17,22}$/.test(value);

function embed({ primary, aliases, editorial, image }) {
  const supplementary = aliases.find(alias => publisher(alias) !== publisher(primary));
  // Discord limits field values to 1024 characters. Full URLs remain available in embed titles.
  const direct = primary.canonicalUrl.replace(/\(/g, '%28').replace(/\)/g, '%29');
  const link = `[مطالعهٔ مقاله](${direct})`;
  const extra = supplementary && `[${supplementary.sourceName}](${supplementary.canonicalUrl.replace(/\(/g, '%28').replace(/\)/g, '%29')})`;
  const fields = [
    field('📌 نکات کلیدی', editorial.key_points.map(point => `• ${clean(point)}`).join('\n')),
    field('💡 چرا مهم است؟', clean(editorial.why_it_matters_fa)),
    field('منبع', `${primary.sourceName}${primary.sourceType === 'official' ? ' (رسمی)' : ''}`, true),
    field('تاریخ انتشار', `<t:${Math.floor(Date.parse(primary.publishedAt) / 1000)}:d>`, true),
  ];
  if (link.length <= 1024) fields.push(field('🔗 لینک اصلی', link));
  if (extra && extra.length <= 1024) fields.push(field('منبع تکمیلی', extra));
  return {
    title: clean(editorial.title_fa), url: primary.canonicalUrl, description: clean(editorial.summary_fa), color: 5793266,
    fields, timestamp: primary.publishedAt, footer: { text: `${categories[editorial.category]} · خلاصه با Gemini` },
    ...(image?.url ? { image: { url: image.url } } : {}),
  };
}

function embedSize(emb) {
  return emb.title.length + emb.description.length + emb.footer.text.length +
    emb.fields.reduce((count, item) => count + item.name.length + item.value.length, 0);
}

function buildDigest(run, stories, coverage) {
  const chunks = [{ embeds: [], articleIds: [], size: 0 }];
  for (const story of stories) {
    const item = embed(story);
    const size = embedSize(item);
    if (size > 5800 || item.fields.some(({ value }) => !value.length || value.length > 1024)) throw new NewsError('DISCORD_INVALID_EMBED');
    let chunk = chunks.at(-1);
    if (chunk.size + size > 5800 || chunk.embeds.length === 10) {
      chunk = { embeds: [], articleIds: [], size: 0 };
      chunks.push(chunk);
    }
    chunk.embeds.push(item);
    chunk.articleIds.push(story.primary.id);
    chunk.size += size;
  }
  const title = `📰 اخبار تکنولوژی و هوش مصنوعی | نوبت ${run.time || slotNames[run.slot]} — ${run.day}`;
  let note = '';
  if (!coverage.succeeded) note = 'دریافت منابع خبری این نوبت با اختلال روبه‌رو شد.';
  else if (coverage.editorErrors && !stories.length) note = 'پردازش فارسی خبرهای این نوبت با اختلال روبه‌رو شد. گزارش کامل در دسترس نیست.';
  else if (!stories.length && coverage.succeeded < coverage.total) note = 'برخی منابع در دسترس نبودند. در منابع بررسی‌شده خبر تازهٔ واجد شرایط پیدا نشد.';
  else if (!stories.length) note = 'منابع خبری بررسی شدند. در این نوبت خبر تازه و معتبری که معیارهای انتشار را داشته باشد پیدا نشد.';
  else if (coverage.editorErrors || coverage.succeeded < coverage.total) note = 'بخشی از منابع یا خبرها در این نوبت قابل پردازش نبودند.';
  const heading = chunks.length > 1 ? (index => `${title} | بخش ${index + 1}/${chunks.length}`) : (() => title);
  return chunks.map((chunk, index) => ({
    key: `${run.key}-${index + 1}`, part: index + 1, articleIds: chunk.articleIds,
    payload: {
      username: 'Rond-Bazzar News', allowed_mentions: { parse: [] },
      content: heading(index) + (index === 0 && note ? `\n${note}` : ''), embeds: chunk.embeds,
    },
  }));
}

function webhookUrl(config) {
  let url;
  try { url = new URL(config.webhook); } catch { throw new NewsError('DISCORD_WEBHOOK_NOT_CONFIGURED'); }
  if (url.origin !== 'https://discord.com' || url.username || url.password || url.hash ||
      !/^\/api\/(?:v10\/)?webhooks\/\d{17,22}\/[a-zA-Z0-9_-]{20,150}$/.test(url.pathname) ||
      [...url.searchParams.keys()].some(key => !['wait', 'with_components'].includes(key)) ||
      !snowflake(config.guildId) || !snowflake(config.channelId)) throw new NewsError('DISCORD_INVALID_DESTINATION');
  return url;
}

function destinationKey(config) {
  webhookUrl(config);
  return `${config.guildId}:${config.channelId}`;
}

async function verifyDestination(config, send = request) {
  const url = webhookUrl(config);
  url.search = '';
  const response = await send(url, { timeout: config.timeout, maxBytes: 40000 });
  const webhook = json(response);
  if (response.status !== 200) throw new NewsError(`DISCORD_DESTINATION_HTTP_${response.status}`);
  if (webhook?.type !== 1 || webhook.guild_id !== config.guildId || webhook.channel_id !== config.channelId) {
    throw new NewsError('DISCORD_DESTINATION_MISMATCH');
  }
}

async function sendDelivery(delivery, config, markAttempt, send = request, sleep = delay) {
  if (config.dryRun) throw new NewsError('DISCORD_DRY_RUN');
  const url = webhookUrl(config);
  url.searchParams.set('wait', 'true');
  for (let attempt = 0; attempt < config.attempts; attempt += 1) {
    await markAttempt();
    let response;
    try {
      response = await send(url, { timeout: config.timeout, maxBytes: 100000, method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(delivery.payload) });
    } catch {
      return { status: 'uncertain', error: 'DISCORD_AMBIGUOUS_NETWORK' };
    }
    const message = json(response);
    if (response.status >= 200 && response.status < 300 && snowflake(message?.id) && message.channel_id === config.channelId) {
      return { status: 'sent', messageId: message.id };
    }
    if (response.status === 429) {
      const seconds = Number(message?.retry_after);
      const wait = retryDelay(response, attempt, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0);
      if (attempt + 1 < config.attempts && wait <= 20000) await sleep(wait);
      else return { status: 'failed', error: 'DISCORD_HTTP_429', retryAfter: Math.ceil(wait) };
    } else if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      return { status: 'failed', error: `DISCORD_HTTP_${response.status}` };
    } else {
      return { status: 'uncertain', error: `DISCORD_AMBIGUOUS_HTTP_${response.status}` };
    }
  }
}

async function confirmMessage(delivery, messageId, config, send = request) {
  if (!snowflake(messageId)) throw new NewsError('DISCORD_INVALID_MESSAGE_ID');
  const url = webhookUrl(config);
  url.search = '';
  url.pathname += `/messages/${messageId}`;
  const response = await send(url, { timeout: config.timeout, maxBytes: 100000 });
  const message = json(response);
  if (response.status !== 200 || message?.channel_id !== config.channelId || message.id !== messageId ||
      message.content !== delivery.payload.content || message.embeds?.length !== delivery.payload.embeds.length ||
      delivery.payload.embeds.some((expected, index) => {
        const actual = message.embeds[index];
        return actual?.title !== expected.title || actual.url !== expected.url;
      })) throw new NewsError('DISCORD_MESSAGE_NOT_CONFIRMED');
  return { status: 'sent', messageId };
}

module.exports = { buildDigest, embedSize, destinationKey, verifyDestination, sendDelivery, confirmMessage };
