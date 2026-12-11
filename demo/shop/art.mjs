// Product pictures as inline SVG: shaded objects on a bright pastel backdrop with a little grain. No image files,
// no third-party assets.

const COLOR = {
  Sand: '#d8c3a5', Charcoal: '#3b3a38', Copper: '#c07a4f', 'Matte black': '#2b2a29', Moss: '#7d8f69', Cream: '#efe6d2', Clay: '#b9785b',
  Clear: '#cfe3e6', Smoke: '#8d989b', 'Natural oak': '#c89f6d', Black: '#2a2928', Sage: '#9fb39a', Terracotta: '#c26a4a', Ink: '#2f3b52',
  Walnut: '#6b4a35', Beech: '#d9b98c', Bamboo: '#d6b77e', Oat: '#e3d7c1', Rust: '#a85838', Slate: '#5f6b73', Brass: '#c9a34e', White: '#f4f1ea', Natural: '#e5d3ad',
};

const shade = (hex, f) => {
  const n = parseInt(hex.slice(1), 16);
  const c = (v) => Math.max(0, Math.min(255, Math.round(v * f)));
  return `#${[(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => c(v).toString(16).padStart(2, '0')).join('')}`;
};

const SHAPES = {
  mug: (c) => `<ellipse cx="200" cy="318" rx="98" ry="14" fill="#000" opacity=".08"/><path d="M255 170h18a36 36 0 0 1 0 72h-18" fill="none" stroke="${shade(c, .85)}" stroke-width="16"/>
    <path d="M120 150h140v140a26 26 0 0 1-26 26h-88a26 26 0 0 1-26-26z" fill="${c}"/><path d="M120 150h140v20H120z" fill="${shade(c, .9)}"/><ellipse cx="190" cy="150" rx="70" ry="10" fill="${shade(c, .7)}"/>`,
  kettle: (c) => `<ellipse cx="200" cy="320" rx="110" ry="14" fill="#000" opacity=".08"/><path d="M118 300c-10-70 10-130 82-130s92 60 82 130z" fill="${c}"/>
    <path d="M126 262c-30-8-48-40-62-86" fill="none" stroke="${shade(c, .85)}" stroke-width="10" stroke-linecap="round"/><path d="M150 170c0-40 100-40 100 0" fill="none" stroke="#2b2a29" stroke-width="10"/>
    <ellipse cx="200" cy="170" rx="40" ry="8" fill="${shade(c, .75)}"/><path d="M140 230c20 10 100 10 120 0" stroke="${shade(c, 1.15)}" stroke-width="6" fill="none" opacity=".6"/>`,
  pourover: (c) => `<ellipse cx="200" cy="322" rx="112" ry="14" fill="#000" opacity=".08"/><path d="M140 220h120l-14 96h-92z" fill="${shade(c, .95)}"/><path d="M128 120h144l-34 80h-76z" fill="${c}"/>
    <rect x="118" y="196" width="164" height="16" rx="8" fill="${shade(c, .8)}"/><ellipse cx="200" cy="120" rx="72" ry="10" fill="${shade(c, .7)}"/><path d="M262 250h16a20 20 0 0 1 0 40h-16" fill="none" stroke="${shade(c, .85)}" stroke-width="10"/>`,
  carafe: (c) => `<ellipse cx="200" cy="322" rx="96" ry="14" fill="#000" opacity=".08"/><path d="M175 110h50v40c40 30 60 70 60 110a85 60 0 0 1-170 0c0-40 20-80 60-110z" fill="${c}" opacity=".8"/>
    <path d="M155 230a60 40 0 0 0 90 70" fill="none" stroke="#fff" stroke-width="8" opacity=".55" stroke-linecap="round"/><rect x="170" y="86" width="60" height="30" rx="6" fill="${shade(c, .8)}"/>
    <path d="M118 262c40 14 124 14 164 0v8a82 50 0 0 1-164 0z" fill="#9fc4cc" opacity=".55"/>`,
  board: (c) => `<ellipse cx="200" cy="300" rx="150" ry="16" fill="#000" opacity=".08"/><rect x="60" y="150" width="250" height="130" rx="22" fill="${c}"/><circle cx="335" cy="215" r="34" fill="${c}"/>
    <circle cx="335" cy="215" r="12" fill="${shade(c, .7)}"/><rect x="78" y="166" width="214" height="98" rx="14" fill="none" stroke="${shade(c, .82)}" stroke-width="5"/>
    <path d="M90 190c60 8 140-6 190 6M95 230c70-8 130 8 180-2" stroke="${shade(c, .88)}" stroke-width="3" fill="none"/>`,
  skillet: (c) => `<ellipse cx="180" cy="300" rx="140" ry="18" fill="#000" opacity=".1"/><rect x="250" y="210" width="130" height="24" rx="12" fill="${shade(c, 1.2)}" transform="rotate(-8 250 222)"/>
    <ellipse cx="170" cy="240" rx="120" ry="56" fill="${c}"/><ellipse cx="170" cy="232" rx="100" ry="42" fill="${shade(c, 1.35)}"/><ellipse cx="150" cy="222" rx="40" ry="10" fill="#fff" opacity=".07"/>`,
  pot: (c) => `<ellipse cx="200" cy="320" rx="130" ry="16" fill="#000" opacity=".08"/><path d="M90 180h220v100a40 40 0 0 1-40 40H130a40 40 0 0 1-40-40z" fill="${c}"/>
    <rect x="62" y="196" width="40" height="18" rx="9" fill="${shade(c, .8)}"/><rect x="298" y="196" width="40" height="18" rx="9" fill="${shade(c, .8)}"/>
    <path d="M84 170c0-26 232-26 232 0z" fill="${shade(c, .88)}"/><rect x="180" y="128" width="40" height="22" rx="10" fill="#c9a34e"/><path d="M110 210h180" stroke="${shade(c, 1.12)}" stroke-width="6" opacity=".5"/>`,
  mill: (c) => `<ellipse cx="200" cy="322" rx="120" ry="14" fill="#000" opacity=".08"/><path d="M128 110c-18 0-26 30-20 70s-16 70-16 110v26h72v-26c0-40-22-70-16-110s-2-70-20-70z" fill="${c}"/>
    <path d="M272 110c-18 0-26 30-20 70s-16 70-16 110v26h72v-26c0-40-22-70-16-110s-2-70-20-70z" fill="${shade(c, 1.25)}"/><circle cx="128" cy="100" r="10" fill="#c9c4bb"/><circle cx="272" cy="100" r="10" fill="#c9c4bb"/>`,
  utensils: (c) => `<ellipse cx="200" cy="322" rx="90" ry="14" fill="#000" opacity=".08"/><path d="M150 100l10 140M200 90v150M250 100l-10 140" stroke="${c}" stroke-width="14" stroke-linecap="round"/>
    <ellipse cx="148" cy="100" rx="16" ry="26" fill="${c}"/><rect x="186" y="70" width="28" height="44" rx="10" fill="${c}"/><path d="M240 76l20 0-6 40-12 0z" fill="${c}"/>
    <path d="M140 220h120l-12 96h-96z" fill="#e9e2d6"/><path d="M140 220h120v14H140z" fill="#d6cdbf"/>`,
  runner: (c) => `<ellipse cx="200" cy="300" rx="160" ry="14" fill="#000" opacity=".06"/><path d="M60 170h280l-30 110H90z" fill="${c}"/><path d="M60 170h280l-4 14H64z" fill="${shade(c, .9)}"/>
    <path d="M98 200h204M92 224h216M86 248h228" stroke="${shade(c, .92)}" stroke-width="3"/><path d="M90 280l-6 12M110 280l-4 12M290 280l4 12M310 280l6 12" stroke="${shade(c, .8)}" stroke-width="3"/>`,
  lamp: (c) => `<ellipse cx="170" cy="322" rx="90" ry="12" fill="#000" opacity=".08"/><rect x="120" y="300" width="100" height="18" rx="9" fill="${shade(c, .8)}"/>
    <path d="M170 300l-30-110 90-60" fill="none" stroke="${c}" stroke-width="10" stroke-linecap="round"/><path d="M216 112l70 26-20 52-70-26z" fill="${c}"/><ellipse cx="262" cy="196" rx="34" ry="10" fill="#ffe7a8" opacity=".9" transform="rotate(20 262 196)"/>
    <path d="M250 200l60 110h-140z" fill="#ffe7a8" opacity=".25"/>`,
  lantern: (c) => `<path d="M200 40v70" stroke="#3b3a38" stroke-width="4"/><circle cx="200" cy="200" r="100" fill="${c}"/><path d="M104 170h192M100 200h200M104 230h192M116 260h168M116 140h168" stroke="${shade(c, .9)}" stroke-width="3"/>
    <rect x="186" y="104" width="28" height="12" rx="4" fill="#3b3a38"/><circle cx="200" cy="200" r="100" fill="#fff3cf" opacity=".25"/><ellipse cx="200" cy="330" rx="80" ry="10" fill="#000" opacity=".05"/>`,
};

