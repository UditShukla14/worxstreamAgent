/**
 * Hub overview: for each AI app, who has it, what it used and what is left, so one dashboard can run both.
 */
import LlmUsageDaily from '../analytics/models/LlmUsageDaily.js';
import { parseDateRange } from '../analytics/queries.js';
import { listWallets as listNovaWallets } from '../analytics/novaWallet.js';
import { listAppWallets } from './appWallet.js';
import { listSubscriptions } from './subscriptions.js';
import { APPS, APP_KEYS, WALLET_APPS, NON_NOVA_AGENT_KEYS, appForAgentKey } from './registry.js';

const emptyUsage = () => ({ total_tokens: 0, call_count: 0, cost_usd: 0, billable_usd: 0 });
const addUsage = (into, row) => {
  into.total_tokens += row.total_tokens || 0;
  into.call_count += row.call_count || 0;
  into.cost_usd += row.cost_usd || 0;
  into.billable_usd += row.billable_usd || 0;
};
const subtract = (a, b) => ({
  total_tokens: Math.max(0, a.total_tokens - b.total_tokens),
  call_count: Math.max(0, a.call_count - b.call_count),
  cost_usd: Math.max(0, a.cost_usd - b.cost_usd),
  billable_usd: Math.max(0, a.billable_usd - b.billable_usd),
});
const noUsage = () => Object.fromEntries(APP_KEYS.map((key) => [key, emptyUsage()]));

/** Usage per company and app: each wallet app = its agent rows; Nova = the company total minus those. */
async function usageByCompany(range) {
  const rows = await LlmUsageDaily.find({
    date: { $gte: range.from, $lte: range.to },
    user_id: '',
    model: '',
    agent_key: { $in: ['', ...NON_NOVA_AGENT_KEYS] },
  }).lean();
  const totals = new Map();
  const out = new Map();
  const ensure = (company) => {
    if (!out.has(company)) out.set(company, noUsage());
    return out.get(company);
  };
  for (const r of rows) {
    if (r.agent_key === '') {
      if (!totals.has(r.company_id)) totals.set(r.company_id, emptyUsage());
      addUsage(totals.get(r.company_id), r);
      ensure(r.company_id);
    } else {
      addUsage(ensure(r.company_id)[appForAgentKey(r.agent_key)], r);
    }
  }
  for (const [company, total] of totals) {
    const apps = out.get(company);
    apps.nova = WALLET_APPS.reduce((left, app) => subtract(left, apps[app]), total);
  }
  return out;
}

const walletBrief = (w) => (w ? { enforced: w.enforced, remaining_usd: w.remaining_usd, status: w.status ?? (w.exhausted ? 'exhausted' : w.enforced ? 'ok' : 'unlimited') } : null);

export async function getAppsOverview({ from, to } = {}) {
  const range = parseDateRange(from, to);
  const [usage, subs, novaWallets, ...appWallets] = await Promise.all([
    usageByCompany(range),
    listSubscriptions(),
    listNovaWallets(),
    ...WALLET_APPS.map((app) => listAppWallets(app)),
  ]);

  const subBy = new Map(subs.map((s) => [`${s.company_id}|${s.app}`, s]));
  const byCompany = (list) => new Map(list.map((w) => [w.company_id, w]));
  const walletsBy = { nova: byCompany(novaWallets), ...Object.fromEntries(WALLET_APPS.map((app, i) => [app, byCompany(appWallets[i])])) };
  const companies = new Set([...usage.keys(), ...subs.map((s) => s.company_id), ...APP_KEYS.flatMap((app) => [...walletsBy[app].keys()])]);
  companies.delete('_unattributed');

  const rows = [...companies].map((company_id) => {
    const u = usage.get(company_id) || noUsage();
    const entry = (app) => {
      const sub = subBy.get(`${company_id}|${app}`);
      return { status: sub?.status ?? (app === 'nova' ? 'implicit' : 'not_subscribed'), plan_name: sub?.plan_name ?? '', usage: u[app], wallet: walletBrief(walletsBy[app].get(company_id)) };
    };
    return {
      company_id,
      display_name: walletsBy.nova.get(company_id)?.display_name || '',
      ...Object.fromEntries(APP_KEYS.map((app) => [app, entry(app)])),
    };
  });
  const billed = (row) => APP_KEYS.reduce((sum, app) => sum + row[app].usage.billable_usd, 0);
  rows.sort((a, b) => billed(b) - billed(a));

  const apps = APP_KEYS.map((key) => {
    const subscribers = { active: 0, paused: 0, off: 0, implicit: 0 };
    const usageTotal = emptyUsage();
    let remaining = 0;
    let exhausted = 0;
    for (const row of rows) {
      const e = row[key];
      subscribers[e.status] = (subscribers[e.status] ?? 0) + 1;
      addUsage(usageTotal, e.usage);
      if (e.wallet?.enforced && e.wallet.remaining_usd != null) remaining += e.wallet.remaining_usd;
      if (e.wallet?.status === 'exhausted') exhausted += 1;
    }
    // "implicit" Nova companies (no subscription row, still working) count as active for the headline number.
    return { ...APPS[key], subscribers: { ...subscribers, total_active: subscribers.active + (key === 'nova' ? subscribers.implicit : 0) }, usage: usageTotal, wallets: { remaining_usd: remaining, exhausted } };
  });

  return { from: range.from, to: range.to, apps, companies: rows };
}
