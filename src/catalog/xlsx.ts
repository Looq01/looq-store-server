/**
 * Dependency-free .xlsx reader / writer / patcher on Web APIs only (DecompressionStream / CompressionStream).
 *  - readXlsxSheets(buf)  -> every worksheet as a dense string grid
 *  - readXlsx(buf, name?) -> one sheet (first by default)
 *  - writeXlsx(sheets)    -> minimal workbook (inline strings, bold frozen header, column widths)
 *  - patchXlsx(orig, sheets) -> add/replace ONLY the named sheets; every other zip record is copied byte-for-byte
 */

const MAX_UNCOMPRESSED = 30 * 1024 * 1024; // total across one call (Workers have 128 MB)
const MAX_ROWS = 100_000;
const MAX_COLS = 16_384;
const MAX_CELL_CHARS = 32_767;

const te = new TextEncoder();
const td = new TextDecoder("utf-8");

function corrupt(why = ""): never {
  throw new Error(`Not a valid .xlsx file${why ? ` (${why})` : ""}`);
}

/* ------------------------------------------------------------------ streams */
async function runStream(data: Uint8Array, ts: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }, cap: number): Promise<Uint8Array> {
  const writer = ts.writable.getWriter();
  // Do not await the write before reading: large inputs would deadlock on back-pressure.
  const wp = writer.write(data as any).then(() => writer.close());
  wp.catch(() => {});
  const reader = ts.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > cap) {
        await reader.cancel().catch(() => {});
        throw new Error("Spreadsheet is too large (more than 30 MB uncompressed)");
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("Spreadsheet is too large")) throw e;
    throw new Error("Not a valid .xlsx file (corrupt compressed data)");
  }
  await wp.catch(() => {});
  return concat(chunks, total);
}

function concat(parts: Uint8Array[], total?: number): Uint8Array {
  const n = total ?? parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const inflateRaw = (data: Uint8Array, cap: number) => runStream(data, new DecompressionStream("deflate-raw") as any, cap);
const deflateRaw = (data: Uint8Array) => runStream(data, new CompressionStream("deflate-raw") as any, Number.MAX_SAFE_INTEGER);

/* ---------------------------------------------------------------------- crc */
let CRC_TABLE: Uint32Array | null = null;
export function crc32(data: Uint8Array): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ---------------------------------------------------------------------- zip */
interface ZipEntry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  compSize: number;
  uncompSize: number;
  localOffset: number;
  /** [start,end) of the central directory record */
  cdStart: number;
  cdEnd: number;
  /** end of the local record region (next record start or central dir start) */
  recordEnd: number;
}
interface Zip {
  buf: Uint8Array;
  dv: DataView;
  entries: ZipEntry[];
  byName: Map<string, ZipEntry>;
  cdOffset: number;
}

function readZip(buf: Uint8Array): Zip {
  if (buf.length < 22) corrupt("too small");
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) corrupt("zip directory not found");
  const count = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) corrupt("zip64 is not supported");
  if (cdOffset + cdSize > eocd || cdOffset > buf.length) corrupt("bad zip directory");
  const entries: ZipEntry[] = [];
  const byName = new Map<string, ZipEntry>();
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || dv.getUint32(p, true) !== 0x02014b50) corrupt("bad directory entry");
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const crc = dv.getUint32(p + 16, true);
    const compSize = dv.getUint32(p + 20, true);
    const uncompSize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);
    const end = p + 46 + nameLen + extraLen + commentLen;
    if (end > buf.length) corrupt("bad directory entry");
    const name = td.decode(buf.subarray(p + 46, p + 46 + nameLen));
    const e: ZipEntry = { name, flags, method, crc, compSize, uncompSize, localOffset, cdStart: p, cdEnd: end, recordEnd: 0 };
    entries.push(e);
    byName.set(name, e);
    p = end;
  }
  // record boundaries: next local offset (or start of the central directory)
  const offs = entries.map((e) => e.localOffset).concat(cdOffset).sort((a, b) => a - b);
  for (const e of entries) {
    const next = offs.find((o) => o > e.localOffset);
    e.recordEnd = next ?? cdOffset;
    if (e.localOffset + 30 > buf.length || e.recordEnd > buf.length) corrupt("bad local header");
  }
  return { buf, dv, entries, byName, cdOffset };
}

