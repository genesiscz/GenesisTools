# tools heureka

Search Heureka.cz and read a product's price history from the terminal: today's lowest offer against the price N
days ago, the 90-day low and average, the all-time low, and a verdict on whether now is a good time to buy. Every
request runs inside your own browser, because Heureka blocks plain HTTP clients.

## Quick start

```bash
tools heureka search LG OLED65C64LA                          # products, price range, shop count, rating
tools heureka history "LG OLED65C64LA" "Tapo P110M"          # several products in one run
tools heureka history https://televize.heureka.cz/lg-oled65c64la_2/ --ago 30
tools heureka --json history "Tapo P110M"                    # machine-readable
```

## Commands

| Command | What it does |
|---|---|
| `search <query...>` | Product cards of a Heureka search, best name match first. `--limit <n>` (default 10). |
| `history <products...>` | Price history of each product: a search query (quote multi-word queries) or a product URL. `--ago <days>` (default 60). |

Global flags: `--json`, `--no-cache` (fetch fresh; the answers are still stored), `--port <n>` (the browser's debug
port), `-v` (also logs `requests: N (cache hits: M)` at the end).

`history` prints per product: today's lowest offer (`now`, empty when no shop offers it today), the price `--ago` days back (the newest weekly point
at or before that day), the 90-day low (today included) and the 90-day average of the weekly lows, the all-time low
of the chart with its date, and a verdict:

- `good`: today is at or within 1% of the 90-day low.
- `high`: today is 5% or more above the 90-day average.
- `typical`: anything between.

Heureka's own "Dobrý čas na nákup" box also reads a 90-day window; its exact rule is not published, so the verdict
here is this tool's own rule and can differ from the page.

## How it works

- **Browser.** Heureka.cz is behind Cloudflare and DataDome: plain curl, even with a Chrome user agent, gets HTTP 403
  "Checking security" (measured 2026-11-29). So the tool drives a real tab over the DevTools protocol and runs each
  request as a `fetch` inside it, with the tab's cookies. It uses an open `www.heureka.cz` tab when there is one (it
  only evaluates in it, it never navigates it), else it opens one background tab on the home page. One tab serves
  the whole run, and requests run one after another.
- **Search.** `https://www.heureka.cz/?h[fraze]=<query>`, parsed from the page's product cards. A product URL is
  `https://<category>.heureka.cz/<product>/`. The first card can be a sponsored product of another model, so a query
  resolves to the card whose name matches the query best, not to the first card.
- **Price history.** Heureka's own GraphQL route (`product-detail-api.heureka.cz/graphql/2`, operation
  `PriceChart`), which needs only the two slugs, so no product page is loaded. The answer is weekly points of the
  lowest and average offer; how far back it goes depends on the product (6 months to 3 years seen). Only the Czech
  storefront is supported: the Slovak country value was not verified.
- **Cache.** `~/.genesis-tools/heureka/cache/http/`: search results 24 hours, price charts 6 hours, which product a
  query means 30 days. A run whose answers are all cached does not touch the browser at all.
- **Cost.** Nothing costs money.

## For agents

`--json` on `history` prints `{ agoDays, products: [{ input, url, categorySlug, productSlug, name, stats: { now,
ago: { days, date, price }, min90, avg90, allTimeLow: { price, date }, verdict, reason }, points, firstDate }],
failures: [{ input, error }] }`. Prices are CZK. A product that fails is listed in `failures` and the others still
run; the exit code is then 1. Exit code 2 means no debuggable browser was found.

## Troubleshooting

- **"No browser listens on a debug port".** Heureka needs a real browser tab. Run `tools chrome-devtools attach` to
  see what is listening, or restart Brave with a debug port: `tools chrome-devtools restart --browser brave --port
  9222`.
- **HTTP 403 from a search or the price API.** The tab has not passed Heureka's check. Open the `www.heureka.cz` tab,
  let the page load (solve the check if it asks), and run again.
- **The wrong product.** Pass the product URL instead of a query; `tools heureka search <query>` lists the
  candidates with their URLs.

## Related

- [tools chrome-devtools](../chrome-devtools/README.md): the browser connection this tool uses.
- [tools alza](../alza/README.md): Alza.cz prices, deals and price history.
