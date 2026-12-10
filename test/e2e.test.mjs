// End-to-end tests: real n8n 3 on Postgres, the real four workflows, stand-in Claude/HubSpot/Slack and a real
// SMTP inbox (Mailpit). Needs `docker compose up -d --wait` and scripts/setup.sh first.
// Run: npm run test:e2e   (inside the compose network, or with the URLs below pointing at localhost)
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const N8N = process.env.N8N_URL || 'http://localhost:5678';
const MOCK = process.env.MOCK_URL || 'http://localhost:4010';
const MAIL = process.env.MAILPIT_URL || 'http://localhost:8025';
const SECRET = process.env.LEAD_WEBHOOK_SECRET || 'change-me-to-a-long-random-string';
const db = new pg.Pool({ connectionString: process.env.LEADS_DB_URL || 'postgres://n8n:n8n-local-only@localhost:5432/leads' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(path, body, secret = SECRET) {
  const res = await fetch(`${N8N}/webhook/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-secret': secret },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const sendLead = (body, secret) => post('lead', body, secret);
const replay = () => post('lead-retry', { olderThanSeconds: 0 });

const row = async (id) => (await db.query('SELECT * FROM leads WHERE id = $1', [id])).rows[0];
async function waitFor(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const waitForStatus = (id, status) => waitFor(async () => {
  const r = await row(id);
  return r?.status === status ? r : null;
}, `lead ${id} to be ${status}`);

const calls = async () => (await fetch(`${MOCK}/__calls`)).json();
const callsTo = async (path) => (await calls()).filter((c) => c.path.startsWith(path));
const inbox = async () => (await (await fetch(`${MAIL}/api/v1/messages`)).json()).messages || [];
const emailText = async (id) => (await (await fetch(`${MAIL}/api/v1/message/${id}`)).json()).Text;

before(async () => { await db.query('SELECT 1'); });
after(async () => { await db.end(); });
beforeEach(async () => {
  // Settle anything a previous test left running, then start clean.
  await sleep(300);
  await db.query('TRUNCATE leads, workflow_errors RESTART IDENTITY');
  await fetch(`${MOCK}/__calls`, { method: 'DELETE' });
  await fetch(`${MAIL}/api/v1/messages`, { method: 'DELETE' });
});

const hot = {
  name: 'Maria Lopez', email: 'maria@brightdental.com', company: 'Bright Dental', phone: '+1 415 555 0134',
  budget: '$6,000', message: 'We need our booking form to create HubSpot deals and alert the front desk. Can you start next week?',
};

test('the form gets 202 in well under a second; the slow work happens afterwards', async () => {
  const t0 = Date.now();
  const r = await sendLead(hot);
  const ms = Date.now() - t0;
  assert.equal(r.status, 202);
  assert.equal(r.body.id, 1);
  assert.ok(ms < 1000, `answered in ${ms} ms`);
  const lead = await row(1);
  assert.ok(['received', 'processing', 'synced', 'done'].includes(lead.status));
  await waitForStatus(1, 'done'); // let it finish so it cannot leak into the next test
});

test('hot lead: scored, HubSpot, Slack, reply email; every step recorded in Postgres', async () => {
  const { body } = await sendLead(hot);
  const lead = await waitForStatus(body.id, 'done');
  assert.equal(lead.tier, 'hot');
  assert.equal(lead.scored_by, 'ai');
  assert.equal(lead.attempts, 1);
  assert.ok(lead.hubspot_id);
  assert.ok(lead.alerted_at && lead.replied_at && lead.done_at);

  const [ai] = await callsTo('/v1/messages');
  assert.equal(ai.headers['x-api-key'], 'set');
  assert.equal(ai.body.tool_choice.name, 'score_lead');

  const [hs] = await callsTo('/crm/v3/objects/contacts/batch/upsert');
  assert.equal(hs.headers.authorization, 'set');
  assert.equal(hs.body.inputs[0].id, 'maria@brightdental.com');
  assert.equal(hs.body.inputs[0].properties.ai_lead_tier, 'hot');

  const [slack] = await callsTo('/slack/');
  assert.match(slack.body.text, /^Hot lead: Maria Lopez/);
  assert.match(JSON.stringify(slack.body.blocks), new RegExp(`record/0-1/${lead.hubspot_id}`));

  const mail = await inbox();
  assert.equal(mail.length, 1);
  assert.equal(mail[0].To[0].Address, 'maria@brightdental.com');
  assert.match(await emailText(mail[0].ID), /cal\.com\/northwind\/intro/);
});

test('cold lead: no Slack, polite reply without the booking link', async () => {
  const { body } = await sendLead({ name: 'Tom', email: 'tom@gmail.com', message: 'Just curious what you do, maybe later this year.' });
  const lead = await waitForStatus(body.id, 'done');
  assert.equal(lead.tier, 'cold');
  assert.equal(lead.alerted_at, null);
  assert.equal((await callsTo('/slack/')).length, 0);
  const mail = await inbox();
  assert.equal(mail.length, 1);
  assert.doesNotMatch(await emailText(mail[0].ID), /cal\.com/);
});

test('spam: UNQUALIFIED in HubSpot, no email, no Slack', async () => {
  const { body } = await sendLead({ name: 'Best SEO', email: 'seo@links.example', message: 'Cheap SEO backlinks and guest post packages for your site!' });
  const lead = await waitForStatus(body.id, 'done');
  assert.equal(lead.tier, 'spam');
  assert.equal(lead.replied_at, null);
  const [hs] = await callsTo('/crm/v3/objects/contacts/batch/upsert');
  assert.equal(hs.body.inputs[0].properties.hs_lead_status, 'UNQUALIFIED');
  assert.equal((await callsTo('/slack/')).length, 0);
  assert.equal((await inbox()).length, 0);
});

test('invalid form: 422 with every problem listed; nothing stored', async () => {
  const r = await sendLead({ email: 'nope', message: 'hi' });
  assert.equal(r.status, 422);
  assert.deepEqual(r.body.errors, ['name is required', 'email is not valid', 'message must be at least 10 characters']);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM leads')).rows[0].n, 0);
});

test('honeypot filled: the bot gets a normal 200, nothing is stored or sent', async () => {
  const r = await sendLead({ ...hot, website_url_confirm: 'http://bot.example' });
  assert.equal(r.status, 200);
  await sleep(500);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM leads')).rows[0].n, 0);
  assert.equal((await calls()).length, 0);
});

test('wrong webhook secret: 403, nothing runs', async () => {
  const r = await sendLead(hot, 'wrong-secret');
  assert.equal(r.status, 403);
  assert.equal((await calls()).length, 0);
});

test('the same form sent twice at the same moment: one lead, one email', async () => {
  const [a, b] = await Promise.all([sendLead(hot), sendLead({ ...hot, email: ' MARIA@brightdental.com ' })]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 202]);
  assert.equal([a, b].find((r) => r.status === 200).body.duplicate, true);
  await waitForStatus([a, b].find((r) => r.status === 202).body.id, 'done');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM leads')).rows[0].n, 1);
  assert.equal((await inbox()).length, 1);
});

test('Claude down: retried, then backup rules; the lead is still saved, answered, and flagged in Slack for review', async () => {
  const { body } = await sendLead({ ...hot, message: 'FORCE_AI_ERROR ' + hot.message });
  const lead = await waitForStatus(body.id, 'done');
  assert.equal(lead.scored_by, 'rules');
  assert.equal((await callsTo('/v1/messages')).length, 2);
  const [slack] = await callsTo('/slack/');
  assert.match(slack.body.text, /^Please review: Maria Lopez/);
  assert.equal((await inbox()).length, 1);
});

test('HubSpot down: the run fails, ops get a Slack alert, the error is logged, the lead waits for a retry', async () => {
  const { body } = await sendLead({ ...hot, email: 'hubspot-down@brightdental.com' });
  const alert = await waitFor(async () => (await callsTo('/slack/')).find((c) => /failed at/.test(c.body.text || '')), 'the error alert', 30000);
  assert.match(alert.body.text, /HubSpot: upsert contact/);
  assert.equal((await callsTo('/crm/v3/objects/contacts/batch/upsert')).length, 3);
  const lead = await row(body.id);
  assert.equal(lead.status, 'processing');
  assert.equal(lead.attempts, 1);
  const errors = await waitFor(async () => (await db.query('SELECT * FROM workflow_errors')).rows[0], 'the workflow_errors row');
  assert.equal(errors.node, 'HubSpot: upsert contact');
});

test('replay: a lead that failed after the email is retried without a second email or Slack alert', async () => {
  // Simulate a crash after the side effects: the lead is stuck in "synced" with alert and reply already sent.
  const { rows: [{ id }] } = await db.query(`
    INSERT INTO leads (idem_key, email, payload, status, attempts, claimed_at, alerted_at, replied_at)
    VALUES ('k1', 'maria@brightdental.com', $1, 'synced', 1, now() - interval '1 hour', now(), now()) RETURNING id`,
  [JSON.stringify({ name: 'Maria Lopez', firstname: 'Maria', lastname: 'Lopez', email: 'maria@brightdental.com', emailDomain: 'brightdental.com', freeEmail: false, phone: '', company: 'Bright Dental', budget: 6000, message: hot.message, source: 'website' })]);

  const r = await replay();
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.retried, [Number(id)]);
  const lead = await waitForStatus(id, 'done');
  assert.equal(lead.attempts, 2);
  assert.equal((await callsTo('/slack/')).length, 0);
  assert.equal((await inbox()).length, 0);
});

test('a lead is processed by one run at a time: a fresh lease is never taken over', async () => {
  const { rows: [{ id }] } = await db.query(`
    INSERT INTO leads (idem_key, email, payload, status, attempts, claimed_at)
    VALUES ('k2', 'x@acme.example', '{}'::jsonb, 'processing', 1, now()) RETURNING id`);
  const r = await replay(); // a forced replay re-runs it, but "Claim lead" refuses while the lease is fresh
  assert.deepEqual(r.body.retried, [Number(id)]);
  const lead = await row(id);
  assert.equal(lead.attempts, 1);
  assert.equal(lead.status, 'processing');
  assert.equal((await calls()).length, 0, 'no AI, HubSpot, Slack or email for a lead someone else holds');
});

test('after the attempt limit the lead is marked dead and Slack lists it', async () => {
  const { rows: [{ id }] } = await db.query(`
    INSERT INTO leads (idem_key, email, payload, status, attempts, claimed_at)
    VALUES ('k3', 'stuck@acme.example', '{}'::jsonb, 'processing', 5, now() - interval '1 hour') RETURNING id`);
  const r = await replay();
  assert.deepEqual(r.body.gaveUp, [Number(id)]);
  assert.equal((await row(id)).status, 'dead');
  const [slack] = await callsTo('/slack/');
  assert.match(slack.body.text, /Gave up on 1 lead/);
  assert.match(slack.body.text, /stuck@acme\.example/);
});

test('the daily funnel view adds it all up', async () => {
  const a = await sendLead(hot);
  const b = await sendLead({ name: 'Tom', email: 'tom@gmail.com', message: 'Just curious what you do, maybe later this year.' });
  await waitForStatus(a.body.id, 'done');
  await waitForStatus(b.body.id, 'done');
  const { rows: [day] } = await db.query('SELECT * FROM lead_funnel_daily');
  assert.equal(Number(day.leads), 2);
  assert.equal(Number(day.hot), 1);
  assert.equal(Number(day.cold), 1);
  assert.ok(Number(day.median_seconds_to_done) < 10);
});
