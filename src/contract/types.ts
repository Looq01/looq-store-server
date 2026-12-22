/** Shared domain types. Every CommerceSource adapter maps its native data into these shapes. */

export type Money = number; // whole currency units with up to 2 decimals (799 or 799.5)

export interface ProductOption {
  /** e.g. "Size", "Colour" */
  name: string;
  values: string[];
}

export interface Variant {
  id: string;
  sku?: string;
  /** Display label, e.g. "M / Black" or "One size". */
  label: string;
  /** Option name -> value, e.g. { Size: "M", Colour: "Black" } */
  options: Record<string, string>;
  price: Money;
  compareAtPrice?: Money;
  /** Units in stock. null = untracked (always available). */
  stock: number | null;
  weightGrams?: number;
  image?: string;
}

export interface Product {
  id: string;
  /** URL-safe unique key (Shopify "handle"). */
  handle: string;
  title: string;
  /** Long (rich) description. */
  description?: string;
  subtitle?: string;
  /** One-line summary shown near the price. */
  shortDescription?: string;
  brand?: string;
  sellerName?: string;
  sellerDescription?: string;
  originCountry?: string;
  /** Handles of products that go well with this one (merchandising: pairs with, accessories, add-ons). */
  relatedHandles?: string[];
  /** Leaf category display name. */
  category: string;
  /** Category names root -> leaf, e.g. ["Electronics","Phones","Android"]. */
  categoryPath: string[];
  /** Slash-joined slug path of the leaf, e.g. "electronics/phones/android". */
  categoryHandle: string;
  collections: string[];
  subCategory?: string;
  productType?: string;
  gender?: string;
  /** 0-5, from source (optional). */
  rating?: number;
  ratingCount?: number;
  popularity?: number;
  /** Derived: round((compareAt-price)/compareAt*100). */
  discountPercent: number;
  /** true when the product is boosted as a sponsored (retail media) placement. */
  sponsored?: boolean;
  tags: string[];
  status: "active" | "draft" | "archived";
  images: string[];
  options: ProductOption[];
  variants: Variant[];
  currency: string;
  /** Lowest variant price / its compare-at (derived). */
  price: Money;
  compareAtPrice?: Money;
  /** Sum of variant stock; null when any variant is untracked. */
  stock: number | null;
  material?: string;
  care?: string;
  seoTitle?: string;
  seoDescription?: string;
  /** Free-form category-specific attributes (columns prefixed attr: in sheets), e.g. { Fit: "Slim", Neckline: "Crew" } */
  attributes: Record<string, string>;
  isFeatured?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface CartLine {
  productId: string;
  variantId: string;
  qty: number;
}

export interface PricedLine extends CartLine {
  title: string;
  handle: string;
  image?: string;
  variantLabel?: string;
  unitPrice: Money;
  compareAtPrice?: Money;
  lineTotal: Money;
  available: boolean;
  /** Max purchasable qty (null = untracked). */
  maxQty: number | null;
}

export interface PricedCart {
  id: string;
  lines: PricedLine[];
  itemCount: number;
  subtotal: Money;
  shipping: Money;
  total: Money;
  currency: string;
}

export interface Address {
  fullName: string;
  phone: string;
  email?: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  pincode: string;
  country: string;
}

export type OrderStatus = "pending" | "paid" | "processing" | "shipped" | "delivered" | "cancelled" | "refunded";
export const ORDER_STATUSES: OrderStatus[] = ["pending", "paid", "processing", "shipped", "delivered", "cancelled", "refunded"];

export type PaymentMethod = "cod" | "mock" | "razorpay";

export interface OrderLine {
  productId: string;
  variantId: string;
  sku?: string;
  title: string;
  variantLabel?: string;
  image?: string;
  qty: number;
  unitPrice: Money;
  lineTotal: Money;
}

export interface Order {
  id: string;
  number: string;
  status: OrderStatus;
  lines: OrderLine[];
  address: Address;
  paymentMethod: PaymentMethod;
  paymentStatus: "unpaid" | "paid" | "failed" | "refunded";
  paymentRef?: string;
  subtotal: Money;
  shipping: Money;
  total: Money;
  currency: string;
  delivery: "standard" | "express";
  createdAt: string;
  updatedAt: string;
}

/** What the PUBLIC API returns for an order: no address/phone/email beyond what the token holder already knows. */
export interface PublicOrder extends Omit<Order, "address"> {
  address: Pick<Address, "fullName" | "city" | "state" | "pincode" | "country">;
}

export interface SourceCapabilities {
  /** Catalogue can be read. */
  read: boolean;
  /** Orders / stock movements can be written back. false => checkout disabled. */
  write: boolean;
  /** Source pushes external changes (file watch, sheet polling/webhook) so the storefront refreshes live. */
  realtime: boolean;
  /** Products can be created/edited/imported through the admin (Mongo, Medusa). Sheets/Excel/CSV: edit the file instead. */
  catalogEdit: boolean;
}

export type SourceKind = "mongo" | "medusa" | "gsheet" | "excel" | "csv";

export interface SourceInfo {
  source: SourceKind;
  /** Short human label for the badge, e.g. "Google Sheet", "Excel", "CSV (read-only)", "Medusa", "MongoDB". */
  label: string;
  capabilities: SourceCapabilities;
  checkoutEnabled: boolean;
  checkoutDisabledReason?: string;
  /** false when required columns are missing (sheet/excel/csv): the catalogue is empty until fixed. */
  catalogLive: boolean;
  /** Count of validation errors+warnings from the last read (details: admin). */
  catalogIssues: number;
  paymentMethods: PaymentMethod[];
  currency: string;
  freeShippingOver: Money;
  shippingFlat: Money;
}

export interface ProductQuery {
  q?: string;
  /** Category handle path; includes all descendants. */
  category?: string;
  collection?: string;
  /** Multi-select filters (comma-separated in the URL). */
  brand?: string[];
  color?: string[];
  size?: string[];
  tag?: string[];
  gender?: string;
  /** Dynamic attribute filters, URL form: attr.RAM=8GB,12GB */
  attrs?: Record<string, string[]>;
  minPrice?: number;
  maxPrice?: number;
  minDiscount?: number;
  minRating?: number;
  inStock?: boolean;
  /** Fetch specific products by id or handle (wishlist). */
  ids?: string[];
  sort?: ProductSort;
  /** Opaque cursor from a previous page (preferred) ... */
  cursor?: string;
  /** ... or 1-based page. */
  page?: number;
  limit?: number;
  /** Ask for facet counts (cached server-side). */
  facets?: boolean;
  /** admin only */
  includeInactive?: boolean;
}

export interface ProductPage {
  items: Product[];
  total: number;
  page: number;
  limit: number;
  /** null when there are no more results. */
  nextCursor: string | null;
  /** Top-level category counts for the current query (kept for simple UIs). */
  categories: { name: string; count: number }[];
  facets?: Facets;
}

export type StoreEvent =
  | { type: "product.updated"; productId?: string; at: string }
  | { type: "order.created"; orderId: string; at: string }
  | { type: "stock.changed"; productId: string; variantId?: string; stock: number | null; at: string };

/* ---------- validation report (connect screen) ---------- */
export type IssueSeverity = "error" | "warning";
export interface ValidationIssue {
  severity: IssueSeverity;
  code: string;
  message: string;
  /** Sheet/tab name or file name */
  sheet?: string;
  /** 1-based row number in the sheet (header = row 1) */
  row?: number;
  /** Column header (and letter) */
  column?: string;
}
export interface ValidationReport {
  /** No errors (warnings allowed). */
  ok: boolean;
  /** Required columns present => catalogue can go live (row-level errors only skip those rows). */
  live: boolean;
  source: SourceKind;
  rowCount: number;
  productCount: number;
  variantCount: number;
  columnsFound: string[];
  missingRequired: string[];
  unknownColumns: string[];
  issues: ValidationIssue[];
}

/* ---------- storefront customisation ---------- */
export interface FooterLink { label: string; href: string }
export interface FooterColumn { title: string; links: FooterLink[] }
export interface StorefrontConfig {
  storeName: string;
  tagline: string;
  logoUrl: string;
  /** Accent colour, must be a hex colour; defaults to looq red. */
  accent: string;
  hero: { eyebrow: string; title: string; subtitle: string; cta: string; imageUrl: string };
  announcement: string;
  /** Product grid spacing: compact | comfortable (default) | spacious. */
  layout: { density: "compact" | "comfortable" | "spacious" };
  /** Ordered homepage sections (admin-editable). Empty/missing => DEFAULT_HOME_SECTIONS. */
  home: { sections: HomeSection[] };
  footer: {
    columns: FooterColumn[]; // extra/custom columns; "Shop" and "Help" columns are generated automatically when empty
    legalLinks: FooterLink[];
    newsletter: boolean;
    copyright: string;
  };
  contact: { email: string; phone: string; address: string; hours: string };
  social: { instagram: string; facebook: string; x: string; youtube: string; pinterest: string };
  onboarded: boolean;
  /** Curated theme options (accent stays top-level; the server rejects accents with poor contrast on white text). */
  theme: { background: "white" | "warm" | "cool" | "blush" | "sage" | "night"; fontPair: "inter" | "serif-sans" | "rounded" | "elegant" | "bold"; corners?: "sharp" | "soft" | "round" };
  faviconUrl: string;
  /** Owner-editable pages as Markdown. Placeholders {{store_name}} {{contact_email}} {{contact_phone}} {{contact_address}} {{contact_hours}} {{site_url}} are substituted at render time. */
  pages: Partial<Record<StorePageKey, string>>;
  /** Server-controlled (future paid white-label). The admin can never set it. When false the storefront MUST render the "Powered by looq" badge. */
  whiteLabel: boolean;
  /** How shoppers place orders. Several modes may be enabled. looq never handles money for chat/own-payment modes. */
  orderModes: OrderModes;
}
export type FieldRule = "required" | "optional" | "off";
export interface ChatOrderConfig {
  whatsapp: { enabled: boolean; /** digits only, with country code, e.g. 919876543210 */ number: string };
  telegram: { enabled: boolean; /** without @ */ username: string };
  collect: { name: FieldRule; phone: FieldRule; address: FieldRule; note: FieldRule };
  /** Message template. Placeholders: {{store_name}} {{order_ref}} {{items}} {{total}} {{customer_name}} {{customer_phone}} {{customer_address}} {{note}} {{order_link}} */
  template: string;
  confirmation: string;
}
export type OwnPaymentProvider = "none" | "razorpay" | "stripe" | "upi" | "link";
export interface OwnPaymentConfig {
  provider: OwnPaymentProvider;
  /** Publishable key only (Razorpay key id / Stripe pk_...). Secrets are stored server-side, write-only, never returned. */
  publishableKey: string;
  /** UPI VPA for upi:// intents, e.g. shop@bank */
  upiId: string;
  /** Hosted payment link (Razorpay/Stripe/Payment Link) opened after the order is placed. */
  paymentLink: string;
  /** true when a secret key / webhook secret is saved on the platform server (read-only flag). */
  secretConfigured: boolean;
}
export interface OrderModes {
  /** Platform checkout: cod / card / razorpay (existing flow). Always the mode for Medusa and looq-hosted stores. */
  hosted: { enabled: boolean };
  chat: { enabled: boolean } & ChatOrderConfig;
  ownPayment: { enabled: boolean } & OwnPaymentConfig;
}
export type StorePageKey = "terms" | "privacy" | "shipping" | "returns" | "about" | "contact" | "faq";
export const STORE_PAGE_KEYS: StorePageKey[] = ["terms", "privacy", "shipping", "returns", "about", "contact", "faq"];
export const STORE_PAGE_TITLES: Record<StorePageKey, string> = { terms: "Terms & Conditions", privacy: "Privacy Policy", shipping: "Shipping", returns: "Returns & Refunds", about: "About us", contact: "Contact us", faq: "FAQ" };

/* ---------- generic catalogue: categories, facets ---------- */
export interface Category {
  /** Stable id (handle path for derived trees, Medusa id for Medusa). */
  id: string;
  /** Slash-joined slug path, e.g. "electronics/phones/android". Used in URLs (/c/electronics/phones). */
  handle: string;
  name: string;
  parentId: string | null;
  rank: number;
  /** Products in this category including descendants. */
  productCount: number;
  image?: string;
  /** Only present when requested with depth > 0 or in the tree endpoint. */
  children?: Category[];
  hasChildren: boolean;
}

export interface FacetValue { value: string; count: number }
export interface Facets {
  categories: { handle: string; name: string; count: number }[]; // direct children of the current category (or roots)
  brands: FacetValue[];
  colors: FacetValue[];
  sizes: FacetValue[];
  tags: FacetValue[];
  price: { min: number; max: number; buckets: { from: number; to: number; count: number }[] };
  /** Count of products with discount >= min%. */
  discount: { min: number; count: number }[];
  /** Count of products with rating >= min. */
  rating: { min: number; count: number }[];
  availability: { inStock: number; outOfStock: number };
  /** Category-specific dynamic attributes (e.g. RAM, Storage, Fabric) -> values with counts. Only attributes present in the result set. */
  attributes: Record<string, FacetValue[]>;
}

export type ProductSort = "relevance" | "newest" | "price-asc" | "price-desc" | "discount" | "popularity" | "featured";

/* ---------- homepage builder ---------- */
export type HomeSectionType = "hero" | "banner" | "categories" | "products" | "mosaic" | "usp" | "text" | "ad";
export interface MediaRef { kind: "image" | "video"; url: string; poster?: string; alt?: string }
export interface SectionStyle {
  /** CSS colour or "" for default. Must be hex/rgb(a)/hsl/css var; the server rejects anything else. */
  bg?: string;
  fg?: string;
  padY?: "none" | "sm" | "md" | "lg";
  width?: "contained" | "full";
  radius?: "none" | "tile" | "card";
  /** Entrance animation (storefront honours prefers-reduced-motion). */
  animation?: "none" | "fade" | "slide-up" | "zoom";
}
export interface HomeSection {
  id: string;
  type: HomeSectionType;
  enabled: boolean;
  title?: string;
  subtitle?: string;
  style?: SectionStyle;
  /**
   * Per-type props (all optional, renderer must tolerate missing):
   * hero:       { layout:"single"|"split"|"carousel", height:"sm"|"md"|"lg"|"screen", slides: {media:MediaRef, eyebrow?, title?, subtitle?, cta?, href?}[], overlay:0-80, align:"left"|"center"|"right", autoplayMs?:number }
   * banner:     { media: MediaRef, href?, height:"sm"|"md"|"lg", cta? }
   * categories: { variant:"round"|"tile"|"chips", source:"top"|"manual", handles?: string[], limit?: number }
   * products:   { source:"new"|"featured"|"category"|"collection"|"sponsored"|"ids", value?: string, limit?: number, layout:"rail"|"grid", viewAllHref?: string }
   * mosaic:     { columns:2|3|4, cells: {media:MediaRef, title?, href?, span?:1|2}[] }
   * usp:        { items: {icon:"truck"|"return"|"shield"|"tag"|"headset"|"gift", title, text}[] }
   * text:       { body: string, align:"left"|"center" }
   * ad:         { placement: AdPlacementId }
   */
  props: Record<string, any>;
}

/* ---------- accounts / auth ---------- */
export type UserRole = "customer" | "staff" | "admin";
export interface User {
  id: string;
  email: string;
  name: string;
  phone?: string;
  role: UserRole;
  emailVerified: boolean;
  provider: "password" | "google" | "medusa";
  createdAt: string;
}
export interface AuthProviders {
  emailPassword: true;
  google: { enabled: boolean; clientId?: string };
  allowSignups: boolean;
  requireEmailVerification: boolean;
  passwordRules: { minLength: number };
  /** "looq" = our server owns accounts, "medusa" = accounts live in Medusa. */
  backend: "looq" | "medusa";
}
export interface AuthConfig {
  allowSignups: boolean;
  requireEmailVerification: boolean;
  /** clientSecret is write-only on PUT; GET returns hasSecret instead. */
  google: { enabled: boolean; clientId: string; clientSecret?: string; hasSecret?: boolean };
}

/* ---------- integrations (Telegram first; same pattern for future channels) ---------- */
export interface NotifyPrefs {
  newOrder: boolean;
  orderStatus: boolean;
  payment: boolean;
  lowStock: boolean;
  syncFailed: boolean;
  dailySummary: { enabled: boolean; /** 0-23, UTC+5:30 */ hour: number };
}
export interface TelegramStatus {
  /** false when TELEGRAM_BOT_TOKEN is not set on the server: the UI shows setup steps. */
  configured: boolean;
  botUsername?: string;
  /** Every admin of this store who linked their Telegram. */
  connections: { userId: string; name: string; username?: string; connectedAt: string }[];
  /** The calling admin. */
  mine: { connected: boolean; username?: string; prefs: NotifyPrefs };
}
export interface TelegramLink { code: string; deepLink: string; expiresAt: string }
