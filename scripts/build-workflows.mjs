// Builds the importable n8n workflow files in workflows/ from this script and the Code node sources in src/.
// Run: node scripts/build-workflows.mjs   (CI fails if the committed JSON differs from this output)
//
// Why generate the JSON? Workflow files are hard to review by hand: code sits in escaped strings and node ids
// change on every edit. Here the Code nodes live in src/*.js (linted, unit-tested), node ids are stable,
// and a diff of this file shows what really changed.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const code = (file) => readFileSync(join(root, 'src', file), 'utf8');

export const IDS = {
  intake: 'LeadIntake0000001',
  process: 'LeadProcess000001',
  retry: 'LeadRetry00000001',
  error: 'LeadErrorAlert001',
};

// ---------- helpers that write n8n node JSON ----------
const uuid = (seed) => {
  const h = createHash('sha1').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
function builder(workflowKey) {
  const node = (name, type, typeVersion, position, parameters, extra = {}) =>
    ({ id: uuid(`${workflowKey}/${name}`), name, type, typeVersion, position, parameters, ...extra });
  return {
    node,
    code: (name, position, jsCode, extra) => node(name, 'n8n-nodes-base.code', 2, position, { jsCode }, extra),
    sql: (name, position, query, params, extra = {}) => node(name, 'n8n-nodes-base.postgres', 2.9, position, {
      operation: 'executeQuery',
      query,
      options: params ? { queryReplacement: params } : {},
    }, { credentials: { postgres: { id: 'cred-postgres', name: 'Leads database' } }, ...extra }),
    note: (name, position, [width, height], content, color = 7) =>
      node(name, 'n8n-nodes-base.stickyNote', 1, position, { content, width, height, color }),
    respond: (name, position, responseCode, responseBody) => node(name, 'n8n-nodes-base.respondToWebhook', 1.1, position, {
      respondWith: 'json', responseBody, options: { responseCode },
    }),
  };
}
let condN = 0;
const condition = (leftValue, operation, rightValue = '', type = 'string') => ({
  id: uuid(`cond/${++condN}`),
  leftValue,
  rightValue,
  operator: ['true', 'false', 'notEmpty', 'empty'].includes(operation)
    ? { type, operation, singleValue: true }
    : { type, operation },
});
const all = (...list) => ({
  options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
  conditions: list,
  combinator: 'and',
});
const connect = (pairs) => {
  const c = {};
  for (const [from, to, output = 0] of pairs) {
    c[from] ??= { main: [] };
    while (c[from].main.length <= output) c[from].main.push([]);
    c[from].main[output].push({ node: to, type: 'main', index: 0 });
  }
  return c;
};
const workflow = (key, name, nodes, pairs, settings = {}) => ({
  id: IDS[key],
  name,
  nodes,
  connections: connect(pairs),
  settings: { executionOrder: 'v1', saveDataErrorExecution: 'all', saveDataSuccessExecution: 'all', ...settings },
  pinData: {},
  active: false,
  tags: [],
});

const CONFIG = [
  ['companyName', 'string', "={{ $env.COMPANY_NAME || 'Northwind Automation' }}"],
  ['offer', 'string', "={{ $env.COMPANY_OFFER || 'n8n workflows, CRM integrations and AI assistants for small businesses' }}"],
  ['senderName', 'string', "={{ $env.SENDER_NAME || 'Sam from Northwind' }}"],
  ['fromEmail', 'string', "={{ $env.FROM_EMAIL || 'hello@northwind.example' }}"],
  ['bookingLink', 'string', "={{ $env.BOOKING_LINK || 'https://cal.com/northwind/intro' }}"],
  ['model', 'string', "={{ $env.LEAD_AI_MODEL || 'claude-haiku-5-5' }}"],
  ['minBudget', 'number', '={{ Number($env.MIN_BUDGET || 1000) }}'],
  ['hotScore', 'number', '={{ Number($env.HOT_SCORE || 75) }}'],
  ['warmScore', 'number', '={{ Number($env.WARM_SCORE || 45) }}'],
  ['hubspotBaseUrl', 'string', "={{ $env.HUBSPOT_BASE_URL || 'https://api.hubapi.com' }}"],
  ['hubspotPortalId', 'string', "={{ $env.HUBSPOT_PORTAL_ID || '' }}"],
  ['slackWebhookUrl', 'string', "={{ $env.SLACK_WEBHOOK_URL || '' }}"],
  ['maxAttempts', 'number', '={{ Number($env.MAX_ATTEMPTS || 5) }}'],
  ['leaseMinutes', 'number', '={{ Number($env.LEASE_MINUTES || 10) }}'],
];
const configNode = (b, position) => b.node('Config', 'n8n-nodes-base.set', 3.4, position, {
  mode: 'manual',
  includeOtherFields: true,
  assignments: { assignments: CONFIG.map(([name, type, value]) => ({ id: uuid(`config/${name}`), name, type, value })) },
  options: {},
});
const slackPost = (b, name, position, url, body) => b.node(name, 'n8n-nodes-base.httpRequest', 4.2, position, {
  method: 'POST', url, sendBody: true, specifyBody: 'json', jsonBody: body, options: { timeout: 10000 },
}, { retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 });

// =====================================================================================================
// 1. Intake: answer the form in milliseconds; the slow work happens in "Process lead".
// =====================================================================================================
const bi = builder('intake');
const intake = workflow('intake', 'Leads 1/4: intake (validate, dedupe, accept)', [
  bi.note('About', [-40, -160], [1460, 140],
    '## Intake: answer fast, then hand over\nValidates the form, stores the lead once (the same email + message is a duplicate), answers **202 Accepted** and starts *Process lead* without waiting. The form never waits on Claude, HubSpot or SMTP.'),
  bi.node('Lead form', 'n8n-nodes-base.webhook', 2, [0, 120], {
    httpMethod: 'POST', path: 'lead', authentication: 'headerAuth', responseMode: 'responseNode', options: {},
  }, { webhookId: uuid('webhook/lead'), credentials: { httpHeaderAuth: { id: 'cred-webhook-secret', name: 'Lead form secret' } } }),
  bi.code('Validate lead', [220, 120], code('validate-lead.js')),
  bi.node('Route', 'n8n-nodes-base.switch', 3.2, [440, 120], {
    rules: {
      values: ['valid', 'invalid', 'bot'].map((key) => ({
        conditions: all(condition('={{ $json.route }}', 'equals', key)),
        renameOutput: true,
        outputKey: key,
      })),
    },
    options: {},
  }),
  bi.sql('Save lead once', [680, 0],
    `INSERT INTO leads (idem_key, email, source, payload)
VALUES (encode(sha256(convert_to(lower($1) || '|' || $2, 'UTF8')), 'hex'), lower($1), $3, $4::jsonb)
ON CONFLICT (idem_key) DO NOTHING
RETURNING id;`,
    '={{ [$json.lead.email, $json.lead.message, $json.lead.source, JSON.stringify($json.lead)] }}',
    { alwaysOutputData: true, notes: 'A unique key in Postgres makes this safe even when two identical requests arrive at the same moment.' }),
  bi.node('New lead?', 'n8n-nodes-base.if', 2.2, [900, 0], {
    conditions: all(condition('={{ $json.id }}', 'notEmpty', '', 'string')),
    options: {},
  }),
  bi.respond('202 Accepted', [1120, -100], 202, '={{ { ok: true, id: Number($json.id) } }}'),
  bi.node('Start processing', 'n8n-nodes-base.executeWorkflow', 1.1, [1340, -100], {
    source: 'database',
    workflowId: { __rl: true, value: IDS.process, mode: 'id' },
    mode: 'each',
    options: { waitForSubWorkflow: false },
  }),
  bi.respond('200 Duplicate', [1120, 100], 200, '={{ { ok: true, duplicate: true } }}'),
  bi.respond('422 Invalid', [680, 220], 422, '={{ { ok: false, errors: $json.errors } }}'),
  bi.respond('200 Bot (silent)', [680, 400], 200, '={{ { ok: true } }}'),
], [
  ['Lead form', 'Validate lead'],
  ['Validate lead', 'Route'],
  ['Route', 'Save lead once', 0],
  ['Route', '422 Invalid', 1],
  ['Route', '200 Bot (silent)', 2],
  ['Save lead once', 'New lead?'],
  ['New lead?', '202 Accepted', 0],
  ['New lead?', '200 Duplicate', 1],
  ['202 Accepted', 'Start processing'],
], { errorWorkflow: IDS.error });

// =====================================================================================================
// 2. Process lead: one lead id in, every side effect guarded so a retry never repeats it.
// =====================================================================================================
const bp = builder('process');
const LEAD = "$('Add HubSpot id').item.json";
const processLead = workflow('process', 'Leads 2/4: process lead (AI score, HubSpot, Slack, email)', [
  bp.note('About', [-40, -260], [2500, 160],
    '## Process one lead\n**Claim** the lead with a lease (a second run for the same lead gets nothing and stops) → **Claude** proposes a score, **code decides** the tier → **HubSpot** upsert by email → **Slack** for hot leads or when the AI was down → **reply email**.\nEvery step writes its result to Postgres. Slack and email check `alerted_at` / `replied_at` first, so a retry after a crash never alerts or emails twice.', 4),
  bp.node('Lead id', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, [0, 0], { inputSource: 'passthrough' }),
  configNode(bp, [220, 0]),
  bp.sql('Claim lead', [440, 0],
    `UPDATE leads
SET status = 'processing', attempts = attempts + 1, claimed_at = now(), updated_at = now()
WHERE id = $1
  AND attempts < $2
  AND (status = 'received'
       OR (status IN ('processing', 'synced') AND claimed_at < now() - make_interval(mins => $3)))
RETURNING id, payload, attempts, alerted_at, replied_at;`,
    '={{ [Number($json.id), $json.maxAttempts, $json.leaseMinutes] }}',
    { notes: 'No row back = another run holds the lease, or the lead is finished. The workflow then simply stops.' }),
  bp.code('Load lead', [660, 0], [
    '// Turns the claimed row into the shape the next nodes use.',
    'return $input.all().map((item, i) => ({',
    '  json: {',
    '    leadId: Number(item.json.id),',
    '    attempt: item.json.attempts,',
    '    alreadyAlerted: Boolean(item.json.alerted_at),',
    '    alreadyReplied: Boolean(item.json.replied_at),',
    '    lead: item.json.payload,',
    '  },',
    '  pairedItem: { item: i },',
    '}));',
  ].join('\n')),
  bp.code('Build AI request', [880, 0], code('build-ai-request.js')),
  bp.node('Claude: score lead', 'n8n-nodes-base.httpRequest', 4.2, [1100, 0], {
    method: 'POST',
    url: "={{ $env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com' }}/v1/messages",
    authentication: 'predefinedCredentialType',
    nodeCredentialType: 'anthropicApi',
    sendHeaders: true,
    headerParameters: { parameters: [{ name: 'anthropic-version', value: '2023-06-01' }] },
    sendBody: true,
    specifyBody: 'json',
    jsonBody: '={{ JSON.stringify($json.aiRequest) }}',
    options: { timeout: 30000 },
  }, {
    credentials: { anthropicApi: { id: 'cred-anthropic', name: 'Anthropic' } },
    retryOnFail: true, maxTries: 2, waitBetweenTries: 2000,
    onError: 'continueRegularOutput',
    notes: 'If Claude fails twice the lead still goes on: "Decide tier" scores it with backup rules and asks a person to review it.',
  }),
  bp.code('Decide tier', [1320, 0], code('decide-tier.js')),
  bp.node('HubSpot: upsert contact', 'n8n-nodes-base.httpRequest', 4.2, [1540, 0], {
    method: 'POST',
    url: "={{ $('Config').first().json.hubspotBaseUrl }}/crm/v3/objects/contacts/batch/upsert",
    authentication: 'predefinedCredentialType',
    nodeCredentialType: 'hubspotAppToken',
    sendBody: true,
    specifyBody: 'json',
    jsonBody: '={{ JSON.stringify({ inputs: [$json.hubspot] }) }}',
    options: { timeout: 20000 },
  }, {
    credentials: { hubspotAppToken: { id: 'cred-hubspot', name: 'HubSpot private app' } },
    retryOnFail: true, maxTries: 3, waitBetweenTries: 3000,
    notes: 'Upsert by email: safe to repeat, and a lead who writes twice stays one contact.',
  }),
  bp.code('Add HubSpot id', [1760, 0], [
    '// Puts the HubSpot contact id next to the decision (the Slack button links to the contact).',
    "const decided = $('Decide tier').all();",
    'return $input.all().map((item, i) => ({',
    '  json: { ...decided[i].json, hubspotContactId: item.json.results?.[0]?.id ?? null },',
    '  pairedItem: { item: i },',
    '}));',
  ].join('\n')),
  bp.sql('Save result', [1980, 0],
    `UPDATE leads
SET status = 'synced', score = $2, tier = $3, scored_by = $4, ai_summary = $5, ai_tokens = $6,
    hubspot_id = $7, updated_at = now()
WHERE id = $1;`,
    '={{ [$json.leadId, $json.score, $json.tier, $json.scoredBy, $json.summary, $json.aiTokens, $json.hubspotContactId] }}'),
  bp.node('Alert Slack?', 'n8n-nodes-base.if', 2.2, [2200, 0], {
    conditions: all(
      condition(`={{ ${LEAD}.notifySlack }}`, 'true', '', 'boolean'),
      condition(`={{ ${LEAD}.alreadyAlerted }}`, 'false', '', 'boolean'),
      condition("={{ $('Config').first().json.slackWebhookUrl }}", 'notEmpty'),
    ),
    options: {},
  }),
  bp.code('Slack message', [2420, -120], code('slack-message.js')),
  slackPost(bp, 'Slack: alert sales', [2640, -120], "={{ $('Config').first().json.slackWebhookUrl }}", '={{ JSON.stringify($json.slack) }}'),
  bp.sql('Mark alerted', [2860, -120], 'UPDATE leads SET alerted_at = now(), updated_at = now() WHERE id = $1;', `={{ [${LEAD}.leadId] }}`),
  bp.node('Send reply?', 'n8n-nodes-base.if', 2.2, [3080, 0], {
    conditions: all(
      condition(`={{ ${LEAD}.tier }}`, 'notEquals', 'spam'),
      condition(`={{ ${LEAD}.alreadyReplied }}`, 'false', '', 'boolean'),
    ),
    options: {},
  }),
  bp.node('Email: reply to lead', 'n8n-nodes-base.emailSend', 2.1, [3300, -120], {
    fromEmail: "={{ $('Config').first().json.senderName }} <{{ $('Config').first().json.fromEmail }}>",
    toEmail: `={{ ${LEAD}.reply.to }}`,
    subject: `={{ ${LEAD}.reply.subject }}`,
    emailFormat: 'both',
    text: `={{ ${LEAD}.reply.text }}`,
    html: `={{ ${LEAD}.reply.html }}`,
    options: { appendAttribution: false },
  }, { credentials: { smtp: { id: 'cred-smtp', name: 'SMTP' } }, retryOnFail: true, maxTries: 2 }),
  bp.sql('Mark replied', [3520, -120], 'UPDATE leads SET replied_at = now(), updated_at = now() WHERE id = $1;', `={{ [${LEAD}.leadId] }}`),
  bp.sql('Mark done', [3740, 0], "UPDATE leads SET status = 'done', done_at = now(), updated_at = now() WHERE id = $1;", `={{ [${LEAD}.leadId] }}`),
], [
  ['Lead id', 'Config'],
  ['Config', 'Claim lead'],
  ['Claim lead', 'Load lead'],
  ['Load lead', 'Build AI request'],
  ['Build AI request', 'Claude: score lead'],
  ['Claude: score lead', 'Decide tier'],
  ['Decide tier', 'HubSpot: upsert contact'],
  ['HubSpot: upsert contact', 'Add HubSpot id'],
  ['Add HubSpot id', 'Save result'],
  ['Save result', 'Alert Slack?'],
  ['Alert Slack?', 'Slack message', 0],
  ['Alert Slack?', 'Send reply?', 1],
  ['Slack message', 'Slack: alert sales'],
  ['Slack: alert sales', 'Mark alerted'],
  ['Mark alerted', 'Send reply?'],
  ['Send reply?', 'Email: reply to lead', 0],
  ['Send reply?', 'Mark done', 1],
  ['Email: reply to lead', 'Mark replied'],
  ['Mark replied', 'Mark done'],
], { errorWorkflow: IDS.error });

// =====================================================================================================
// 3. Retry: every 10 minutes (or on demand) re-run leads whose lease expired; give up after N attempts.
// =====================================================================================================
const br = builder('retry');
const retry = workflow('retry', 'Leads 3/4: retry stuck leads', [
  br.note('About', [-40, -300], [1560, 150],
    '## Retry stuck leads\nRuns every 10 minutes, or on demand: `POST /webhook/lead-retry` with `{"olderThanSeconds": 0}`.\nLeads past the attempt limit are marked **dead** and posted to Slack; the rest are re-run one at a time through *Process lead*.', 6),
  br.node('Every 10 minutes', 'n8n-nodes-base.scheduleTrigger', 1.2, [0, -80], {
    rule: { interval: [{ field: 'minutes', minutesInterval: 10 }] },
  }),
  br.node('Replay request', 'n8n-nodes-base.webhook', 2, [0, 120], {
    httpMethod: 'POST', path: 'lead-retry', authentication: 'headerAuth', responseMode: 'lastNode', options: {},
  }, { webhookId: uuid('webhook/lead-retry'), credentials: { httpHeaderAuth: { id: 'cred-webhook-secret', name: 'Lead form secret' } } }),
  configNode(br, [220, 20]),
  br.sql('Give up on leads', [440, 20],
    `UPDATE leads SET status = 'dead', updated_at = now()
WHERE status IN ('received', 'processing', 'synced') AND attempts >= $1
  AND (claimed_at IS NULL OR claimed_at < now() - make_interval(secs => $2))
RETURNING id, email, attempts;`,
    "={{ [$json.maxAttempts, $json.body?.olderThanSeconds ?? $json.leaseMinutes * 60] }}",
    { alwaysOutputData: true }),
  br.node('Any dead?', 'n8n-nodes-base.if', 2.2, [660, 20], {
    conditions: all(condition('={{ $json.id }}', 'notEmpty')),
    options: {},
  }),
  br.code('Dead-lead message', [880, -100], [
    '// One Slack message listing every lead we gave up on.',
    'const dead = $input.all().map((i) => i.json);',
    "const list = dead.map((d) => `#${d.id} ${d.email} (${d.attempts} attempts)`).join('\\n');",
    "return [{ json: { text: `☠️ Gave up on ${dead.length} lead(s) after repeated failures. Please handle them by hand:\\n${list}` } }];",
  ].join('\n')),
  slackPost(br, 'Slack: dead leads', [1100, -100], "={{ $('Config').first().json.slackWebhookUrl }}", '={{ JSON.stringify({ text: $json.text }) }}'),
  br.sql('Find stuck leads', [1320, 20],
    `SELECT id FROM leads
WHERE attempts < $1
  AND ((status = 'received' AND received_at < now() - make_interval(secs => $2))
    OR (status IN ('processing', 'synced') AND claimed_at < now() - make_interval(secs => $2)))
ORDER BY id
LIMIT 50;`,
    "={{ [$('Config').first().json.maxAttempts, $('Config').first().json.body?.olderThanSeconds ?? $('Config').first().json.leaseMinutes * 60] }}",
    { executeOnce: true, alwaysOutputData: true }),
  br.node('Has stuck leads?', 'n8n-nodes-base.if', 2.2, [1540, 20], {
    conditions: all(condition('={{ $json.id }}', 'notEmpty')),
    options: {},
  }),
  br.node('Re-run Process lead', 'n8n-nodes-base.executeWorkflow', 1.1, [1760, -80], {
    source: 'database',
    workflowId: { __rl: true, value: IDS.process, mode: 'id' },
    mode: 'each',
    options: { waitForSubWorkflow: true },
  }, { onError: 'continueRegularOutput', notes: 'One lead at a time; a failure does not stop the others.' }),
  br.code('Summary', [1980, 20], [
    '// What this run did (the reply to the replay webhook).',
    "const found = $('Find stuck leads').all().filter((i) => i.json.id);",
    "const dead = $('Give up on leads').all().filter((i) => i.json.id);",
    'return [{ json: { retried: found.map((i) => Number(i.json.id)), gaveUp: dead.map((i) => Number(i.json.id)) } }];',
  ].join('\n'), { executeOnce: true }),
], [
  ['Every 10 minutes', 'Config'],
  ['Replay request', 'Config'],
  ['Config', 'Give up on leads'],
  ['Give up on leads', 'Any dead?'],
  ['Any dead?', 'Dead-lead message', 0],
  ['Any dead?', 'Find stuck leads', 1],
  ['Dead-lead message', 'Slack: dead leads'],
  ['Slack: dead leads', 'Find stuck leads'],
  ['Find stuck leads', 'Has stuck leads?'],
  ['Has stuck leads?', 'Re-run Process lead', 0],
  ['Has stuck leads?', 'Summary', 1],
  ['Re-run Process lead', 'Summary'],
], { errorWorkflow: IDS.error });

// =====================================================================================================
// 4. Error alert: any failure in the three workflows above -> Slack + a row in workflow_errors.
// =====================================================================================================
const be = builder('error');
const errorAlert = workflow('error', 'Leads 4/4: error alert', [
  be.note('About', [-40, -200], [900, 130],
    '## Error alert\nCalled by n8n when any lead workflow fails. Logs the failure to `workflow_errors` and posts it to Slack with a link to the failed run. The lead itself is retried by *Retry stuck leads* when its lease expires.', 3),
  be.node('On workflow error', 'n8n-nodes-base.errorTrigger', 1, [0, 0], {}),
  be.code('Format alert', [220, 0], [
    "// Turns n8n's error data into one Slack line with a link to the failed run.",
    'const e = $input.first().json;',
    "const node = e.execution?.lastNodeExecuted || e.trigger?.node?.name || 'unknown node';",
    "const message = (e.execution?.error?.message || e.trigger?.error?.message || 'unknown error').slice(0, 500);",
    "const link = e.execution?.url ? `<${e.execution.url}|open the run>` : 'no run link';",
    'return [{ json: {',
    "  workflow: e.workflow?.name || 'unknown workflow',",
    '  node,',
    '  message,',
    "  executionId: String(e.execution?.id ?? ''),",
    "  text: `⚠️ ${e.workflow?.name || 'A workflow'} failed at \"${node}\": ${message} (${link})`,",
    "  slackWebhookUrl: $env.SLACK_WEBHOOK_URL || '',",
    '} }];',
  ].join('\n')),
  be.sql('Log error', [440, 0],
    'INSERT INTO workflow_errors (workflow, node, message, execution_id) VALUES ($1, $2, $3, $4);',
    '={{ [$json.workflow, $json.node, $json.message, $json.executionId] }}',
    { onError: 'continueRegularOutput' }),
  slackPost(be, 'Slack: alert ops', [660, 0], "={{ $('Format alert').item.json.slackWebhookUrl }}", "={{ JSON.stringify({ text: $('Format alert').item.json.text }) }}"),
], [
  ['On workflow error', 'Format alert'],
  ['Format alert', 'Log error'],
  ['Log error', 'Slack: alert ops'],
]);

// =====================================================================================================
// Canvas layout: node positions and the coloured section boxes behind them (sticky notes sized to their nodes).
// =====================================================================================================
const LAYOUT = {
  [IDS.intake]: {
    about: [0, 260, 560],
    nodes: {
      'Lead form': [0, 0], 'Validate lead': [200, 0], Route: [400, 0],
      'Save lead once': [720, -160], 'New lead?': [920, -160], '202 Accepted': [1120, -260], 'Start processing': [1320, -260], '200 Duplicate': [1120, -60],
      '422 Invalid': [720, 420], '200 Bot (silent)': [920, 420],
    },
    sections: [
      ['1 · Check the request', 5, 'Header secret, field rules, honeypot', ['Lead form', 'Validate lead', 'Route']],
      ['2 · Store once, answer 202, hand over', 4, 'Unique key in Postgres; processing runs async', ['Save lead once', 'New lead?', '202 Accepted', 'Start processing', '200 Duplicate']],
      ['Rejected: nothing stored', 3, '422 lists the problems; bots get a normal 200', ['422 Invalid', '200 Bot (silent)']],
    ],
  },
  [IDS.process]: {
    about: [0, 760, 560],
    nodes: {
      'Lead id': [0, 0], Config: [200, 0], 'Claim lead': [400, 0], 'Load lead': [600, 0],
      'Build AI request': [900, 0], 'Claude: score lead': [1100, 0], 'Decide tier': [1300, 0],
      'HubSpot: upsert contact': [0, 420], 'Add HubSpot id': [200, 420], 'Save result': [400, 420],
      'Alert Slack?': [700, 420], 'Slack message': [900, 420], 'Slack: alert sales': [1100, 420], 'Mark alerted': [1300, 420],
      'Send reply?': [700, 840], 'Email: reply to lead': [900, 840], 'Mark replied': [1100, 840], 'Mark done': [1300, 840],
    },
    sections: [
      ['1 · Claim the lead', 5, 'Atomic UPDATE with a lease; no row = stop', ['Lead id', 'Config', 'Claim lead', 'Load lead']],
      ['2 · Claude proposes, code decides', 6, 'Forced tool call; rules set the tier', ['Build AI request', 'Claude: score lead', 'Decide tier']],
      ['3 · Sync HubSpot, save the result', 4, 'Upsert by email: safe to repeat', ['HubSpot: upsert contact', 'Add HubSpot id', 'Save result']],
      ['4 · Alert Slack, at most once', 3, 'Hot leads, or AI down → review', ['Alert Slack?', 'Slack message', 'Slack: alert sales', 'Mark alerted']],
      ['5 · Reply by email, at most once', 2, 'Template + one checked AI sentence', ['Send reply?', 'Email: reply to lead', 'Mark replied', 'Mark done']],
    ],
  },
  [IDS.retry]: {
    about: [0, 300, 640],
    nodes: {
      'Every 10 minutes': [0, -100], 'Replay request': [0, 100], Config: [220, 0],
      'Give up on leads': [480, 0], 'Any dead?': [680, 0], 'Dead-lead message': [880, -160], 'Slack: dead leads': [1080, -160],
      'Find stuck leads': [1340, 0], 'Has stuck leads?': [1540, 0], 'Re-run Process lead': [1740, -100], Summary: [1940, 40],
    },
    sections: [
      ['Triggers', 7, 'Schedule, or on demand', ['Every 10 minutes', 'Replay request', 'Config']],
      ['1 · Give up after N attempts', 3, 'Marked dead and listed in Slack', ['Give up on leads', 'Any dead?', 'Dead-lead message', 'Slack: dead leads']],
      ['2 · Re-run expired leases', 5, 'One at a time; failures do not stop the rest', ['Find stuck leads', 'Has stuck leads?', 'Re-run Process lead', 'Summary']],
    ],
  },
  [IDS.error]: {
    about: [0, 240, 600],
    nodes: { 'On workflow error': [0, 0], 'Format alert': [200, 0], 'Log error': [400, 0], 'Slack: alert ops': [600, 0] },
    sections: [['Log and alert', 3, 'workflow_errors table + Slack with a link to the run', ['On workflow error', 'Format alert', 'Log error', 'Slack: alert ops']]],
  },
};

for (const wf of [intake, processLead, retry, errorAlert]) {
  const L = LAYOUT[wf.id];
  const b = builder(`${wf.id}-layout`);
  for (const n of wf.nodes) if (L.nodes[n.name]) n.position = L.nodes[n.name];
  const about = wf.nodes.find((n) => n.name === 'About');
  about.position = [L.about[0], L.about[1]];
  about.parameters = { ...about.parameters, width: L.about[2], height: 220, color: 7 };
  const boxes = L.sections.map(([title, color, sub, members]) => {
    const pts = members.map((m) => L.nodes[m]);
    const minX = Math.min(...pts.map((p) => p[0])), maxX = Math.max(...pts.map((p) => p[0]));
    const minY = Math.min(...pts.map((p) => p[1])), maxY = Math.max(...pts.map((p) => p[1]));
    return b.note(title, [minX - 60, minY - 130], [maxX - minX + 220, maxY - minY + 290], `## ${title}\n${sub}`, color);
  });
  wf.nodes = [...boxes, ...wf.nodes];
}

mkdirSync(join(root, 'workflows'), { recursive: true });
for (const [file, wf] of [['1-intake.json', intake], ['2-process-lead.json', processLead], ['3-retry-stuck-leads.json', retry], ['4-error-alert.json', errorAlert]]) {
  writeFileSync(join(root, 'workflows', file), JSON.stringify(wf, null, 2) + '\n');
}
console.log('built 4 workflows in workflows/');
