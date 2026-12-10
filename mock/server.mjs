// Stand-ins for Claude, HubSpot and Slack, so the workflow runs (and its tests pass) with no accounts.
// Every request is recorded; GET /__calls returns them, DELETE /__calls clears them.
// Plain Node, no packages.
import http from 'node:http';

const PORT = Number(process.env.PORT || 4010);
const calls = [];
const contacts = new Map(); // email -> HubSpot-like contact

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({ _raw: raw }); }
    });
  });
}

// A rough, predictable "Claude": scores the lead text with keyword rules and answers in the same
// shape as the real Messages API when a tool is forced (a tool_use block with the tool's input).
function fakeScore(text) {
  const t = text.toLowerCase();
  let score = 30;
  const reasons = [];
  const budget = Number((t.match(/budget[^0-9$]*\$?\s?([0-9][0-9,]*)/) || [])[1]?.replace(/,/g, '') || 0);
  if (budget >= 5000) { score += 35; reasons.push(`Budget of $${budget} is above the minimum`); }
  else if (budget >= 1000) { score += 20; reasons.push(`Budget of $${budget} fits a small project`); }
  else if (budget > 0) { score -= 10; reasons.push(`Budget of $${budget} is low`); }
  else reasons.push('No budget given');
  if (/asap|this week|urgent|next week|by friday/.test(t)) { score += 15; reasons.push('Wants to start soon'); }
  if (/automat|n8n|crm|integration|workflow|api/.test(t)) { score += 10; reasons.push('Asks for work we do'); }
  if (/seo backlinks|crypto|casino|guest post/.test(t)) { score = 5; reasons.length = 0; reasons.push('Looks like spam'); }
  score = Math.max(0, Math.min(100, score));
  const intent = score >= 75 ? 'ready_to_buy' : score >= 45 ? 'researching' : score <= 10 ? 'spam' : 'not_a_fit';
  return {
    score,
    intent,
    reasons,
    summary: 'Lead summary written by the mock model.',
    reply_opening: 'Thanks for the clear brief on your automation project.',
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);

  if (url.pathname === '/__calls') {
    if (req.method === 'DELETE') { calls.length = 0; contacts.clear(); return send(res, 200, { ok: true }); }
    return send(res, 200, calls);
  }
  if (url.pathname === '/health') return send(res, 200, { ok: true });

  calls.push({ method: req.method, path: url.pathname, headers: { authorization: req.headers.authorization ? 'set' : 'missing', 'x-api-key': req.headers['x-api-key'] ? 'set' : 'missing' }, body });

  // Pass-through to the real Claude API (used by scripts/eval-leads.mjs): ANTHROPIC_BASE_URL=http://mock-apis:4010/real
  // The call is forwarded unchanged and its token usage is recorded, so the eval can report cost.
  if (req.method === 'POST' && url.pathname === '/real/v1/messages') {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': req.headers['x-api-key'] || '', 'anthropic-version': req.headers['anthropic-version'] || '2023-06-01' },
      body: JSON.stringify(body),
    });
    const answer = await r.json();
    calls.at(-1).usage = answer.usage;
    calls.at(-1).status = r.status;
    return send(res, r.status, answer);
  }

  // Claude Messages API
  if (req.method === 'POST' && url.pathname === '/v1/messages') {
    if (!req.headers['x-api-key']) return send(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'x-api-key header is required' } });
    const text = JSON.stringify(body.messages || '');
    if (text.includes('FORCE_AI_ERROR')) return send(res, 529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
    // Like the real API: current models reject sampling parameters.
    for (const k of ['temperature', 'top_p', 'top_k']) {
      if (k in body) return send(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: `\`${k}\` is deprecated for this model.` } });
    }
    const tool = body.tools?.[0];
    if (!tool) return send(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'mock expects a forced tool' } });
    return send(res, 200, {
      id: 'msg_mock', type: 'message', role: 'assistant', model: body.model,
      content: [{ type: 'tool_use', id: 'toolu_mock', name: tool.name, input: fakeScore(text) }],
      stop_reason: 'tool_use', usage: { input_tokens: 420, output_tokens: 90 },
    });
  }

  // HubSpot: batch upsert contacts by email
  if (req.method === 'POST' && url.pathname === '/crm/v3/objects/contacts/batch/upsert') {
    if (!req.headers.authorization?.startsWith('Bearer ')) return send(res, 401, { status: 'error', message: 'Authentication credentials not found.' });
    if (JSON.stringify(body).includes('hubspot-down')) return send(res, 503, { status: 'error', message: 'Service unavailable (forced by the mock)' });
    const results = (body.inputs || []).map((input) => {
      const existing = contacts.get(input.id);
      const id = existing?.id || String(100000 + contacts.size + 1);
      const contact = { id, properties: { ...(existing?.properties || {}), ...input.properties }, new: !existing };
      contacts.set(input.id, contact);
      return contact;
    });
    return send(res, 200, { status: 'COMPLETE', results });
  }

  // Slack incoming webhook
  if (req.method === 'POST' && url.pathname.startsWith('/slack/')) {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }

  send(res, 404, { error: `mock has no route for ${req.method} ${url.pathname}` });
});

server.listen(PORT, () => console.log(`mock APIs listening on :${PORT}`));
