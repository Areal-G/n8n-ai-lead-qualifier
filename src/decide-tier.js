// n8n Code node "Decide tier" (run once for all items).
// The AI proposes a score; this code makes the final call with fixed rules the sales team can read:
//   - no usable AI answer   -> simple rule score, marked for a human to look at
//   - budget under minimum  -> never "hot", however keen the message sounds
//   - intent "spam"         -> no reply email, marked UNQUALIFIED in HubSpot
// Slack: hot leads, and any lead the AI could not score (so a person checks it).
// It also builds the reply email, using the AI's opening line only if it passes the checks below.
const config = $('Config').first().json;
const sources = $('Build AI request').all();

function ruleScore(lead) {
  let score = 35;
  if (lead.budget >= config.minBudget * 5) score += 30;
  else if (lead.budget >= config.minBudget) score += 20;
  if (!lead.freeEmail) score += 10;
  if (lead.company) score += 5;
  if (lead.message.length > 200) score += 5;
  return Math.min(score, 85);
}

function safeOpening(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  const words = s.split(' ').length;
  const bad = /https?:|www\.|@|\$|€|£|\d{2,}|guarantee|discount|free of charge|<|>/i.test(s);
  return s && words <= 30 && !bad ? s : null;
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const out = [];
$input.all().forEach((item, i) => {
  const base = sources[i].json;
  const lead = base.lead;
  const toolUse = (item.json.content || []).find((c) => c.type === 'tool_use' && c.name === 'score_lead');
  const ai = toolUse?.input;
  const aiOk = ai && Number.isFinite(Number(ai.score));

  let score = aiOk ? Math.round(Math.max(0, Math.min(100, Number(ai.score)))) : ruleScore(lead);
  const reasons = aiOk && Array.isArray(ai.reasons) ? ai.reasons.slice(0, 4).map(String) : ['AI was not available: scored with the backup rules'];
  const intent = aiOk ? ai.intent : 'unknown';

  let tier = score >= config.hotScore ? 'hot' : score >= config.warmScore ? 'warm' : 'cold';
  if (tier === 'hot' && lead.budget !== null && lead.budget < config.minBudget) {
    tier = 'warm';
    reasons.push(`Budget $${lead.budget} is under the $${config.minBudget} minimum, so not marked hot`);
  }
  if (intent === 'spam') tier = 'spam';

  const opening = safeOpening(ai?.reply_opening) || `Thanks for getting in touch about your project.`;
  const nextStep = tier === 'hot'
    ? `The quickest next step is a short call: pick a time that suits you here: ${config.bookingLink}`
    : `We will read your message properly and get back to you within one working day.`;
  const text = `Hi ${lead.firstname},\n\n${opening}\n\n${nextStep}\n\n${config.senderName}\n${config.companyName}`;

  out.push({
    json: {
      leadId: base.leadId,
      alreadyAlerted: Boolean(base.alreadyAlerted),
      alreadyReplied: Boolean(base.alreadyReplied),
      lead,
      score,
      tier,
      intent,
      reasons,
      summary: aiOk ? String(ai.summary || '') : 'Scored by backup rules (AI unavailable).',
      scoredBy: aiOk ? 'ai' : 'rules',
      needsReview: !aiOk,
      notifySlack: tier === 'hot' || (!aiOk && tier !== 'spam'),
      aiTokens: item.json.usage ? item.json.usage.input_tokens + item.json.usage.output_tokens : 0,
      hubspot: {
        idProperty: 'email',
        id: lead.email,
        properties: {
          email: lead.email,
          firstname: lead.firstname,
          lastname: lead.lastname,
          phone: lead.phone,
          company: lead.company,
          message: lead.message,
          hs_lead_status: tier === 'spam' ? 'UNQUALIFIED' : 'NEW',
          ai_lead_score: String(score),
          ai_lead_tier: tier,
          ai_lead_summary: aiOk ? String(ai.summary || '').slice(0, 500) : 'Scored by backup rules (AI unavailable).',
        },
      },
      reply: tier === 'spam' ? null : {
        to: lead.email,
        subject: tier === 'hot' ? `Your project: next step` : `Thanks for your message`,
        text,
        html: text.split('\n').map((line) => (line ? `<p>${escapeHtml(line)}</p>` : '')).join(''),
      },
    },
    pairedItem: { item: i },
  });
});
return out;
