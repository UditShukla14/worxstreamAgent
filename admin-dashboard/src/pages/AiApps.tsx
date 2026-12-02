import { useMemo, useState } from 'react';
import { Range, Row, compact, downloadCsv, go, int, usd, useApi } from '../lib';
import { APP_KEYS, APP_NAMES, Card, DataTable, ErrorBox, Section, appStatusBadge } from '../components/ui';

const credit = (w: Row | null) => (w && w.enforced && w.remaining_usd != null ? usd(w.remaining_usd) : <span className="muted">unlimited</span>);

/** The hub: every AI app, who has it, what it costs and what is left. Each app is subscribed and paid for separately. */
export default function AiApps({ range }: { range: Range }) {
  const { data, error, loading } = useApi<Row>('/analytics/apps', range);
  const [q, setQ] = useState('');
  const [app, setApp] = useState('');
  const [companyId, setCompanyId] = useState('');

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return ((data?.companies as Row[]) || []).filter((c) => {
      if (app && c[app].status === 'not_subscribed') return false;
      return !needle || `${c.company_id} ${c.display_name}`.toLowerCase().includes(needle);
    });
  }, [data, q, app]);

  if (error) return <ErrorBox error={error} />;
  if (!data) return <div className="empty">Loading…</div>;

  const billed = (c: Row): number => APP_KEYS.reduce((sum, k) => sum + c[k].usage.billable_usd, 0);
  const exportCsv = () => {
    const records = rows.map((c) => ({
      company_id: c.company_id, company: c.display_name,
      ...Object.fromEntries(APP_KEYS.flatMap((k) => [
        [`${k}_status`, c[k].status], [`${k}_credit_usd`, c[k].wallet?.enforced ? c[k].wallet.remaining_usd : ''], [`${k}_billed_usd`, c[k].usage.billable_usd], [`${k}_tokens`, c[k].usage.total_tokens],
      ])),
    }));
    const keys = ['company_id', 'company', ...APP_KEYS.flatMap((k) => ['status', 'credit_usd', 'billed_usd', 'tokens'].map((s) => `${k}_${s}`))];
    downloadCsv('ai_apps.csv', records, keys.map((k) => ({ key: k, label: k })));
  };

  return (
    <div className={loading ? 'loading' : ''}>
      <Section title="AI apps" desc="Companies choose any of the apps. Each app has its own subscription and its own wallet, so each is paid for separately.">
        <div className="grid apps">
          {(data.apps as Row[]).map((a) => (
            <Card key={a.key} title={a.name} sub={a.description}>
              <dl className="kv">
                <dt>Companies on it</dt><dd className="num"><b>{int(a.subscribers.total_active)}</b></dd>
                <dt>Paused / off</dt><dd className="num">{int(a.subscribers.paused)} / {int(a.subscribers.off)}</dd>
                <dt>Billed in range</dt><dd className="num"><b>{usd(a.usage.billable_usd)}</b></dd>
                <dt>Anthropic cost</dt><dd className="num">{usd(a.usage.cost_usd)}</dd>
                <dt>Tokens / model calls</dt><dd className="num">{compact(a.usage.total_tokens)} / {compact(a.usage.call_count)}</dd>
                <dt>Credit left (enforced wallets)</dt><dd className="num">{usd(a.wallets.remaining_usd)}</dd>
                <dt>Empty wallets</dt><dd className="num">{int(a.wallets.exhausted)}</dd>
              </dl>
            </Card>
          ))}
        </div>
      </Section>

      <Section title="Companies" desc="Click a company to subscribe, pause or switch off an app, and to manage its credit.">
        <div className="filters">
          <label className="field">Search<input className="input" placeholder="Company id or name" value={q} onChange={(e) => setQ(e.target.value)} /></label>
          <label className="field">App
            <select className="select" value={app} onChange={(e) => setApp(e.target.value)}>
              <option value="">All</option>
              {APP_KEYS.map((k) => <option key={k} value={k}>{APP_NAMES[k]}</option>)}
            </select>
          </label>
          <form className="row" onSubmit={(e) => { e.preventDefault(); if (companyId.trim()) go(`company/${encodeURIComponent(companyId.trim())}`); }}>
            <label className="field">Open a company by id<input className="input" placeholder="e.g. 30000000037" value={companyId} onChange={(e) => setCompanyId(e.target.value)} /></label>
            <button className="btn" disabled={!companyId.trim()}>Open</button>
          </form>
        </div>
        <Card title={`Companies (${rows.length})`} right={<button className="btn sm" onClick={exportCsv}>Export CSV</button>}>
          <DataTable
            rows={rows}
            initialSort={{ key: 'billed', desc: true }}
            empty="No company has an AI app yet. Open a company to subscribe it."
            onRow={(r) => go(`company/${encodeURIComponent(r.company_id)}`)}
            cols={[
              { key: 'company', label: 'Company', sortValue: (r) => (r.display_name || r.company_id).toLowerCase(), render: (r) => (<div>{r.display_name ? <b>{r.display_name}</b> : null}<div className="id muted">{r.company_id}</div></div>) },
              ...APP_KEYS.flatMap((k) => [
                { key: `${k}_status`, label: APP_NAMES[k], sortValue: (r: Row) => r[k].status, render: (r: Row) => appStatusBadge(r[k].status) },
                { key: `${k}_credit`, label: `${APP_NAMES[k]} credit`, align: 'r' as const, sortValue: (r: Row) => (r[k].wallet?.enforced ? r[k].wallet.remaining_usd ?? 1e9 : 1e9), render: (r: Row) => credit(r[k].wallet) },
                { key: `${k}_billed`, label: `${APP_NAMES[k]} billed`, align: 'r' as const, sortValue: (r: Row) => r[k].usage.billable_usd, render: (r: Row) => usd(r[k].usage.billable_usd) },
              ]),
              { key: 'billed', label: 'Total billed', align: 'r', sortValue: billed, render: (r) => <b>{usd(billed(r))}</b> },
            ]}
          />
        </Card>
      </Section>
    </div>
  );
}