/** [start,end) of the (compressed) data of an entry, bounds-checked. */
function dataRange(z: Zip, e: ZipEntry): [number, number] {
  const p = e.localOffset;
  if (p + 30 > z.buf.length || z.dv.getUint32(p, true) !== 0x04034b50) corrupt("bad local header");
  const nameLen = z.dv.getUint16(p + 26, true);
  const extraLen = z.dv.getUint16(p + 28, true);
  const start = p + 30 + nameLen + extraLen;
  const end = start + e.compSize;
  if (end > z.buf.length || end > e.recordEnd) corrupt("entry out of range");
  return [start, end];
}

class Budget {
  used = 0;
  take(n: number) {
    this.used += n;
    if (this.used > MAX_UNCOMPRESSED) throw new Error("Spreadsheet is too large (more than 30 MB uncompressed)");
  }
}

async function readEntry(z: Zip, e: ZipEntry, budget: Budget): Promise<Uint8Array> {
  if (e.uncompSize > MAX_UNCOMPRESSED) throw new Error("Spreadsheet is too large (more than 30 MB uncompressed)");
  const [s, en] = dataRange(z, e);
  const data = z.buf.subarray(s, en);
  let out: Uint8Array;
  if (e.method === 0) out = data;
  else if (e.method === 8) out = await inflateRaw(data, MAX_UNCOMPRESSED - budget.used);
  else throw new Error(`Unsupported zip compression method ${e.method}`);
  budget.take(out.length);
  return out;
}

const readText = async (z: Zip, name: string, budget: Budget): Promise<string | null> => {
  const e = z.byName.get(name);
  return e ? td.decode(await readEntry(z, e, budget)) : null;
};

/* ---------------------------------------------------------------------- xml */
const decodeXml = (s: string): string =>
  s
    .replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, g: string) => {
      if (g[0] === "#") {
        const code = g[1] === "x" ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
        try {
          return String.fromCodePoint(code);
        } catch {
          return "";
        }
      }
      return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[g];
    })
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));

// eslint-disable-next-line no-control-regex
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const escXml = (s: string): string =>
  s
    .replace(INVALID_XML, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const attrsOf = (s: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out[m[1]] = decodeXml(m[2] ?? m[3] ?? "");
  return out;
};

/** Concatenate the <t> runs of an <si>/<is> block (skipping phonetic <rPh> runs). */
const textRuns = (xml: string): string => {
  xml = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
  let out = "";
  const re = /<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) out += decodeXml(m[1] ?? "");
  return out;
};

function colIndex(ref: string): number | null {
  const m = /^([A-Za-z]+)/.exec(ref);
  if (!m) return null;
  let n = 0;
  for (const c of m[1].toUpperCase()) n = n * 26 + (c.charCodeAt(0) - 64);
  return n - 1;
}

