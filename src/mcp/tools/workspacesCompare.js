/**
 * Compares two Workspaces databases row by row on the server, so the model gets a short result instead of reading
 * thousands of rows (which overloads its context and makes the chat look frozen).
 */

const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const round = (n, d = 2) => Math.round((n + Number.EPSILON) * 10 ** d) / 10 ** d;
const TOLERANCE = 0.005;

/** What a cell shows: select ids become labels, lists are joined, empty is "". */
function shown(column, raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (column?.options && Array.isArray(column.options)) {
    const label = (id) => column.options.find((o) => o.id === id)?.label ?? String(id);
    return Array.isArray(raw) ? raw.map(label).join(', ') : label(raw);
  }
  if (Array.isArray(raw)) return raw.map(String).join(', ');
  if (typeof raw === 'object') return JSON.stringify(raw);
  return raw;
}

// "$1,200.00", "-€5", "1200". No leading zeros ("007" is a code) and no "1.200,00".
const PRICE = /^(-?)\s*([$€£₹]?)\s*(-?)((?:[1-9]\d{0,2}(?:,\d{3})+|0|[1-9]\d*)(?:\.\d+)?)$/;

/** A cell as a price: its number, its currency sign, and whether it is written as money. Null for other text. */
function price(v) {
  if (typeof v === 'number') return { n: v, sign: '', money: true };
  const m = PRICE.exec(String(v).trim());
  if (!m || (m[1] && m[3])) return null;
  return { n: Number(m[4].replaceAll(',', '')) * (m[1] || m[3] ? -1 : 1), sign: m[2], money: Boolean(m[2]) || /,|\.\d\d$/.test(m[4]) };
}

/** Two cells as numbers, when at least one is clearly a price and the currencies do not differ. */
function prices(va, vb) {
  const a = price(va);
  const b = price(vb);
  if (!a || !b || !(a.money || b.money) || (a.sign && b.sign && a.sign !== b.sign)) return null;
  return [a.n, b.n];
}

/** The cell value of a row for a column: the name column is the row title. */
const cellOf = (row, column) => (column.id === 'name' ? row.title : row.values?.[column.id]);

/**
 * @param {{ title: string, columns: Array<{id:string,name:string,type:string,options?:object[]}>, rows: Array<{title:string,values?:object}> }} a
 * @param {{ title: string, columns: object[], rows: object[] }} b same shape
 * @param {{ key?: string, columns?: string[] }} [opts] `key` is a column name or id (default: the name column)
 * @returns the counts and EVERY difference and unmatched key; nothing is capped here
 */
export function compareDatabases(a, b, opts = {}) {
  const byName = (cols) => new Map(cols.map((c) => [norm(c.name), c]));
  const aCols = byName(a.columns);
  const bCols = byName(b.columns);

  const keyWanted = norm(opts.key || 'name');
  const keyA = a.columns.find((c) => norm(c.id) === keyWanted || norm(c.name) === keyWanted);
  if (!keyA) throw new Error(`"${opts.key}" is not a column of "${a.title}". Its columns are: ${a.columns.map((c) => c.name).join(', ')}.`);
  const keyB = bCols.get(norm(keyA.name));
  if (!keyB) throw new Error(`"${b.title}" has no column named "${keyA.name}". Its columns are: ${b.columns.map((c) => c.name).join(', ')}.`);

  let wanted = [...aCols.values()].filter((c) => c.id !== keyA.id && bCols.has(norm(c.name)));
  if (opts.columns?.length) {
    const only = new Set(opts.columns.map(norm));
    wanted = wanted.filter((c) => only.has(norm(c.name)) || only.has(norm(c.id)));
    if (!wanted.length) throw new Error(`None of the requested columns exist in both databases. Shared columns: ${[...aCols.values()].filter((c) => c.id !== keyA.id && bCols.has(norm(c.name))).map((c) => c.name).join(', ') || 'none'}.`);
  }
  if (!wanted.length) throw new Error('The two databases have no shared columns to compare (apart from the key).');

  const index = (rows, keyCol) => {
    const map = new Map();
    let duplicates = 0;
    let noKey = 0;
    for (const row of rows) {
      const k = norm(shown(keyCol, cellOf(row, keyCol)));
      if (!k) { noKey += 1; continue; }
      if (map.has(k)) { duplicates += 1; continue; } // the first row with a key is compared
      map.set(k, row);
    }
    return { map, duplicates, noKey };
  };
  const ia = index(a.rows, keyA);
  const ib = index(b.rows, keyB);

  const stats = new Map(wanted.map((c) => [c.name, { column: c.name, type: c.type, changed: 0, up: 0, down: 0, sumDelta: 0, sumPct: 0, pctCount: 0 }]));
  const diffs = [];
  let matched = 0;
  let changedRows = 0;
  for (const [k, ra] of ia.map) {
    const rb = ib.map.get(k);
    if (!rb) continue;
    matched += 1;
    let rowChanged = false;
    for (const ca of wanted) {
      const cb = bCols.get(norm(ca.name));
      const va = shown(ca, cellOf(ra, ca));
      const vb = shown(cb, cellOf(rb, cb));
      const st = stats.get(ca.name);
      const pair = prices(va, vb);
      if (pair) {
        const [from, to] = pair;
        const delta = to - from;
        if (Math.abs(delta) <= TOLERANCE) continue;
        rowChanged = true;
        st.changed += 1;
        if (delta > 0) st.up += 1; else st.down += 1;
        st.sumDelta += delta;
        const pct = from !== 0 ? (delta / from) * 100 : null;
        if (pct !== null) { st.sumPct += pct; st.pctCount += 1; }
        diffs.push({ key: shown(keyA, cellOf(ra, keyA)), column: ca.name, from, to, change: round(delta), percent: pct === null ? null : round(pct, 1), weight: Math.abs(pct ?? delta) });
      } else if (String(va) !== String(vb)) {
        rowChanged = true;
        st.changed += 1;
        diffs.push({ key: shown(keyA, cellOf(ra, keyA)), column: ca.name, from: va === '' ? null : va, to: vb === '' ? null : vb, weight: 0 });
      }
    }
    if (rowChanged) changedRows += 1;
  }
  diffs.sort((x, y) => y.weight - x.weight);
  const onlyIn = (from, other) => [...from.map].filter(([k]) => !other.map.has(k));
  const onlyA = onlyIn(ia, ib);
  const onlyB = onlyIn(ib, ia);
  const keyName = (row, col) => String(shown(col, cellOf(row, col)));

  return {
    from: { database: a.title, rows: a.rows.length, duplicateKeys: ia.duplicates, rowsWithoutKey: ia.noKey },
    to: { database: b.title, rows: b.rows.length, duplicateKeys: ib.duplicates, rowsWithoutKey: ib.noKey },
    key: keyA.name,
    columnsCompared: wanted.map((c) => c.name),
    matchedRows: matched,
    rowsWithChanges: changedRows,
    rowsUnchanged: matched - changedRows,
    onlyInFrom: onlyA.map(([, r]) => keyName(r, keyA)),
    onlyInTo: onlyB.map(([, r]) => keyName(r, keyB)),
    perColumn: [...stats.values()].map((s) => ({
      column: s.column,
      changedCells: s.changed,
      ...(s.type === 'number' || s.up + s.down ? { increased: s.up, decreased: s.down, totalChange: round(s.sumDelta), averagePercent: s.pctCount ? round(s.sumPct / s.pctCount, 1) : null } : {}),
    })),
    differences: diffs.map(({ weight, ...d }) => d), // largest percent change first
  };
}

