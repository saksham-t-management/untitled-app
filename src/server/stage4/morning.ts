/**
 * Morning schedule: direct read-only Open Dental reads at send time, an
 * appointment-book layout, and a tabloid-landscape PDF (one page per office,
 * acronym order). Patient labels are first name + last initial only.
 */
import type { OdClient } from "@/server/od/client";
import { shortQueryAll } from "@/server/reports/ledger";
import { readPreference } from "@/server/stage4/caches";
import {
  BORDER,
  BRAND,
  drawWordmark,
  hex,
  inkOn,
  MUTED,
  odColor,
  PdfDoc,
  type Rgb,
  tint,
  wrapText,
} from "@/server/stage4/pdf";
import { S4_SQL } from "@/server/stage4/sql";
import { fmtLongDate } from "@/lib/stage4/time";

type Row = Record<string, unknown>;
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const toMin = (t: string) => {
  const m = /(\d{1,2}):(\d{2})/.exec(t);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
};
const round2 = (n: number) => Math.round(n * 100) / 100;
const hhmm = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export type SchedOp = {
  id: number;
  name: string;
  abbr: string;
  missing?: boolean;
  hidden?: boolean;
  /** Operatory set up for hygiene; its assigned hygienist colours the header first. */
  isHygiene?: boolean;
  dentist?: number;
  hygienist?: number;
};
export type SchedProvider = {
  id: number;
  label: string;
  color: Rgb | null;
  hygienist: boolean;
};
export type SchedAppt = {
  id: number;
  op: number;
  start: number;
  minutes: number;
  status: "Scheduled" | "Complete" | "ASAP";
  prov: number;
  hyg: number;
  isHygiene: boolean;
  color: Rgb | null;
  patient: string;
  procedures: string[];
  /** Net production (gross − insurance write-offs, + linked adjustments by preference). */
  production: number;
  gross: number;
};
export type SchedBlockout = {
  id: number;
  start: number;
  end: number;
  ops: number[];
  /** Broad blockout: no chairs listed, or at least max(3, ceil(visible chairs / 2)). Drawn across every used column. */
  officeWide: boolean;
  type: string;
  color: Rgb | null;
  note: string;
};
export type OfficeSchedule = {
  ops: SchedOp[];
  providers: SchedProvider[];
  appts: SchedAppt[];
  blockouts: SchedBlockout[];
  providerTotals: Array<{
    prov: number;
    label: string;
    production: number;
    gross: number;
  }>;
  /** Net and gross production per operatory id. */
  opTotals: Record<number, { net: number; gross: number }>;
  officeTotal: number;
  officeGross: number;
  adjustmentsInProduction: boolean;
};

const STATUS: Record<number, SchedAppt["status"]> = {
  1: "Scheduled",
  2: "Complete",
  4: "ASAP",
};

export function providerLabel(p: Row): string {
  const f = str(p.fname).trim();
  const l = str(p.lname).trim();
  if (num(p.hyg) === 1) return [f, l].filter(Boolean).join(" ") || str(p.abbr);
  return l ? `Dr. ${l}` : str(p.abbr);
}

export function patientLabel(fname: unknown, initial: unknown): string {
  const f = str(fname).trim();
  const i = str(initial).trim().slice(0, 1).toUpperCase();
  return [f, i ? `${i}.` : ""].filter(Boolean).join(" ") || "Patient";
}

/** Read one office's day directly from Open Dental. */
export async function readOfficeSchedule(
  client: OdClient,
  date: string,
  maxPages = 20,
): Promise<OfficeSchedule> {
  const ops = await shortQueryAll(client, S4_SQL.operatories(), maxPages);
  const provs = await shortQueryAll(client, S4_SQL.providers(), maxPages);
  const appts = await shortQueryAll(
    client,
    S4_SQL.appointments(date),
    maxPages,
  );
  const blocks = await shortQueryAll(client, S4_SQL.blockouts(date), maxPages);
  const adjustmentsInProduction = await readPreference(
    client,
    "ApptModuleAdjustmentsInProd",
  );
  const aptNums = appts.map((a) => num(a.id)).filter((n) => n > 0);
  const procs: Row[] = [];
  const wo = new Map<number, number>();
  const adj = new Map<number, number>();
  for (let i = 0; i < aptNums.length; i += 200) {
    const chunk = aptNums.slice(i, i + 200);
    procs.push(
      ...(await shortQueryAll(client, S4_SQL.apptProcs(chunk), maxPages)),
    );
    for (const r of await shortQueryAll(
      client,
      S4_SQL.apptWriteoffs(chunk),
      maxPages,
    ))
      wo.set(num(r.proc), num(r.wo));
    if (adjustmentsInProduction)
      for (const r of await shortQueryAll(
        client,
        S4_SQL.apptAdjustments(chunk),
        maxPages,
      ))
        adj.set(num(r.proc), num(r.v));
  }
  return buildSchedule({
    ops,
    provs,
    appts,
    blocks,
    procs,
    wo,
    adj,
    adjustmentsInProduction,
  });
}

