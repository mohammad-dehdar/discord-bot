BEGIN;

CREATE SCHEMA IF NOT EXISTS rond_news;
REVOKE ALL ON SCHEMA rond_news FROM PUBLIC;

CREATE TABLE IF NOT EXISTS rond_news.news_runs (
  run_key text PRIMARY KEY,
  slot text NOT NULL CHECK (slot IN ('morning', 'afternoon', 'evening')),
  scheduled_at timestamptz NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','success','partial','failed','uncertain')),
  stats jsonb NOT NULL DEFAULT '{}',
  articles_published integer NOT NULL DEFAULT 0,
  discord_message_ids text[] NOT NULL DEFAULT '{}',
  error_summary text,
  closed boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS rond_news.sources (
  id text PRIMARY KEY,
  name text NOT NULL,
  feed_url text NOT NULL,
  source_type text NOT NULL,
  last_checked_at timestamptz NOT NULL,
  last_success_at timestamptz,
  last_error text
);

CREATE TABLE IF NOT EXISTS rond_news.deliveries (
  delivery_key text PRIMARY KEY,
  run_key text NOT NULL REFERENCES rond_news.news_runs ON DELETE CASCADE,
  part integer NOT NULL CHECK (part > 0),
  payload jsonb NOT NULL,
  fingerprint text NOT NULL,
  article_ids text[] NOT NULL,
  identities jsonb NOT NULL,
  destination text NOT NULL,
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','sending','sent','failed','uncertain')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  retry_after timestamptz,
  discord_message_id text UNIQUE,
  sent_at timestamptz,
  UNIQUE (run_key, part),
  CHECK ((status = 'sent') = (discord_message_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS deliveries_history ON rond_news.deliveries (sent_at) WHERE status = 'sent';

CREATE TABLE IF NOT EXISTS rond_news.articles (
  run_key text NOT NULL REFERENCES rond_news.news_runs ON DELETE CASCADE,
  article_id text NOT NULL,
  original_url text NOT NULL,
  canonical_url text NOT NULL,
  source_id text NOT NULL REFERENCES rond_news.sources(id),
  original_title text NOT NULL,
  original_published_at timestamptz NOT NULL,
  editorial jsonb NOT NULL,
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','sending','published','failed','uncertain')),
  discord_message_id text REFERENCES rond_news.deliveries(discord_message_id),
  discord_posted_at timestamptz,
  PRIMARY KEY (run_key, article_id)
);

CREATE TABLE IF NOT EXISTS rond_news.gemini_budget (
  pacific_day date PRIMARY KEY,
  used integer NOT NULL CHECK (used > 0)
);

COMMIT;
