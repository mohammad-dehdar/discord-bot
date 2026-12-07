const { Client } = require('pg');
const { hash } = require('./articles');
const { NewsError, safeError, scheduleSlots } = require('./settings');

const lock = '837310494173516041';
const identity = ({ id, guid, fingerprint, normalized, publishedAt }) => ({ id, guid, fingerprint, normalized, publishedAt });

class Store {
  constructor(client) { this.client = client; }

  query(sql, args = []) { return this.client.query(sql, args); }

  async transaction(fn) {
    await this.query('BEGIN');
    try {
      const result = await fn();
      await this.query('COMMIT');
      return result;
    } catch (error) {
      await this.query('ROLLBACK').catch(() => {});
      throw error;
    }
  }

  async run(key) {
    return (await this.query('SELECT * FROM rond_news.news_runs WHERE run_key = $1', [key])).rows[0];
  }

  async open(run) {
    await this.query(`INSERT INTO rond_news.news_runs (run_key, slot, scheduled_at) VALUES ($1,$2,$3)
      ON CONFLICT (run_key) DO NOTHING`, [run.key, run.slot, run.scheduledAt]);
    return this.run(run.key);
  }

  async reserveGemini(budget) {
    if (budget === 0) return false;
    const result = await this.query(`INSERT INTO rond_news.gemini_budget (pacific_day, used)
      VALUES ((now() AT TIME ZONE 'America/Los_Angeles')::date, 1)
      ON CONFLICT (pacific_day) DO UPDATE SET used = rond_news.gemini_budget.used + 1
      WHERE rond_news.gemini_budget.used < $1 RETURNING used`, [budget]);
    return result.rowCount === 1;
  }

  async history(days, run) {
    const previous = await this.query(`SELECT max(scheduled_at) AS last FROM rond_news.news_runs
      WHERE scheduled_at < $1 AND stats ? 'sourcesSucceeded' AND (stats->>'sourcesSucceeded')::int > 0`, [run.scheduledAt]);
    const records = await this.query(`SELECT identities FROM rond_news.deliveries WHERE status IN ('sending','uncertain')
      OR (status = 'sent' AND sent_at >= now() - $1::int * interval '1 day')`, [days]);
    return { articles: records.rows.flatMap(row => row.identities), lastRunAt: previous.rows[0].last?.toISOString() };
  }

  async recordFeeds(sources, feeds) {
    for (const feed of feeds) {
      const source = sources.find(item => item.id === feed.id);
      await this.query(`INSERT INTO rond_news.sources (id,name,feed_url,source_type,last_checked_at,last_success_at,last_error)
        VALUES ($1,$2,$3,$4,now(),CASE WHEN $5::text IS NULL THEN now() END,$5)
        ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, feed_url=EXCLUDED.feed_url, source_type=EXCLUDED.source_type,
        last_checked_at=now(), last_error=EXCLUDED.last_error,
        last_success_at=COALESCE(EXCLUDED.last_success_at,rond_news.sources.last_success_at)`,
      [source.id, source.name, source.feed_url, source.source_type, feed.error ?? null]);
    }
  }

  async prepare(run, deliveries, stories, stats, destination) {
    const byId = new Map(stories.map(story => [story.primary.id, story]));
    await this.transaction(async () => {
      for (const { primary, editorial } of stories) {
        await this.query(`INSERT INTO rond_news.articles
          (run_key,article_id,source_id,original_url,canonical_url,original_title,original_published_at,editorial)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [run.key, primary.id, primary.sourceId, primary.originalUrl, primary.canonicalUrl, primary.title, primary.publishedAt, editorial]);
      }
      for (const delivery of deliveries) {
        const identities = delivery.articleIds.flatMap(id => {
          const { primary, aliases } = byId.get(id);
          return [primary, ...aliases].map(identity);
        });
        await this.query(`INSERT INTO rond_news.deliveries
          (delivery_key,run_key,part,payload,fingerprint,article_ids,identities,destination)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [delivery.key, run.key, delivery.part, delivery.payload, hash(JSON.stringify(delivery.payload)),
          delivery.articleIds, JSON.stringify(identities), destination]);
      }
      await this.query('UPDATE rond_news.news_runs SET stats=$2 WHERE run_key=$1', [run.key, stats]);
    });
  }

  async deliveries(key) {
    return (await this.query('SELECT * FROM rond_news.deliveries WHERE run_key=$1 ORDER BY part', [key])).rows;
  }

  async markAttempt(delivery) {
    await this.transaction(async () => {
      const changed = await this.query(`UPDATE rond_news.deliveries SET status='sending', attempts=attempts+1, retry_after=NULL
        WHERE delivery_key=$1 AND status IN ('ready','failed','sending')`, [delivery.delivery_key]);
      if (changed.rowCount !== 1) throw new NewsError('DISCORD_INVALID_DELIVERY_STATE');
      await this.query(`UPDATE rond_news.articles SET status='sending' WHERE run_key=$1 AND article_id=ANY($2)`,
        [delivery.run_key, delivery.article_ids]);
    });
  }

