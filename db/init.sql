-- Runs once when the Postgres container is first created.
-- Two databases: "n8n" (n8n's own data) and "leads" (this project's data).
CREATE DATABASE leads;
\connect leads

-- One row per lead. The status column is a small state machine:
--   received -> processing -> synced -> done
--                    \-> (lease expires after 10 min, or replay) -> processing again
--                    \-> dead (after 5 attempts; a person has to look)
CREATE TABLE leads (
  id           bigserial PRIMARY KEY,
  idem_key     text        NOT NULL UNIQUE,  -- sha256(email | message): the same form sent twice is one lead
  email        text        NOT NULL,
  source       text,
  payload      jsonb       NOT NULL,         -- the cleaned form fields
  status       text        NOT NULL DEFAULT 'received'
               CHECK (status IN ('received', 'processing', 'synced', 'done', 'dead')),
  attempts     int         NOT NULL DEFAULT 0,
  score        int         CHECK (score BETWEEN 0 AND 100),
  tier         text        CHECK (tier IN ('hot', 'warm', 'cold', 'spam')),
  scored_by    text        CHECK (scored_by IN ('ai', 'rules')),
  ai_summary   text,
  ai_tokens    int,
  hubspot_id   text,
  received_at  timestamptz NOT NULL DEFAULT now(),
  claimed_at   timestamptz,                  -- lease start of the current attempt
  alerted_at   timestamptz,                  -- Slack alert sent (never twice)
  replied_at   timestamptz,                  -- reply email sent (never twice)
  done_at      timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX leads_status_idx ON leads (status, updated_at);
CREATE INDEX leads_email_idx ON leads (email);

-- Every workflow failure, for the weekly review and the runbook.
CREATE TABLE workflow_errors (
  id            bigserial PRIMARY KEY,
  workflow      text,
  node          text,
  message       text,
  execution_id  text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Daily numbers: how many leads, how good, how fast.
CREATE VIEW lead_funnel_daily AS
SELECT
  date_trunc('day', received_at)::date                                   AS day,
  count(*)                                                               AS leads,
  count(*) FILTER (WHERE tier = 'hot')                                   AS hot,
  count(*) FILTER (WHERE tier = 'warm')                                  AS warm,
  count(*) FILTER (WHERE tier = 'cold')                                  AS cold,
  count(*) FILTER (WHERE tier = 'spam')                                  AS spam,
  count(*) FILTER (WHERE scored_by = 'rules')                            AS scored_without_ai,
  count(*) FILTER (WHERE status = 'dead')                                AS dead,
  round(percentile_cont(0.5) WITHIN GROUP
        (ORDER BY extract(epoch FROM done_at - received_at))::numeric, 1) AS median_seconds_to_done,
  sum(ai_tokens)                                                         AS ai_tokens
FROM leads
GROUP BY 1
ORDER BY 1 DESC;
