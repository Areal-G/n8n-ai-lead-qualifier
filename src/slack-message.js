// n8n Code node "Slack message" (run once for all items).
// Builds the Slack Block Kit message for a hot lead, or for a lead the AI could not score.
const config = $('Config').first().json;

// The lead data comes from "Add HubSpot id" (the node before this one only saved it to Postgres).
const leads = $('Add HubSpot id').all();

const out = [];
for (const [i] of $input.all().entries()) {
  const d = leads[i].json;
  const l = d.lead;
  const contactId = d.hubspotContactId;
  const review = d.scoredBy !== 'ai'; // backup rules scored it: a person should check, whatever the tier
  const lines = [
    `*${l.name}*${l.company ? ` · ${l.company}` : ''} · ${l.email}${l.phone ? ` · ${l.phone}` : ''}`,
    `*Score:* ${d.score}/100 (${d.scoredBy === 'ai' ? 'AI' : 'backup rules'})${l.budget ? ` · *Budget:* $${l.budget}` : ''} · *Source:* ${l.source}`,
    `*Why:* ${d.reasons.join('; ')}`,
    `> ${l.message.slice(0, 400)}${l.message.length > 400 ? '…' : ''}`,
  ];
  const blocks = [
    { type: 'header', text: { type: 'plain_text', text: (review ? `👀 Please review: ${l.name} (AI was unavailable)` : `🔥 Hot lead: ${l.name}`).slice(0, 150) } },
    { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } },
  ];
  if (contactId && config.hubspotPortalId) {
    blocks.push({
      type: 'actions',
      elements: [{
        type: 'button',
        text: { type: 'plain_text', text: 'Open in HubSpot' },
        url: `https://app.hubspot.com/contacts/${config.hubspotPortalId}/record/0-1/${contactId}`,
      }],
    });
  }
  const text = review ? `Please review: ${l.name} (AI was unavailable, backup score ${d.score}/100)` : `Hot lead: ${l.name} (${d.score}/100)`;
  out.push({ json: { ...d, slack: { text, blocks } } });
}
return out;
