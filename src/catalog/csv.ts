/** RFC-4180 CSV reader/writer. Pure functions, no I/O. */

/** Parse CSV text into rows of strings. Handles quotes, commas/newlines inside quotes, "" escapes, CRLF/LF/CR, BOM. Blank rows are dropped. */
export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;

  const endField = () => {
    row.push(field);
    field = "";
    fieldStarted = false;
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === ",") {
      endField();
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      endRow();
    } else if (ch === "\n") {
      endRow();
    } else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (field !== "" || fieldStarted || row.length) endRow();
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

/**
 * Spreadsheet formula injection: a text cell that starts with = + - @ (or tab/CR) is evaluated by Excel / LibreOffice / Sheets when the
 * file is opened or exported. Customer-supplied text is therefore prefixed with a single quote. Plain numbers ("-5", "+91 98765 43210") stay as they are.
 */
const FORMULA_START = /^[=+\-@\t\r]/;
const NUMBER_LIKE = /^[+-]?\d[\d\s().,-]*$/;
export const neutralizeFormula = (s: string): string => (FORMULA_START.test(s) && !NUMBER_LIKE.test(s) ? `'${s}` : s);
/** Applies neutralizeFormula to every string cell of a row; numbers and empty cells are untouched. */
export const safeRow = <T extends string | number | null | undefined>(row: T[]): (T | string)[] => row.map((c) => (typeof c === "string" ? neutralizeFormula(c) : c));

const needsQuote = /[",\r\n]|^\s|\s$/;

/** Serialise rows to CSV (CRLF line endings, fields quoted only when needed). */
export function toCsv(rows: (string | number | null | undefined)[][]): string {
  return rows
    .map((r) =>
      r
        .map((c) => {
          const s = c == null ? "" : typeof c === "string" ? neutralizeFormula(c) : String(c);
          return needsQuote.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(",")
    )
    .join("\r\n") + (rows.length ? "\r\n" : "");
}