/** Room for the lists in one chat answer (the agent cuts a tool result at 100,000 characters). */
export const CHAT_CHARS = 60_000;
const EXAMPLES = 25;

/**
 * What the model reads. Everything when it fits; otherwise the counts and some examples, and the complete lists are
 * saved with workspaces_save_comparison (the model must not type thousands of rows).
 */
export function forChat(full, limit = CHAT_CHARS) {
  const { differences, onlyInFrom, onlyInTo, ...summary } = full;
  const rows = differences.map((d) => [d.key, d.column, d.from, d.to, d.percent ?? null]);
  const counts = { differenceCount: rows.length, onlyInFromCount: onlyInFrom.length, onlyInToCount: onlyInTo.length };
  const all = { ...summary, ...counts, differenceFields: ['key', 'column', 'from', 'to', 'percent'], differences: rows, onlyInFrom, onlyInTo };
  if (JSON.stringify(all).length <= limit) return { complete: true, ...all };
  return {
    complete: false,
    ...all,
    differences: rows.slice(0, EXAMPLES),
    onlyInFrom: onlyInFrom.slice(0, EXAMPLES),
    onlyInTo: onlyInTo.slice(0, EXAMPLES),
    note: `The full lists are too long to show in chat: these are examples only (largest changes first). Use workspaces_save_comparison to save every difference.`,
  };
}

/**
 * The report database: one row per difference and per unmatched key, so nothing is left out.
 * @returns {{ columns: Array<{name:string,type:string}>, rows: Array<{title:string, cells:Record<string, unknown>}> }}
 */
export function reportRows(full) {
  const numeric = full.differences.every((d) => [d.from, d.to].every((v) => v === null || typeof v === 'number'));
  const type = numeric ? 'number' : 'text';
  const value = (v) => (v === null || v === undefined ? undefined : numeric ? v : String(v));
  const columns = [
    { name: 'Status', type: 'text' },
    { name: 'Field', type: 'text' },
    { name: 'Old value', type },
    { name: 'New value', type },
    { name: 'Difference', type: 'number' },
    { name: 'Change %', type: 'number' },
  ];
  const status = (d) => (d.change === undefined ? 'Changed' : d.change > 0 ? 'Increased' : 'Decreased');
  const rows = [
    ...full.differences.map((d) => ({
      title: String(d.key),
      cells: { Status: status(d), Field: d.column, 'Old value': value(d.from), 'New value': value(d.to), Difference: d.change, 'Change %': d.percent ?? undefined },
    })),
    ...full.onlyInFrom.map((k) => ({ title: k, cells: { Status: `Only in ${full.from.database}` } })),
    ...full.onlyInTo.map((k) => ({ title: k, cells: { Status: `Only in ${full.to.database}` } })),
  ];
  return { columns, rows };
}
