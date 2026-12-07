const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const schema = require('../prompts/editor.output.schema.json');
const { NewsError, safeError } = require('./settings');
const { request, retryDelay, json, delay } = require('./network');
const { publisher, spreadPublishers } = require('./articles');

const prompt = readFileSync(join(__dirname, '..', 'prompts', 'editor.system.txt'), 'utf8');
const itemSchema = schema.properties.articles.items;
const categories = new Set(itemSchema.properties.category.enum);
const unsafeText = /@|(?:https?:|www\.)|\[[^\]]*\]\s*\(|[<>`\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/i;
const hasPersian = /[\u0621-\u063a\u0641-\u064a\u067e\u0686\u0698\u06a9\u06af\u06cc]/u;

function validText(value, limit) {
  return typeof value === 'string' && value.length <= limit && !unsafeText.test(value);
}

function validateEditorial(output, groups, config) {
  if (!output || Object.keys(output).length !== 1 || !Array.isArray(output.articles) || output.articles.length !== groups.length) {
    throw new NewsError('GEMINI_INVALID_OUTPUT');
  }
  const remaining = new Map(groups.map(group => [group.primary.id, group]));
  const selected = [];
  for (const item of output.articles) {
    if (!item || !remaining.has(item.article_id) || Object.keys(item).length !== itemSchema.required.length ||
        typeof item.should_publish !== 'boolean' || !categories.has(item.category) || !Number.isInteger(item.importance_score) ||
        item.importance_score < 0 || item.importance_score > 10 || !validText(item.reject_reason, 300) ||
        !validText(item.title_fa, 220) || !validText(item.summary_fa, 1800) || !validText(item.why_it_matters_fa, 350) ||
        !Array.isArray(item.key_points) || item.key_points.length > config.maxPoints || item.key_points.some(point => !validText(point, 230))) {
      throw new NewsError('GEMINI_INVALID_OUTPUT');
    }
    const group = remaining.get(item.article_id);
    remaining.delete(item.article_id);
    if (item.should_publish) {
      if (item.category === 'OTHER' || ![item.title_fa, item.summary_fa, item.why_it_matters_fa].every(value => hasPersian.test(value)) ||
          !item.key_points.length || item.key_points.some(point => !hasPersian.test(point))) throw new NewsError('GEMINI_INVALID_OUTPUT');
      if (item.importance_score >= config.threshold) selected.push({ ...group, editorial: item });
    } else if (!item.reject_reason.trim() || item.title_fa || item.summary_fa || item.why_it_matters_fa || item.key_points.length) {
      throw new NewsError('GEMINI_INVALID_OUTPUT');
    }
  }
  return selected;
}

function editorInput(groups, run, config) {
  return {
    run_key: run.key, language: 'fa-IR', max_key_points: config.maxPoints,
    articles: groups.map(({ primary, aliases }) => ({
      article_id: primary.id, source_name: primary.sourceName, source_type: primary.sourceType,
      original_title: primary.title, published_at: primary.publishedAt, content: primary.excerpt,
      corroboration: aliases.filter(alias => alias.sourceId !== primary.sourceId).slice(0, 2).map(alias => ({
        source_name: alias.sourceName, source_type: alias.sourceType, title: alias.title, excerpt: alias.excerpt.slice(0, 800),
      })),
    })),
  };
}

async function editorialBatch(groups, run, config, store, send, sleep) {
  if (!config.apiKey || !config.geminiVerified) throw new NewsError('GEMINI_FREE_TIER_NOT_CONFIGURED');
  const url = new URL(`https://generativelanguage.googleapis.com/v1beta/models/${config.model}:generateContent`);
  let correction = false;
  for (let attempt = 0; attempt < config.attempts; attempt += 1) {
    if (!await store.reserveGemini(config.dailyBudget)) throw new NewsError('GEMINI_DAILY_BUDGET');
    let response;
    let failure;
    try {
      response = await send(url, {
        timeout: config.timeout, maxBytes: 240000, method: 'POST',
        headers: { 'x-goog-api-key': config.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: prompt + (correction ? '\nThe previous response was invalid. Check all IDs, required fields, character limits and the Persian text.' : '') }] },
          contents: [{ role: 'user', parts: [{ text: JSON.stringify(editorInput(groups, run, config)) }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 8192, responseMimeType: 'application/json', responseJsonSchema: schema,
            ...(config.model.startsWith('gemini-3') ? { thinkingConfig: { thinkingLevel: 'minimal' } } : {}) },
        }),
      });
      if (response.status === 200) {
        const candidate = json(response)?.candidates?.[0];
        const content = candidate?.content?.parts?.filter(part => !part.thought).map(part => part.text || '').join('');
        const result = candidate?.finishReason === 'STOP' && content ? json({ text: content }) : null;
        return validateEditorial(result, groups, config);
      }
      failure = new NewsError(`GEMINI_HTTP_${response.status}`);
      if (response.status !== 429 && response.status < 500) throw failure;
    } catch (error) {
      failure = error instanceof NewsError ? error : new NewsError('GEMINI_REQUEST_FAILED');
      if (failure.code === 'GEMINI_INVALID_OUTPUT') {
        if (correction) throw failure;
        correction = true;
      } else if (response && response.status !== 429 && response.status < 500) throw failure;
    }
    const wait = retryDelay(response, attempt);
    if (attempt + 1 === config.attempts || wait > 20000) throw failure;
    await sleep(wait);
  }
}

async function edit(groups, run, config, store, send = request, sleep = delay) {
  const selected = [];
  const errors = [];
  for (let index = 0; index < groups.length; index += 8) {
    try {
      selected.push(...await editorialBatch(groups.slice(index, index + 8), run, config, store, send, sleep));
    } catch (error) {
      const code = safeError(error, 'GEMINI_FAILED');
      errors.push(code);
      if (code !== 'GEMINI_INVALID_OUTPUT') break;
    }
  }
  selected.sort((a, b) => b.editorial.importance_score - a.editorial.importance_score ||
    b.primary.publishedAt.localeCompare(a.primary.publishedAt));
  return {
    selected: spreadPublishers(selected, story => story.primary, Math.min(5, config.maxArticles), 2),
    qualified: selected.length,
    qualifiedPublishers: new Set(selected.map(story => publisher(story.primary))).size,
    errors: [...new Set(errors)],
  };
}

module.exports = { edit, validateEditorial };
