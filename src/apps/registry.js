/**
 * The AI apps a company can subscribe to. Each app is billed on its own wallet and paid for separately.
 *
 *  - nova       : the chat coworker (Scribe schedules run on it). Its wallet is the original Nova wallet (analytics/novaWallet.js).
 *  - raven      : the mail agent (mail-agent-backend) that summarises and files incoming mail.
 *  - governance : Control Tower's agents (governance/agents) that check business events against policies and rules.
 *
 * Raven and governance use app wallets (apps/appWallet.js). Usage rows stay in one ledger (llm_usage_events /
 * llm_usage_daily); the app of a row is derived from its agent_key.
 */
import { GOVERNANCE_AGENT_KEYS } from '../governance/agents/definitions.js';

export const APPS = Object.freeze({
  nova: { key: 'nova', name: 'Nova', description: 'AI coworker: chat, reports, scheduled tasks', agentKeys: [] },
  raven: { key: 'raven', name: 'Raven', description: 'Mail agent: summaries, categories, priority and sentiment', agentKeys: ['raven'] },
  governance: { key: 'governance', name: 'Control Tower', description: 'Governance agents: policy and rule checks on business events', agentKeys: [...GOVERNANCE_AGENT_KEYS] },
});

/** Settings of the apps that have an app wallet. `envPrefix` names their _MARKUP_RATE, _DEFAULT_CREDIT_USD and _ALERT_EMAIL variables. */
export const APP_SETTINGS = Object.freeze({
  raven: {
    envPrefix: 'RAVEN',
    addCredit: 'Add credits to start using Raven. Your mail keeps working as normal.',
    whenEmpty: 'stops analysing mail',
  },
  governance: {
    envPrefix: 'GOVERNANCE',
    addCredit: 'Add credits to start using Control Tower checks.',
    whenEmpty: 'stops checking business events',
  },
});

export const APP_KEYS = Object.freeze(Object.keys(APPS));
export const WALLET_APPS = Object.freeze(Object.keys(APP_SETTINGS));
export const SUBSCRIPTION_STATUSES = Object.freeze(['active', 'paused', 'off']);

/** The ledger agent keys of an app (Nova has none of its own: it is everything the others do not claim). */
export const ledgerAgentKeys = (app) => APPS[app]?.agentKeys ?? [];
/** Every agent key that is billed to an app other than Nova. */
export const NON_NOVA_AGENT_KEYS = Object.freeze(WALLET_APPS.flatMap((app) => ledgerAgentKeys(app)));

/** Which app a ledger row belongs to. Everything that is not a dedicated app agent is Nova. */
export function appForAgentKey(agentKey) {
  const key = String(agentKey || '').trim();
  return WALLET_APPS.find((app) => ledgerAgentKeys(app).includes(key)) ?? 'nova';
}

export const isAppKey = (value) => APP_KEYS.includes(String(value || ''));