export function columnLetter(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/* ------------------------------------------------------------------- reader */
function parseSheetXml(xml: string, shared: string[]): string[][] {
  const grid: string[][] = [];
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let rm: RegExpExecArray | null;
  let rowCounter = 0;
  while ((rm = rowRe.exec(xml))) {
    rowCounter++;
    const rAttr = attrsOf(rm[1]).r;
    const rowIdx = rAttr && /^\d+$/.test(rAttr) ? parseInt(rAttr, 10) - 1 : rowCounter - 1;
    if (rowIdx < 0) continue;
    if (rowIdx >= MAX_ROWS) {
      if (!rm[2] || !/<v\b|<is\b/.test(rm[2])) continue;
      throw new Error(`Sheet has data beyond row ${MAX_ROWS}`);
    }
    const cells: string[] = [];
    const body = rm[2] ?? "";
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm: RegExpExecArray | null;
    let colCounter = 0;
    while ((cm = cellRe.exec(body))) {
      const a = attrsOf(cm[1]);
      const col = a.r ? colIndex(a.r) ?? colCounter : colCounter;
      colCounter = col + 1;
      if (col >= MAX_COLS) continue;
      const inner = cm[2] ?? "";
      let value = "";
      const t = a.t;
      if (t === "inlineStr") value = textRuns(inner);
      else {
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        const raw = v ? decodeXml(v[1]) : "";
        if (t === "s") value = shared[parseInt(raw, 10)] ?? "";
        else if (t === "b") value = raw === "1" ? "true" : "false";
        else if ((!t || t === "n") && raw !== "") {
          const n = Number(raw);
          value = Number.isFinite(n) ? String(parseFloat(n.toPrecision(15))) : raw;
        } else value = raw;
      }
      if (value.length > MAX_CELL_CHARS) value = value.slice(0, MAX_CELL_CHARS);
      while (cells.length < col) cells.push("");
      cells[col] = value;
    }
    while (grid.length < rowIdx) grid.push([]);
    grid[rowIdx] = cells;
  }
  while (grid.length && grid[grid.length - 1].every((c) => c === "")) grid.pop();
  const width = grid.reduce((w, r) => Math.max(w, r.length), 0);
  return grid.map((r) => {
    const out = r.slice();
    while (out.length < width) out.push("");
    return out;
  });
}

interface SheetRef {
  name: string;
  path: string;
}

function resolveTarget(target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = `xl/${target}`.split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "..") out.pop();
    else if (p !== ".") out.push(p);
  }
  return out.join("/");
}

async function listSheets(z: Zip, budget: Budget): Promise<SheetRef[]> {
  const wb = await readText(z, "xl/workbook.xml", budget);
  const rels = await readText(z, "xl/_rels/workbook.xml.rels", budget);
  const refs: SheetRef[] = [];
  if (wb && rels) {
    const relMap = new Map<string, string>();
    const rr = /<Relationship\b([^>]*)>/g;
    let m: RegExpExecArray | null;
    while ((m = rr.exec(rels))) {
      const a = attrsOf(m[1]);
      if (a.Id && a.Target) relMap.set(a.Id, resolveTarget(a.Target));
    }
    const sr = /<sheet\b([^>]*)>/g;
    while ((m = sr.exec(wb))) {
      const a = attrsOf(m[1]);
      const ridKey = Object.keys(a).find((k) => k === "id" || k.endsWith(":id"));
      const path = ridKey ? relMap.get(a[ridKey]) : undefined;
      if (a.name && path && z.byName.has(path)) refs.push({ name: a.name, path });
    }
  }
  if (!refs.length) {
    const names = z.entries.map((e) => e.name).filter((n) => /^xl\/worksheets\/[^/]+\.xml$/.test(n)).sort();
    names.forEach((n, i) => refs.push({ name: `Sheet${i + 1}`, path: n }));
  }
  return refs;
}

export async function readXlsxSheets(buf: Uint8Array): Promise<{ name: string; rows: string[][] }[]> {
  const z = readZip(buf);
  const budget = new Budget();
  const shared: string[] = [];
  const sst = await readText(z, "xl/sharedStrings.xml", budget);
  if (sst) {
    const re = /<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(sst))) shared.push(textRuns(m[1] ?? ""));
  }
  const refs = await listSheets(z, budget);
  if (!refs.length) throw new Error("No worksheet found in .xlsx file");
  const out: { name: string; rows: string[][] }[] = [];
  for (const r of refs) {
    const xml = await readText(z, r.path, budget);
    out.push({ name: r.name, rows: xml == null ? [] : parseSheetXml(xml, shared) });
  }
  return out;
}

/** One sheet as a grid: the named sheet (case-insensitive) or the first. Throws when a named sheet is missing. */
export async function readXlsx(buf: Uint8Array, sheetName?: string): Promise<string[][]> {
  const sheets = await readXlsxSheets(buf);
  if (!sheetName) return sheets[0].rows;
  const hit = sheets.find((s) => s.name === sheetName) ?? sheets.find((s) => s.name.toLowerCase() === sheetName.toLowerCase());
  if (!hit) throw new Error(`Sheet "${sheetName}" not found (available: ${sheets.map((s) => s.name).join(", ")})`);
  return hit.rows;
}

