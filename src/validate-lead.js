// n8n Code node "Validate lead" (run once for all items).
// Cleans the form fields and decides where the lead goes next:
//   route = "valid"   -> scored by AI, saved to HubSpot
//   route = "invalid" -> answered with 422 and the list of problems
//   route = "bot"     -> the hidden honeypot field was filled; answered with a normal 200 so bots learn nothing
const FREE_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com', 'icloud.com',
  'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'mail.com', 'yandex.com',
]);

const clean = (v, max = 500) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

const out = [];
for (const item of $input.all()) {
  const b = item.json.body || {};
  const errors = [];

  const name = clean(b.name, 120);
  const email = clean(b.email, 254).toLowerCase();
  const company = clean(b.company, 160);
  const message = String(b.message ?? '').trim().slice(0, 5000);
  const phone = clean(b.phone, 40).replace(/[^\d+]/g, '');
  const budgetText = clean(b.budget, 40);
  const budgetNumber = Number(budgetText.replace(/[^0-9.]/g, ''));
  const budget = budgetText && Number.isFinite(budgetNumber) && budgetNumber > 0 ? budgetNumber : null;
  const source = clean(b.source || item.json.query?.utm_source || 'website', 60);

  if (!name) errors.push('name is required');
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) errors.push('email is not valid');
  if (message.length < 10) errors.push('message must be at least 10 characters');
  if (phone && phone.replace('+', '').length < 7) errors.push('phone number is too short');

  const isBot = clean(b.website_url_confirm) !== '';
  const domain = email.split('@')[1] || '';
  const [firstname, ...rest] = name.split(' ');

  out.push({
    json: {
      route: isBot ? 'bot' : errors.length ? 'invalid' : 'valid',
      errors,
      lead: {
        name,
        firstname,
        lastname: rest.join(' '),
        email,
        emailDomain: domain,
        freeEmail: FREE_MAIL.has(domain),
        phone,
        company,
        budget,
        message,
        source,
      },
      receivedAt: new Date().toISOString(),
    },
  });
}
return out;
