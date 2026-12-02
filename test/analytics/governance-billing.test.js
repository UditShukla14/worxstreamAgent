/**
 * Control Tower governance is its own AI app: own subscription, wallet, plans and usage, nothing billed to Nova.
 * Every database call is mocked.
 */
import { describe, it, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.WORXSTREAM_BASE_URL ||= 'http://localhost';

const { APP_KEYS, WALLET_APPS, appForAgentKey, ledgerAgentKeys } = await import('../../src/apps/registry.js');
const { GOVERNANCE_AGENT_KEYS } = await import('../../src/governance/agents/definitions.js');
const { checkAppAccess } = await import('../../src/apps/subscriptions.js');
const { defaultCreditUsd, defaultMarkup } = await import('../../src/apps/appWallet.js');
const { governanceCreditBlock, capExistingGovernanceCompanies } = await import('../../src/governance/billing/access.js');
const { agentScope, foldByApp, normalizeApp } = await import('../../src/analytics/adminQueries.js');
const { foldInvoiceDays } = await import('../../src/billing/usageInvoice.js');
const { DEFAULT_APP_PRICING } = await import('../../src/apps/pricing.js');
const { buildUsageAlert, alertRecipients } = await import('../../src/apps/alerts.js');
const { isAppCreditsKind } = await import('../../src/billing/stripe/appCheckout.js');
const { novaLedgerMatch } = await import('../../src/analytics/novaWallet.js');
const Subscription = (await import('../../src/apps/models/CompanyAppSubscription.js')).default;
const AppWallet = (await import('../../src/apps/models/CompanyAppWallet.js')).default;
const AppPlan = (await import('../../src/apps/models/AppPlan.js')).default;

const lean = (value) => ({ lean: async () => value });
afterEach(() => mock.restoreAll());

function withEnv(name, value, fn) {
  return async () => {
    const before = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
    try { await fn(); } finally { if (before === undefined) delete process.env[name]; else process.env[name] = before; }
  };
}

describe('governance app registry', () => {
  it('is a third app with its own wallet', () => {
    assert.deepEqual([...APP_KEYS], ['nova', 'raven', 'governance']);
    assert.deepEqual([...WALLET_APPS], ['raven', 'governance']);
  });
  it('owns every governance agent, so none of them is billed to Nova', () => {
    assert.deepEqual([...ledgerAgentKeys('governance')].sort(), [...GOVERNANCE_AGENT_KEYS].sort());
    for (const key of GOVERNANCE_AGENT_KEYS) assert.equal(appForAgentKey(key), 'governance');
    assert.equal(appForAgentKey('estimate'), 'nova');
    assert.equal(appForAgentKey('raven'), 'raven');
  });
  it('is accepted by the models', () => {
    for (const Model of [Subscription, AppWallet, AppPlan]) assert.ok(Model.schema.path('app').enumValues.includes('governance'));
  });
  it('has its own pricing, markup and default credit settings', withEnv('GOVERNANCE_DEFAULT_CREDIT_USD', '9', () => {
    assert.ok(DEFAULT_APP_PRICING.governance.typical_request_usd > 0);
    assert.equal(defaultCreditUsd('governance'), 9);
    assert.equal(defaultCreditUsd('raven'), 5);
  }));
  it('GOVERNANCE_MARKUP_RATE overrides the shared markup', withEnv('GOVERNANCE_MARKUP_RATE', '0.5', () => {
    assert.equal(defaultMarkup('governance'), 0.5);
  }));
  it('can be bought through Stripe', () => assert.equal(isAppCreditsKind('governance_credits'), true));
});

describe('governance access', () => {
  const sub = (status) => mock.method(Subscription, 'findOne', () => lean(status ? { status } : null));
  const wallet = (spent) => mock.method(AppWallet, 'findOne', () => lean({ company_id: 'c1', limits_enabled: true, free_allowance_micros: 5_000_000, purchased_credit_micros: 0, spent_micros: spent }));

  it('a company with no subscription is blocked and told to add credit', async () => {
    sub(null);
    const r = await checkAppAccess('c1', 'governance');
    assert.deepEqual([r.allowed, r.reason], [false, 'not_subscribed']);
    assert.match(r.message, /Control Tower/);
    assert.doesNotMatch(r.message, /mail/i);
  });
  it('an active subscription with credit is allowed', async () => {
    sub('active'); wallet(1_000_000);
    const r = await checkAppAccess('c1', 'governance');
    assert.deepEqual([r.allowed, r.remaining_usd], [true, 4]);
  });
  it('used-up credit blocks it', async () => {
    sub('active'); wallet(5_000_000);
    assert.equal((await checkAppAccess('c1', 'governance')).reason, 'exhausted');
  });
  it('the pipeline gate is empty when allowed and carries the reason when blocked', async () => {
    assert.equal(await governanceCreditBlock('c1', { check: async () => ({ allowed: true }) }), null);
    const blocked = await governanceCreditBlock('c1', { check: async () => ({ allowed: false, reason: 'exhausted', message: 'used up' }) });
    assert.deepEqual(blocked, { reason: 'exhausted', message: 'used up' });
  });
  it('the gate fails closed when access cannot be checked', async () => {
    const blocked = await governanceCreditBlock('c1', { check: async () => { throw new Error('db down'); } });
    assert.equal(blocked.reason, 'unavailable');
  });
  it('companies already running checks are subscribed and capped, others untouched', withEnv('GOVERNANCE_DEFAULT_CREDIT_USD', undefined, async () => {
    mock.method(Subscription, 'find', () => lean([{ company_id: 'paused', status: 'paused' }]));
    const added = mock.method(Subscription, 'updateOne', async () => ({}));
    const capped = [];
    const r = await capExistingGovernanceCompanies({ usageCompanyIds: async () => ['old', 'paused', '_unattributed'], provisionWallet: async (c, app) => { capped.push([c, app]); return true; } });
    assert.deepEqual(r, { capped: 1, subscribed: 1 });
    assert.equal(added.mock.callCount(), 1);
    assert.deepEqual(capped, [['old', 'governance']]);
  }));
});

describe('governance is kept out of Nova', () => {
  it('admin scopes', () => {
    assert.equal(normalizeApp('governance'), 'governance');
    assert.deepEqual(agentScope('governance'), { $in: ['aegis', 'vigil'] });
    assert.deepEqual(agentScope('nova'), { $nin: ['', 'raven', 'aegis', 'vigil'] });
  });
  it('by-app totals', () => {
    const row = (agent, billable) => ({ _id: agent, billable_usd: billable });
    const [nova, raven, gov] = foldByApp([row('estimate', 1), row('raven', 2), row('aegis', 3), row('vigil', 4)]);
    assert.deepEqual([nova.billable_usd, raven.billable_usd, gov.billable_usd], [1, 2, 7]);
  });
  it('usage invoices show it separately', () => {
    const { days, totals } = foldInvoiceDays([
      { date: '2026-12-01', agent_key: 'estimate', billable_micros: 1_000_000 },
      { date: '2026-12-01', agent_key: 'aegis', billable_micros: 2_000_000 },
    ]);
    assert.deepEqual([days[0].nova_usd, days[0].governance_usd, totals.total_usd], [1, 2, 3]);
  });
  it('Nova wallet reconcile skips rows debited from other wallets, but keeps old rows Nova really paid for', () => {
    assert.deepEqual(novaLedgerMatch('c1'), {
      company_id: 'c1',
      unattributed: { $ne: true },
      agent_key: { $ne: 'raven' },
      wallet_app: { $nin: ['raven', 'governance'] },
    });
  });
});

describe('governance credit alert', () => {
  it('names Control Tower and does not talk about mail', () => {
    const m = buildUsageAlert({ app: 'governance', companyId: 'c1', grantedUsd: 5, spentUsd: 4, remainingUsd: 1 });
    assert.match(m.subject, /Control Tower credit 80% used/);
    assert.doesNotMatch(m.body, /mail/i);
  });
  it('can go to its own address', withEnv('GOVERNANCE_ALERT_EMAIL', 'gov@x.com', () => {
    assert.deepEqual(alertRecipients('governance'), ['gov@x.com']);
  }));
});

describe("Nova's customer usage", async () => {
  const { subtractRows } = await import('../../src/analytics/queries.js');
  it('takes governance out of the all-agent rows and drops rows that were only governance', () => {
    const all = [{ date: '2026-12-01', user_id: '7', call_count: 3, total_tokens: 300, cost_usd: 3, billable_usd: 3.6 }, { date: '2026-12-01', user_id: 'governance', call_count: 1, total_tokens: 100, cost_usd: 1, billable_usd: 1.2 }];
    const gov = [{ date: '2026-12-01', user_id: '7', agent_key: 'aegis', call_count: 1, total_tokens: 100, cost_usd: 1, billable_usd: 1.2 }, { date: '2026-12-01', user_id: 'governance', agent_key: 'aegis', call_count: 1, total_tokens: 100, cost_usd: 1, billable_usd: 1.2 }];
    const left = subtractRows(all, gov);
    assert.equal(left.length, 1);
    assert.deepEqual([left[0].user_id, left[0].call_count, left[0].total_tokens, left[0].billable_usd], ['7', 2, 200, 2.4]);
  });
});
