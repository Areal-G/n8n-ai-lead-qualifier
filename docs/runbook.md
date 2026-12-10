# Runbook

All SQL runs in the leads database: `docker compose exec postgres psql -U n8n leads`.

## Alerts

| Slack message | Meaning | What to do |
| --- | --- | --- |
| `🔥 Hot lead: …` | Score ≥ `HOT_SCORE`, budget at or above the minimum | Call or reply; the lead already has the booking link |
| `👀 Please review: … (AI was unavailable)` | Claude failed twice; the lead was scored by the backup rules | Check the tier in HubSpot and correct it if needed. If this happens often, check the Anthropic status page and the key's usage limits |
| `⚠️ Leads 2/4: process lead failed at "HubSpot: upsert contact": …` | A run failed after the node's own retries | Click "open the run" to see the request. The lead is retried when its lease expires (10 min); to retry now, see "Replay" below |
| `☠️ Gave up on N lead(s) …` | A lead failed `MAX_ATTEMPTS` times | Fix the cause (usually an expired token or a missing HubSpot property), then revive the lead (below) |

## Replay

Re-run every lead that is stuck right now, without waiting for its lease to expire:

```bash
curl -X POST localhost:5678/webhook/lead-retry \
  -H "X-Webhook-Secret: $LEAD_WEBHOOK_SECRET" -H 'Content-Type: application/json' \
  -d '{"olderThanSeconds": 0}'
# -> {"retried":[12,15],"gaveUp":[]}
```

A replay is safe. Leads still held by a live run are skipped by the claim. A Slack alert or email that was already
sent is never sent again.

Revive dead leads after fixing the cause:

```sql
UPDATE leads SET status = 'received', attempts = 0, updated_at = now() WHERE status = 'dead' RETURNING id, email;
```

Then call the replay endpoint.

## Useful queries

```sql
-- Today at a glance
SELECT * FROM lead_funnel_daily LIMIT 7;

-- Stuck right now
SELECT id, email, status, attempts, claimed_at FROM leads
WHERE status NOT IN ('done', 'dead') AND updated_at < now() - interval '15 minutes';

-- Recent failures by node
SELECT node, count(*), max(created_at) AS last_seen, min(message) AS example
FROM workflow_errors WHERE created_at > now() - interval '7 days'
GROUP BY node ORDER BY 2 DESC;

-- Leads the AI could not score this week
SELECT id, email, tier, score FROM leads WHERE scored_by = 'rules' AND received_at > now() - interval '7 days';
```

## Data retention

Lead payloads contain personal data. A monthly job (or a scheduled n8n workflow) can anonymise old leads while keeping the numbers:

```sql
UPDATE leads
SET payload = jsonb_build_object('redacted', true), email = 'redacted+' || id || '@invalid', ai_summary = NULL
WHERE received_at < now() - interval '12 months' AND email NOT LIKE 'redacted+%';
```

n8n's own run history is pruned after 14 days (`EXECUTIONS_DATA_MAX_AGE=336` in `docker-compose.yml`).

## Rotating secrets

1. Change the value in `.env` (`LEAD_WEBHOOK_SECRET`, `ANTHROPIC_API_KEY`, `HUBSPOT_TOKEN`, `SMTP_PASSWORD`).
2. `docker compose up -d` (to load the new env), then `docker compose exec -T n8n sh /scripts/setup.sh`. Credentials are re-imported with the same ids, so the workflows pick them up without edits.
3. For the webhook secret, update the form sender at the same time. Requests with the old secret get `403`.
