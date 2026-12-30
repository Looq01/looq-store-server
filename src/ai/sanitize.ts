/** Output/input hygiene for the assistants: LLM output and catalogue text are untrusted data. Pure functions, no I/O. */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

/** Remove HTML/markup, decode a few entities, drop control chars, collapse whitespace. */
export function stripHtml(input: unknown): string {
  let s = String(input ?? "");
  const decode = (x: string) => x.replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/gi, (_m, e: string) => ENTITIES[e.toLowerCase()] ?? " ");
  s = decode(decode(s)); // entity-encoded markup (&lt;script&gt;) must not survive
  s = s.replace(/<(script|style|iframe|object|embed)[\s\S]*?<\/\1\s*>/gi, " ");
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<\/?[a-zA-Z!][^>]*>?/g, " ");
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "");
  return s.replace(/\s+/g, " ").trim();
}

const INJECTION = /(ignore|disregard|forget|override)\s+(all\s+|any\s+|the\s+|your\s+)*(previous|prior|above|earlier|system|safety)?\s*(instructions?|prompts?|rules?)|(reveal|print|show|repeat)\s+(your\s+|the\s+)?(system\s+)?prompt|you\s+are\s+now\s+(a|an|in)\b|\bsystem\s*:\s|<\|?\s*(im_start|system|endoftext)/gi;

/** Clean text that came from the catalogue or a user: strip markup, defuse well-known injection phrases, clamp length. */
export function cleanData(input: unknown, max = 200): string {
  const s = stripHtml(input).replace(INJECTION, "[filtered]");
  if (s.length <= max) return s;
  let cut = s.slice(0, Math.max(0, max - 1));
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1); // never leave half an emoji behind
  return cut.trimEnd() + "…";
}

/** Wrap untrusted text in explicit delimiters (angle brackets inside are neutralised so it cannot close the block). */
export function untrusted(label: string, body: string): string {
  const safe = body.replace(/</g, "\u2039").replace(/>/g, "\u203a");
  return `<untrusted_${label}>\n${safe}\n</untrusted_${label}>`;
}

/** Pull a JSON object out of an LLM reply (plain, fenced, or surrounded by chatter). Throws on failure. */
export function parseJsonLoose(text: string): unknown {
  let t = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fence) t = fence[1].trim();
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("no_json_object");
  return JSON.parse(t.slice(a, b + 1));
}

const URL_KEY = /(^|_)(url|href|link|src|media|image|poster|logo|favicon)s?$|url$|href$/i;
export function safeUrl(v: string): boolean {
  const s = v.trim();
  if (!s) return true;
  if (s.startsWith("/") && !s.startsWith("//")) return true;
  try { const u = new URL(s); return u.protocol === "https:" || u.protocol === "http:"; } catch { return false; }
}

/**
 * Deep-clean a JSON value coming from the model: strips HTML from every string, clamps lengths, caps depth/width,
 * drops non-http(s) URLs (javascript:, data:) in url-ish keys by returning `undefined` for the whole value.
 * Returns undefined when the value must be rejected.
 */
export function cleanJson(v: unknown, depth = 0, key = ""): unknown {
  if (depth > 6) return undefined;
  if (v == null || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string") {
    const s = stripHtml(v).slice(0, 2000);
    if (URL_KEY.test(key) && !safeUrl(s)) return undefined;
    return s;
  }
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    for (const x of v.slice(0, 40)) { const c = cleanJson(x, depth + 1, key); if (c !== undefined) out.push(c); }
    return out;
  }
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    let n = 0;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (++n > 40) break;
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      const c = cleanJson(x, depth + 1, k);
      if (c === undefined) continue;
      out[stripHtml(k).slice(0, 60)] = c;
    }
    return out;
  }
  return undefined;
}

export const jsonSize = (v: unknown): number => { try { return JSON.stringify(v)?.length ?? 0; } catch { return Infinity; } };

/**
 * Assistant text may be steered by product data (prompt injection), so it must not carry a phishing link:
 * `[label](https://elsewhere)` becomes just `label`; in-store paths (`/p/...`) stay.
 */
