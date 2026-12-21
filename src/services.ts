import type { Env } from "./env.js";
import type { SqlDb } from "./storage/sql.js";
import type { KvStore } from "./storage/kv.js";

/** Process/isolate-wide services. Built once per request on Workers (cheap), once at boot on Node. */
export interface Services {
  env: Env;
  db: SqlDb;
  kv: KvStore;
  /** Keep the isolate alive for background work (Workers) / just detach (Node). Errors are swallowed + logged. */
  waitUntil(p: Promise<unknown>): void;
}

export function background(svc: Services, label: string, p: Promise<unknown>): void {
  svc.waitUntil(p.catch((e) => console.error(`[bg:${label}]`, e instanceof Error ? e.message : e)));
}

/* ---- tiny in-process event hooks (order.created, order.status_changed, stock.low, connector.failed …) ---- */
export type DomainEvent =
  | { type: "order.created"; tenantId: string; orderId: string }
  | { type: "order.status_changed"; tenantId: string; orderId: string; from: string; to: string }
  | { type: "payment.received"; tenantId: string; orderId: string }
  | { type: "stock.low"; tenantId: string; productId: string; title: string; stock: number }
  | { type: "connector.failed"; tenantId: string; message: string }
  | { type: "mapping.issue"; tenantId: string; message: string };

type Handler = (svc: Services, e: DomainEvent) => Promise<void>;
const handlers: Handler[] = [];
export const onEvent = (h: Handler) => void handlers.push(h);
/** Fire-and-forget: each handler is isolated, a failing handler never affects the request. */
export function emit(svc: Services, e: DomainEvent): void {
  for (const h of handlers) background(svc, `event:${e.type}`, h(svc, e));
}