// Backdrops: saturated pastels, one per variant, top to bottom.
const BACKDROPS = [['#ffe1cf', '#ffbf9e'], ['#fff0bf', '#ffd977'], ['#d9f0df', '#a8dbb9'], ['#dde7ff', '#b3c8ff'], ['#ece2ff', '#cdb9ff'], ['#ffdde4', '#ffb3c4']];
const slug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-');

/** An SVG picture of a product in one of its colors. Ids are derived from what is drawn, so a copy of
 *  the same picture elsewhere on the page (the gallery copies thumbnails) resolves to identical paint. */
export function art(kind, color, i = 0) {
  const c = COLOR[color] ?? '#b9a88f';
  const [top, bottom] = BACKDROPS[i % BACKDROPS.length];
  const id = `fw-${kind}-${slug(color)}-${i % BACKDROPS.length}`;
  const body = (SHAPES[kind] ?? SHAPES.mug)(c)
    .replaceAll(`fill="${c}"`, `fill="url(#${id}-o)"`)
    .replaceAll(`stroke="${c}"`, `stroke="url(#${id}-o)"`)
    .replace(/<ellipse([^>]*?)fill="#000" opacity="[.\d]+"\/>/g, `<ellipse$1fill="#3a1f0f" opacity=".28" filter="url(#${id}-b)"/>`);
  return `<svg viewBox="0 0 400 360" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><defs>
    <linearGradient id="${id}-g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/></linearGradient>
    <radialGradient id="${id}-l" cx=".7" cy=".18" r=".7"><stop offset="0" stop-color="#fff" stop-opacity=".75"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
    <linearGradient id="${id}-o" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${shade(c, 1.22)}"/><stop offset=".55" stop-color="${c}"/><stop offset="1" stop-color="${shade(c, .72)}"/></linearGradient>
    <filter id="${id}-b" x="-20%" y="-100%" width="140%" height="300%"><feGaussianBlur stdDeviation="7"/></filter>
    <filter id="${id}-n"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 .07 0"/></filter>
  </defs><rect width="400" height="360" fill="url(#${id}-g)"/><rect width="400" height="360" fill="url(#${id}-l)"/>
    <ellipse cx="200" cy="318" rx="170" ry="34" fill="#fff" opacity=".22"/>${body}<rect width="400" height="360" filter="url(#${id}-n)" opacity=".9"/></svg>`;
}

export const swatch = (color) => COLOR[color] ?? '#b9a88f';