/* ------------------------------------------------------------------- writer */
export interface WriteSheet {
  name: string;
  rows: (string | number | null)[][];
}

export function assertSheetName(name: string): void {
  if (typeof name !== "string" || !name.trim()) throw new Error("Sheet name is empty");
  if (name.length > 31) throw new Error(`Sheet name "${name}" is longer than 31 characters`);
  if (/[\[\]:*?\/\\]/.test(name)) throw new Error(`Sheet name "${name}" contains one of [ ] : * ? / \\`);
  if (name.startsWith("'") || name.endsWith("'")) throw new Error("Sheet name cannot start or end with an apostrophe");
}

function sheetXml(rows: (string | number | null)[][], styled: boolean): string {
  let maxCols = 0;
  for (const r of rows) maxCols = Math.max(maxCols, r.length);
  maxCols = Math.min(maxCols, MAX_COLS);
  const widths: number[] = new Array(maxCols).fill(8);
  const sample = Math.min(rows.length, 300);
  for (let r = 0; r < sample; r++)
    for (let c = 0; c < Math.min(rows[r].length, maxCols); c++) {
      const v = rows[r][c];
      if (v == null) continue;
      const len = String(v).split("\n").reduce((a, l) => Math.max(a, l.length), 0);
      widths[c] = Math.max(widths[c], Math.min(60, len + 2));
    }
  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
  ];
  if (styled && rows.length > 1) out.push('<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>');
  if (maxCols) out.push("<cols>" + widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("") + "</cols>");
  out.push("<sheetData>");
  rows.forEach((row, ri) => {
    const cells: string[] = [];
    for (let c = 0; c < Math.min(row.length, maxCols); c++) {
      const v = row[c];
      if (v == null || v === "") continue;
      const ref = `${columnLetter(c)}${ri + 1}`;
      const s = styled && ri === 0 ? ' s="1"' : "";
      if (typeof v === "number") {
        if (Number.isFinite(v)) cells.push(`<c r="${ref}"${s}><v>${v}</v></c>`);
      } else {
        const str = String(v).slice(0, MAX_CELL_CHARS);
        cells.push(`<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${escXml(str)}</t></is></c>`);
      }
    }
    out.push(cells.length ? `<row r="${ri + 1}">${cells.join("")}</row>` : `<row r="${ri + 1}"/>`);
  });
  out.push("</sheetData></worksheet>");
  return out.join("");
}

const NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT_SHEET = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml";
const REL_SHEET = `${NS_REL}/worksheet`;

const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  `<styleSheet xmlns="${NS_MAIN}">` +
  '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF2F2F2"/><bgColor indexed="64"/></patternFill></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

/* zip assembly */
type Item =
  | { kind: "raw"; entry: ZipEntry; z: Zip }
  | { kind: "new"; name: string; data: Uint8Array };

const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01 (deterministic output)

