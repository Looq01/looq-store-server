# Contributing to looq-store-server

Thanks for helping. This is the platform server behind every looq store: catalogue sources, orders, the AI assistant and the admin API. It runs on Cloudflare Workers or plain Node. The frontends live in [looq-store](https://github.com/Mayank06711/looq-store).

## Getting set up

```sh
npm install
npm run dev        # builds, then serves http://localhost:5100 with demo data
npm test           # must pass before you open a pull request
```

Copy `.env.example` to `.env` for local settings. Never commit `.env` or any real key. Prefer containers? `docker compose up --build` starts the server with demo data.

## What you can help with

looq store is for small sellers who keep their products in a spreadsheet and sell over chat. The aim is an AI-first shop: the AI handles the day-to-day, the owner steps in when it matters. Good first picks are marked *(small)*. Open an issue before a bigger one so we can agree on the shape.

**Connect more of the tools sellers already use**

- **Tally connector.** Read products, prices and stock from Tally so shops that bill in Tally don't keep a second list. New source in `src/sources/`, same interface as `gsheet.ts`.
- **Other e-commerce platforms.** Import from Shopify, WooCommerce or Instamojo exports so sellers can move over in one step.
- **Live sheet updates** *(small)*. Make the Apps Script webhook (`docs/gsheet-apps-script.js`) the default path, with clear errors when a row is wrong.

**Let AI do the work**

- **AI replies on WhatsApp and Telegram.** Answer customer questions from the real catalogue, in the owner's tone, and hand over to the owner when unsure.
- **AI order handling.** Confirm orders, send status updates, flag low stock, all with a log the owner can read.
- **AI product images.** From one phone photo: remove the background, fix the light, make a clean set of product shots.

**Let other AIs shop here (MCP)**

- **Full MCP server.** Today `/mcp` is read-only (search, product, categories, prepare cart). Next: sessions, resources, and an order tool that only works under rules the owner sets (limits, allowed agents, payment through the hosted checkout only). It must go through `src/ai/policy.ts`. See [docs/mcp.md](docs/mcp.md).
- **Plugins** so other products can plug a looq shop in with a few lines.

**Platform work**

- Order-link expiry and revocation *(small)*.
- Per-shop admin keys instead of one bootstrap key.
- Admin preview on the wildcard `<shop>-admin` address.
- Resend email for order and sign-in mails (`MAILER=resend` is wired; templates need work).
- Run the suite against a real Google Sheet and Cloudflare D1, and write down what breaks.

## What we look for

- **Tests with every change.** Add or update a test in `tests/` for the behaviour you change.
- **Tenants stay apart.** Every query is scoped to one store; the tenant isolation tests must keep passing.
- **The AI never takes payment.** Don't add a path that lets the assistant pay or check out on its own.
- **Small pull requests**, with a short note on what changed and why.

## Security

Please don't open public issues for security problems: see [docs/SECURITY.md](docs/SECURITY.md).

## Licence

By contributing you agree that your work is released under the [AGPL-3.0](LICENSE).
