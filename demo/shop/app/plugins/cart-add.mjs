// Adds the header's cart section to the add-to-cart answer, so the badge updates without a reload.

import { JsonResult, expectType } from '../framework.mjs';

export const CartAddPlugin = {
  name: 'CartAddPlugin',

  afterExecute(ctx, result) {
    // SHOP-12: written for the normal answer only. With a stale form key the core answers a
    // redirect (to show "Your session has expired"), and the type check below throws.
    if (!ctx.bug('SHOP-12') && !(result instanceof JsonResult)) return result; // the fix
    expectType(result, JsonResult, 'CartAddPlugin.afterExecute(): Argument #2 ($result)');
    result.data.sections = { cart: { count: ctx.cartCount() } };
    return result;
  },
};