export function buildSchedule(x: {
  ops: Row[];
  provs: Row[];
  appts: Row[];
  blocks: Row[];
  procs: Row[];
  wo: Map<number, number>;
  adj: Map<number, number>;
  adjustmentsInProduction: boolean;
}): OfficeSchedule {
  const providers: SchedProvider[] = x.provs.map((p) => ({
    id: num(p.id),
    label: providerLabel(p),
    color: odColor(p.color),
    hygienist: num(p.hyg) === 1,
  }));
  const byProv = new Map(providers.map((p) => [p.id, p]));
  const totals = new Map<number, { net: number; gross: number }>();
  const opTotals: Record<number, { net: number; gross: number }> = {};
  const apptProcs = new Map<number, Row[]>();
  // Only treatment-planned (1) and complete (2) procedures count, as in the original.
  for (const p of x.procs) {
    const st = num(p.st);
    if (st !== 1 && st !== 2) continue;
    const a = num(p.apt);
    apptProcs.set(a, [...(apptProcs.get(a) ?? []), p]);
  }
  const appts: SchedAppt[] = x.appts
    .filter((a) => STATUS[num(a.status)])
    .map((a) => {
      const id = num(a.id);
      const list = apptProcs.get(id) ?? [];
      let production = 0;
      let gross = 0;
      for (const p of list) {
        const pid = num(p.id);
        // Gross fee incl. units; net − estimated/actual insurance write-off (+ linked adjustments by preference).
        gross += num(p.fee);
        production +=
          num(p.fee) -
          (x.wo.get(pid) ?? 0) +
          (x.adjustmentsInProduction ? (x.adj.get(pid) ?? 0) : 0);
      }
      // The whole appointment goes to the hygienist on hygiene visits, otherwise to the provider.
      const prov =
        num(a.ishyg) === 1 && num(a.hyg) > 0 ? num(a.hyg) : num(a.prov);
      const t = totals.get(prov) ?? { net: 0, gross: 0 };
      totals.set(prov, { net: t.net + production, gross: t.gross + gross });
      const op = num(a.op);
      const o = opTotals[op] ?? { net: 0, gross: 0 };
      opTotals[op] = { net: o.net + production, gross: o.gross + gross };
      const at = str(a.aptat);
      const descr = list.map((p) => str(p.abbr) || str(p.code)).filter(Boolean);
      return {
        id,
        op: num(a.op),
        start: toMin(at.slice(11) || "00:00"),
        minutes: Math.max(5, num(a.slots) * 5),
        status: STATUS[num(a.status)],
        prov: num(a.prov),
        hyg: num(a.hyg),
        isHygiene: num(a.ishyg) === 1,
        color: odColor(a.color),
        patient: patientLabel(a.fname, a.li),
        procedures: descr.length
          ? descr
          : str(a.descr)
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
        production: round2(production),
        gross: round2(gross),
      };
    });
  const directory = new Set(x.ops.map((o) => num(o.id)));
  // A blockout on at least max(3, ceil(visible operatories / 2)) chairs is broad.
  const visible = x.ops.filter((o) => num(o.hidden) !== 1).length;
  const broadAt = Math.max(3, Math.ceil(visible / 2));
  const groups = new Map<number, SchedBlockout>();
  for (const b of x.blocks) {
    const id = num(b.id);
    const g =
      groups.get(id) ??
      ({
        id,
        start: toMin(str(b.t1)),
        end: toMin(str(b.t2)),
        ops: [],
        officeWide: false,
        type: str(b.typename) || "Blockout",
        color: odColor(b.color),
        note: str(b.note).trim(),
      } as SchedBlockout);
    const op = num(b.op);
    if (op > 0 && !g.ops.includes(op)) g.ops.push(op);
    groups.set(id, g);
  }
  const blockouts = [...groups.values()].map((g) => ({
    ...g,
    officeWide:
      g.ops.length === 0 ||
      g.ops.length >= broadAt ||
      (directory.size > 0 && [...directory].every((d) => g.ops.includes(d))),
  }));
  const ops: SchedOp[] = x.ops.map((o) => ({
    id: num(o.id),
    name: str(o.name),
    abbr: str(o.abbr),
    hidden: num(o.hidden) === 1,
    isHygiene: num(o.ishyg) === 1,
    dentist: num(o.dentist),
    hygienist: num(o.hygienist),
  }));
  const sumOf = (k: "net" | "gross") =>
    round2([...totals.values()].reduce((s, v) => s + v[k], 0));
  return {
    ops,
    providers,
    appts,
    blockouts,
    providerTotals: [...totals]
      .map(([prov, t]) => ({
        prov,
        label:
          byProv.get(prov)?.label ??
          (prov ? `Provider #${prov}` : "No provider"),
        production: round2(t.net),
        gross: round2(t.gross),
      }))
      .sort((a, b) => b.production - a.production),
    opTotals: Object.fromEntries(
      Object.entries(opTotals).map(([k, v]) => [
        k,
        { net: round2(v.net), gross: round2(v.gross) },
      ]),
    ),
    officeTotal: sumOf("net"),
    officeGross: sumOf("gross"),
    adjustmentsInProduction: x.adjustmentsInProduction,
  };
}

