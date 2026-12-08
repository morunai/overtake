// Shipping quotes by zone (the first digit of a US ZIP code).

import { ZONES } from '../../catalog.mjs';

function zoneFor(zip) {
  const code = String(zip);
  if (!/^\d{5}$/.test(code)) throw new RangeError(`ZIP code must have 5 digits, got "${code}"`);
  return ZONES[code[0]];
}

/** Options for a ZIP code. bugged: SHOP-44, the ZIP is parsed as a number first. */
export function quote(zip, { subtotal, freeShipping, bugged }) {
  // SHOP-44: Number("02134") is 2134, so ZIP codes with a leading zero fail the check above.
  const zone = zoneFor(bugged ? Number(zip) : zip);
  const free = freeShipping || subtotal >= 7500;
  return {
    zone,
    options: [
      { id: 'standard', name: 'Standard', eta: '3 to 5 business days', price: free ? 0 : 695 },
      { id: 'express', name: 'Express', eta: '1 to 2 business days', price: String(zip)[0] >= '8' ? 2495 : 1895 },
    ],
  };
}
