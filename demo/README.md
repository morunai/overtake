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
| SHOP-12 | Add to cart silently does nothing after signing in in another tab | The toast says "Added to cart", the count stays, the API answers 200 |
| SHOP-31 | The WELCOME10 discount grows every time a quantity changes | Cart totals |
| SHOP-44 | Checkout hangs on "Calculating shipping" for ZIP codes starting with 0 | `/api/shipping` answers 500; the page ignores it |
| SHOP-57 | The cart badge keeps the old count after removing an item | Header badge, cached in `sessionStorage` |

The /bugs page has the steps, the expected and actual results, and the cause behind a spoiler.

## Try it with Overtake

Start the shop, then ask your agent, for example:

- *"Open http://127.0.0.1:8790, add the Dutch oven to the cart and check out with ZIP 02134.
  Something is wrong; reproduce it, record it and make a repro report for QC."*
- *"On Fernway, apply WELCOME10 and change quantities. Is the discount right? Make a report with
  the API that computes it."*
- *"Reproduce SHOP-12 on Fernway twice, with a control run, and save the report as evidence."*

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
