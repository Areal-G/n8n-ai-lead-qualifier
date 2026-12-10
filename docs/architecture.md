# Architecture

## Workflows

| # | Workflow | Trigger | Job |
| --- | --- | --- | --- |
| 1 | Intake | `POST /webhook/lead` (header secret) | Validate, drop bots, store once, answer `202`, start #2 without waiting |
| 2 | Process lead | Called with `{ id }` by #1 or #3 | Claim the lead, score it, sync HubSpot, alert, reply, mark done |
| 3 | Retry stuck leads | Every 10 min, or `POST /webhook/lead-retry` | Mark leads past the attempt limit `dead` and alert; re-run leads whose lease expired |
| 4 | Error alert | n8n error workflow for #1–#3 | Insert into `workflow_errors`, post to Slack with a link to the failed run |

## Lead state machine

```mermaid
stateDiagram-v2
  [*] --> received: intake stores it (unique idem_key)
  received --> processing: claim (attempts + 1, claimed_at = now)
  processing --> synced: scored + HubSpot upsert saved
  synced --> done: Slack / email sent (each at most once)
  processing --> processing: lease expired → retry claims again
  synced --> processing: lease expired → retry claims again
  processing --> dead: attempts ≥ MAX_ATTEMPTS
  synced --> dead: attempts ≥ MAX_ATTEMPTS
  done --> [*]
  dead --> [*]: a person handles it (runbook)
```

The claim is a single atomic `UPDATE … RETURNING`:

```sql
UPDATE leads
SET status = 'processing', attempts = attempts + 1, claimed_at = now(), updated_at = now()
WHERE id = $1
  AND attempts < $max
  AND (status = 'received'
       OR (status IN ('processing', 'synced') AND claimed_at < now() - make_interval(mins => $lease)))
RETURNING id, payload, attempts, alerted_at, replied_at;
```

If no row comes back, another run holds the lease, the lead is finished, or it is out of attempts. The workflow then stops
with nothing to do. There are no advisory locks and nothing to clean up after a crash.

## Sequence: one hot lead

```mermaid
sequenceDiagram
  autonumber
  participant F as Form
  participant I as 1 · Intake
  participant DB as Postgres
  participant P as 2 · Process lead
  participant C as Claude
  participant H as HubSpot
  participant S as Slack
  participant M as SMTP

  F->>I: POST /webhook/lead
  I->>I: validate, honeypot
  I->>DB: INSERT … ON CONFLICT (idem_key) DO NOTHING RETURNING id
  I-->>F: 202 { id }
  I->>P: execute (no wait)
  P->>DB: claim lease
  P->>C: messages (tool_choice: score_lead)
  C-->>P: tool_use { score, intent, reasons, summary, reply_opening }
  P->>P: decide tier (rules), build email
  P->>H: batch upsert by email
  P->>DB: save score, tier, hubspot_id (status synced)
  P->>S: hot lead alert
  P->>DB: alerted_at = now()
  P->>M: reply email
  P->>DB: replied_at = now(), then status done
```

## Failure handling

| Failure | What happens |
| --- | --- |
| Invalid input | `422` with every problem listed; nothing stored |
| Bot (honeypot field filled) | `200` like a real submission; nothing stored |
| Same submission twice | The second gets `200 { duplicate: true }`; one lead, one email |
| Claude error or timeout | Retried once. Then the lead is scored by backup rules (`scored_by = 'rules'`), and Slack asks a person to review it |
| Malformed model output | Treated as a Claude error (backup rules). Scores are clamped to 0–100 |
| HubSpot / Slack / SMTP error | Retried in the node (3 / 3 / 2 tries). Then the run fails: error workflow → Slack + `workflow_errors`; the lead stays leased and is retried when the lease expires |
| n8n restarts mid-run | Same as above: the lease expires and the retry job picks the lead up |
| Repeated failure | After `MAX_ATTEMPTS` the lead becomes `dead` and is listed in Slack |

## Data model

```mermaid
erDiagram
  leads {
    bigserial id PK
    text idem_key UK "sha256(lower(email) | message)"
    text email
    text source
    jsonb payload "cleaned form fields"
    text status "received | processing | synced | done | dead"
    int attempts
    int score "0-100"
    text tier "hot | warm | cold | spam"
    text scored_by "ai | rules"
    text ai_summary
    int ai_tokens
    text hubspot_id
    timestamptz received_at
    timestamptz claimed_at "lease start"
    timestamptz alerted_at "Slack sent"
    timestamptz replied_at "email sent"
    timestamptz done_at
  }
  workflow_errors {
    bigserial id PK
    text workflow
    text node
    text message
    text execution_id
    timestamptz created_at
  }
```

`lead_funnel_daily` (a view) gives leads per day by tier, the number scored without AI, dead leads, the median seconds from form to done, and tokens used.

## Security notes

- The webhook needs a shared secret in `X-Webhook-Secret` (an n8n header-auth credential). Send it from a server or a form tool, never from browser code.
- Lead text reaches the model inside `<lead>` tags, and the system prompt treats it as untrusted data. Whatever the model returns is checked by code before it is used.
- The reply email is built from a fixed template. The model writes at most one opening sentence, which is rejected if it holds links, prices, numbers or HTML. All values are HTML-escaped.
- API keys live in n8n's encrypted credential store, imported from `.env`, which is git-ignored. The workflow JSON has no secrets.