async function assembleZip(items: Item[]): Promise<Uint8Array> {
  if (items.length >= 0xffff) throw new Error("Too many files for a zip archive");
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const it of items) {
    if (it.kind === "raw") {
      const { z, entry: e } = it;
      parts.push(z.buf.subarray(e.localOffset, e.recordEnd));
      const cd = z.buf.slice(e.cdStart, e.cdEnd);
      new DataView(cd.buffer).setUint32(42, offset, true);
      central.push(cd);
      offset += e.recordEnd - e.localOffset;
    } else {
      const nameB = te.encode(it.name);
      const raw = it.data;
      let comp = await deflateRaw(raw);
      let method = 8;
      if (comp.length >= raw.length) {
        comp = raw;
        method = 0;
      }
      const crc = crc32(raw);
      const lh = new Uint8Array(30 + nameB.length);
      const ldv = new DataView(lh.buffer);
      ldv.setUint32(0, 0x04034b50, true);
      ldv.setUint16(4, 20, true);
      ldv.setUint16(6, 0x0800, true);
      ldv.setUint16(8, method, true);
      ldv.setUint16(10, DOS_TIME, true);
      ldv.setUint16(12, DOS_DATE, true);
      ldv.setUint32(14, crc, true);
      ldv.setUint32(18, comp.length, true);
      ldv.setUint32(22, raw.length, true);
      ldv.setUint16(26, nameB.length, true);
      lh.set(nameB, 30);
      parts.push(lh, comp);
      const cd = new Uint8Array(46 + nameB.length);
      const cdv = new DataView(cd.buffer);
      cdv.setUint32(0, 0x02014b50, true);
      cdv.setUint16(4, 20, true);
      cdv.setUint16(6, 20, true);
      cdv.setUint16(8, 0x0800, true);
      cdv.setUint16(10, method, true);
      cdv.setUint16(12, DOS_TIME, true);
      cdv.setUint16(14, DOS_DATE, true);
      cdv.setUint32(16, crc, true);
      cdv.setUint32(20, comp.length, true);
      cdv.setUint32(24, raw.length, true);
      cdv.setUint16(28, nameB.length, true);
      cdv.setUint32(42, offset, true);
      cd.set(nameB, 46);
      central.push(cd);
      offset += lh.length + comp.length;
    }
  }
  const cdBytes = concat(central);
  const end = new Uint8Array(22);
  const edv = new DataView(end.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(8, items.length, true);
  edv.setUint16(10, items.length, true);
  edv.setUint32(12, cdBytes.length, true);
  edv.setUint32(16, offset, true);
  if (offset + cdBytes.length > 0xfffffff0) throw new Error("Workbook too large");
  return concat([...parts, cdBytes, end]);
}

export async function writeXlsx(sheets: WriteSheet[]): Promise<Uint8Array> {
  if (!sheets.length) throw new Error("A workbook needs at least one sheet");
  const seen = new Set<string>();
  for (const s of sheets) {
    assertSheetName(s.name);
    const k = s.name.toLowerCase();
    if (seen.has(k)) throw new Error(`Duplicate sheet name "${s.name}"`);
    seen.add(k);
  }
  const n = sheets.length;
  const files: { name: string; text: string }[] = [
    {
      name: "[Content_Types].xml",
      text:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${CT_SHEET}"/>`).join("") +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
    },
    {
      name: "_rels/.rels",
      text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${NS_PKG_REL}"><Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: "xl/workbook.xml",
      text:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><sheets>` +
        sheets.map((s, i) => `<sheet name="${escXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") +
        "</sheets></workbook>",
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      text:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${NS_PKG_REL}">` +
        sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL_SHEET}" Target="worksheets/sheet${i + 1}.xml"/>`).join("") +
        `<Relationship Id="rId${n + 1}" Type="${NS_REL}/styles" Target="styles.xml"/></Relationships>`,
    },
    { name: "xl/styles.xml", text: STYLES_XML },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, text: sheetXml(s.rows, true) })),
  ];
  return assembleZip(files.map((f) => ({ kind: "new", name: f.name, data: te.encode(f.text) })));
}

/* ------------------------------------------------------------------- patcher */
/**
 * Add or replace the named sheets in an existing workbook. All other zip records are copied byte-for-byte; only
 * workbook.xml, workbook.xml.rels and [Content_Types].xml (and a replaced sheet's own part) are rewritten.
 */
