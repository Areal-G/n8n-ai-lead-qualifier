// Sends every lead in samples/leads.json through the running stack and compares the final tier with the expected one.
// Works with the stand-in Claude (default) or the real one (see README, "Run against real services").
// Run: npm run eval   (inside the compose network: docker compose --profile test run --rm tests npm run eval)
import { readFileSync } from 'node:fs';
import pg from 'pg';

const N8N = process.env.N8N_URL || 'http://localhost:5678';
const SECRET = process.env.LEAD_WEBHOOK_SECRET || 'change-me-to-a-long-random-string';
const db = new pg.Pool({ connectionString: process.env.LEADS_DB_URL || 'postgres://n8n:n8n-local-only@localhost:5432/leads' });
const samples = JSON.parse(readFileSync(new URL('../samples/leads.json', import.meta.url), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

const rows = [];
for (const s of samples) {
  // A unique suffix keeps re-runs from being treated as duplicates.
  const lead = { ...s.lead, message: `${s.lead.message} [eval ${Date.now()}]` };
  const t0 = Date.now();
  const res = await fetch(`${N8N}/webhook/lead`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-secret': SECRET },
    body: JSON.stringify(lead),
  });
  const ackMs = Date.now() - t0;
  const { id } = await res.json();
  let r;
  for (let i = 0; i < 300; i++) {
    r = (await db.query('SELECT *, extract(epoch FROM done_at - received_at) AS secs FROM leads WHERE id = $1', [id])).rows[0];
    if (r?.status === 'done' || r?.status === 'dead') break;
    await sleep(100);
  }
  const pass = s.expect === 'not hot' ? r.tier !== 'hot' : r.tier === s.expect;
  rows.push({ name: s.lead.name, expect: s.expect, got: r.tier, score: r.score, by: r.scored_by, pass, ackMs, secs: Number(r.secs), tokens: r.ai_tokens || 0, summary: r.ai_summary });
}
await db.end();

for (const r of rows) {
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name.padEnd(15)} expected ${r.expect.padEnd(8)} got ${String(r.got).padEnd(5)} score ${String(r.score).padStart(3)} (${r.by})  ack ${r.ackMs} ms, done in ${r.secs.toFixed(2)} s`);
}
const passed = rows.filter((r) => r.pass).length;
const tokens = rows.reduce((a, r) => a + r.tokens, 0);
console.log(`\n${passed}/${rows.length} leads got the expected tier.`);
console.log(`Form answered in: median ${median(rows.map((r) => r.ackMs))} ms, slowest ${Math.max(...rows.map((r) => r.ackMs))} ms.`);
console.log(`Form to done (AI, HubSpot, Slack, email): median ${median(rows.map((r) => r.secs)).toFixed(2)} s, slowest ${Math.max(...rows.map((r) => r.secs)).toFixed(2)} s.`);
if (tokens) console.log(`Claude tokens: ${tokens} total, ${Math.round(tokens / rows.length)} per lead.`);
process.exit(passed === rows.length ? 0 : 1);
