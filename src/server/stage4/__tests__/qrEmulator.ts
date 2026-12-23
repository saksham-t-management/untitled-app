/**
 * Test-only emulation of QR62314's executable SQL over a synthetic Open Dental
 * tenant (the MySQL script cannot run on the Postgres test double). It follows
 * the script's logic statement by statement and reproduces its output shape:
 * FORMAT()ted amounts, percent ratios, a header row, and repeated unnamed
 * columns, which Open Dental returns under renamed keys.
 */
type Row = Record<string, unknown>;
type Run = (q: string) => Promise<Row[]>;

const n = (v: unknown) => Number(v ?? 0);
const d = (v: unknown) => String(v ?? "").slice(0, 10);
const fmt = (x: number) =>
  (Math.round(x * 100) / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
const pct = (num: number, den: number) =>
  `${den === 0 ? 0 : Math.sign(num / den) * Math.round(Math.abs((num / den) * 100))}%`;

/** Keys used for the 11 repeated '' columns (Open Dental renames duplicates). */
export const UNNAMED_KEYS = [
  "",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "10",
];

export async function emulateQr62314(run: Run, asOf: string): Promise<Row[]> {
  // Postgres folds unquoted identifiers to lower case; quote aliases to keep Open Dental's names.
  const sel = (table: string, cols: string) =>
    `SELECT ${cols
      .split(", ")
      .map((c) => `${c} AS "${c}"`)
      .join(", ")} FROM ${table}`;
  const moFrom = `${asOf.slice(0, 7)}-01`;
  const yrFrom = `${asOf.slice(0, 4)}-01-01`;
  const codes = await run(sel("procedurecode", "CodeNum, ProcCode"));
  const codeOf = new Map(codes.map((c) => [n(c.CodeNum), String(c.ProcCode)]));
  const broken = new Set(
    codes
      .filter((c) => ["D9986", "D9987"].includes(String(c.ProcCode)))
      .map((c) => n(c.CodeNum)),
  );
  const procs = await run(
    sel(
      "procedurelog",
      "ProcNum, PatNum, ProvNum, ProcDate, ProcStatus, ProcFee, UnitQty, BaseUnits, CodeNum",
    ),
  );
  // First completed procedure date per patient, excluding broken-appointment codes (all history).
  const first = new Map<number, string>();
  for (const p of procs)
    if (n(p.ProcStatus) === 2 && !broken.has(n(p.CodeNum))) {
      const cur = first.get(n(p.PatNum));
      if (!cur || d(p.ProcDate) < cur) first.set(n(p.PatNum), d(p.ProcDate));
    }
  type Core = {
    id: string;
    prov: number | null;
    date: string;
    fee: number;
    isNew: number | null;
    code: string | null;
    adj: number;
    wo: number;
    pt: number;
    ins: number;
  };
  const core: Core[] = [];
  const inYear = (x: string) => x >= yrFrom && x <= asOf;
  for (const p of procs) {
    const date = d(p.ProcDate);
    // INNER JOIN procedurecode
    if (n(p.ProcStatus) !== 2 || !inYear(date) || !codeOf.has(n(p.CodeNum)))
      continue;
    core.push({
      id: `P${n(p.ProcNum)}`,
      prov: n(p.ProvNum),
      date,
      fee: n(p.ProcFee) * (n(p.UnitQty) + n(p.BaseUnits)),
      isNew: first.get(n(p.PatNum)) === date ? n(p.PatNum) : null,
      code: codeOf.get(n(p.CodeNum)) ?? null,
      adj: 0,
      wo: 0,
      pt: 0,
      ins: 0,
    });
  }
  const zero = {
    fee: 0,
    isNew: null,
    code: null,
    adj: 0,
    wo: 0,
    pt: 0,
    ins: 0,
  };
  for (const a of await run(
    sel("adjustment", "AdjNum, ProvNum, AdjDate, AdjAmt"),
  ))
    if (inYear(d(a.AdjDate)))
      core.push({
        ...zero,
        id: `A${n(a.AdjNum)}`,
        prov: n(a.ProvNum),
        date: d(a.AdjDate),
        adj: n(a.AdjAmt),
      });
  for (const c of await run(
    sel("claimproc", "ClaimProcNum, ProvNum, DateCP, Status, WriteOff"),
  ))
    if ([1, 4].includes(n(c.Status)) && inYear(d(c.DateCP)))
      core.push({
        ...zero,
        id: `W${n(c.ClaimProcNum)}`,
        prov: n(c.ProvNum),
        date: d(c.DateCP),
        wo: n(c.WriteOff),
      });
  for (const s of await run(
    sel("paysplit", "SplitNum, ProvNum, DatePay, SplitAmt"),
  ))
    if (inYear(d(s.DatePay)))
      core.push({
        ...zero,
        id: `S${n(s.SplitNum)}`,
        prov: n(s.ProvNum),
        date: d(s.DatePay),
        pt: n(s.SplitAmt),
      });
  // No IsPartial filter: every claim payment by CheckDate.
  for (const c of await run(
    sel("claimpayment", "ClaimPaymentNum, CheckDate, CheckAmt"),
  ))
    if (inYear(d(c.CheckDate)))
      core.push({
        ...zero,
        id: `C${n(c.ClaimPaymentNum)}`,
        prov: null,
        date: d(c.CheckDate),
        ins: n(c.CheckAmt),
      });
  if (!core.length) return [];
  const provs = await run(
    sel("provider", "ProvNum, Abbr, IsHidden, IsHiddenReport"),
  );
  const visible = new Map(
    provs
      .filter((p) => !n(p.IsHidden) && !n(p.IsHiddenReport))
      .map((p) => [n(p.ProvNum), String(p.Abbr)]),
  );
  const sum = (rows: Core[], f: (c: Core) => number) =>
    rows.reduce((s, c) => s + f(c), 0);
  const win = {
    Current: (c: Core) => c.date === asOf,
    MTD: (c: Core) => c.date >= moFrom && c.date <= asOf,
    YTD: () => true,
  };
  const blanks = Object.fromEntries(UNNAMED_KEYS.map((k) => [k, ""]));
  const out: Row[] = [];
  for (const [rt, inW] of Object.entries(win)) {
    const rows = core.filter(inW);
    const net = sum(rows, (c) => c.fee + c.adj - c.wo);
    const coll = sum(rows, (c) => c.pt + c.ins);
    out.push({
      RowType: rt,
      "Gross Production": fmt(sum(rows, (c) => c.fee)),
      Adjustment: fmt(sum(rows, (c) => c.adj)),
      Writeoffs: fmt(sum(rows, (c) => c.wo)),
      "Net Production": fmt(net),
      Collections: fmt(coll),
      Ratio: pct(coll, net),
      NP: new Set(rows.map((c) => c.isNew).filter((x) => x !== null)).size,
      ...blanks,
    });
  }
  const labels = [
    "Provider",
    "Daily D0120",
    "Daily D0140",
    "Daily D0150",
    "Daily Perio - ZCA031",
    "Daily Endo - ZCA032",
    "Daily Ortho - ZCA033",
    "Daily OS - ZCA034",
    "Daily Production",
    "MTD D0120",
    "MTD D0140",
    "MTD D0150",
    "MTD Perio - ZCA031",
    "MTD Endo - ZCA032",
    "MTD Ortho - ZCA033",
    "MTD OS - ZCA034",
    "MTD Production",
    "YTD Production",
  ];
  const keys = [
    "Gross Production",
    "Adjustment",
    "Writeoffs",
    "Net Production",
    "Collections",
    "Ratio",
    "NP",
    ...UNNAMED_KEYS,
  ];
  // Mixed text/number CASE columns come back base64-encoded for the header row.
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  out.push({
    RowType: "",
    ...Object.fromEntries(keys.map((k, i) => [k, b64(labels[i])])),
  });
  const byProv = new Map<number, Core[]>();
  for (const c of core)
    if (c.prov !== null && visible.has(c.prov))
      byProv.set(c.prov, [...(byProv.get(c.prov) ?? []), c]);
  for (const [prov, rows] of [...byProv].sort((a, b) => a[0] - b[0])) {
    const cnt = (code: string, w: (c: Core) => boolean) =>
      new Set(rows.filter((c) => c.code === code && w(c)).map((c) => c.id))
        .size;
    const prod = (w: (c: Core) => boolean) =>
      fmt(sum(rows.filter(w), (c) => c.fee + c.adj - c.wo));
    const cs = [
      "D0120",
      "D0140",
      "D0150",
      "ZCA031",
      "ZCA032",
      "ZCA033",
      "ZCA034",
    ];
    const vals: unknown[] = [
      visible.get(prov),
      ...cs.map((c) => cnt(c, win.Current)),
      prod(win.Current),
      ...cs.map((c) => cnt(c, win.MTD)),
      prod(win.MTD),
      prod(win.YTD),
    ];
    out.push({
      RowType: "",
      ...Object.fromEntries(keys.map((k, i) => [k, vals[i]])),
    });
  }
  return out;
}