  async finishDelivery(delivery, outcome) {
    const published = outcome.status === 'sent';
    const args = [delivery.delivery_key, outcome.status, outcome.messageId ?? null, outcome.error ?? null, outcome.retryAfter ?? null];
    await this.transaction(async () => {
      const changed = await this.query(`UPDATE rond_news.deliveries SET status=$2, discord_message_id=$3, last_error=$4,
        sent_at=CASE WHEN $2='sent' THEN now() END,
        retry_after=CASE WHEN $5::bigint IS NOT NULL THEN now() + $5::bigint * interval '1 millisecond' END
        WHERE delivery_key=$1 AND status IN ('sending','uncertain')`, args);
      if (changed.rowCount !== 1) throw new NewsError('DISCORD_INVALID_DELIVERY_STATE');
      await this.query(`UPDATE rond_news.articles SET status=$3, discord_message_id=$4,
        discord_posted_at=CASE WHEN $3='published' THEN now() END WHERE run_key=$1 AND article_id=ANY($2)`,
      [delivery.run_key, delivery.article_ids, published ? 'published' : outcome.status, outcome.messageId ?? null]);
    });
  }

  async recoverInterrupted() {
    const result = await this.query(`SELECT * FROM rond_news.deliveries WHERE status='sending'`);
    for (const delivery of result.rows) {
      await this.finishDelivery(delivery, { status: 'uncertain', error: 'DISCORD_INTERRUPTED_SEND' });
      await this.finalize(delivery.run_key);
    }
  }

  async finalize(key, extraError = null) {
    const run = await this.run(key);
    const deliveries = await this.deliveries(key);
    const sent = deliveries.filter(row => row.status === 'sent');
    const allSent = deliveries.length > 0 && sent.length === deliveries.length;
    const errors = [...new Set([...(run.stats.editorErrors || []), ...deliveries.map(row => row.last_error), extraError].filter(Boolean))];
    const status = deliveries.some(row => ['sending', 'uncertain'].includes(row.status)) ? 'uncertain' :
      !sent.length || !run.stats.sourcesSucceeded ? 'failed' :
        allSent && !errors.length && run.stats.sourcesSucceeded === run.stats.sourcesTotal ? 'success' : 'partial';
    const ids = sent.map(delivery => delivery.discord_message_id);
    const count = sent.reduce((sum, delivery) => sum + delivery.article_ids.length, 0);
    await this.query(`UPDATE rond_news.news_runs SET status=$2, finished_at=now(), articles_published=$3,
      discord_message_ids=$4, error_summary=$5, closed=closed OR $6 WHERE run_key=$1`,
    [key, status, count, ids, errors.join(',') || null, allSent]);
    return { status, confirmedMessages: ids, published: count, closed: allSent, errors, stats: run.stats };
  }

  async closeExpired(scheduledAt, retention) {
    await this.query(`UPDATE rond_news.news_runs r SET closed=true, finished_at=COALESCE(finished_at,now()),
      status=CASE WHEN status='running' THEN 'failed' ELSE status END,
      error_summary=COALESCE(error_summary,'SLOT_EXPIRED') WHERE NOT closed AND scheduled_at < $1`, [scheduledAt]);
    await this.query(`DELETE FROM rond_news.news_runs r WHERE r.closed AND r.scheduled_at < now() - ($1::int + 1) * interval '1 day'
      AND NOT EXISTS (SELECT 1 FROM rond_news.deliveries d WHERE d.run_key=r.run_key
        AND (d.status IN ('sending','uncertain') OR d.sent_at >= now() - $1::int * interval '1 day'))`, [retention]);
    await this.query(`DELETE FROM rond_news.gemini_budget WHERE pacific_day < current_date - $1::int`, [retention]);
  }

  async recordMissed(run, config) {
    const slots = scheduleSlots(config.times);
    await this.query(`WITH dates AS (
       SELECT local_day::date AS day FROM generate_series($2::date - $5::int, $2::date, interval '1 day') AS local_day
      ), slots AS (
        SELECT * FROM unnest($3::text[], $4::time[], $7::text[]) AS slots(slot, local_time, suffix)
      ), expected AS (
        SELECT to_char(day,'YYYY-MM-DD') || '-' || suffix AS key, slot,
          (day + local_time) AT TIME ZONE $6 AS scheduled FROM dates CROSS JOIN slots
      ) INSERT INTO rond_news.news_runs (run_key,slot,scheduled_at,started_at,finished_at,status,error_summary,closed)
      SELECT key,slot,scheduled,now(),now(),'failed','SLOT_MISSED',true FROM expected
      WHERE scheduled < $1 AND scheduled > (SELECT min(scheduled_at) FROM rond_news.news_runs
        WHERE NOT $8::boolean OR run_key ~ '-[0-9]{4}$')
      ON CONFLICT (run_key) DO NOTHING`, [run.scheduledAt, run.day, slots.map(item => item.slot),
      config.times, config.retentionDays, config.timezone, slots.map(item => item.key), config.times.length !== 3]);
  }
}

async function withStore(config, fn) {
  if (!config.dbUrl) throw new NewsError('NEWS_DATABASE_NOT_CONFIGURED');
  const client = new Client({ connectionString: config.dbUrl, connectionTimeoutMillis: 7000, statement_timeout: 12000 });
  // An idle connection can fail while a source or API is in flight. The next query will surface it.
  client.on('error', () => {});
  try {
    await client.connect();
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [lock]);
    if (!rows[0].acquired) throw new NewsError('NEWS_RUN_BUSY');
    return await fn(new Store(client));
  } catch (error) {
    throw new NewsError(safeError(error, 'NEWS_DATABASE_ERROR'));
  } finally {
    await client.end().catch(() => {});
  }
}

module.exports = { Store, withStore };
