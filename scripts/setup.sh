#!/bin/sh
# Runs inside the n8n container:  docker compose exec n8n sh /scripts/setup.sh
# 1. creates the five credentials from .env (n8n encrypts them on import)
# 2. imports the four workflows and publishes them, so the webhooks and the schedule are live
set -e

node -e '
const e = process.env;
const creds = [
  { id: "cred-webhook-secret", name: "Lead form secret", type: "httpHeaderAuth",
    data: { name: "X-Webhook-Secret", value: e.LEAD_WEBHOOK_SECRET } },
  { id: "cred-anthropic", name: "Anthropic", type: "anthropicApi",
    data: { apiKey: e.ANTHROPIC_API_KEY, url: e.ANTHROPIC_BASE_URL || "https://api.anthropic.com" } },
  { id: "cred-hubspot", name: "HubSpot private app", type: "hubspotAppToken",
    data: { appToken: e.HUBSPOT_TOKEN } },
  { id: "cred-postgres", name: "Leads database", type: "postgres",
    data: { host: "postgres", port: 5432, database: "leads", user: e.POSTGRES_USER, password: e.POSTGRES_PASSWORD, ssl: "disable" } },
  { id: "cred-smtp", name: "SMTP", type: "smtp",
    data: { host: e.SMTP_HOST, port: Number(e.SMTP_PORT || 587), user: e.SMTP_USER || "", password: e.SMTP_PASSWORD || "",
            secure: e.SMTP_SECURE === "true", disableStartTls: e.SMTP_HOST === "mailpit" } },
];
for (const c of creds) if (Object.values(c.data).some((v) => v === undefined)) { console.error("missing .env value for " + c.name); process.exit(1); }
require("fs").writeFileSync("/tmp/creds.json", JSON.stringify(creds));
'
# On a brand-new instance n8n creates its encryption key a moment after it reports healthy: retry until it exists.
for i in 1 2 3 4 5 6 7 8 9 10; do
  if n8n import:credentials --input=/tmp/creds.json 2>/tmp/import.log; then break; fi
  if [ "$i" = 10 ]; then cat /tmp/import.log; exit 1; fi
  sleep 3
done
rm -f /tmp/creds.json

n8n import:workflow --separate --input=/workflows
# n8n 3 only runs published workflows: webhooks, the schedule, sub-workflows and the error workflow.
for id in LeadErrorAlert001 LeadProcess000001 LeadRetry00000001 LeadIntake0000001; do
  n8n publish:workflow --id=$id
done

echo
echo "Done. The webhook is live at http://localhost:5678/webhook/lead (give n8n a few seconds)."
echo "Inbox: http://localhost:8025   Calls to the stand-in APIs: http://localhost:4010/__calls"
echo "Numbers: docker compose exec postgres psql -U n8n leads -c 'select * from lead_funnel_daily'"
