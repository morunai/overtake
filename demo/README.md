# Fernway demo shop

Fernway is an invented home and kitchen store for trying Overtake: repro reports, recordings and
the side panel. It looks like a real shop (catalog, product pages, cart, discount codes, checkout,
sign-in) and carries a few real-looking bugs to reproduce. Nothing is sold, no card is charged,
and everything lives in memory until the server restarts.

```bash
npm run demo-shop        # http://127.0.0.1:8790
DEMO_BUGS=off npm run demo-shop   # start with every bug fixed
```

The server has no dependencies. Product pictures are inline SVG drawn by `art.mjs`.

## The bugs

Each bug is on by default and can be switched off per browser session at
[/bugs](http://127.0.0.1:8790/bugs), to compare with the intended behavior.

| Id | Bug | Where it shows |
|---|---|---|
| SHOP-12 | Add to cart fails with a 500 and leaves the buttons disabled when the form key is stale (old tab, or signed in elsewhere) | `/api/cart/add` answers 500; the error log has a `TypeError` from `CartAddPlugin` |
| SHOP-31 | The WELCOME10 discount grows every time a quantity changes | Cart totals |
| SHOP-44 | Checkout hangs on "Calculating shipping" for ZIP codes starting with 0 | `/api/shipping` answers 500 with a `RangeError` in the log; the page ignores it |
| SHOP-57 | The cart badge keeps the old count after removing an item | Header badge, cached in `sessionStorage` |

The /bugs page has the steps, the expected and actual results, and the cause behind a spoiler.
It also has **Expire my form key now**, so SHOP-12 can be shown without waiting 20 minutes
(`FORM_KEY_TTL_MIN` sets the expiry).

## How the shop is built

Like the big platforms, on a small scale (`demo/shop/app/`):

- **Controllers return results** (`JsonResult`, `RedirectResult`); **plugins** run after a
  controller and may change its result (`app/plugins/cart-add.mjs` adds the cart badge count).
- **A form key** guards every write. It is replaced on sign-in and after 20 minutes. A stale key
  makes the core answer a redirect with "Your session has expired", the way such stores do.
- **Services** hold the business rules (`app/services/shipping.mjs`).

## The error log

[/admin/logs](http://127.0.0.1:8790/admin/logs) shows what the server logged for your session,
newest first, in the style of a shop's `exception.log` and `system.log`: invalid form keys
(missing, mismatched, expired, replaced at sign-in) as warnings, exceptions with a stack trace
trimmed to the shop's own files, sign-ins and orders. A 500 page shows the log record number to
look up. Each visitor sees only their own entries; every entry is also printed on the server's
standard output.

## Try it with Overtake

Start the shop, then ask your agent, for example:

- *"Open http://127.0.0.1:8790, add the Dutch oven to the cart and check out with ZIP 02134.
  Something is wrong; reproduce it, record it and make a repro report for QC."*
- *"On Fernway, apply WELCOME10 and change quantities. Is the discount right? Make a report with
  the API that computes it."*
- *"On Fernway, Add to cart sometimes returns a 500 after a tab has been open for a while.
  Reproduce it with a control run, find the exception in the error log and make a report for the
  developer."*

Open the side panel (the panel button on the dock, or `Alt+Shift+R`) to watch the steps, the
requests and the console while the agent works.

Demo account: `demo@fernway.test` / `demo1234`. Test card: `4242 4242 4242 4242`
(`4000 0000 0000 0002` is declined).

## Hosting it

The shop listens on `127.0.0.1` by default. To host it, set `HOST=0.0.0.0` and `PORT`, or build
the container:

```bash
docker build -t fernway demo/shop
docker run -p 8080:8080 fernway
```

On a platform that builds from a Dockerfile (DigitalOcean App Platform, Fly.io, Render), point it
at `demo/shop/Dockerfile` with `demo/shop` as the build context; the health check is `/healthz`.

What the server does to stay safe in public:

- Sessions are in memory, capped at 5,000 and dropped after 3 hours idle. Request bodies are
  capped at 16 KB.
- Pages send a strict Content Security Policy, `noindex`, and a `robots.txt` that disallows
  crawling.
- Card numbers are never stored: only the test cards are accepted, and an order keeps the last
  four digits. The checkout says, next to the card field, not to enter a real card.
- Every page footer says it is a demo store.
