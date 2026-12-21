/** Demo data: ships with the server; orders live in the platform database only. */
import { demoProducts } from "../catalog/demo.js";
import type { CatalogSource } from "./types.js";

export const demoSource: CatalogSource = {
  kind: "demo",
  label: "Demo data",
  async capabilities() {
    return { capabilities: { read: true, write: true, realtime: false, catalogEdit: false }, canWriteOrders: true };
  },
  async load(_svc, tenant) {
    return { kind: "products", products: demoProducts(tenant.config.currency), report: null };
  },
};
