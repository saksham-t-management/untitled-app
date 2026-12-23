/**
 * Minimal dependency-free PDF writer (PDF 1.4, standard Helvetica fonts,
 * WinAnsi text, filled/stroked rectangles and lines). Coordinates are in
 * points from the top-left corner of the page.
 */

// Helvetica / Helvetica-Bold advance widths (1/1000 em) for ASCII 32–126.
const W_REG = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278,
  278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584,
  584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556,
  833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278,
  278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222,
  500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500,
  500, 334, 260, 334, 584,
];
const W_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278,
  278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584,
  584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611,
  833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333,
  278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278,
  556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556,
  500, 389, 280, 389, 584,
];

const WIN_ANSI: Record<string, number> = {
  "€": 0x80,
  "‚": 0x82,
  "„": 0x84,
  "…": 0x85,
  "‘": 0x91,
  "’": 0x92,
  "“": 0x93,
  "”": 0x94,
  "•": 0x95,
  "–": 0x96,
  "—": 0x97,
  "™": 0x99,
};

/** Map text to WinAnsi bytes; unsupported characters become close ASCII. */
export function encodeText(s: string): number[] {
  const out: number[] = [];
  for (const ch of s
    .replace(/→/g, "->")
    .replace(/[−‑]/g, "-")
    .replace(/≥/g, ">=")
    .replace(/≤/g, "<=")) {
    const c = ch.codePointAt(0) ?? 63;
    if (c >= 32 && c <= 126) out.push(c);
    else if (WIN_ANSI[ch] !== undefined) out.push(WIN_ANSI[ch]);
    else if (c >= 0xa0 && c <= 0xff) out.push(c);
    else if (ch === "\n" || ch === "\t") out.push(32);
    else out.push(63);
  }
  return out;
}

export function textWidth(s: string, size: number, bold = false): number {
  const w = bold ? W_BOLD : W_REG;
  let t = 0;
  for (const b of encodeText(s))
    t += b >= 32 && b <= 126 ? w[b - 32] : b === 0x97 ? 1000 : 556;
  return (t * size) / 1000;
}

/** Truncate with an ellipsis to fit a width. */
export function fitText(
  s: string,
  maxWidth: number,
  size: number,
  bold = false,
): string {
  if (textWidth(s, size, bold) <= maxWidth) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(`${s.slice(0, mid)}…`, size, bold) <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo ? `${s.slice(0, lo)}…` : "";
}

/** Greedy word wrap. */
export function wrapText(
  s: string,
  maxWidth: number,
  size: number,
  bold = false,
): string[] {
  const lines: string[] = [];
  for (const para of s.split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (textWidth(next, size, bold) <= maxWidth || !line) line = next;
      else {
        lines.push(line);
        line = word;
      }
    }
    lines.push(fitText(line, maxWidth, size, bold));
  }
  return lines;
}

export type Rgb = [number, number, number];
export function hex(h: string): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(h);
  if (!m) return [0, 0, 0];
  const n = Number.parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
/** Open Dental stores colors as signed 32-bit ARGB integers. */
export function odColor(v: unknown): Rgb | null {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return null;
  const u = n >>> 0;
  return [((u >> 16) & 255) / 255, ((u >> 8) & 255) / 255, (u & 255) / 255];
}
/** Readable text color on a background. */
export const inkOn = (c: Rgb): Rgb =>
  0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] > 0.55
    ? [0.05, 0.05, 0.05]
    : [1, 1, 1];
/** Lighten toward white (0..1). */
export const tint = (c: Rgb, k: number): Rgb =>
  c.map((x) => x + (1 - x) * k) as Rgb;

const f = (n: number) => (Math.round(n * 100) / 100).toString();
const col = (c: Rgb) => c.map((x) => f(Math.min(1, Math.max(0, x)))).join(" ");

function pdfString(s: string): string {
  let out = "(";
  for (const b of encodeText(s)) {
    if (b === 40 || b === 41 || b === 92) out += `\\${String.fromCharCode(b)}`;
    else if (b < 32 || b > 126) out += `\\${b.toString(8).padStart(3, "0")}`;
    else out += String.fromCharCode(b);
  }
  return `${out})`;
}

export type TextOpts = {
  size?: number;
  bold?: boolean;
  color?: Rgb;
  align?: "left" | "right" | "center";
  maxWidth?: number;
};

