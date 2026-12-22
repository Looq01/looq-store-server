/** LLM adapters over plain fetch. AI_PROVIDER = anthropic | openai (OpenAI-compatible, set AI_BASE_URL). Unset => demo engine. */
import type { Services } from "../services.js";

export type ProviderKind = "anthropic" | "openai";
export interface LlmMessage { role: "user" | "assistant"; content: string }
export interface LlmRequest { system: string; messages: LlmMessage[]; maxTokens?: number; timeoutMs?: number }

export function providerOf(svc: Services): ProviderKind | null {
  const p = (svc.env.AI_PROVIDER ?? "").trim().toLowerCase();
  if (!svc.env.AI_API_KEY) return null;
  if (p === "anthropic" || p === "openai") return p;
  // friendly names for any OpenAI-compatible endpoint (set AI_BASE_URL)
  if (p === "openai-compatible" || p === "openai_compatible" || p === "openrouter" || p === "groq" || p === "together") return "openai";
  return null;
}

const MAX_RESPONSE_CHARS = 200_000;
async function readJson(res: Response): Promise<any> {
  const t = (await res.text()).slice(0, MAX_RESPONSE_CHARS);
  try { return JSON.parse(t); } catch { throw new Error("llm_bad_response"); }
}

/** Returns the model's text. Throws Error(code) without ever including keys or provider bodies. */
export async function callLlm(svc: Services, req: LlmRequest): Promise<string> {
  const kind = providerOf(svc);
  if (!kind) throw new Error("llm_not_configured");
  const key = svc.env.AI_API_KEY as string;
  const maxTokens = req.maxTokens ?? 900;
  const signal = AbortSignal.timeout(req.timeoutMs ?? 20_000);
  if (kind === "anthropic") {
    const base = (svc.env.AI_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, "");
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST", signal,
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: svc.env.AI_MODEL || "claude-haiku-5-5", max_tokens: maxTokens, system: req.system, messages: req.messages }),
    });
    if (!res.ok) throw new Error(`llm_http_${res.status}`);
    const j = await readJson(res);
    const text = Array.isArray(j?.content) ? j.content.filter((b: any) => b?.type === "text").map((b: any) => String(b.text ?? "")).join("") : "";
    if (!text) throw new Error("llm_empty");
    return text;
  }
  const base = (svc.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const body: Record<string, unknown> = {
    model: svc.env.AI_MODEL || "gpt-4o-mini", max_tokens: maxTokens, temperature: 0.3,
    messages: [{ role: "system", content: req.system }, ...req.messages],
  };
  if (/^https:\/\/api\.openai\.com\//.test(base + "/")) body.response_format = { type: "json_object" };
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST", signal,
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`llm_http_${res.status}`);
  const j = await readJson(res);
  const text = String(j?.choices?.[0]?.message?.content ?? "");
  if (!text) throw new Error("llm_empty");
  return text;
}