export type LaidAppt = SchedAppt & { col: number; lane: number; lanes: number };
export type Layout = {
  columns: SchedOp[];
  startMin: number;
  endMin: number;
  appts: LaidAppt[];
  blockouts: Array<SchedBlockout & { cols: number[] }>;
};

/**
 * Columns: operatories (source order) with appointments or operatory-specific
 * blockouts. Office-wide blockouts never add columns. Operatories referenced
 * but missing from the directory get fallback columns.
 */
export function layoutSchedule(s: OfficeSchedule): Layout {
  const used = new Set<number>(s.appts.map((a) => a.op));
  for (const b of s.blockouts)
    if (!b.officeWide) for (const o of b.ops) used.add(o);
  const columns: SchedOp[] = s.ops.filter((o) => used.has(o.id));
  for (const id of used)
    if (!s.ops.some((o) => o.id === id))
      columns.push({
        id,
        name: id ? `Operatory #${id}` : "No operatory",
        abbr: id ? `Op ${id}` : "—",
        missing: true,
      });
  const colOf = new Map(columns.map((c, i) => [c.id, i]));
  const times = [
    ...s.appts.flatMap((a) => [a.start, a.start + a.minutes]),
    ...s.blockouts.flatMap((b) => [b.start, b.end]),
  ];
  const startMin = times.length
    ? Math.floor(Math.min(...times) / 60) * 60
    : 8 * 60;
  const endMin = times.length
    ? Math.max(startMin + 60, Math.ceil(Math.max(...times) / 60) * 60)
    : 17 * 60;
  const appts: LaidAppt[] = [];
  columns.forEach((c, ci) => {
    const list = s.appts
      .filter((a) => a.op === c.id)
      .sort((a, b) => a.start - b.start || a.id - b.id);
    // Clusters of overlapping appointments share lanes.
    let cluster: LaidAppt[] = [];
    let clusterEnd = -1;
    const flush = () => {
      const lanes = Math.max(1, ...cluster.map((x) => x.lane + 1));
      for (const x of cluster) x.lanes = lanes;
      appts.push(...cluster);
      cluster = [];
    };
    for (const a of list) {
      if (cluster.length && a.start >= clusterEnd) flush();
      const laneEnds: number[] = [];
      for (const x of cluster)
        laneEnds[x.lane] = Math.max(laneEnds[x.lane] ?? 0, x.start + x.minutes);
      let lane = laneEnds.findIndex((e) => e === undefined || e <= a.start);
      if (lane < 0) lane = laneEnds.length;
      cluster.push({ ...a, col: ci, lane, lanes: 1 });
      clusterEnd = Math.max(clusterEnd, a.start + a.minutes);
    }
    flush();
  });
  const blockouts = s.blockouts
    .map((b) => ({
      ...b,
      cols: b.officeWide
        ? columns.map((_, i) => i)
        : b.ops
            .map((o) => colOf.get(o))
            .filter((i): i is number => i !== undefined),
    }))
    .filter((b) => b.cols.length);
  return { columns, startMin, endMin, appts, blockouts };
}

