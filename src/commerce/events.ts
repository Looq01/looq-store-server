/** In-process fan-out of StoreEvents to admin SSE connections (tenant filtered). Per isolate: on Workers a connection only sees events of its own isolate. */
import type { StoreEvent } from "../contract/index.js";
import { onEvent } from "../services.js";

type Sub = (e: StoreEvent) => void;
const subs = new Map<string, Set<Sub>>();
export const MAX_SSE_PER_TENANT = 25;

export function subscribe(tenantId: string, fn: Sub): () => void {
  let s = subs.get(tenantId);
  if (!s) { s = new Set(); subs.set(tenantId, s); }
  s.add(fn);
  return () => { s!.delete(fn); if (!s!.size) subs.delete(tenantId); };
}
export const connectionCount = (tenantId: string) => subs.get(tenantId)?.size ?? 0;
export function publish(tenantId: string, e: StoreEvent): void {
  const s = subs.get(tenantId);
  if (!s) return;
  for (const fn of s) { try { fn(e); } catch { /* a dead connection never affects the others */ } }
}

// domain events -> StoreEvents (registered once at module load)
onEvent(async (_svc, e) => {
  if (e.type === "order.created") publish(e.tenantId, { type: "order.created", orderId: e.orderId, at: new Date().toISOString() });
});
