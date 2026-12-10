# n8n AI Lead Qualifier

[![CI](https://github.com/Areal-G/n8n-ai-lead-qualifier/actions/workflows/ci.yml/badge.svg)](https://github.com/Areal-G/n8n-ai-lead-qualifier/actions/workflows/ci.yml)
![n8n 3.5](https://img.shields.io/badge/n8n-3.5-EA4B71)
![Postgres 17](https://img.shields.io/badge/Postgres-17-336791)
![Claude](https://img.shields.io/badge/Claude-Haiku_5.5-D97757)

Speed-to-lead pipeline on n8n: every website lead is validated, stored once, scored by Claude, synced to HubSpot,
escalated to Slack when it is hot, and answered by email in seconds. It is built to survive retries, duplicate
submissions and outages of any of the services it calls.

![Process lead workflow in the n8n editor: claim, score, sync, alert, reply](docs/img/process-lead.png)

## What it does

- **Answers the form in ~70 ms** (`202 Accepted`) and does the slow work in a separate workflow, so the website never waits on an AI or CRM call.
- **Scores each lead with Claude** through a forced tool call (`score_lead`), so the answer always has the same shape. The lead text is fenced as data, and the model is told to ignore instructions inside it.
- **Code makes the final call, not the model.** Thresholds, the minimum budget and the spam rules are plain JavaScript that the sales team can read and the tests pin down. A lead under the minimum budget is never "hot", whatever the message says.
- **Keeps working when Claude is down.** After a retry it scores the lead with backup rules and asks a person in Slack to review it.
- **Upserts the contact in HubSpot** by email, so a lead who writes twice stays one contact.
- **Pings Slack for hot leads** with a button to the HubSpot record, and **replies to the lead** over SMTP. The AI's opening sentence is used only if it passes checks: no links, no prices, under 30 words.
- **Never does a side effect twice.** Duplicate submissions are caught by a unique key in Postgres. Each lead is claimed with a lease. Slack alerts and emails are recorded before a retry can repeat them.
- **Recovers on its own.** A retry job re-runs leads whose lease expired, gives up after 5 attempts and lists those leads in Slack. Every failure goes to Slack and to a `workflow_errors` table.

## Architecture

```mermaid
flowchart LR
  form([Website form]) -->|POST /webhook/lead<br/>X-Webhook-Secret| intake

  subgraph n8n["n8n 3 (Postgres-backed)"]
    intake["1 · Intake<br/>validate · dedupe · 202"]
    process["2 · Process lead<br/>claim → score → sync → notify"]
    retry["3 · Retry stuck leads<br/>every 10 min · POST /webhook/lead-retry"]
    errors["4 · Error alert"]
    intake -- "async, by lead id" --> process
    retry -- "lease expired" --> process
    process -. "on failure" .-> errors
  end

  intake <--> db[(Postgres<br/>leads · workflow_errors)]
  process <--> db
  retry <--> db
  errors --> db
  process --> claude[Claude Messages API]
  process --> hubspot[HubSpot CRM]
  process --> slack[Slack]
  process --> smtp[SMTP]
  errors --> slack
```

<table><tr>
<td><a href="docs/img/intake.png"><img src="docs/img/intake.png" alt="Intake workflow"></a><br><sub>1 · Intake</sub></td>
<td><a href="docs/img/retry.png"><img src="docs/img/retry.png" alt="Retry workflow"></a><br><sub>3 · Retry stuck leads</sub></td>
<td><a href="docs/img/error.png"><img src="docs/img/error.png" alt="Error workflow"></a><br><sub>4 · Error alert</sub></td>
</tr></table>

A lead moves through `received → processing → synced → done`. If a run crashes, the lead keeps its `processing`
status until the 10-minute lease runs out, and then the retry job takes it again. [docs/architecture.md](docs/architecture.md)
explains the state machine, the sequence and the data model.

## Results

Measured on a laptop (Docker Desktop, n8n 3.5.6, Postgres 17) against the bundled stand-in services, with `npm run eval` on the 12 leads in [samples/leads.json](samples/leads.json):

| Metric | Result |
| --- | --- |
| Time to answer the form (`202`) | median **70 ms**, slowest 106 ms |
| Form → scored, in HubSpot, alerted, emailed | median **0.15 s**, slowest 0.26 s (stand-in Claude) |
| Unit tests (Code nodes) | **17** passing |
| End-to-end tests (real n8n, real workflows) | **14** passing, including concurrency, outages and replays |

**With the real Claude API** (`claude-haiku-5-5`, same 12 leads, two runs; details in
[docs/eval-real-claude.md](docs/eval-real-claude.md)):

| Metric | Result |
| --- | --- |
| Tier accuracy | **9/12**; the 3 misses are "interested, not yet buying" leads scored 38–42, just under `WARM_SCORE=45` |
| Prompt injection inside the message | ignored, scored as spam |
| Form → scored, in HubSpot, alerted, emailed | median **2.3 s** |
| Cost | about **$0.0003 per lead** (960 input + 320 output tokens) |

To measure on your own past leads, put them in `samples/leads.json` and follow `docker-compose.eval-real.yml`.

## Design decisions

| Decision | Why |
| --- | --- |
| **Accept, then process** (intake answers `202`, a sub-workflow does the work) | Speed-to-lead and the form's UX should not depend on three external APIs. It also gives every lead a durable record before anything can fail. |
| **Idempotency key in Postgres** (`sha256(email | message)`, `UNIQUE`, `ON CONFLICT DO NOTHING`) | Forms get double-submitted and webhooks get re-sent. A database constraint is the only check that holds when two requests arrive at the same moment, and there is an e2e test for exactly that. |
| **Lease-based claim** (`UPDATE … WHERE status … AND claimed_at < now() - lease RETURNING`) | It is an atomic claim. Two runs can never process the same lead, and a crashed run frees the lead by timing out, with no locks left behind. |
| **Side effects recorded per step** (`alerted_at`, `replied_at`) | A retry after a crash repeats only what has not happened yet. HubSpot is an upsert, so it is safe to repeat. Slack and email are not, so they are guarded. |
| **LLM proposes, code decides** | Model output is a proposal checked against business rules. Prompt injection can at most change a score inside the guardrails; it cannot unlock "hot" for a small budget, add a link to the email or skip validation. |
| **Forced tool use instead of "reply in JSON"** | A forced tool call gives a fixed schema with no parsing heuristics, and the model cannot drift into prose. |
| **HTTP Request nodes with n8n's built-in Anthropic and HubSpot credentials** | Base URLs come from config, so the whole flow runs against stand-ins in CI. Keys stay in n8n's encrypted credential store, not in the workflow JSON. |
| **Workflows generated from code** ([scripts/build-workflows.mjs](scripts/build-workflows.mjs)) | Code nodes live in `src/*.js` and are unit-tested exactly as n8n runs them. Node ids are stable, diffs are readable, and CI fails if the committed JSON drifts from the source. |
| **n8n on Postgres, not SQLite** | It matches a production deployment (queue mode needs it) and keeps one backup story for n8n and the lead data. |

## Quick start

Needs Docker. No accounts or API keys: Claude, HubSpot and Slack are replaced by a small stand-in server, and email goes to a local inbox.

```bash
cp .env.example .env
docker compose up -d --wait && docker compose exec -T n8n sh /scripts/setup.sh
curl -X POST localhost:5678/webhook/lead -H 'Content-Type: application/json' \
  -H 'X-Webhook-Secret: change-me-to-a-long-random-string' \
  -d '{"name":"Maria Lopez","email":"maria@brightdental.com","company":"Bright Dental","budget":"$6,000","message":"Our booking form should create HubSpot deals and alert the front desk. Can you start next week?"}'
```

Then look at:

- `http://localhost:8025`: the reply email, in Mailpit.
- `http://localhost:4010/__calls`: what was sent to Claude, HubSpot and Slack.
- `http://localhost:5678`: the workflows and their runs in the n8n editor.
- The lead itself: `docker compose exec postgres psql -U n8n leads -c 'select id, status, score, tier, scored_by from leads'`

## Configuration

All settings come from `.env` (see [.env.example](.env.example)). The `Config` node reads them, so nothing is hard-coded in the workflows.

| Variable | Default | Meaning |
| --- | --- | --- |
| `COMPANY_NAME`, `COMPANY_OFFER` | Northwind Automation, … | Used in the scoring prompt and the email |
| `SENDER_NAME`, `FROM_EMAIL`, `BOOKING_LINK` | | Reply email; hot leads get the booking link |
| `MIN_BUDGET` | `1000` | Below this a lead is never hot |
| `HOT_SCORE`, `WARM_SCORE` | `75`, `45` | Tier thresholds on the 0–100 score |
| `LEAD_AI_MODEL` | `claude-haiku-5-5` | Any Claude model id |
| `MAX_ATTEMPTS`, `LEASE_MINUTES` | `5`, `10` | Retry limit and lease length |
| `LEAD_WEBHOOK_SECRET` | | Required in the `X-Webhook-Secret` header |
| `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` | stand-in | Claude |
| `HUBSPOT_BASE_URL`, `HUBSPOT_TOKEN`, `HUBSPOT_PORTAL_ID` | stand-in | HubSpot private app (contacts read/write) |
| `SLACK_WEBHOOK_URL` | stand-in | Slack incoming webhook |
| `SMTP_*` | Mailpit | Any SMTP provider |

## Run against real services

1. In `.env`, set `ANTHROPIC_BASE_URL=https://api.anthropic.com` with your key, `HUBSPOT_BASE_URL=https://api.hubapi.com` with a private-app token, and a real Slack webhook and SMTP account.
2. In HubSpot, create the three contact properties `ai_lead_score` (number), `ai_lead_tier` (single-line text) and `ai_lead_summary` (multi-line text).
3. Run `scripts/setup.sh` again. It re-imports the credentials from `.env`.
4. Put n8n behind HTTPS (set `WEBHOOK_URL`, and remove `N8N_SECURE_COOKIE=false`). Point your form, or a form tool such as Typeform, Tally or Webflow, at `/webhook/lead` with the secret header. Send the secret from a server or the form tool, never from browser JavaScript.

## Tests

```bash
npm ci
npm test                                     # 16 unit tests: the Code nodes, run outside n8n
docker compose --profile test run --rm tests # 14 end-to-end tests against the running stack
docker compose --profile test run --rm tests npm run eval   # the sample leads, with timings
```

The end-to-end suite covers the hot, cold and spam paths, a 422 for invalid input, the honeypot and a wrong secret. It
also covers two identical requests at the same moment, Claude being down (backup rules and a review alert), HubSpot
being down (an alert, the error logged and the lead left for retry), and a replay after a crash that must not email
twice. Finally it covers the lease protection, the attempt limit and the daily funnel view. CI runs all of it on every
push.

## Project layout

```
db/init.sql                  leads + workflow_errors tables, lead_funnel_daily view
src/*.js                     Code node sources (validate, AI request, decide tier, Slack message)
scripts/build-workflows.mjs  generates workflows/*.json from src/ and the node graph
scripts/setup.sh             imports credentials from .env, imports and publishes the workflows
scripts/eval-leads.mjs       runs samples/leads.json through the stack and reports tiers and timings
workflows/                   importable n8n workflows (generated, committed)
mock/server.mjs              stand-in Claude, HubSpot and Slack APIs that record every call
test/                        unit tests (harness runs Code nodes outside n8n) and e2e tests
docs/                        architecture, runbook
```

## Limits and trade-offs

- Scoring quality depends on the prompt and your definition of a good lead. Tune `COMPANY_OFFER`, the thresholds and the rules in `src/decide-tier.js`, then re-run `npm run eval` on real past leads.
- After a crash between the HubSpot upsert and `Save result`, the retry calls Claude again. That costs one extra model call; it never duplicates an email or an alert.
- This compose file runs a single n8n process. For high volume, run n8n in queue mode with Redis workers. The claim and lease design already allows several workers to process leads in parallel.
- Personal data (name, email, message) is stored in Postgres. Set a retention policy that fits your privacy rules; [docs/runbook.md](docs/runbook.md) has the SQL.

## License

MIT, see [LICENSE](LICENSE).