export async function patchXlsx(original: Uint8Array, sheets: WriteSheet[]): Promise<Uint8Array> {
  const seenNames = new Set<string>();
  for (const s of sheets) {
    assertSheetName(s.name);
    const k = s.name.toLowerCase();
    if (seenNames.has(k)) throw new Error(`Duplicate sheet name "${s.name}"`);
    seenNames.add(k);
  }
  const z = readZip(original);
  const budget = new Budget();
  const wbPath = "xl/workbook.xml";
  const relsPath = "xl/_rels/workbook.xml.rels";
  const ctPath = "[Content_Types].xml";
  let wb = await readText(z, wbPath, budget);
  let rels = await readText(z, relsPath, budget);
  let ct = await readText(z, ctPath, budget);
  if (wb == null || rels == null || ct == null) corrupt("workbook parts missing");
  const existing = await listSheets(z, budget);

  const replaced = new Map<string, Uint8Array>(); // part path -> new content
  const dropped = new Set<string>();
  const added = new Map<string, Uint8Array>();

  // relationship prefix used by <sheet r:id=…>
  let rp = /xmlns:(\w+)\s*=\s*["']http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships["']/.exec(wb)?.[1];
  if (!rp) {
    rp = "r";
    wb = wb.replace(/<workbook\b/, `<workbook xmlns:r="${NS_REL}"`);
  }
  const usedRids = new Set<string>();
  for (const m of rels.matchAll(/\bId\s*=\s*["']([^"']+)["']/g)) usedRids.add(m[1]);
  let ridN = 0;
  for (const id of usedRids) {
    const m = /^rId(\d+)$/.exec(id);
    if (m) ridN = Math.max(ridN, parseInt(m[1], 10));
  }
  let sheetIdN = 0;
  for (const m of wb.matchAll(/<sheet\b[^>]*?\bsheetId\s*=\s*["'](\d+)["']/g)) sheetIdN = Math.max(sheetIdN, parseInt(m[1], 10));
  let fileN = 0;
  for (const e of z.entries) {
    const m = /^xl\/worksheets\/sheet(\d+)\.xml$/.exec(e.name);
    if (m) fileN = Math.max(fileN, parseInt(m[1], 10));
  }
  let touchedExisting = false;

  for (const s of sheets) {
    const xml = te.encode(sheetXml(s.rows, false));
    const hit = existing.find((x) => x.name.toLowerCase() === s.name.toLowerCase());
    if (hit) {
      replaced.set(hit.path, xml);
      const relFile = hit.path.replace(/^(.*\/)([^/]+)$/, "$1_rels/$2.rels");
      if (z.byName.has(relFile)) dropped.add(relFile);
      touchedExisting = true;
      continue;
    }
    const rid = `rId${++ridN}`;
    const id = ++sheetIdN;
    const path = `xl/worksheets/sheet${++fileN}.xml`;
    if (!/<\/sheets>/.test(wb)) corrupt("workbook has no <sheets>");
    wb = wb.replace("</sheets>", `<sheet name="${escXml(s.name)}" sheetId="${id}" ${rp}:id="${rid}"/></sheets>`);
    if (!/<\/Relationships>/.test(rels)) corrupt("bad workbook rels");
    rels = rels.replace("</Relationships>", `<Relationship Id="${rid}" Type="${REL_SHEET}" Target="worksheets/sheet${fileN}.xml"/></Relationships>`);
    if (!/<\/Types>/.test(ct)) corrupt("bad content types");
    ct = ct.replace("</Types>", `<Override PartName="/${path}" ContentType="${CT_SHEET}"/></Types>`);
    added.set(path, xml);
  }

  // a replaced sheet invalidates the calculation chain; Excel rebuilds it
  if (touchedExisting && z.byName.has("xl/calcChain.xml")) {
    dropped.add("xl/calcChain.xml");
    ct = ct.replace(/<Override\b[^>]*PartName\s*=\s*["']\/xl\/calcChain\.xml["'][^>]*\/>/, "");
    rels = rels.replace(/<Relationship\b[^>]*Target\s*=\s*["'](?:\/xl\/)?calcChain\.xml["'][^>]*\/>/, "");
  }

  const rewritten = new Map<string, Uint8Array>([
    [wbPath, te.encode(wb)],
    [relsPath, te.encode(rels)],
    [ctPath, te.encode(ct)],
  ]);
  const items: Item[] = [];
  for (const e of z.entries) {
    if (dropped.has(e.name)) continue;
    const repl = rewritten.get(e.name) ?? replaced.get(e.name);
    if (repl) items.push({ kind: "new", name: e.name, data: repl });
    else items.push({ kind: "raw", entry: e, z });
  }
  for (const [name, data] of added) items.push({ kind: "new", name, data });
  return assembleZip(items);
}
