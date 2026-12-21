import type { StorefrontConfig } from "./types.js";

export const DEFAULT_STOREFRONT: StorefrontConfig = {
  storeName: "Looq Store",
  tagline: "Quality products, delivered to your door.",
  logoUrl: "",
  accent: "#d6001c",
  hero: {
    eyebrow: "New season",
    title: "Wear what feels like you",
    subtitle: "Fresh arrivals across tops, denim, footwear and more.",
    cta: "Shop now",
    imageUrl: "https://images.unsplash.com/photo-1483985988355-763728e1935b?auto=format&fit=crop&w=1400&q=70",
  },
  announcement: "Free shipping on orders over ₹1,999",
  layout: { density: "comfortable" },
  home: { sections: [] },
  footer: {
    columns: [],
    legalLinks: [
      { label: "Privacy policy", href: "/p/privacy" },
      { label: "Terms of service", href: "/p/terms" },
    ],
    newsletter: true,
    copyright: "",
  },
  contact: { email: "", phone: "", address: "", hours: "" },
  social: { instagram: "", facebook: "", x: "", youtube: "", pinterest: "" },
  onboarded: false,
};

const sec = (id: string, type: any, props: Record<string, any>, extra: Record<string, any> = {}) => ({ id, type, enabled: true, props, ...extra });

export const DEFAULT_HOME_SECTIONS = [
  sec("hero", "hero", { layout: "single", height: "md", overlay: 25, align: "left", slides: [] }),
  sec("cats", "categories", { variant: "round", source: "top", limit: 12 }, { title: "Shop by category" }),
  sec("ad1", "ad", { placement: "home.afterHero" }),
  sec("new", "products", { source: "new", limit: 12, layout: "rail" }, { title: "New arrivals" }),
  sec("usp", "usp", { items: [
    { icon: "truck", title: "Fast delivery", text: "Quick shipping across the country" },
    { icon: "return", title: "Easy returns", text: "7-day hassle-free returns" },
    { icon: "shield", title: "Secure checkout", text: "Your details stay private" },
    { icon: "tag", title: "Honest prices", text: "No hidden charges" },
  ] }),
  sec("featured", "products", { source: "featured", limit: 12, layout: "rail" }, { title: "Featured" }),
  sec("spons", "products", { source: "sponsored", limit: 6, layout: "rail" }, { title: "Sponsored picks" }),
] as import("./types.js").HomeSection[];
