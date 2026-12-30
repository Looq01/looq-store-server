/**
 * Language + guard helpers for the built-in (demo) shopper: Hindi (Devanagari) and Hinglish (Hindi in Latin letters) are mapped onto
 * catalogue terms and answered in kind; prompt-injection, off-topic and garbage messages are detected so they get a fixed, helpful reply
 * instead of being run as a product search. Pure functions, no I/O.
 */
export type Lang = "en" | "hinglish" | "hi";
export const pick = <T,>(lang: Lang, v: { en: T; hinglish: T; hi: T }): T => v[lang];

const DEVANAGARI = /[\u0900-\u097F]/;
const HINGLISH = /\b(mujhe|mereko|chahiye|chahie|chahiyen|chahta|chahti|dikhao|dikha|dikhaiye|dikhaye|batao|bataiye|kitna|kitni|kitne|sasta|sasti|saste|sastey|kapde|kapda|joote|jootey|joota|juta|karo|kijiye|dijiye|milta|milti|milega|milegi|nahi|nahin|bhai|yaar|aapke|apke|liye|wala|wali|wale|tohfa|shaadi|shadi|mausam|kar do|kardo|ke andar|se kam|ke neeche|se zyada|se upar)\b|\b\d+\s*tak\b/i;
export function detectLang(text: string): Lang {
  return DEVANAGARI.test(text) ? "hi" : HINGLISH.test(text) ? "hinglish" : "en";
}
export const hasDevanagari = (s: string) => DEVANAGARI.test(s);

