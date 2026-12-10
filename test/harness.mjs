// Runs an n8n Code node's JavaScript outside n8n, with fake $input, $() and $env.
// The code comes from the built workflow JSON, so the tests check exactly what n8n runs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export function loadWorkflow(file) {
  return JSON.parse(readFileSync(join(root, 'workflows', file), 'utf8'));
}

export const DEFAULT_CONFIG = {
  companyName: 'Northwind Automation',
  offer: 'n8n workflows, CRM integrations and AI assistants',
  senderName: 'Sam',
  fromEmail: 'hello@northwind.example',
  bookingLink: 'https://cal.com/northwind/intro',
  model: 'claude-haiku-5-5',
  minBudget: 1000,
  hotScore: 75,
  warmScore: 45,
  hubspotPortalId: '123456',
  slackWebhookUrl: 'http://mock/slack/x',
};

export function runCodeNode(workflow, nodeName, inputJson, { nodes = {}, env = {} } = {}) {
  const n = workflow.nodes.find((x) => x.name === nodeName);
  if (!n) throw new Error(`no node named ${nodeName}`);
  const wrap = (list) => list.map((json) => ({ json }));
  const items = wrap(inputJson);
  const $input = { all: () => items, first: () => items[0] };
  const $ = (name) => {
    const list = name === 'Config' && !nodes.Config ? [DEFAULT_CONFIG] : nodes[name];
    if (!list) throw new Error(`test did not give data for node "${name}"`);
    const w = wrap(list);
    return { all: () => w, first: () => w[0] };
  };
  const fn = new Function('$input', '$', '$env', n.parameters.jsCode);
  return fn($input, $, env).map((i) => i.json);
}