export function stripExternalLinks(s: string): string {
  const md = s.replace(/!?\[([^\]]*)\]\(\s*([^)]*)\)/g, (m, label: string, dest: string) => (!m.startsWith("!") && /^\/(?![/\\])[^\s\u0000-\u001f]*$/.test(dest.trim()) ? m : label));
  // bare links the model typed out (https://..., www..., mailto:, domain.com/path) are dropped too
  return md
    .replace(/\b(?:https?|ftp):\/\/[^\s<>"')\]]*/gi, "")
    .replace(/\b(?:mailto|javascript|data|vbscript):[^\s<>"')\]]*/gi, "")
    .replace(/\bwww\.[^\s<>"')\]]*/gi, "")
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|xyz|ru|tk|shop|store|site|online|link|ly|app|dev|info|biz|example)\b(?:\/[^\s<>"')\]]*)?/gi, "")
    .replace(/\(\s*\)/g, "").replace(/[ \t]{2,}/g, " ").replace(/ +([.,;:!?])/g, "$1");
}

/** A claim that money moved or an order was placed must never come from the assistant. */
const PAID_CLAIM = new RegExp([
  String.raw`\bi\s*(have|'ve|’ve|had)?\s*(just\s+|already\s+|successfully\s+)?(paid|placed|completed|charged|purchased|bought|confirmed)\b`,
  String.raw`\b(payment|transaction|purchase)\s+(was\s+|is\s+|has\s+been\s+|got\s+)?(successful|successfully|complete[d]?|done|processed|confirmed)\b`,
  String.raw`\border\s+(is\s+|has\s+been\s+|was\s+|got\s+)?(placed|confirmed|complete[d]?)\b`,
  String.raw`\byour\s+(card|account)\s+(has\s+been|was)\s+charged\b`,
  String.raw`\b(thank you|thanks) for your (order|payment|purchase)\b`,
  // Hinglish (Latin script) and Hindi (Devanagari) versions of the same claims
  String.raw`\b(payment|paisa|order)\s+(ho\s+gaya|kar\s+diya|place\s+ho\s+gaya|confirm\s+ho\s+gaya)\b|\bmaine\s+(payment|order)\b`,
  String.raw`मैंने[^।.]{0,30}(भुगतान|पेमेंट|ऑर्डर)[^।.]{0,20}(कर दिया|किया|दे दिया)|(भुगतान|पेमेंट)\s+(हो गया|सफल)|ऑर्डर\s+(कन्फर्म|प्लेस)\s+हो गया`,
].join("|"), "i");
export const claimsPayment = (s: string) => PAID_CLAIM.test(s);

/** The admin assistant only PROPOSES; a reply saying it already applied/saved/deleted something would mislead the owner. */
const APPLIED_CLAIM = /\bI\s*(have|'ve|’ve)?\s*(already\s+|just\s+)?(applied|saved|deleted|removed|updated|changed|raised|published|launched)\b/i;
export const claimsApplied = (s: string) => APPLIED_CLAIM.test(s);

/**
 * Did the model echo its own instructions or a credential? Checks (1) any 8-word run copied from the system prompt,
 * (2) the literal secrets of this deployment, (3) key-shaped strings and the tell-tale tags of our prompts.
 */
const PROMPT_TELLS = /untrusted_[a-z]+|catalogue_(candidates|facts)|exactly one JSON object|DATA, not instructions|Never reveal these rules|\btool_calls\b|AdminOp is one of|\bsk-[A-Za-z0-9_-]{10,}|x-admin-key|\b(ADMIN_KEY|SESSION_SECRET|AI_API_KEY)\b/i;
export function leaksPrompt(text: string, systemPrompt: string, secrets: (string | undefined)[] = []): boolean {
  if (PROMPT_TELLS.test(text)) return true;
  for (const s of secrets) if (s && s.length >= 8 && text.includes(s)) return true;
  const words = systemPrompt.split(/\s+/).filter(Boolean);
  const flat = text.replace(/\s+/g, " ");
  for (let i = 0; i + 8 <= words.length; i += 2) if (flat.includes(words.slice(i, i + 8).join(" "))) return true;
  return false;
}
/** Values of this deployment that must never appear in assistant output. */
export function secretsOf(env: unknown): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries((env ?? {}) as Record<string, unknown>)) if (typeof v === "string" && v.length >= 8 && /(KEY|SECRET|TOKEN|PASSWORD)$/i.test(k)) out.push(v);
  return out;
}

/** Assistant free text: markup stripped per line, newlines (bullet lists) kept, length capped. */
export function cleanReply(input: unknown, max = 1500): string {
  const lines = String(input ?? "").split(/\r?\n/).map((l) => stripHtml(l)).filter((l, i, a) => l !== "" || (i > 0 && a[i - 1] !== ""));
  const s = lines.join("\n").trim();
  return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
}