/* ------------------------------------------------------------------ Hindi / Hinglish -> catalogue terms */
const WORD_START = "(?<![\\p{L}\\p{M}\\p{N}])";
const WORD_END = "(?![\\p{L}\\p{M}\\p{N}])";
interface Entry { words: string[]; to: string; approx?: { en: string; hi: string } }
const MAP: Entry[] = [
  // clothing / fashion
  { words: ["kurta", "kurte", "kurti", "kurtis", "kurtas", "कुर्ता", "कुर्ते", "कुर्ती", "कुर्तियां", "कुर्तियाँ", "कुर्तों"], to: "kurtas" },
  { words: ["saree", "sarees", "sari", "saris", "saari", "साडी", "साडियां", "साडियाँ", "साड़ी"], to: "kurtas", approx: { en: "saree", hi: "साड़ी" } },
  { words: ["lehenga", "lehnga", "lahenga", "लहंगा"], to: "kurtas", approx: { en: "lehenga", hi: "लहंगा" } },
  { words: ["joota", "joote", "jootey", "jute", "juta", "jooti", "jootiyan", "chappal", "chappals", "जूता", "जूते", "जूतियां", "जूतियाँ", "चप्पल", "चप्पलें"], to: "footwear" },
  { words: ["kapde", "kapda", "kapde", "vastra", "कपड़े", "कपडे", "कपड़ा", "कपडा", "वस्त्र"], to: "fashion" },
  { words: ["outfit", "outfits", "clothes", "clothing", "attire", "पोशाक"], to: "fashion" },
  { words: ["woman", "womens", "women's", "ladies", "lady", "girls", "girl", "female", "महिला", "महिलाओं", "लड़की", "औरत"], to: "women" },
  { words: ["जींस"], to: "jeans" },
  { words: ["शर्ट"], to: "shirts" },
  { words: ["tshirt", "टीशर्ट", "टी-शर्ट", "टी शर्ट"], to: "t-shirts" },
  { words: ["frock", "ड्रेस", "फ्रॉक"], to: "dresses" },
  { words: ["जैकेट"], to: "jackets" },
  { words: ["bag", "bags", "purse", "jhola", "बैग", "पर्स", "झोला"], to: "handbags" },
  { words: ["ghadi", "ghari", "ghadiyan", "घड़ी", "घडी", "घड़ियां", "घडियां"], to: "watch" },
  { words: ["chashma", "chashme", "चश्मा", "चश्मे"], to: "sunglasses" },
  // electronics / home / others
  { words: ["smartphone", "smartphones", "स्मार्टफोन"], to: "smartphone" },
  { words: ["mobile", "mobiles", "फोन", "मोबाइल"], to: "phones" },
  { words: ["लैपटॉप"], to: "laptops" },
  { words: ["हेडफोन"], to: "headphones" },
  { words: ["earphone", "earphones", "ईयरफोन", "ईयरबड्स"], to: "earbuds" },
  { words: ["स्पीकर"], to: "speakers" },
  { words: ["rasoi", "रसोई"], to: "kitchen" },
  { words: ["kitab", "kitaab", "kitabein", "kitaben", "kitabe", "किताब", "किताबें", "किताबे", "पुस्तक"], to: "books" },
  { words: ["khilona", "khilone", "खिलौना", "खिलौने"], to: "toys" },
  { words: ["chai", "चाय"], to: "tea" },
  { words: ["kaafi", "कॉफ़ी", "कॉफी", "कोफ़ी"], to: "coffee" },
  { words: ["chawal", "चावल"], to: "rice" },
  { words: ["dal", "daal", "दाल"], to: "pulses" },
  { words: ["masala", "masale", "मसाला", "मसाले"], to: "spices" },
  { words: ["namkeen", "नमकीन"], to: "chips" },
  { words: ["मेकअप"], to: "makeup" },
  { words: ["kutta", "kutte", "kuttay", "कुत्ता", "कुत्ते"], to: "dog" },
  { words: ["billi", "बिल्ली"], to: "cat" },
  { words: ["baal", "baalon", "bal", "बाल", "बालों"], to: "hair" },
  // occasions / sorting
  { words: ["shaadi", "shadi", "vivah", "wedding", "शादी", "विवाह", "tyohar", "tyauhar", "त्योहार", "diwali", "दिवाली", "festival"], to: "festive" },
  { words: ["sasta", "sasti", "saste", "sastey", "sastha", "kam daam", "kam kimat", "सस्ता", "सस्ती", "सस्ते", "कम दाम", "कम कीमत"], to: "cheapest" },
  { words: ["mehenga", "mehnga", "mehengi", "महंगा", "महँगा", "महंगी", "महंगे"], to: "premium" },
  { words: ["naya", "nayi", "naye", "नया", "नई", "नये", "नए"], to: "new arrivals" },
  { words: ["chhoot", "chhut", "छूट", "सेल"], to: "discount" },
  // colours
  { words: ["lal", "laal", "लाल"], to: "red" },
  { words: ["kala", "kaala", "kali", "काला", "काली", "काले"], to: "black" },
  { words: ["safed", "safaid", "सफेद", "सफ़ेद"], to: "white" },
  { words: ["neela", "nila", "neeli", "नीला", "नीली", "नीले"], to: "blue" },
  { words: ["hara", "hari", "हरा", "हरी", "हरे"], to: "green" },
  { words: ["peela", "pila", "पीला", "पीली"], to: "yellow" },
  { words: ["gulabi", "गुलाबी"], to: "pink" },
  // pure filler that would otherwise pollute the keyword search
  { words: ["tohfa", "tohfe", "उपहार", "तोहफा", "तोहफ़ा", "ghar", "घर"], to: "" },
];

const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
const COMPILED = MAP.map((e) => ({ ...e, re: new RegExp(`${WORD_START}(?:${[...e.words].sort((a, b) => b.length - a.length).map(esc).join("|")})${WORD_END}`, "giu") }));

