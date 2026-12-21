/**
 * Deterministic demo catalogue (seeded PRNG, no Math.random, no clock): ~380 products over 77 leaf categories in a
 * 3-level tree, fictional brands, rich descriptions, per-category attributes, variants, stock, ratings, related items.
 */
import type { Product, ProductOption, Variant } from "../contract/index.js";
import { percentOff, round2, slugify } from "../contract/money.js";
import { categoryFromPath } from "./categories.js";
import { popularityOf } from "./parse.js";

/* ----------------------------------------------------------------- PRNG */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rng = () => number;
const pick = <T,>(r: Rng, a: readonly T[]): T => a[Math.floor(r() * a.length)];
const int = (r: Rng, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const chance = (r: Rng, p: number) => r() < p;

/* ----------------------------------------------------------------- images */
const POOLS: Record<string, string[]> = {
  audio: ["1583394838336-acd977736f90", "1505740420928-5e560c06d30e", "1590658268037-6bf12165a8df", "1546435770-a3e426bf472b", "1608043152269-423dbba4e7e1", "1545454675-3531b543be5d"],
  bag: ["1553062407-98eeb64c6a62", "1548036328-c9fa89d128fa", "1590874103328-eac38a683ce7", "1584917865442-de89df76afd3", "1566150905458-1bf1fc113f0d"],
  beverage: ["1544145945-f90425340c7e", "1544787219-7f47ccb76574", "1561758033-d89a9ad46330", "1556679343-c7306c1976bc", "1495474472287-4d71bcdd2085"],
  book: ["1512820790803-83ca734da794", "1544947950-fa07a98d237f", "1495446815901-a7297e633e8d", "1524995997946-a1c2e315a42f"],
  camera: ["1516035069371-29a1b244cc32", "1502920917128-1aa500764cbd", "1526170375885-4d8ecf77b99f"],
  console: ["1486401899868-0e435ed85128", "1606144042614-b2417e99c4e3"],
  cycling: ["1485965120184-e220f721d03e", "1532298229144-0ec0c57515c7", "1507035895480-2b3156c31fc8"],
  decor: ["1583847268964-b28dc8f51f92", "1493663284031-b7e3aefcae8e", "1616486338812-3dadae4b4ace", "1519710164239-da123dc03ef4", "1513694203232-719a280e022f", "1555041469-a586c61ea9bc"],
  dress: ["1595777457583-95e059d581b8", "1572804013309-59a88b7e92f1", "1539109136881-3be0616acf4b", "1515886657613-9f3515b0c78f", "1496747611176-843222e1e57c"],
  fitness: ["1571019613454-1cb2f99b2d8b", "1599058917212-d750089bc07e", "1517836357463-d25dfeac3438", "1534438327276-14e5300c3a48"],
  food: ["1546069901-ba9599a7e63c", "1565299624946-b28f40a0ae38", "1567620905732-2d1ec7ab7445", "1504674900247-0877df9cc836"],
  garden: ["1416879595882-3373a0480b5b", "1485955900006-10f4d324d411"],
  haircare: ["1535585209827-a15fcdbc4c2d", "1522338242992-e1a54906a8da", "1527799820374-dcf8d9d4a388"],
  jacket: ["1594938298603-c8148c4dae35", "1551028719-00167b16eac5"],
  jeans: ["1473966968600-fa801b869a1a", "1541099649105-f69ad21f3246", "1542272604-787c3835535d", "1604176354204-9268737828e4"],
  kitchen: ["1556909114-f6e7ad7d3136", "1565538810643-b5bdb714032a", "1584269600519-112d071b35e6", "1574269909862-7e1d70bb8078", "1585515320310-259814833e62"],
  kurta: ["1610030469983-98e550d6193c", "1617627143750-d86bc21e42bb"],
  laptop: ["1496181133206-80ce9b88a853", "1525547719571-a2d4ac8945e2", "1593642632823-8f785ba67e45", "1517336714731-489689fd1ca8", "1588872657578-7efd1f1555ed", "1603302576837-37561b2e2302"],
  makeup: ["1596462502278-27bfdc403348", "1522335789203-aabd1fc54bc9", "1586495777744-4413f21062fa", "1512496015851-a90fb38ba796"],
  pet: ["1514888286974-6c03e2ca1dba", "1583337130417-3346a1be7dee", "1517849845537-4d257902454a", "1601758228041-f3b2795255f1"],
  phone: ["1598327105666-5b89351aff97", "1610945415295-d9bbf067e59c", "1592750475338-74b7b21085ab", "1601784551446-20c9e07cdbdb", "1574944985070-8f3ebc6b79d2", "1511707171634-5f897ff02aa9"],
  shirt: ["1596755094514-f87e34085b2c", "1602810318383-e386cc2a3ccf", "1521572163474-6864f9cf17ab", "1583743814966-8936f5b7be1a", "1618354691373-d851c5c3a990", "1576566588028-4147f3842f27"],
  shoes: ["1542291026-7eec264c27ff", "1549298916-b41d501d3772", "1491553895911-0055eca6402d", "1460353581641-37baddab0fa2", "1595950653106-6c9ebd614d3a"],
  skincare: ["1620916566398-39f1143ab7be", "1556228578-0d85b1a4d571", "1556228720-195a672e8a03", "1598440947619-2c35fc9aa908", "1570172619644-dfd03ed5d881"],
  speaker: ["1608043152269-423dbba4e7e1", "1558089687-f282ffcbc126", "1545454675-3531b543be5d"],
  snack: ["1558961363-fa8fdf82db35", "1621939514649-280e2ee25f60", "1566478989037-eec170784d0b", "1599490659213-e2b9527bd087"],
  sunglass: ["1572635196237-14b3f281503f", "1511499767150-a48a237f0083"],
  tools: ["1530124566582-a618bc2615dc", "1504148455328-c376907d081c"],
  toy: ["1535572290543-960a8046f5af", "1587654780291-39c9404d746b", "1596461404969-9ae70f2830c1"],
  tv: ["1593359677879-a4bb92f829d1", "1461151304267-38535e780c79"],
  watch: ["1523275335684-37898b6baf30", "1546868871-7041f2a55e12", "1508685096489-7aacd43bd3b1", "1579586337278-3befd40fd17a"],
};
const unsplash = (id: string) => `https://images.unsplash.com/photo-${id}?auto=format&fit=crop&w=900&q=70`;

/* ----------------------------------------------------------------- brands (all fictional) */
const BRANDS: Record<string, string[]> = {
  Electronics: ["Aurion", "Voltix", "Nexora", "Zenko", "Quanta", "Lumio", "Sonique"],
  "Home & Kitchen": ["Hearthly", "Casalux", "Kitchora", "Nestwell", "Brewma", "Oakhaven"],
  Beauty: ["Glowform", "Dermia", "Petalis", "Velora", "Auracle", "Lumea"],
  Fashion: ["Northwind", "Urbanloom", "Kaviya", "Threadly", "Indigo Oak", "Saffron Row", "Mosaic Lane"],
  Grocery: ["Harvest Lane", "Spice Route", "Nutribowl", "Granary Co", "Teabridge", "Orchard Fresh"],
  "Sports & Outdoors": ["Stridex", "Cycora", "Ironleaf", "Peakline", "Fluxfit"],
  Books: ["Paperkite", "Inkwell Press", "Orchard House", "Lantern Books"],
  "Toys & Games": ["Tinkerbee", "Blockly", "Wobblewood", "Playnest"],
  Pets: ["Pawsome", "Barkly", "Whiskerly", "Furrow"],
};

/* ----------------------------------------------------------------- leaf table */
type Opt = "none" | "colour" | "storage" | "config" | "size" | "shoe" | "pack" | "volume" | "weight" | "format";
type AttrKind =
  | "phone" | "laptop" | "audio" | "watch" | "camera" | "tv" | "console" | "accessory" | "apparel" | "footwear" | "bag" | "eyewear"
  | "skincare" | "makeup" | "haircare" | "cookware" | "appliance" | "decor" | "furniture" | "tool" | "snack" | "beverage" | "staple"
  | "fitness" | "cycling" | "book" | "toy" | "petfood" | "petgear";

interface Leaf {
  path: string;
  pool: string;
  noun: string;
  models: string[];
  price: [number, number];
  opt: Opt;
  attrs: AttrKind;
}
const L = (path: string, pool: string, noun: string, models: string, lo: number, hi: number, opt: Opt, attrs: AttrKind): Leaf => ({
  path, pool, noun, models: models.split(","), price: [lo, hi], opt, attrs,
});

const LEAVES: Leaf[] = [
  // Electronics
  L("Electronics > Phones > Android", "phone", "5G Smartphone", "Nova,Edge X,Pulse Lite,Orbit Pro,Zephyr Max", 9999, 34999, "storage", "phone"),
  L("Electronics > Phones > Flagship", "phone", "Smartphone", "Apex Ultra,Vertex Pro,Halo Fold,Prime S,Zenith", 54999, 129999, "storage", "phone"),
  L("Electronics > Phones > Feature phones", "phone", "Feature Phone", "Classic 105,Rugged K2,Slim 4G,Torch Plus,Duo Keypad", 1299, 3499, "colour", "phone"),
  L("Electronics > Laptops > Gaming", "laptop", "Gaming Laptop", "Raptor 15,Vortex 17,Blaze X,Titan GX,Falcon 16", 64999, 169999, "config", "laptop"),
  L("Electronics > Laptops > Ultrabooks", "laptop", "Ultrabook", "Air 14,Slate 13,Breeze Pro,Aero 15,Feather X", 54999, 139999, "config", "laptop"),
  L("Electronics > Laptops > Student", "laptop", "Laptop", "Study 14,Campus 15,Learn Lite,Scholar 14,Notebook Go", 25999, 45999, "config", "laptop"),
  L("Electronics > Audio > Headphones", "audio", "Wireless Headphones", "Studio 700,Bass Boost,Voyage ANC,Pulse Over-Ear,Concert Pro", 1999, 24999, "colour", "audio"),
  L("Electronics > Audio > Earbuds", "audio", "True Wireless Earbuds", "Buds Air,Pulse ANC,Tiny Pods,Sprint Fit,Echo Mini", 999, 12999, "colour", "audio"),
  L("Electronics > Audio > Speakers", "speaker", "Bluetooth Speaker", "Boom Mini,Thunder 40,Pebble,Party Cube,Aqua Go", 1499, 14999, "colour", "audio"),
  L("Electronics > Audio > Soundbars", "audio", "Soundbar", "Cinema 2.1,Dolby 5.1,Slim Bar,Theatre Pro,Wave 3.1", 5999, 49999, "none", "audio"),
  L("Electronics > Wearables > Smartwatches", "watch", "Smartwatch", "Chrono 2,Fit Pro,Orbit S,Active AMOLED,Titan Watch", 1999, 29999, "colour", "watch"),
  L("Electronics > Wearables > Fitness bands", "watch", "Fitness Band", "Band 7,Pace Lite,Stride Track,Pulse Band,Sprint 3", 999, 4999, "colour", "watch"),
  L("Electronics > Cameras > Mirrorless", "camera", "Mirrorless Camera", "M50 Kit,Z-Lite,Alpha Vlog,Hybrid 24,Snap Pro", 44999, 189999, "none", "camera"),
  L("Electronics > Cameras > Action cameras", "camera", "Action Camera", "Hero Lite,Trek 4K,Dive Pro,Ride Cam,Peak 5K", 5999, 39999, "none", "camera"),
  L("Electronics > Gaming > Consoles", "console", "Gaming Console", "Core Edition,Digital Slim,Pro Bundle,Handheld X,Arcade Mini", 14999, 54999, "storage", "console"),
  L("Electronics > TV & Home Theatre > Smart TVs", "tv", "4K Smart TV", "Vision 43,Cinema 50,Frame 55,Pixel 65,Slim 32", 13999, 99999, "size", "tv"),
  L("Electronics > Accessories > Phone cases", "phone", "Protective Case", "Armor Shell,Clear Guard,Leather Flip,Slim Fit,Rugged Bumper", 299, 1499, "colour", "accessory"),
  L("Electronics > Accessories > Chargers and cables", "phone", "Fast Charger", "65W GaN,20W Mini,Braided Cable,Car Charger,MagSafe Pad", 399, 3499, "pack", "accessory"),
  // Home & Kitchen
  L("Home & Kitchen > Cookware > Frying pans", "kitchen", "Non-stick Frying Pan", "Everyday,Granite,Pro Forge,Ceramic Glide,Wok Deep", 699, 3499, "size", "cookware"),
  L("Home & Kitchen > Cookware > Pressure cookers", "kitchen", "Pressure Cooker", "Classic 3L,Induction 5L,Triply 2L,Family 7L,Mini 1.5L", 1299, 5999, "size", "cookware"),
  L("Home & Kitchen > Cookware > Casseroles", "kitchen", "Casserole Set", "Heritage,Bake & Serve,Glass Lid,Hot Pot,Duo Pack", 799, 3999, "size", "cookware"),
  L("Home & Kitchen > Appliances > Kettles", "kitchen", "Electric Kettle", "Quick Boil,Steel 1.5L,Glass Glow,Travel Fold,Temp Control", 799, 3499, "colour", "appliance"),
  L("Home & Kitchen > Appliances > Mixer grinders", "kitchen", "Mixer Grinder", "Turbo 750,Power 1000,Juicer Combo,Compact 500,Chef Pro", 1999, 8999, "colour", "appliance"),
  L("Home & Kitchen > Appliances > Air fryers", "kitchen", "Air Fryer", "Crisp 4L,Digital 5L,Dual Basket,Mini 2L,Family XL", 3499, 14999, "colour", "appliance"),
  L("Home & Kitchen > Appliances > Coffee makers", "kitchen", "Coffee Maker", "Drip 6 Cup,Espresso Bar,Capsule Go,French Press,Cold Brew Pro", 1499, 24999, "colour", "appliance"),
  L("Home & Kitchen > Decor > Wall art", "decor", "Framed Wall Art", "Monsoon Hills,Botanical Set,Abstract Gold,City Lines,Sunrise Trio", 499, 3999, "size", "decor"),
  L("Home & Kitchen > Decor > Candles", "decor", "Scented Candle", "Vanilla Oak,Lavender Mist,Sandalwood,Citrus Grove,Rose Garden", 249, 1499, "pack", "decor"),
  L("Home & Kitchen > Decor > Cushions", "decor", "Cushion Cover Set", "Boho Weave,Velvet Luxe,Block Print,Linen Calm,Geometric", 399, 1999, "pack", "decor"),
  L("Home & Kitchen > Decor > Vases", "decor", "Ceramic Vase", "Terra,Arch,Pebble,Fluted,Bud Trio", 349, 2499, "colour", "decor"),
  L("Home & Kitchen > Furniture > Chairs", "decor", "Accent Chair", "Nordic,Cane Back,Velvet Wing,Ergo Study,Bean Lounge", 2999, 18999, "colour", "furniture"),
  L("Home & Kitchen > Furniture > Desks", "decor", "Work Desk", "Compact 100,Standing Rise,L-Shape,Study Nook,Foldaway", 3499, 22999, "colour", "furniture"),
  L("Home & Kitchen > Garden and Tools > Hand tools", "tools", "Tool Kit", "Home Fixer,Pro 40-piece,Precision Set,Garage Kit,Starter 20", 499, 4999, "none", "tool"),
  L("Home & Kitchen > Garden and Tools > Planters", "garden", "Planter Set", "Terracotta,Hanging Trio,Self-watering,Window Box,Concrete Round", 299, 2499, "pack", "decor"),
  // Beauty
  L("Beauty > Skincare > Serums", "skincare", "Face Serum", "Vitamin C,Niacinamide 10%,Hyaluronic,Retinol Night,Bright Glow", 399, 1999, "volume", "skincare"),
  L("Beauty > Skincare > Moisturisers", "skincare", "Moisturiser", "Gel Cream,Ceramide Barrier,Aloe Soothe,Rich Night,Oil-free Lite", 299, 1799, "volume", "skincare"),
  L("Beauty > Skincare > Sunscreen", "skincare", "Sunscreen SPF 50", "Matte Fluid,Invisible Gel,Tinted Shield,Kids Mild,Sport Sweatproof", 299, 1299, "volume", "skincare"),
  L("Beauty > Skincare > Face wash", "skincare", "Face Wash", "Neem Purify,Salicylic Clear,Rose Hydrate,Charcoal Detox,Gentle Foam", 149, 799, "volume", "skincare"),
  L("Beauty > Makeup > Lipstick", "makeup", "Matte Lipstick", "Velvet Rouge,Nude Edit,Berry Bloom,Coral Crush,Wine Satin", 249, 1499, "colour", "makeup"),
  L("Beauty > Makeup > Foundation", "makeup", "Foundation", "Skin Tint,Full Cover,Serum Base,Stay 24,Dewy Blend", 399, 2299, "colour", "makeup"),
  L("Beauty > Makeup > Eye makeup", "makeup", "Eye Palette", "Sunset 12,Smoky Nights,Everyday Neutrals,Kajal Pro,Liner Duo", 249, 1999, "colour", "makeup"),
  L("Beauty > Haircare > Shampoo", "haircare", "Shampoo", "Argan Repair,Anti-dandruff,Onion Growth,Colour Shield,Aloe Fresh", 199, 999, "volume", "haircare"),
  L("Beauty > Haircare > Conditioners", "haircare", "Conditioner", "Deep Repair,Smooth Silk,Curl Define,Keratin Care,Daily Light", 199, 999, "volume", "haircare"),
  L("Beauty > Haircare > Hair oil", "haircare", "Hair Oil", "Bhringraj,Coconut Cold-pressed,Onion Blend,Amla Herbal,Almond Light", 149, 799, "volume", "haircare"),
  // Fashion
  L("Fashion > Men > Shirts", "shirt", "Casual Shirt", "Oxford,Linen Breeze,Check Weekender,Mandarin,Denim Western", 699, 2499, "size", "apparel"),
  L("Fashion > Men > Jeans", "jeans", "Jeans", "Slim Fit Indigo,Tapered Black,Relaxed Stone,Straight Classic,Stretch Skinny", 999, 3499, "size", "apparel"),
  L("Fashion > Men > T-Shirts", "shirt", "Cotton T-Shirt", "Everyday Crew,Polo Pique,Graphic Print,Henley,Oversized Drop", 299, 1499, "size", "apparel"),
  L("Fashion > Men > Footwear", "shoes", "Sneakers", "Street Runner,Court Classic,Trail Lite,Canvas Low,Knit Flex", 1299, 5999, "shoe", "footwear"),
  L("Fashion > Men > Jackets", "jacket", "Jacket", "Bomber,Quilted,Denim Trucker,Windcheater,Fleece Zip", 1499, 5999, "size", "apparel"),
  L("Fashion > Women > Dresses", "dress", "Dress", "Wrap Midi,Floral Maxi,A-line Skater,Shirt Dress,Bodycon Rib", 799, 3999, "size", "apparel"),
  L("Fashion > Women > Kurtas", "kurta", "Kurta", "Anarkali,Straight Cotton,Chikankari,Block Print,Pintuck Festive", 599, 2999, "size", "apparel"),
  L("Fashion > Women > Handbags", "bag", "Handbag", "Tote,Sling,Satchel,Bucket,Crossbody Mini", 799, 4999, "colour", "bag"),
  L("Fashion > Women > Footwear", "shoes", "Heels and Flats", "Block Heel,Ballet Flat,Strappy Sandal,Wedge,Kolhapuri", 699, 3499, "shoe", "footwear"),
  L("Fashion > Accessories > Sunglasses", "sunglass", "Sunglasses", "Aviator,Wayfarer,Round Retro,Cat Eye,Sport Wrap", 499, 3999, "colour", "eyewear"),
  L("Fashion > Accessories > Watches", "watch", "Analog Watch", "Heritage Leather,Steel Mesh,Minimal Dial,Chrono Classic,Rose Slim", 1299, 8999, "colour", "watch"),
  // Grocery
  L("Grocery > Snacks > Chips and Namkeen", "snack", "Chips", "Masala Crunch,Peri Peri,Classic Salted,Tangy Tomato,Cream and Onion", 20, 199, "weight", "snack"),
  L("Grocery > Snacks > Biscuits", "snack", "Biscuits", "Oat Digestive,Choco Chip,Butter Cookies,Jeera Salty,Ragi Crunch", 30, 249, "weight", "snack"),
  L("Grocery > Beverages > Tea", "beverage", "Tea", "Assam Strong,Darjeeling First Flush,Masala Chai,Green Tulsi,Earl Grey", 99, 799, "weight", "beverage"),
  L("Grocery > Beverages > Coffee", "beverage", "Coffee", "Filter Kaapi,Instant Gold,Cold Brew Bags,Arabica Whole Bean,Mocha Blend", 149, 999, "weight", "beverage"),
  L("Grocery > Beverages > Juices", "beverage", "Fruit Juice", "Mango Pulp,Cranberry,Orange No Sugar,Mixed Fruit,Aam Panna", 60, 249, "pack", "beverage"),
  L("Grocery > Staples > Rice", "food", "Basmati Rice", "Aged 1121,Brown Organic,Sona Masoori,Everyday Long Grain,Premium Tibar", 99, 1499, "weight", "staple"),
  L("Grocery > Staples > Pulses", "food", "Pulses", "Toor Dal,Moong Dal,Chana Dal,Masoor Dal,Rajma Chitra", 79, 399, "weight", "staple"),
  L("Grocery > Staples > Spices", "food", "Spice Blend", "Garam Masala,Turmeric Powder,Kashmiri Chilli,Cumin Seeds,Chaat Masala", 49, 349, "weight", "staple"),
  // Sports
  L("Sports & Outdoors > Fitness > Dumbbells", "fitness", "Dumbbell Set", "Hex Rubber,Adjustable 20kg,Neoprene Pair,Chrome Pro,Starter Duo", 499, 6999, "weight", "fitness"),
  L("Sports & Outdoors > Fitness > Yoga mats", "fitness", "Yoga Mat", "Grip 6mm,Eco Cork,Travel Fold,Extra Thick,Printed Lotus", 399, 2499, "colour", "fitness"),
  L("Sports & Outdoors > Fitness > Resistance bands", "fitness", "Resistance Bands", "Loop Set,Tube Handles,Hip Circle,Pull-up Assist,Mini Trio", 199, 1499, "pack", "fitness"),
  L("Sports & Outdoors > Cycling > Bicycles", "cycling", "Bicycle", "Trail 21,Urban Fixie,Kids BMX,Road Racer,Folding Go", 5999, 39999, "size", "cycling"),
  L("Sports & Outdoors > Cycling > Helmets", "cycling", "Cycling Helmet", "Aero Shell,Commuter Lite,Kids Guard,MTB Pro,Urban Visor", 699, 4999, "size", "cycling"),
  // Books
  L("Books > Fiction > Thrillers", "book", "", "The Last Monsoon,Midnight at Mandovi,A Quiet Verdict,Seven Doors to Delhi,The Hollow Tide", 199, 599, "format", "book"),
  L("Books > Fiction > Romance", "book", "", "Letters from Lucknow,The Chai Seller's Daughter,Monsoon Weddings,Two Trains to Pune,Coffee at Kasauli", 179, 499, "format", "book"),
  L("Books > Non-fiction > Self-help", "book", "", "Small Steps Daily,The Calm Mind Method,Deep Focus,Habit Compass,Money Made Simple", 249, 699, "format", "book"),
  L("Books > Non-fiction > Business", "book", "", "Lean Startup Stories,The Pricing Playbook,Zero to One Crore,Retail Reimagined,Founder's Notebook", 299, 899, "format", "book"),
  // Toys
  L("Toys & Games > Toys > Building blocks", "toy", "Building Blocks", "City 500pc,Castle Kit,Space Station,Classic Bricks,Robot Builder", 499, 4999, "none", "toy"),
  L("Toys & Games > Toys > Soft toys", "toy", "Plush Toy", "Teddy Bear,Bunny Hug,Dino Pal,Giant Panda,Unicorn Dream", 299, 1999, "size", "toy"),
  L("Toys & Games > Games > Board games", "toy", "Board Game", "Spice Trader,Mystery Manor,Word Rush,Cricket Legends,Family Quiz", 399, 2499, "none", "toy"),
  // Pets
  L("Pets > Dogs > Dog food", "pet", "Dog Food", "Chicken and Rice,Lamb Adult,Puppy Starter,Grain Free,Veg Delight", 299, 3999, "weight", "petfood"),
  L("Pets > Dogs > Dog accessories", "pet", "Dog Accessory", "Padded Harness,Chew Rope,Reflective Leash,Cozy Bed,Slow Feeder", 249, 2999, "size", "petgear"),
  L("Pets > Cats > Cat food", "pet", "Cat Food", "Ocean Fish,Chicken Pate,Kitten Milk,Tuna Flakes,Indoor Care", 199, 2499, "weight", "petfood"),
];

/** Source leaf (path ends with) -> target leaves it pairs with ("goes well with"). */
const PAIRS: [string, string[]][] = [
  ["Android", ["Phone cases", "Chargers and cables", "Earbuds"]],
  ["Flagship", ["Phone cases", "Smartwatches", "Earbuds"]],
  ["Gaming", ["Headphones", "Consoles"]],
  ["Ultrabooks", ["Chargers and cables", "Headphones"]],
  ["Student", ["Chargers and cables", "Speakers"]],
  ["Earbuds", ["Phone cases", "Fitness bands"]],
  ["Smartwatches", ["Chargers and cables", "Earbuds"]],
  ["Shirts", ["Jeans", "Watches"]],
  ["Jeans", ["Shirts", "Footwear"]],
  ["T-Shirts", ["Jeans", "Sunglasses"]],
  ["Dresses", ["Handbags", "Footwear"]],
  ["Kurtas", ["Handbags", "Footwear"]],
  ["Kettles", ["Tea", "Coffee"]],
  ["Coffee makers", ["Coffee", "Biscuits"]],
  ["Mixer grinders", ["Spices", "Rice"]],
  ["Frying pans", ["Pressure cookers", "Spices"]],
  ["Serums", ["Sunscreen", "Moisturisers"]],
  ["Face wash", ["Serums", "Moisturisers"]],
  ["Shampoo", ["Conditioners", "Hair oil"]],
  ["Lipstick", ["Foundation", "Eye makeup"]],
  ["Dumbbells", ["Yoga mats", "Resistance bands"]],
  ["Bicycles", ["Helmets"]],
  ["Dog food", ["Dog accessories"]],
  ["Cat food", ["Dog accessories"]],
  ["Building blocks", ["Soft toys", "Board games"]],
  ["Candles", ["Vases", "Cushions"]],
  ["Chairs", ["Desks", "Cushions"]],
  ["Headphones", ["Earbuds", "Speakers"]],
  ["Speakers", ["Headphones"]],
  ["Air fryers", ["Spices", "Pulses"]],
  ["Tea", ["Biscuits", "Kettles"]],
  ["Coffee", ["Coffee makers", "Biscuits"]],
  ["Moisturisers", ["Sunscreen", "Face wash"]],
  ["Sunscreen", ["Sunglasses", "Moisturisers"]],
  ["Conditioners", ["Shampoo", "Hair oil"]],
  ["Foundation", ["Lipstick"]],
  ["Eye makeup", ["Lipstick"]],
  ["Yoga mats", ["Dumbbells", "Resistance bands"]],
  ["Helmets", ["Bicycles"]],
  ["Soft toys", ["Building blocks"]],
  ["Board games", ["Chips and Namkeen", "Juices"]],
  ["Vases", ["Candles"]],
  ["Jackets", ["Jeans", "T-Shirts"]],
  ["Footwear", ["T-Shirts", "Jeans"]],
  ["Handbags", ["Sunglasses", "Dresses"]],
  ["Smart TVs", ["Soundbars", "Consoles"]],
  ["Consoles", ["Headphones", "Smart TVs"]],
  ["Cushions", ["Candles"]],
  ["Thrillers", ["Romance", "Coffee"]],
  ["Self-help", ["Business", "Tea"]],
  ["Hair oil", ["Shampoo"]],
  ["Mirrorless", ["Action cameras"]],
];

/* ----------------------------------------------------------------- attribute generators */
const COLOURS = ["Black", "White", "Midnight Blue", "Forest Green", "Graphite", "Silver", "Coral Red", "Sand", "Lavender", "Teal"];
const APPAREL_COLOURS = ["White", "Black", "Navy", "Olive", "Sky Blue", "Maroon", "Beige", "Grey", "Mustard", "Indigo"];
const SHADES = ["Rose Nude", "Brick Red", "Mauve", "Peach", "Berry", "Caramel", "Ivory", "Honey"];

const ATTRS: Record<AttrKind, (r: Rng) => Record<string, string>> = {
  phone: (r) => ({ RAM: pick(r, ["4GB", "6GB", "8GB", "12GB"]), Display: `${pick(r, ["6.1", "6.4", "6.6", "6.7"])} inch ${pick(r, ["AMOLED", "LCD", "OLED"])}`, Battery: pick(r, ["4500 mAh", "5000 mAh", "5500 mAh"]), Network: pick(r, ["4G", "5G", "5G"]) }),
  laptop: (r) => ({ Processor: pick(r, ["Core i5", "Core i7", "Ryzen 5", "Ryzen 7", "Core Ultra 7"]), Display: `${pick(r, ["13.3", "14", "15.6", "16", "17.3"])} inch ${pick(r, ["FHD", "QHD", "OLED"])}`, "Battery life": pick(r, ["6 hours", "9 hours", "12 hours", "15 hours"]), OS: pick(r, ["Windows 11", "Windows 11", "No OS"]) }),
  audio: (r) => ({ Connectivity: pick(r, ["Bluetooth 5.3", "Bluetooth 5.2", "Bluetooth + Wired"]), "Battery life": pick(r, ["12 hours", "24 hours", "32 hours", "48 hours"]), "Noise cancellation": pick(r, ["Yes", "No", "Hybrid ANC"]), Warranty: pick(r, ["1 year", "2 years"]) }),
  watch: (r) => ({ Display: pick(r, ["1.3 inch AMOLED", "1.69 inch LCD", "1.43 inch AMOLED", "Analog dial"]), "Battery life": pick(r, ["5 days", "7 days", "10 days", "14 days"]), "Water resistance": pick(r, ["IP67", "IP68", "5 ATM"]), Strap: pick(r, ["Silicone", "Leather", "Steel mesh"]) }),
  camera: (r) => ({ Resolution: pick(r, ["20 MP", "24 MP", "26 MP", "4K 60fps", "5K 30fps"]), Sensor: pick(r, ["APS-C", "Full frame", "1/2.3 inch"]), Warranty: "2 years", Stabilisation: pick(r, ["Yes", "Electronic", "Sensor-shift"]) }),
  tv: (r) => ({ Resolution: "4K Ultra HD", Panel: pick(r, ["LED", "QLED", "OLED"]), "Refresh rate": pick(r, ["60 Hz", "120 Hz"]), "Smart OS": pick(r, ["Google TV", "Fire TV", "Tizen"]) }),
  console: (r) => ({ Controllers: pick(r, ["1 wireless", "2 wireless"]), Resolution: pick(r, ["4K", "1440p"]), Warranty: "1 year", Edition: pick(r, ["Standard", "Digital", "Bundle"]) }),
  accessory: (r) => ({ Compatibility: pick(r, ["Universal", "Android", "USB-C devices"]), Warranty: pick(r, ["6 months", "1 year"]), Material: pick(r, ["TPU", "Polycarbonate", "Braided nylon", "Silicone"]) }),
  apparel: (r) => ({ Fit: pick(r, ["Slim", "Regular", "Relaxed", "Oversized"]), Fabric: pick(r, ["Cotton", "Linen blend", "Denim", "Polyester blend", "Viscose"]), Pattern: pick(r, ["Solid", "Checked", "Striped", "Printed"]), Occasion: pick(r, ["Casual", "Work", "Festive", "Weekend"]) }),
  footwear: (r) => ({ Closure: pick(r, ["Lace-up", "Slip-on", "Buckle"]), "Sole material": pick(r, ["EVA", "Rubber", "TPR"]), Occasion: pick(r, ["Casual", "Sports", "Party", "Daily"]), "Upper material": pick(r, ["Mesh", "Canvas", "Synthetic leather", "Knit"]) }),
  bag: (r) => ({ Capacity: pick(r, ["8 L", "12 L", "18 L", "25 L"]), Closure: pick(r, ["Zip", "Magnetic snap", "Flap"]), Lining: pick(r, ["Fabric", "Polyester"]), Occasion: pick(r, ["Work", "Party", "Everyday"]) }),
  eyewear: (r) => ({ "Lens type": pick(r, ["Polarised", "UV400", "Mirrored"]), "Frame material": pick(r, ["Acetate", "Metal", "TR90"]), "Frame shape": pick(r, ["Aviator", "Wayfarer", "Round", "Cat-eye"]) }),
  skincare: (r) => ({ "Skin type": pick(r, ["All skin types", "Oily", "Dry", "Combination", "Sensitive"]), "Key ingredient": pick(r, ["Vitamin C", "Niacinamide", "Hyaluronic acid", "Ceramides", "Salicylic acid", "Aloe vera"]), "Free from": pick(r, ["Parabens", "Sulphates", "Fragrance", "Alcohol"]), "Dermatologically tested": "Yes" }),
  makeup: (r) => ({ Finish: pick(r, ["Matte", "Satin", "Glossy", "Dewy"]), Coverage: pick(r, ["Light", "Medium", "Full"]), "Long wear": pick(r, ["8 hours", "12 hours", "24 hours"]), "Cruelty free": "Yes" }),
  haircare: (r) => ({ "Hair type": pick(r, ["All hair types", "Dry & frizzy", "Oily scalp", "Colour treated", "Curly"]), Concern: pick(r, ["Hair fall", "Dandruff", "Dryness", "Damage repair", "Shine"]), "Free from": pick(r, ["Sulphates", "Parabens", "Silicones"]) }),
  cookware: (r) => ({ Material: pick(r, ["Stainless steel", "Aluminium", "Cast iron", "Ceramic coated", "Tri-ply steel"]), "Induction compatible": pick(r, ["Yes", "Yes", "No"]), "Dishwasher safe": pick(r, ["Yes", "No"]), Warranty: pick(r, ["1 year", "2 years", "5 years"]) }),
  appliance: (r) => ({ Power: pick(r, ["500 W", "750 W", "1200 W", "1500 W", "1800 W"]), Capacity: pick(r, ["1 L", "1.5 L", "2 L", "4 L", "5 L"]), Warranty: pick(r, ["1 year", "2 years"]), "Auto shut-off": pick(r, ["Yes", "No"]) }),
  decor: (r) => ({ Material: pick(r, ["Ceramic", "Cotton", "Wood", "Glass", "Resin", "Terracotta"]), Style: pick(r, ["Minimal", "Boho", "Classic", "Industrial", "Scandinavian"]), Room: pick(r, ["Living room", "Bedroom", "Study", "Balcony"]) }),
  furniture: (r) => ({ Material: pick(r, ["Solid wood", "Engineered wood", "Metal frame", "Rattan"]), Style: pick(r, ["Minimal", "Mid-century", "Industrial", "Scandinavian"]), Assembly: pick(r, ["DIY", "Free installation"]), Warranty: pick(r, ["1 year", "2 years", "3 years"]) }),
  tool: (r) => ({ Pieces: pick(r, ["20", "40", "60", "86"]), Material: pick(r, ["Chrome vanadium", "Carbon steel"]), Case: pick(r, ["Hard case", "Canvas roll"]) }),
  snack: (r) => ({ Diet: pick(r, ["Vegetarian", "Vegetarian", "Vegan"]), Flavour: pick(r, ["Spicy", "Salted", "Tangy", "Sweet", "Cheesy"]), "Shelf life": pick(r, ["6 months", "9 months", "12 months"]) }),
  beverage: (r) => ({ Diet: pick(r, ["Vegetarian", "Vegan"]), Type: pick(r, ["Loose leaf", "Bags", "Ground", "Instant", "Ready to drink"]), "Shelf life": pick(r, ["9 months", "12 months", "18 months"]) }),
  staple: (r) => ({ Diet: "Vegetarian", Type: pick(r, ["Organic", "Regular", "Premium"]), "Shelf life": pick(r, ["6 months", "12 months"]), Packaging: pick(r, ["Pouch", "Jar", "Bag"]) }),
  fitness: (r) => ({ Material: pick(r, ["Rubber", "TPE", "Neoprene", "Cast iron", "Cork"]), Level: pick(r, ["Beginner", "Intermediate", "Pro"]), "Suitable for": pick(r, ["Home gym", "Studio", "Travel"]) }),
  cycling: (r) => ({ Frame: pick(r, ["Aluminium", "Steel", "Carbon"]), Gears: pick(r, ["Single speed", "7 speed", "21 speed"]), Level: pick(r, ["Beginner", "Intermediate", "Pro"]), "Brake type": pick(r, ["Disc", "V-brake"]) }),
  book: (r) => ({ Language: pick(r, ["English", "English", "Hindi"]), Pages: String(int(r, 180, 520)), Publisher: pick(r, ["Paperkite", "Inkwell Press", "Orchard House"]), Edition: pick(r, ["First", "Revised", "Anniversary"]) }),
  toy: (r) => ({ "Age group": pick(r, ["3+ years", "5+ years", "8+ years", "12+ years"]), Material: pick(r, ["ABS plastic", "Plush", "Wood", "Cardboard"]), Players: pick(r, ["1", "2-4", "2-6"]), "Safety tested": "Yes" }),
  petfood: (r) => ({ "Life stage": pick(r, ["Puppy / Kitten", "Adult", "Senior", "All life stages"]), Flavour: pick(r, ["Chicken", "Fish", "Lamb", "Vegetarian"]), "Grain free": pick(r, ["Yes", "No"]) }),
  petgear: (r) => ({ "Pet size": pick(r, ["Small", "Medium", "Large"]), Material: pick(r, ["Nylon", "Cotton", "Rubber", "Memory foam"]), Washable: pick(r, ["Yes", "No"]) }),
};

const MATERIALS: Partial<Record<AttrKind, string[]>> = {
  apparel: ["100% combed cotton", "Cotton blend (60/40)", "Linen blend", "Stretch denim (98% cotton, 2% elastane)", "Viscose rayon"],
  footwear: ["Breathable mesh upper, EVA sole", "Canvas upper, rubber sole", "Synthetic leather upper"],
  bag: ["Vegan leather", "Canvas", "Polyester"],
  decor: ["Ceramic", "Cotton", "Solid wood", "Glass"],
  cookware: ["Stainless steel", "Hard-anodised aluminium", "Cast iron"],
};
const CARE: Partial<Record<AttrKind, string>> = {
  apparel: "Machine wash cold with similar colours. Do not bleach. Tumble dry low.",
  footwear: "Wipe with a damp cloth. Air dry away from direct heat.",
  bag: "Spot clean with a soft damp cloth. Store stuffed in a dust bag.",
  skincare: "Patch test before first use. Store in a cool, dry place away from sunlight.",
  haircare: "For external use only. Avoid contact with eyes.",
  makeup: "Close tightly after use. Use within 12 months of opening.",
  cookware: "Hand wash recommended. Avoid metal scrubbers on non-stick surfaces.",
  appliance: "Unplug before cleaning. Wipe the body with a damp cloth; never immerse the base.",
  decor: "Dust with a soft dry cloth. Keep away from moisture.",
  snack: "Store in a cool, dry place. Consume within 2 days of opening.",
  beverage: "Store in an airtight container away from moisture.",
  staple: "Store in an airtight container in a cool, dry place.",
};
const ORIGINS: Partial<Record<AttrKind, string[]>> = {
  apparel: ["India", "India", "Bangladesh", "Vietnam"],
  footwear: ["India", "Vietnam", "China"],
  phone: ["India", "China", "Vietnam"], laptop: ["China", "Taiwan", "India"], audio: ["China", "India"], watch: ["China", "India", "Switzerland"],
  cookware: ["India", "India", "China"], appliance: ["India", "China"], decor: ["India", "India"], snack: ["India"], staple: ["India"], beverage: ["India", "Sri Lanka"],
  skincare: ["India", "South Korea"], haircare: ["India"], makeup: ["India", "South Korea", "France"], toy: ["China", "India"],
};
const SELLER_DESC = [
  "Authorised seller since 2019. Orders ship from our Bengaluru warehouse within 24 hours.",
  "Family-run store trusted by 40,000+ customers. Easy 7-day returns on every order.",
  "Brand-direct seller. All products are genuine with manufacturer warranty and GST invoice.",
  "Curated by a small team that tests every product before listing. Fast dispatch, friendly support.",
  "Official storefront. Free shipping on prepaid orders above the free-shipping threshold.",
];
const INTRO: Record<string, string[]> = {
  Electronics: ["Built for everyday performance without the premium price tag.", "Engineered with a focus on reliability, battery life and clean design.", "A thoughtfully tuned device that balances power, portability and value."],
  "Home & Kitchen": ["Designed to make everyday home life simpler and a little more beautiful.", "Made for busy kitchens and homes that value quality and long-lasting finish.", "A practical pick that looks as good as it works."],
  Beauty: ["Formulated with skin-friendly ingredients and tested for everyday use.", "A simple routine step that delivers visible results with consistent use.", "Lightweight, comfortable and made for Indian climates."],
  Fashion: ["Cut for comfort and styled to move from work to weekend.", "A wardrobe staple in a modern fit, made to last through many washes.", "Easy to style, easy to care for, and built with quality stitching."],
  Grocery: ["Sourced from trusted growers and packed fresh for your pantry.", "A kitchen essential with consistent quality in every pack.", "Authentic taste, hygienically packed."],
  "Sports & Outdoors": ["Built to keep up with your training, whatever your level.", "Durable, easy to use and designed for regular workouts.", "A reliable companion for home workouts and outdoor rides."],
  Books: ["A compelling read that stays with you long after the last page.", "Beautifully written, easy to pick up and hard to put down.", "A bestselling title from our curated shelf."],
  "Toys & Games": ["Encourages imagination, learning and hours of screen-free fun.", "Safe, sturdy and designed to be played with again and again.", "A great gift for birthdays and family game nights."],
  Pets: ["Made with care for happy, healthy pets.", "Vet-approved ingredients and durable construction for everyday use.", "Designed with comfort and safety in mind for your four-legged family member."],
};
const GIFTY = /Candle|Cushion|Vase|Lipstick|Serum|Watch|Sunglass|Book|Toy|Plush|Game|Earbuds|Speaker|Handbag/i;
const WEEKDAY_MS = 86_400_000;
const BASE_TIME = Date.UTC(2026, 11, 20); // fixed reference date => deterministic output

/* ----------------------------------------------------------------- variants */
interface Built {
  options: ProductOption[];
  variants: { label: string; options: Record<string, string>; mult: number; colourIdx: number }[];
}
function buildOptions(opt: Opt, r: Rng, attrs: Record<string, string>, appar: boolean): Built {
  const colourPool = appar ? APPAREL_COLOURS : COLOURS;
  const pickN = (pool: readonly string[], n: number) => {
    const a = [...pool];
    const out: string[] = [];
    while (out.length < n && a.length) out.push(a.splice(Math.floor(r() * a.length), 1)[0]);
    return out;
  };
  const combos = (dims: { name: string; values: string[]; mult: number[] }[]): Built => {
    let rows: { opts: Record<string, string>; mult: number; ci: number }[] = [{ opts: {}, mult: 1, ci: 0 }];
    for (const d of dims) {
      const next: typeof rows = [];
      for (const row of rows)
        d.values.forEach((v, k) => next.push({ opts: { ...row.opts, [d.name]: v }, mult: row.mult * d.mult[k], ci: d.name === "Colour" ? k : row.ci }));
      rows = next;
    }
    return {
      options: dims.map((d) => ({ name: d.name, values: d.values })),
      variants: rows.map((x) => ({ label: dims.map((d) => x.opts[d.name]).join(" / "), options: x.opts, mult: x.mult, colourIdx: x.ci })),
    };
  };
  switch (opt) {
    case "none":
      return { options: [], variants: [{ label: "Default", options: {}, mult: 1, colourIdx: 0 }] };
    case "colour": {
      const c = pickN(colourPool, int(r, 2, 4));
      return combos([{ name: "Colour", values: c, mult: c.map(() => 1) }]);
    }
    case "storage": {
      const base = attrs.Storage ? attrs.Storage : pick(r, ["128GB", "256GB"]);
      const tiers = base === "256GB" ? ["256GB", "512GB"] : ["128GB", "256GB", "512GB"];
      const c = pickN(colourPool, 2);
      return combos([
        { name: "Storage", values: tiers, mult: tiers.map((_, k) => [1, 1.14, 1.34][k]) },
        { name: "Colour", values: c, mult: [1, 1] },
      ]);
    }
    case "config": {
      const cfgs = pick(r, [["8GB / 256GB", "16GB / 512GB"], ["16GB / 512GB", "16GB / 1TB", "32GB / 1TB"], ["8GB / 512GB", "16GB / 512GB"]]);
      return combos([{ name: "Configuration", values: cfgs, mult: cfgs.map((_, k) => [1, 1.18, 1.42][k]) }]);
    }
    case "size": {
      // tv sizes / apparel sizes / cookware capacities all use "Size"
      const kind = attrs.Resolution === "4K Ultra HD" ? "tv" : attrs.Fit ? "apparel" : attrs["Induction compatible"] ? "cook" : attrs["Level"] && attrs["Frame"] ? "bike" : attrs["Pet size"] ? "pet" : attrs["Age group"] ? "toy" : attrs.Style && !attrs.Assembly ? "art" : "apparel";
      let values: string[], mult: number[];
      if (kind === "tv") { values = ['43"', '50"', '55"', '65"']; mult = [1, 1.3, 1.6, 2.2]; }
      else if (kind === "cook") { values = ["Small", "Medium", "Large"]; mult = [1, 1.25, 1.55]; }
      else if (kind === "bike") { values = ["S", "M", "L"]; mult = [1, 1, 1.03]; }
      else if (kind === "pet") { values = ["S", "M", "L"]; mult = [1, 1.15, 1.3]; }
      else if (kind === "toy") { values = ["Small", "Large"]; mult = [1, 1.6]; }
      else if (kind === "art") { values = ["12x16 in", "18x24 in", "24x36 in"]; mult = [1, 1.6, 2.4]; }
      else { values = ["S", "M", "L", "XL"]; mult = [1, 1, 1, 1.04]; }
      if (appar && kind === "apparel") {
        const c = pickN(APPAREL_COLOURS, 2);
        return combos([{ name: "Size", values, mult }, { name: "Colour", values: c, mult: [1, 1] }]);
      }
      return combos([{ name: "Size", values, mult }]);
    }
    case "shoe": {
      const values = pick(r, [["6", "7", "8", "9"], ["7", "8", "9", "10"], ["5", "6", "7", "8"]]);
      const c = pickN(APPAREL_COLOURS, 2);
      return combos([{ name: "Size", values, mult: values.map(() => 1) }, { name: "Colour", values: c, mult: [1, 1] }]);
    }
    case "pack": {
      const values = ["Single", "Pack of 2", "Pack of 4"];
      return combos([{ name: "Pack", values, mult: [1, 1.85, 3.5] }]);
    }
    case "volume": {
      const values = pick(r, [["30 ml", "50 ml", "100 ml"], ["50 ml", "100 ml"], ["100 ml", "200 ml", "400 ml"]]);
      return combos([{ name: "Volume", values, mult: values.map((_, k) => [1, 1.7, 3.1][k]) }]);
    }
    case "weight": {
      const values = pick(r, [["250 g", "500 g", "1 kg"], ["100 g", "250 g"], ["500 g", "1 kg", "5 kg"]]);
      return combos([{ name: "Pack size", values, mult: values.map((_, k) => [1, 1.9, 4.5][k]) }]);
    }
    case "format": {
      const values = ["Paperback", "Hardcover"];
      return combos([{ name: "Format", values, mult: [1, 1.6] }]);
    }
  }
}

/* ----------------------------------------------------------------- price helpers */
const FX: Record<string, number> = { INR: 1, USD: 1 / 83, EUR: 1 / 90, GBP: 1 / 105 };
function niceInr(x: number): number {
  if (x < 100) return Math.max(9, Math.round(x / 5) * 5 - (x >= 50 ? 1 : 0)); // 19, 49, 99
  if (x < 1000) return Math.round(x / 10) * 10 - 1;
  if (x < 50000) return Math.round(x / 100) * 100 - 1;
  return Math.round(x / 1000) * 1000 - 1;
}
function priceIn(inr: number, currency: string): number {
  const fx = FX[currency] ?? 1;
  if (fx === 1) return inr;
  return round2(Math.max(0.99, Math.round(inr * fx) - 0.01));
}

const brandCode = (b: string) => b.replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase();
const catCode = (p: string) => p.split(" > ").pop()!.replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase();

/* ----------------------------------------------------------------- generator */
export function demoProducts(currency = "INR"): Product[] {
  const r = mulberry32(20261220);
  const out: Product[] = [];
  const handles = new Set<string>();
  const byLeaf = new Map<string, Product[]>();
  let skuN = 1000;

  LEAVES.forEach((leaf, li) => {
    const cat = categoryFromPath(leaf.path.split(" > "));
    const root = cat.path[0];
    const brands = BRANDS[root];
    const isBook = leaf.noun === "";
    const list: Product[] = [];
    leaf.models.forEach((model, mi) => {
      const brand = isBook ? pick(r, brands) : brands[(li + mi * 2) % brands.length];
      const title = isBook ? model : `${brand} ${model} ${leaf.noun}`;
      let handle = slugify(title);
      for (let k = 2; handles.has(handle); k++) handle = `${slugify(title)}-${k}`;
      handles.add(handle);

      const attrs = ATTRS[leaf.attrs](r);
      if (leaf.attrs === "book") {
        attrs.Author = pick(r, ["Aarav Menon", "Kavya Rao", "Imran Qureshi", "Nisha Bhat", "Rohan Dsouza", "Meera Iyer", "Tanvir Ahmed"]);
        attrs.Publisher = brand;
      }
      if (leaf.opt === "storage") attrs.Storage = pick(r, ["128GB", "128GB", "256GB"]);
      if (leaf.attrs === "laptop") attrs.RAM = pick(r, ["8GB", "16GB", "32GB"]);
      const appar = leaf.attrs === "apparel";
      const built = buildOptions(leaf.opt, r, attrs, appar);

      // price & discount
      const baseInr = leaf.price[0] + (leaf.price[1] - leaf.price[0]) * Math.pow(r(), 1.4);
      const disc = chance(r, 0.22) ? 0 : pick(r, [5, 10, 12, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60]);
      const tracked = !chance(r, 0.03);
      const variants: Variant[] = [];
      const images: string[] = [];
      const pool = POOLS[leaf.pool];
      const nImg = int(r, 2, 5);
      const start = Math.floor(r() * pool.length);
      for (let k = 0; k < Math.min(nImg, pool.length); k++) images.push(unsplash(pool[(start + k) % pool.length]));
      for (let k = images.length; k < nImg; k++) images.push(`https://picsum.photos/seed/${handle}-${k}/900/1200`);

      const bc = brandCode(brand);
      built.variants.forEach((bv, vi) => {
        const priceInr = niceInr(baseInr * bv.mult);
        // MRP implied by the discount, never beyond 60% off after rounding
        let mrpInr = disc > 0 ? Math.max(priceInr + 1, niceInr(priceInr / (1 - disc / 100))) : undefined;
        if (mrpInr !== undefined && percentOff(priceInr, mrpInr) > 60) mrpInr = Math.floor(priceInr / 0.4);
        if (mrpInr !== undefined && mrpInr <= priceInr) mrpInr = undefined;
        const price = priceIn(priceInr, currency);
        const compare = mrpInr ? priceIn(mrpInr, currency) : undefined;
        // stock: ~12% out of stock, ~12% low, otherwise comfortable
        let stock: number | null = null;
        if (tracked) {
          const s = r();
          stock = s < 0.1 ? 0 : s < 0.22 ? int(r, 1, 5) : int(r, 8, 140);
        }
        const v: Variant = {
          id: `${handle}--${slugify(bv.label) || "default"}`,
          sku: `${bc}-${catCode(leaf.path)}-${++skuN}`,
          label: bv.label,
          options: bv.options,
          price,
          stock,
        };
        if (compare && compare > price) v.compareAtPrice = compare;
        if (bv.options.Colour) v.image = images[bv.colourIdx % images.length];
        if (leaf.attrs === "phone" || leaf.attrs === "laptop" || leaf.attrs === "audio") v.weightGrams = int(r, 40, 2400);
        void vi;
        variants.push(v);
      });
      // ensure ids are unique within the product
      const seen = new Set<string>();
      for (const v of variants) {
        let id = v.id;
        for (let k = 2; seen.has(id); k++) id = `${v.id}-${k}`;
        seen.add(id);
        v.id = id;
      }
      // product-level force: a few products entirely out of stock / low stock for merchandising realism
      if (tracked && mi === 3 && li % 7 === 0) variants.forEach((v) => (v.stock = 0));
      if (tracked && mi === 1 && li % 9 === 0) variants.forEach((v, k) => (v.stock = k === 0 ? 3 : 0));

      let cheapest = variants[0];
      for (const v of variants) if (v.price < cheapest.price) cheapest = v;
      const rating = Math.round((3.2 + r() * 1.7) * 10) / 10;
      const ratingCount = Math.round(Math.pow(10, 1 + r() * 3.2));
      const createdAt = new Date(BASE_TIME - Math.floor(r() * 120 * WEEKDAY_MS) - Math.floor(r() * WEEKDAY_MS)).toISOString();
      const ageDays = (BASE_TIME - Date.parse(createdAt)) / WEEKDAY_MS;

      const collections: string[] = [];
      if (ageDays <= 28) collections.push("New arrivals");
      if (ratingCount >= 400 && rating >= 4.3) collections.push("Best sellers");
      if (cheapest.price <= priceIn(2000, currency) && GIFTY.test(`${model} ${leaf.noun} ${leaf.path}`)) collections.push("Gifts under 2000");
      if (disc >= 35 && chance(r, 0.7)) collections.push("Monsoon sale");

      const parts = cat.path;
      const gender = root === "Fashion" ? (parts[1] === "Men" ? "men" : parts[1] === "Women" ? "women" : "unisex") : undefined;
      const tags = [...new Set([
        leaf.noun.toLowerCase(), ...model.toLowerCase().split(/[^a-z0-9+]+/).filter((w) => w.length > 2).slice(0, 2), brand.toLowerCase(),
        parts[parts.length - 1].toLowerCase(),
        ...Object.values(attrs).slice(0, 2).map((x) => x.toLowerCase()),
      ].filter((t) => t && t.length < 40))].slice(0, 7);

      const attrVals = Object.entries(attrs);
      const a1 = attrVals[0] ? `${attrVals[0][0].toLowerCase()}: ${attrVals[0][1]}` : "";
      const a2 = attrVals[1] ? `${attrVals[1][0].toLowerCase()}: ${attrVals[1][1]}` : "";
      const short = isBook
        ? `${attrs.Author ? "By " + attrs.Author + ". " : ""}${attrs.Pages} pages, ${attrs.Language}.`
        : `${brand} ${leaf.noun.toLowerCase()} — ${a1}${a2 ? `, ${a2}` : ""}.`;
      const intro = pick(r, INTRO[root]);
      const bullets = attrVals.slice(0, 4).map(([k, v]) => `${k}: ${v}`).join("; ");
      const description = isBook
        ? `${intro} ${title} is a ${leaf.path.split(" > ").pop()!.toLowerCase().replace(/s$/, "")} title from ${brand}. ${attrs.Author} delivers a story with sharp pacing, memorable characters and a satisfying finish.\n\nDetails: ${bullets}. Available in ${built.options[0]?.values.join(" and ") ?? "standard"} editions. Ships in protective packaging.`
        : `${intro} The ${title} brings together thoughtful design and dependable quality from ${brand}.\n\nKey details — ${bullets}. ${built.options.length ? `Choose from ${built.options.map((o) => o.name.toLowerCase()).join(" and ")} options to suit your needs. ` : ""}Backed by easy returns and responsive customer support.`;

      const p: Product = {
        id: handle,
        handle,
        title,
        description,
        subtitle: isBook ? undefined : `${model} ${leaf.noun}`.trim(),
        shortDescription: short,
        brand,
        sellerName: `${brand} Official Store`,
        sellerDescription: pick(r, SELLER_DESC),
        category: cat.name,
        categoryPath: cat.path,
        categoryHandle: cat.handle,
        collections,
        subCategory: cat.path[1],
        gender,
        rating,
        ratingCount,
        popularity: popularityOf(rating, ratingCount),
        discountPercent: percentOff(cheapest.price, cheapest.compareAtPrice),
        tags,
        status: "active",
        images,
        options: built.options,
        variants,
        currency,
        price: cheapest.price,
        stock: variants.some((v) => v.stock === null) ? null : variants.reduce((a, v) => a + (v.stock ?? 0), 0),
        attributes: attrs,
        createdAt,
      };
      if (cheapest.compareAtPrice) p.compareAtPrice = cheapest.compareAtPrice;
      const mat = MATERIALS[leaf.attrs];
      if (mat) p.material = pick(r, mat);
      const care = CARE[leaf.attrs];
      if (care) p.care = care;
      const og = ORIGINS[leaf.attrs];
      if (og) p.originCountry = pick(r, og);
      if (!p.subtitle) delete p.subtitle;
      if (!p.gender) delete p.gender;
      if (chance(r, 0.09)) p.isFeatured = true;
      p.seoTitle = `${title} | Buy online`.slice(0, 70);
      list.push(p);
      out.push(p);
    });
    byLeaf.set(leaf.path, list);
  });

  // a couple of non-active products so admin views have something to show
  const draftAt = [23, 141], archivedAt = [260];
  for (const i of draftAt) if (out[i]) out[i].status = "draft";
  for (const i of archivedAt) if (out[i]) out[i].status = "archived";

  // "goes well with" pairs (~40% of the catalogue)
  const leafBySuffix = (suffix: string) => LEAVES.find((l) => l.path.endsWith(`> ${suffix}`));
  const pairRng = mulberry32(777);
  for (const [from, targets] of PAIRS) {
    const src = leafBySuffix(from);
    if (!src) continue;
    for (const p of byLeaf.get(src.path) ?? []) {
      if (pairRng() > 0.6) continue;
      const rel: string[] = [];
      for (const t of targets) {
        const tl = leafBySuffix(t);
        const cands = (tl && byLeaf.get(tl.path)) ?? [];
        if (cands.length) rel.push(cands[Math.floor(pairRng() * cands.length)].handle);
        if (rel.length >= 2) break;
      }
      if (rel.length) p.relatedHandles = [...new Set(rel)].filter((h) => h !== p.handle);
    }
  }
  return out;
}

export const DEMO_LEAF_COUNT = LEAVES.length;
