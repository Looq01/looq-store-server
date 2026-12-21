/** Ads: pluggable providers, IAB slot sizes, placements. Shared by server (validation/config) and web apps. */

export type AdProviderKind = "google" | "thirdparty" | "direct" | "sponsored";

export type AdSlotType =
  | "leaderboard"
  | "billboard"
  | "medium_rectangle"
  | "large_rectangle"
  | "half_page"
  | "wide_skyscraper"
  | "mobile_banner"
  | "large_mobile_banner"
  | "responsive"
  | "native_infeed";

/** Standard IAB sizes (px). null = fluid (fills the container; height reserved via `AD_FLUID_HEIGHT`). */
export const AD_SLOT_SIZES: Record<AdSlotType, { w: number; h: number } | null> = {
  leaderboard: { w: 728, h: 90 },
  billboard: { w: 970, h: 250 },
  medium_rectangle: { w: 300, h: 250 },
  large_rectangle: { w: 336, h: 280 },
  half_page: { w: 300, h: 600 },
  wide_skyscraper: { w: 160, h: 600 },
  mobile_banner: { w: 320, h: 50 },
  large_mobile_banner: { w: 320, h: 100 },
  responsive: null,
  native_infeed: null, // card sized: the grid decides
};
export const AD_FLUID_HEIGHT: Record<"responsive" | "native_infeed", number> = { responsive: 250, native_infeed: 380 };

export type AdPlacementId =
  | "home.afterHero"
  | "home.betweenRails"
  | "listing.top"
  | "listing.infeed"
  | "product.belowGallery"
  | "product.sidebar"
  | "cart.bottom";

/** Ads are never allowed on checkout/payment pages; there is deliberately no placement id for them. */
export const AD_PLACEMENT_LABELS: Record<AdPlacementId, string> = {
  "home.afterHero": "Home – after hero",
  "home.betweenRails": "Home – between product rails",
  "listing.top": "Category / search – top banner",
  "listing.infeed": "Category / search – in-feed (every N products)",
  "product.belowGallery": "Product page – below gallery",
  "product.sidebar": "Product page – sidebar (desktop)",
  "cart.bottom": "Cart – below items",
};

export interface AdPlacement {
  id: AdPlacementId;
  enabled: boolean;
  provider: AdProviderKind;
  desktop: AdSlotType;
  mobile: AdSlotType;
  /** listing.infeed: insert one ad after every N products (default 8). */
  everyN?: number;
  /** Max impressions of this placement per browser session (0 = unlimited). */
  frequencyCapPerSession?: number;
  /** google: GPT ad unit path ("/1234/home_top") or AdSense data-ad-slot id. */
  googleSlot?: string;
  /** thirdparty: HTML/JS snippet rendered inside a sandboxed iframe. Use {{w}} / {{h}} tokens for the slot size. */
  thirdpartySnippet?: string;
}

export interface AdsConfig {
  enabled: boolean;
  consent: {
    /** Show the cookie banner and load google/thirdparty scripts only after the visitor accepts. */
    required: boolean;
    /** Send Google Consent Mode v2 signals (default denied, updated on choice). */
    googleConsentMode: boolean;
  };
  google: { enabled: boolean; adsenseClientId: string; gamNetworkCode: string };
  thirdparty: { enabled: boolean; scriptUrl: string };
  placements: AdPlacement[];
  /** Raw ads.txt content served at /ads.txt. */
  adsTxt: string;
  /** Extra origins admins allow in CSP (script-src/frame-src/img-src/connect-src) for their ad providers. */
  cspAllowlist: string[];
}

export const DEFAULT_ADS: AdsConfig = {
  enabled: true,
  consent: { required: true, googleConsentMode: true },
  google: { enabled: false, adsenseClientId: "", gamNetworkCode: "" },
  thirdparty: { enabled: false, scriptUrl: "" },
  placements: [
    { id: "home.afterHero", enabled: true, provider: "direct", desktop: "leaderboard", mobile: "large_mobile_banner" },
    { id: "home.betweenRails", enabled: true, provider: "sponsored", desktop: "responsive", mobile: "responsive" },
    { id: "listing.top", enabled: true, provider: "direct", desktop: "leaderboard", mobile: "mobile_banner" },
    { id: "listing.infeed", enabled: true, provider: "sponsored", desktop: "native_infeed", mobile: "native_infeed", everyN: 8 },
    { id: "product.belowGallery", enabled: false, provider: "direct", desktop: "leaderboard", mobile: "large_mobile_banner" },
    { id: "product.sidebar", enabled: false, provider: "direct", desktop: "medium_rectangle", mobile: "medium_rectangle" },
    { id: "cart.bottom", enabled: false, provider: "direct", desktop: "leaderboard", mobile: "mobile_banner", frequencyCapPerSession: 3 },
  ],
  adsTxt: "",
  cspAllowlist: [],
};

/** Direct (house/sponsor) creative managed in admin. */
export interface AdCreative {
  id: string;
  name: string;
  sponsor: string;
  active: boolean;
  /** Placements it may run in. */
  placements: AdPlacementId[];
  mediaKind: "image" | "video";
  /** Desktop media (sized for the placement's desktop slot) */
  mediaUrl: string;
  /** Optional mobile creative; falls back to mediaUrl. */
  mobileMediaUrl?: string;
  alt: string;
  /** Destination; clicks go through GET /api/ads/:id/click (302). */
  link: string;
  startAt?: string; // ISO
  endAt?: string; // ISO
  weight: number; // relative rotation weight, >= 1
  impressions: number;
  clicks: number;
}

/** What GET /api/ads/config returns: AdsConfig without adsTxt (served separately) and without disabled placements' snippets. */
export type PublicAdsConfig = Omit<AdsConfig, "adsTxt">;