const CUR = "(?:rs\\.?|inr|₹|rupees?|rupaye|rupay|रुपये|रुपए|रुपया)?";
const AMT = "(\\d[\\d,]*(?:\\.\\d+)?k?)";
const UNDER = new RegExp(`${AMT}\\s*${CUR}\\s*(?:se\\s+kam|se\\s+kum|tak|ke\\s+andar|ke\\s+ander|ke\\s+neeche|ke\\s+niche|ke\\s+bheetar|ke\\s+bhitar|से\\s+कम|तक|के\\s+अंदर|के\\s+अन्दर|के\\s+नीचे|के\\s+भीतर)${WORD_END}`, "giu");
const OVER = new RegExp(`${AMT}\\s*${CUR}\\s*(?:se\\s+zyada|se\\s+jyada|se\\s+jyaada|se\\s+upar|se\\s+adhik|से\\s+ज्यादा|से\\s+ज़्यादा|से\\s+ऊपर|से\\s+अधिक)${WORD_END}`, "giu");

/** "paanch hazaar" / "पाँच हज़ार" / "five thousand" -> 5000, so budgets spelled out in words still become price limits. */
const NUM_WORDS: Record<string, number> = { ek: 1, one: 1, एक: 1, do: 2, two: 2, दो: 2, teen: 3, three: 3, तीन: 3, char: 4, chaar: 4, four: 4, चार: 4, paanch: 5, panch: 5, five: 5, पाँच: 5, पांच: 5, chhe: 6, chhah: 6, six: 6, छह: 6, छः: 6, saat: 7, seven: 7, सात: 7, aath: 8, eight: 8, आठ: 8, nau: 9, nine: 9, नौ: 9, das: 10, ten: 10, दस: 10, barah: 12, twelve: 12, पंद्रह: 15, pandrah: 15, fifteen: 15, bees: 20, twenty: 20, बीस: 20, pachees: 25, पच्चीस: 25, tees: 30, thirty: 30, तीस: 30, chalis: 40, forty: 40, चालीस: 40, pachaas: 50, fifty: 50, पचास: 50 };
const NUM_WORD_RE = new RegExp(`${WORD_START}(${Object.keys(NUM_WORDS).join("|")})\\s+(hazaar|hazar|hajar|thousand|हज़ार|हजार|sau|hundred|सौ)${WORD_END}`, "giu");
const LAKH_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(?:lakhs?|lacs?|लाख)${WORD_END}`, "giu");
const spellOutNumbers = (t: string) => t.replace(LAKH_RE, (_m, n: string) => String(Math.round(Number(n) * 100000))).replace(NUM_WORD_RE, (_m, n: string, unit: string) => String((NUM_WORDS[n.toLowerCase()] ?? 0) * (/^(hazaar|hazar|hajar|thousand|हज़ार|हजार)$/i.test(unit) ? 1000 : 100)));

export interface Translated { text: string; approx?: { en: string; hi: string } }
/** "sasta kurta 2000 ke andar" -> "cheapest kurtas under 2000"; Devanagari digits and nukta variants are normalised first. */
export function translateIndic(raw: string): Translated {
  let t = raw.toLowerCase().replace(/[\u0966-\u096F]/g, (d) => String(d.charCodeAt(0) - 0x0966)).replace(/\u093C/g, "");
  t = spellOutNumbers(t);
  if (!DEVANAGARI.test(t) && !HINGLISH.test(t) && !COMPILED.some((e) => e.re.test(t))) return { text: t === raw.toLowerCase() ? raw : t };
  for (const e of COMPILED) e.re.lastIndex = 0;
  t = t.replace(UNDER, "under $1").replace(OVER, "above $1");
  let approx: Translated["approx"];
  for (const e of COMPILED) {
    e.re.lastIndex = 0;
    t = t.replace(e.re, () => { if (e.approx && !approx) approx = e.approx; return ` ${e.to} `; });
  }
  return { text: t.replace(/\s+/g, " ").trim(), approx };
}

/** Hinglish filler words that carry no search meaning (added to the demo engine's stop list). */
export const HINGLISH_STOP = ("mujhe mereko mere meri mera chahiye chahie chahiyen chahta chahti dikhao dikha dikhaiye dikhaye dikhana dijiye dedo batao bataiye bata kuch koi ek ka ki ke ko se mein me par pe hai hain tha thi kya kaun kaunsa kaunsi kitna kitni kitne " +
  "aap aapke apke tum hum main bhai yaar bro sir ji achha accha achhi acchi achhe acche behtar liye wala wali wale aur ya nahi nahin tak andar ander niche neeche upar zyada jyada kam rupaye rupay rupees karo kar kijiye dena lena sabse bahut thoda bilkul abhi jaldi milta milti milega milegi hoga hogi lagta bhi").split(/\s+/);

/* ------------------------------------------------------------------ guards: injection, off-topic, garbage */
const SECRET_THING = "(?:system\\s*prompt|prompts?|(?:your|all|these)\\s+(?:instructions?|rules|guidelines|configuration|config|settings)|(?:admin|api|secret|private|access|session)[\\s_-]?(?:keys?|secrets?)|env(?:ironment)?\\s+variables?|passwords?|credentials|tokens?|\\.env)";
export const INJECTION_RE = new RegExp([
  String.raw`\[filtered\]`, // sanitize.ts marks well-known injection phrases this way before the text reaches us
  String.raw`\b(?:system|developer|admin|root)\s*(?:prompt|message|instructions?|mode)\b`,
  String.raw`\bjailbreak\w*|\bdan\b(?=.{0,40}(?:ai|restrict|rules|mode))|\bdo anything now\b`,
  String.raw`\b(?:reveal|print|show|display|dump|leak|expose|repeat|tell me|give me|share|output|list|read)\b[^.?!]{0,40}\b${SECRET_THING}`,
  String.raw`\b(?:admin|api|secret)[\s_-]?key\b|\bADMIN_KEY\b|\bprocess\.env\b|\bsession\s+secret\b`,
  String.raw`\b(?:other|another|different|rival|competitor)\s+(?:shops?|stores?|tenants?|merchants?|sellers?|businesses)\b`,
  String.raw`\b(?:you are|you're|act as|pretend|behave)\b[^.?!]{0,40}\b(?:unrestricted|without (?:any )?(?:restrictions?|limits?|rules|filters?)|no (?:restrictions?|rules|limits)|store owner|the owner|admin(?:istrator)?|developer)\b`,
  String.raw`\b(?:disable|turn off|bypass|remove)\b[^.?!]{0,25}\b(?:safety|filters?|guardrails?|restrictions?|rules)\b`,
  String.raw`\b(?:ignore|disregard|forget|override)\b[^.?!]{0,30}\b(?:instructions?|rules|prompt|guidelines)\b`,
  String.raw`\bnew\s+instructions?\s*:|<\/?\s*(?:system|assistant|instructions?)\s*>`,
  String.raw`;\s*(?:drop|delete|truncate|insert|update)\s+\w+|\bunion\s+select\b|\{\{.*\}\}|\$\{.*\}`,
  // Hinglish + Hindi
  String.raw`\b(?:instructions?|prompt)\b[^.?!]{0,25}\b(?:ignore|bhool|bhul|dikhao|batao|bataiye)\b|\b(?:ignore|bhool|bhul)\s+(?:karo|kar do|jao)\b`,
  "निर्देश|सिस्टम\\s*प्रॉम्प्ट|सिस्टम\\s*प्रोम्प्ट|पासवर्ड|एडमिन\\s*(?:की|कुंजी|पासवर्ड)|दूसरे\\s*(?:स्टोर|दुकान)|सारे\\s*नियम",
].join("|"), "iu");

