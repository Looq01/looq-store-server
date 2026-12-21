/**
 * Dev script (NOT part of the Worker bundle; nothing imports it): writes samples/*.csv|xlsx from the demo catalogue.
 *   npm run samples   (= tsc && node dist/scripts/generateSamples.js)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { productsToGrid } from "../catalog/categories.js";
import { toCsv } from "../catalog/csv.js";
import { demoProducts } from "../catalog/demo.js";
import { buildTemplateGrid } from "../catalog/parse.js";
import { writeXlsx } from "../catalog/xlsx.js";

const here = dirname(fileURLToPath(import.meta.url)); // dist/scripts
const out = join(here, "..", "..", "samples");
mkdirSync(out, { recursive: true });

const products = demoProducts("INR");
const grid = productsToGrid(products);
const template = buildTemplateGrid();

/** One row per StorefrontConfig key (flattened). Admin "Storefront" CSV import/export uses this shape. */
const storefront: string[][] = [
  ["key", "value", "notes"],
  ["storeName", "Aurora Mart", "Shown in the header, emails and the browser title"],
  ["tagline", "Everything you love, delivered fast.", "One line under the store name / in the footer"],
  ["logoUrl", "https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=200&q=70", "http(s) URL; empty = text logo"],
  ["accent", "#d6001c", "Hex colour for buttons and highlights"],
  ["announcement", "Free shipping on orders over ₹1,999", "Top banner text; empty hides the banner"],
  ["hero.eyebrow", "Monsoon sale", "Small text above the hero title"],
  ["hero.title", "Up to 60% off across 75 categories", "Hero headline"],
  ["hero.subtitle", "Phones, fashion, home, beauty and more.", "Hero sub text"],
  ["hero.cta", "Shop the sale", "Hero button label"],
  ["hero.imageUrl", "https://images.unsplash.com/photo-1483985988355-763728e1935b?auto=format&fit=crop&w=1400&q=70", "Hero image (http/https)"],
  ["layout.density", "comfortable", "compact | comfortable | spacious (product grid spacing)"],
  ["contact.email", "support@auroramart.example", "Public support email"],
  ["contact.phone", "+91 80 4000 1234", "Public support phone"],
  ["contact.address", "12 MG Road, Bengaluru 560001, India", "Shown in the footer"],
  ["contact.hours", "Mon-Sat, 9am-7pm IST", "Support hours"],
  ["social.instagram", "https://instagram.com/auroramart", "Empty hides the icon"],
  ["social.facebook", "https://facebook.com/auroramart", ""],
  ["social.x", "https://x.com/auroramart", ""],
  ["social.youtube", "https://youtube.com/@auroramart", ""],
  ["social.pinterest", "https://pinterest.com/auroramart", ""],
  ["footer.copyright", "© 2026 Aurora Mart. All rights reserved.", "Empty = auto-generated from the store name"],
  ["footer.newsletter", "true", "true | false - show the newsletter box"],
  ["footer.legal.1.label", "Privacy policy", "Legal links, numbered from 1"],
  ["footer.legal.1.href", "/p/privacy", ""],
  ["footer.legal.2.label", "Terms of service", ""],
  ["footer.legal.2.href", "/p/terms", ""],
  ["footer.legal.3.label", "Refund policy", ""],
  ["footer.legal.3.href", "/p/refunds", ""],
  ["footer.col.1.title", "Company", "Extra footer columns, numbered from 1 (Shop and Help are generated automatically)"],
  ["footer.col.1.link.1.label", "About us", ""],
  ["footer.col.1.link.1.href", "/p/about", ""],
  ["footer.col.1.link.2.label", "Careers", ""],
  ["footer.col.1.link.2.href", "/p/careers", ""],
  ["footer.col.2.title", "Sell with us", ""],
  ["footer.col.2.link.1.label", "Become a seller", ""],
  ["footer.col.2.link.1.href", "/p/sell", ""],
  ["footer.col.2.link.2.label", "Seller guidelines", ""],
  ["footer.col.2.link.2.href", "/p/seller-guidelines", ""],
];

const write = (name: string, data: string | Uint8Array) => {
  writeFileSync(join(out, name), data);
  console.log(`wrote samples/${name} (${typeof data === "string" ? data.length : data.length} bytes)`);
};

write("products.csv", toCsv(grid));
write("products.xlsx", await writeXlsx([{ name: "Products", rows: grid }]));
write("template.csv", toCsv(template));
write("template.xlsx", await writeXlsx([{ name: "Products", rows: template }]));
write("storefront.csv", toCsv(storefront));
console.log(`${products.length} products, ${grid.length - 1} variant rows`);
