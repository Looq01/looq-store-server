import type { StorefrontConfig, StorePageKey } from "./types.js";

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
  theme: { background: "white", fontPair: "inter", corners: "soft" },
  faviconUrl: "",
  pages: {},
  whiteLabel: false,
  orderModes: {
    hosted: { enabled: true },
    chat: {
      enabled: false,
      whatsapp: { enabled: true, number: "" },
      telegram: { enabled: false, username: "" },
      collect: { name: "required", phone: "required", address: "optional", note: "optional" },
      template: "Hi {{store_name}}, I would like to order (ref {{order_ref}}):\n\n{{items}}\n\nTotal: {{total}}\n\nName: {{customer_name}}\nPhone: {{customer_phone}}\nAddress: {{customer_address}}\nNote: {{note}}\n\nOrder details: {{order_link}}",
      confirmation: "Your order was sent to {{store_name}}. They will confirm payment and delivery with you.",
    },
    ownPayment: { enabled: false, provider: "none", publishableKey: "", upiId: "", paymentLink: "", secretConfigured: false },
  },
};

/** Placeholder pages with {{store_name}}-style fields, used when the owner has not written their own. Not legal advice: owners must review. */
export const DEFAULT_PAGES: Record<StorePageKey, string> = {
  terms: "# Terms & Conditions\n\nThese terms apply to purchases from **{{store_name}}** ({{site_url}}). By placing an order you agree to them.\n\n## Orders\nAn order is confirmed when we send you an order confirmation. We may cancel orders we cannot fulfil and will refund any payment received.\n\n## Prices and payment\nPrices include applicable taxes unless stated. We accept the payment methods shown at checkout.\n\n## Delivery and returns\nSee our Shipping and Returns pages.\n\n## Contact\n{{store_name}}, {{contact_email}}, {{contact_phone}}\n\n*Placeholder text. The store owner should review and edit these terms.*",
  privacy: "# Privacy Policy\n\n**{{store_name}}** collects only the details needed to process your order: name, phone, address and email. We do not sell your data.\n\n## How we use it\nTo deliver orders, send order updates and provide support.\n\n## Your rights\nYou can ask us to access or delete your data at {{contact_email}}.\n\n*Placeholder text. The store owner should review and edit this policy.*",
  shipping: "# Shipping\n\n{{store_name}} ships to the address you give at checkout. Delivery usually takes 3-7 working days. Shipping charges are shown before you pay.\n\nQuestions? {{contact_email}} {{contact_phone}}",
  returns: "# Returns & Refunds\n\nIf something is not right, contact us within 7 days of delivery at {{contact_email}}. Unused items in original packaging can be returned. Refunds go to the original payment method.",
  about: "# About {{store_name}}\n\nTell your customers who you are, what you sell and why. Edit this page in your admin under Branding > Pages.",
  contact: "# Contact us\n\n**{{store_name}}**\n\nEmail: {{contact_email}}\nPhone: {{contact_phone}}\nAddress: {{contact_address}}\nHours: {{contact_hours}}",
  faq: "# FAQ\n\n**How do I track my order?** Use the Track order page with your order number and email or phone.\n\n**Can I pay on delivery?** Where available, choose Cash on delivery at checkout.\n\n**How do I return an item?** See our Returns page.",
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