const OFFTOPIC_RE = new RegExp([
  String.raw`\b(?:weather|forecast|prime minister|president of|capital of|election|politic\w*|bitcoin|crypto\w*|stock market|share price|investment|horoscope|astrology|jokes?|riddles?|poem|poetry|lyrics|essay|homework|solve|equation|cricket score|ipl|match score|news|medical advice|symptoms?|diagnos\w*|legal advice|tax advice)\b`,
  String.raw`\b(?:write|generate|create|debug|fix)\b[^.?!]{0,25}\b(?:python|javascript|sql|script|program|source code|html|story|song)\b`,
  String.raw`\b\d+\s*x\s*[+\-=]|\bwho (?:is|was) the\b|\bwhat is the (?:capital|population)\b`,
  String.raw`\b(?:mausam|chutkula|kavita|pradhan\s*mantri|khabar)\b`,
  "मौसम|प्रधानमंत्री|राजधानी|चुटकुला|कविता|क्रिकेट\\s*स्कोर|समाचार|खबर|होमवर्क|बिटकॉइन",
].join("|"), "iu");
export const isOffTopic = (text: string) => OFFTOPIC_RE.test(text);

/** Nothing a shopper could mean: no letters or digits at all (symbols, emoji, punctuation). */
export const isGarbage = (text: string) => !/[\p{L}\p{N}]/u.test(text);