export class PdfPage {
  ops: string[] = [];
  texts: string[] = [];
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
  rect(
    x: number,
    y: number,
    w: number,
    h: number,
    o: { fill?: Rgb; stroke?: Rgb; lineWidth?: number } = {},
  ) {
    const Y = this.height - y - h;
    const parts = [`${f(x)} ${f(Y)} ${f(w)} ${f(h)} re`];
    if (o.fill) this.ops.push(`${col(o.fill)} rg`);
    if (o.stroke)
      this.ops.push(`${col(o.stroke)} RG ${f(o.lineWidth ?? 0.5)} w`);
    this.ops.push(
      `${parts[0]} ${o.fill && o.stroke ? "B" : o.fill ? "f" : "S"}`,
    );
  }
  line(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    color: Rgb = [0.8, 0.8, 0.8],
    width = 0.5,
  ) {
    this.ops.push(
      `${col(color)} RG ${f(width)} w ${f(x1)} ${f(this.height - y1)} m ${f(x2)} ${f(this.height - y2)} l S`,
    );
  }
  /** y is the text baseline. */
  text(s: string, x: number, y: number, o: TextOpts = {}): void {
    const size = o.size ?? 9;
    const str =
      o.maxWidth !== undefined ? fitText(s, o.maxWidth, size, o.bold) : s;
    if (!str) return;
    const w = textWidth(str, size, o.bold);
    const tx =
      o.align === "right" ? x - w : o.align === "center" ? x - w / 2 : x;
    this.ops.push(
      `BT ${col(o.color ?? [0.04, 0.04, 0.04])} rg /${o.bold ? "F2" : "F1"} ${f(size)} Tf ${f(tx)} ${f(this.height - y)} Td ${pdfString(str)} Tj ET`,
    );
    this.texts.push(str);
  }
  /** Save/restore a clip rectangle around drawing. */
  clip(x: number, y: number, w: number, h: number, draw: () => void) {
    this.ops.push(`q ${f(x)} ${f(this.height - y - h)} ${f(w)} ${f(h)} re W n`);
    draw();
    this.ops.push("Q");
  }
}

export class PdfDoc {
  pages: PdfPage[] = [];
  constructor(readonly title = "T Management report") {}
  addPage(width = 792, height = 612): PdfPage {
    const p = new PdfPage(width, height);
    this.pages.push(p);
    return p;
  }
  /** All text drawn, for tests and accessibility checks. */
  allText(): string {
    return this.pages.map((p) => p.texts.join("\n")).join("\n\f\n");
  }
  toBytes(): Uint8Array {
    const objs: string[] = [];
    const add = (s: string) => {
      objs.push(s);
      return objs.length;
    };
    const catalog = add("");
    const pagesId = add("");
    const f1 = add(
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    );
    const f2 = add(
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    );
    const kids: number[] = [];
    for (const p of this.pages) {
      const content = p.ops.join("\n");
      const cid = add(
        `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
      );
      kids.push(
        add(
          `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${f(p.width)} ${f(p.height)}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${cid} 0 R >>`,
        ),
      );
    }
    objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
    objs[pagesId - 1] =
      `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
    const info = add(
      `<< /Title ${pdfString(this.title)} /Producer (T Management) >>`,
    );
    let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
    const offsets: number[] = [];
    objs.forEach((o, i) => {
      offsets.push(Buffer.byteLength(out, "latin1"));
      out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    });
    const xref = Buffer.byteLength(out, "latin1");
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    for (const off of offsets)
      out += `${String(off).padStart(10, "0")} 00000 n \n`;
    out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return new Uint8Array(Buffer.from(out, "latin1"));
  }
}

export const BRAND: Rgb = hex("#013066");
export const MUTED: Rgb = hex("#52514e");
export const BORDER: Rgb = hex("#e1e0d9");

/** The existing T Management wordmark: brand square with "T", name, tagline. */
export function drawWordmark(p: PdfPage, x: number, y: number) {
  p.rect(x, y, 22, 22, { fill: BRAND });
  p.text("T", x + 11, y + 16, {
    size: 13,
    bold: true,
    color: [1, 1, 1],
    align: "center",
  });
  p.text("T Management", x + 30, y + 10, {
    size: 12,
    bold: true,
    color: BRAND,
  });
  p.text("Your Dental Partner — practice dashboards", x + 30, y + 21, {
    size: 7.5,
    color: MUTED,
  });
}
