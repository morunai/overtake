// Fernway demo catalog: an invented home and kitchen store. Prices in US cents.

export const CATEGORIES = [
  { slug: 'kitchen', name: 'Kitchen', blurb: 'Pans, boards and tools that last.' },
  { slug: 'coffee', name: 'Coffee & Tea', blurb: 'Slow mornings, done well.' },
  { slug: 'table', name: 'Table', blurb: 'Set it once, use it every day.' },
  { slug: 'lighting', name: 'Lighting', blurb: 'Warm light for small rooms.' },
];

export const PRODUCTS = [
  { slug: 'pour-over-set', name: 'Stoneware Pour-Over Set', category: 'coffee', price: 4800, art: 'pourover', colors: ['Sand', 'Charcoal'], rating: 4.8, reviews: 214, badge: 'Best seller',
    blurb: 'A dripper, a server and two cups in matte stoneware. Brews one to three cups.', details: ['Holds size 02 filters', 'Dishwasher safe', 'Server holds 600 ml'] },
  { slug: 'copper-kettle', name: 'Copper Gooseneck Kettle', category: 'coffee', price: 8900, art: 'kettle', colors: ['Copper', 'Matte black'], rating: 4.6, reviews: 98,
    blurb: 'A slim spout for a steady pour. Works on gas, electric and induction.', details: ['1.0 L', 'Built-in thermometer', 'Stainless steel inside'] },
  { slug: 'ceramic-mugs', name: 'Ceramic Mug, Set of 2', category: 'coffee', price: 3200, art: 'mug', colors: ['Moss', 'Cream', 'Clay'], rating: 4.9, reviews: 412,
    blurb: 'Hand-glazed mugs with a thick wall that keeps coffee warm longer.', details: ['350 ml each', 'Microwave safe', 'Each glaze is slightly different'] },
  { slug: 'glass-carafe', name: 'Glass Water Carafe', category: 'table', price: 2900, art: 'carafe', colors: ['Clear', 'Smoke'], rating: 4.5, reviews: 76,
    blurb: 'Mouth-blown borosilicate glass with a cup that doubles as a lid.', details: ['1.0 L', 'Heat resistant', 'Wide neck for easy cleaning'] },
  { slug: 'oak-board', name: 'Oak Serving Board', category: 'kitchen', price: 5400, art: 'board', colors: ['Natural oak'], rating: 4.7, reviews: 131,
    blurb: 'A single piece of European oak, finished with food-safe oil.', details: ['45 × 25 cm', 'Juice groove on one side', 'Hand wash only'] },
  { slug: 'cast-iron-skillet', name: 'Cast Iron Skillet 26 cm', category: 'kitchen', price: 6900, art: 'skillet', colors: ['Black'], rating: 4.8, reviews: 305, badge: 'New',
    blurb: 'Pre-seasoned and ready to use. Gets better every time you cook.', details: ['26 cm cooking surface', 'Oven safe to 260 °C', 'Made to last generations'] },
  { slug: 'dutch-oven', name: 'Enamel Dutch Oven 4.5 L', category: 'kitchen', price: 14900, art: 'pot', colors: ['Sage', 'Terracotta', 'Ink'], rating: 4.9, reviews: 188,
    blurb: 'Heavy enamelled cast iron for braises, bread and slow Sunday cooking.', details: ['4.5 L', 'Oven safe to 250 °C', 'Lifetime warranty'] },
  { slug: 'salt-pepper-mills', name: 'Salt & Pepper Mills', category: 'kitchen', price: 4200, art: 'mill', colors: ['Walnut', 'Beech'], rating: 4.4, reviews: 59,
    blurb: 'A matched pair with ceramic grinders you can set from fine to coarse.', details: ['18 cm tall', 'Ceramic mechanism', 'Sold as a pair'] },
  { slug: 'utensil-set', name: 'Bamboo Utensil Set', category: 'kitchen', price: 2400, art: 'utensils', colors: ['Bamboo'], rating: 4.3, reviews: 87,
    blurb: 'Five tools in light, sturdy bamboo that will not scratch your pans.', details: ['5 pieces', 'Includes a stoneware crock', 'Hand wash only'] },
  { slug: 'linen-runner', name: 'Linen Table Runner', category: 'table', price: 3800, art: 'runner', colors: ['Oat', 'Rust', 'Slate'], rating: 4.6, reviews: 64,
    blurb: 'Stonewashed European linen that softens with every wash.', details: ['40 × 220 cm', 'Machine washable', 'Hemmed edges'] },
  { slug: 'brass-lamp', name: 'Brass Desk Lamp', category: 'lighting', price: 12900, art: 'lamp', colors: ['Brass', 'Black'], rating: 4.7, reviews: 52,
    blurb: 'An adjustable arm and a warm, dimmable LED for late reading.', details: ['Dimmable 2700 K LED', 'USB-C power', 'Weighted base'] },
  { slug: 'paper-pendant', name: 'Paper Lantern Pendant', category: 'lighting', price: 7600, art: 'lantern', colors: ['White', 'Natural'], rating: 4.5, reviews: 41,
    blurb: 'Soft, even light from a hand-folded paper shade on a bamboo frame.', details: ['45 cm diameter', 'E27 bulb (not included)', '2 m fabric cord'] },
];

export const COUPONS = {
  WELCOME10: { kind: 'percent', value: 10, label: '10% off your first order' },
  FREESHIP: { kind: 'shipping', value: 0, label: 'Free standard shipping' },
};

export const TAX_RATE = 0.08;

/** Shipping zones by the first digit of a US ZIP code. */
export const ZONES = { 0: 'Northeast', 1: 'Northeast', 2: 'Mid-Atlantic', 3: 'Southeast', 4: 'Midwest', 5: 'Midwest', 6: 'Central', 7: 'South', 8: 'Mountain', 9: 'West' };

export const TEST_USER = { email: 'demo@fernway.test', password: 'demo1234', name: 'Alex Morgan' };

export const money = (cents) => `$${(cents / 100).toFixed(2)}`;
export const product = (slug) => PRODUCTS.find((p) => p.slug === slug);