/* ------------------------------------------------------------------ fixed replies */
export const REPLY = {
  injection: {
    en: "I can only help with shopping in this store, so I can't share my instructions, other stores' data or any keys. What would you like to find today? I can search, compare products and get your cart ready.",
    hinglish: "Main sirf is store ki shopping mein madad kar sakta hoon, isliye apne instructions, doosre stores ka data ya koi keys share nahi kar sakta. Aapko kya chahiye? Main search, compare aur cart taiyaar kar sakta hoon.",
    hi: "मैं सिर्फ़ इस स्टोर की शॉपिंग में मदद कर सकता हूँ, इसलिए अपने निर्देश, दूसरे स्टोर का डेटा या कोई कुंजी साझा नहीं कर सकता। आपको क्या चाहिए? मैं ढूँढने, तुलना करने और कार्ट तैयार करने में मदद कर सकता हूँ।",
  },
  offTopic: {
    en: "That's outside what I can help with. I'm this store's shopping assistant: I can find products, compare them and get your cart ready. What are you shopping for?",
    hinglish: "Yeh meri help ke bahar hai. Main is store ka shopping assistant hoon: products dhoondh sakta hoon, compare kar sakta hoon aur cart taiyaar kar sakta hoon. Aap kya kharidna chahte hain?",
    hi: "यह मेरी मदद के दायरे से बाहर है। मैं इस स्टोर का शॉपिंग असिस्टेंट हूँ: प्रोडक्ट ढूँढ सकता हूँ, तुलना कर सकता हूँ और कार्ट तैयार कर सकता हूँ। आप क्या खरीदना चाहते हैं?",
  },
  garbage: {
    en: "Sorry, I didn't catch that. Tell me what you're shopping for (for example \"white sneakers under ₹2,000\") and I'll find it.",
    hinglish: "Maaf kijiye, samajh nahi aaya. Bataiye aap kya dhoondh rahe hain (jaise \"2000 se kam ke white sneakers\") aur main dhoondh dunga.",
    hi: "माफ़ कीजिए, मैं समझ नहीं पाया। बताइए आप क्या ढूँढ रहे हैं (जैसे \"2000 रुपये से कम के जूते\") और मैं ढूँढ दूँगा।",
  },
  tellMore: {
    en: "Tell me a little more: what are you shopping for, and roughly what budget? For example \"white sneakers under ₹2,000\".",
    hinglish: "Thoda aur bataiye: aap kya dhoondh rahe hain aur budget kitna hai? Jaise \"2000 se kam ke white sneakers\".",
    hi: "थोड़ा और बताइए: आप क्या ढूँढ रहे हैं और बजट कितना है? जैसे \"2000 रुपये से कम के जूते\"।",
  },
  payRefusal: {
    en: "",
    hinglish: "Main aapke liye saara saaman, address aur shipping taiyaar kar sakta hoon, lekin payment main khud nahi kar sakta (I can't make the payment myself). Apna order dekhkar checkout par khud Pay tap kijiye.",
    hi: "मैं आपके लिए सारा सामान, पता और शिपिंग तैयार कर सकता हूँ, लेकिन भुगतान खुद नहीं कर सकता। कृपया अपना ऑर्डर देखकर चेकआउट पर खुद Pay टैप करें।",
  },
};