export type MorningOfficeResult = {
  slug: string;
  code: string;
  name: string;
  ok: boolean;
  error?: string;
  attempts: number;
  schedule?: OfficeSchedule;
  /** Actual read time, practice time (HH:MM). */
  readAt?: string;
};

export const NEUTRAL_HEADER: Rgb = hex("#5f6b7a");

/**
 * Column header colour: the operatory's assigned hygienist (hygiene chairs) or
 * dentist, then the other assigned provider, then the colour of the column's
 * first coloured appointment, then a neutral fallback.
 */
export function headerColor(op: SchedOp, s: OfficeSchedule): Rgb {
  const colorOf = (id?: number) =>
    id ? (s.providers.find((p) => p.id === id)?.color ?? null) : null;
  const order = op.isHygiene
    ? [op.hygienist, op.dentist]
    : [op.dentist, op.hygienist];
  for (const id of order) {
    const c = colorOf(id);
    if (c) return c;
  }
  const appt = s.appts
    .filter((a) => a.op === op.id && a.color)
    .sort((a, b) => a.start - b.start || a.id - b.id)[0];
  return appt?.color ?? NEUTRAL_HEADER;
}

const money = (v: number) =>
  v.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  });

export function renderMorningPdf(
  date: string,
  offices: MorningOfficeResult[],
): { bytes: Uint8Array; text: string } {
  const doc = new PdfDoc(`Morning schedule ${date}`);
  const W = 1224;
  const H = 792;
  const M = 24;
  for (const o of [...offices].sort((a, b) => a.code.localeCompare(b.code))) {
    const p = doc.addPage(W, H);
    drawWordmark(p, M, 16);
    p.text(`${o.code} · ${o.name}`, W / 2, 30, {
      size: 15,
      bold: true,
      color: BRAND,
      align: "center",
    });
    p.text(`Morning schedule · ${fmtLongDate(date)}`, W / 2, 44, {
      size: 9.5,
      align: "center",
    });
    if (!o.ok || !o.schedule) {
      p.rect(M, 90, W - 2 * M, 90, {
        fill: hex("#fff4d6"),
        stroke: hex("#d99a00"),
      });
      p.text("Schedule unavailable", M + 20, 120, {
        size: 16,
        bold: true,
        color: hex("#7a4b00"),
      });
      p.text(
        "We could not read this office's appointment book from Open Dental this morning, even after retrying.",
        M + 20,
        142,
        { size: 11 },
      );
      p.text(
        "Please check the schedule in Open Dental directly. The team has been alerted with the technical details.",
        M + 20,
        160,
        { size: 11 },
      );
      continue;
    }
    const s = o.schedule;
    const L = layoutSchedule(s);
    p.text(
      `Scheduled production ${money(s.officeTotal)} net${s.officeGross !== s.officeTotal ? ` · ${money(s.officeGross)} gross` : ""}`,
      W - M,
      28,
      { size: 11, bold: true, align: "right" },
    );
    if (o.readAt)
      p.text(`Read from Open Dental at ${o.readAt}`, W / 2, 56, {
        size: 7.5,
        color: MUTED,
        align: "center",
      });
    const provLine = s.providerTotals
      .map(
        (t) =>
          `${t.label} ${money(t.production)}${t.gross !== t.production ? ` (gross ${money(t.gross)})` : ""}`,
      )
      .join("   ·   ");
    wrapText(provLine || "No scheduled production", 520, 7.5)
      .slice(0, 3)
      .forEach((l, i) => {
        p.text(l, W - M, 40 + i * 9, {
          size: 7.5,
          color: MUTED,
          align: "right",
        });
      });
    const top = 72;
    const gutter = 38;
    const gridW = W - 2 * M - gutter;
    const cols = Math.max(1, L.columns.length);
    const colW = gridW / cols;
    const headH = 26;
    const gridTop = top + headH;
    const gridH = H - gridTop - 22;
    const pxPerMin = gridH / Math.max(60, L.endMin - L.startMin);
    const y = (m: number) => gridTop + (m - L.startMin) * pxPerMin;
    if (!L.columns.length)
      p.text(
        "No appointments or blockouts in any operatory.",
        W / 2,
        gridTop + 40,
        { size: 12, color: MUTED, align: "center" },
      );
    L.columns.forEach((c, i) => {
      const x = M + gutter + i * colW;
      const fill = headerColor(c, s);
      const ink = inkOn(fill);
      const t = s.opTotals[c.id] ?? { net: 0, gross: 0 };
      p.rect(x, top, colW, headH, { fill });
      p.text(c.name || c.abbr, x + colW / 2, top + 10, {
        size: 8,
        bold: true,
        color: ink,
        align: "center",
        maxWidth: colW - 4,
      });
      p.text(
        `${money(t.net)}${t.gross !== t.net ? ` (gross ${money(t.gross)})` : ""}`,
        x + colW / 2,
        top + 21,
        { size: 7, color: ink, align: "center", maxWidth: colW - 4 },
      );
      p.line(x, gridTop, x, gridTop + gridH, BORDER, 0.5);
    });
    for (let m = L.startMin; m <= L.endMin; m += 15) {
      const yy = y(m);
      const hour = m % 60 === 0;
      p.line(
        M + gutter,
        yy,
        W - M,
        yy,
        hour ? hex("#c9c8c0") : hex("#efeee9"),
        hour ? 0.6 : 0.3,
      );
      if (m % 30 === 0 && m < L.endMin) {
        const h = Math.floor(m / 60);
        p.text(
          `${((h + 11) % 12) + 1}:${String(m % 60).padStart(2, "0")}${h < 12 ? "a" : "p"}`,
          M + gutter - 4,
          yy + 7,
          { size: 7, color: MUTED, align: "right" },
        );
      }
    }
    for (const b of L.blockouts) {
      const fill = tint(b.color ?? hex("#9a9a9a"), 0.72);
      for (const ci of b.cols) {
        const x = M + gutter + ci * colW;
        p.rect(x + 0.5, y(b.start), colW - 1, (b.end - b.start) * pxPerMin, {
          fill,
        });
        p.text(
          `${b.type}${b.note ? ` — ${b.note}` : ""}`,
          x + 3,
          y(b.start) + 8,
          { size: 6.5, color: hex("#333333"), maxWidth: colW - 6 },
        );
      }
    }
    for (const a of L.appts) {
      const prov = s.providers.find(
        (x) => x.id === (a.isHygiene && a.hyg ? a.hyg : a.prov),
      );
      const base = a.color ?? prov?.color ?? hex("#7f9cc0");
      const fill = tint(base, 0.35);
      const laneW = colW / a.lanes;
      const x = M + gutter + a.col * colW + a.lane * laneW + 1;
      const yy = y(a.start);
      const h = a.minutes * pxPerMin;
      p.rect(x, yy + 0.5, laneW - 2, h - 1, {
        fill,
        stroke: base,
        lineWidth: 0.8,
      });
      const ink = inkOn(fill);
      const provLabel = [
        s.providers.find((z) => z.id === a.prov)?.label,
        a.hyg ? s.providers.find((z) => z.id === a.hyg)?.label : null,
      ]
        .filter(Boolean)
        .join(" / ");
      const lines = [
        {
          t: `${hhmm(a.start)} ${a.patient}${a.status !== "Scheduled" ? ` (${a.status})` : ""}`,
          bold: true,
        },
        { t: provLabel, bold: false },
        { t: a.procedures.join(", "), bold: false },
        {
          t: `${money(a.production)}${a.gross !== a.production ? ` (gross ${money(a.gross)})` : ""}`,
          bold: true,
        },
      ];
      const maxLines = Math.max(1, Math.floor((h - 2) / 7.5));
      lines
        .filter((l) => l.t)
        .slice(0, maxLines)
        .forEach((l, i) => {
          p.text(l.t, x + 2, yy + 7.5 + i * 7.5, {
            size: 6.5,
            bold: l.bold,
            color: ink,
            maxWidth: laneW - 5,
          });
        });
    }
    p.text(
      `T Management · times in practice timezone · ${s.appts.length} appointments`,
      M,
      H - 8,
      { size: 6.5, color: MUTED },
    );
  }
  if (!doc.pages.length) {
    const p = doc.addPage(W, H);
    drawWordmark(p, M, 16);
    p.text("No offices selected.", W / 2, 120, { size: 14, align: "center" });
  }
  return { bytes: doc.toBytes(), text: doc.allText() };
}
