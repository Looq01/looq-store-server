# Contributing to looq-store-server

Thanks for helping. This is the platform server behind every looq store: catalogue sources, orders, the AI assistant and the admin API. It runs on Cloudflare Workers or plain Node. The frontends live in [looq-store](https://github.com/Mayank06711/looq-store).

## Getting set up

```sh
npm install
npm run dev        # builds, then serves http://localhost:5100 with demo data
npm test           # must pass before you open a pull request
```

Copy `.env.example` to `.env` for local settings. Never commit `.env` or any real key. Prefer containers? `docker compose up --build` starts the server with demo data.

## How to contribute, step by step

### 1. Pick or open an issue

- Look for issues labelled `good first issue` or `help wanted`, or pick an item from the list below.
- For anything bigger than a small fix, **open an issue first** and describe what you want to change. We'll agree on the shape before you write code, so your work doesn't go to waste.
- Comment on the issue to say you're taking it, so two people don't do the same work.

### 2. Fork, clone and branch

```bash
# fork on GitHub first, then:
git clone https://github.com/<your-username>/looq-store-server.git
cd looq-store-server
git remote add upstream https://github.com/Mayank06711/looq-store-server.git
git fetch upstream
git switch -c fix/123-cart-total upstream/main
```

Always branch from the latest `main`. Never work on `main` itself.

### 3. Name your branch

`<type>/<issue-number>-<short-description>`, lowercase, words joined with hyphens. The issue number is optional for tiny changes.

| Type | Use it for | Example |
|---|---|---|
| `feat/` | something new a user can see or use | `feat/88-hindi-storefront` |
| `fix/` | a bug fix | `fix/123-cart-total` |
| `docs/` | docs, README, comments only | `docs/self-host-guide` |
| `refactor/` | code changes that don't change behaviour | `refactor/split-checkout` |
| `test/` | adding or fixing tests | `test/order-modes` |
| `perf/` | faster or lighter, same behaviour | `perf/catalog-cache` |
| `chore/` | tooling, config, dependencies | `chore/bump-vite` |

### 4. Write commits the way this repo does

- One logical change per commit. Several small commits are better than one huge one.
- The message is a plain sentence in the imperative, starting with a capital letter, no full stop: **"Fix the cart total when a coupon is removed"**, not "fixed stuff" or "feat: cart".
- An optional area prefix helps in a busy log: **"Admin: show the sheet name on the Source page"**.
- If it needs explaining, leave a blank line and add a short body: *why* the change, not a replay of the diff.
- Reference the issue in the body: `Fixes #123`.
- Don't commit secrets, `.env` files, build output or large media.

### 5. Keep your branch up to date (no merge commits)

We keep a straight, linear history. Update your branch by rebasing, not merging:

```bash
git fetch upstream
git rebase upstream/main
# fix any conflicts, then
git push --force-with-lease
```

Before asking for review, tidy up "fix typo" / "wip" commits with `git rebase -i upstream/main` (squash or fixup).

### 6. Check your work

```bash
npm install
npx tsc --noEmit -p .  # types must be clean
npm run build
npm test               # every suite must pass
```

- **Add or update a test** for every behaviour you change. Tests live in `tests/` and run against the built code.
- **Database changes** go in a new file `migrations/00NN_short_name.sql` with the next number. Never edit a migration that is already on `main`. Use the SQLite dialect (it runs on both D1 and `node:sqlite`).
- **Every query that touches shop data must filter by `tenant_id`.** One shop must never see another's data. The security tests check this: run them.
- **Never log or return secrets** (keys, tokens, passwords).
- **Workers free tier:** don't write to KV on every request. Counters and logs go to D1.

### 7. Open the pull request

- Push your branch to your fork and open a pull request against **`main`** of `Mayank06711/looq-store-server`.
- **Title:** the same style as a commit message, e.g. "Fix the cart total when a coupon is removed".
- **Description:** fill in the template: what changed, why, how you tested it, and `Fixes #123`.
- **Screenshots** for any UI change, on a phone (390 px wide) and on desktop.
- Keep it small and focused. If it grows past roughly 400 changed lines, split it.
- Open it as a **Draft** if you want early feedback.
- If your change needs a matching change in [looq-store](https://github.com/Mayank06711/looq-store), open both and link them to each other.

### 8. Review and merge

- A maintainer reviews, usually within a few days. Reply to every comment, push fixes as new commits while in review, and say when it's ready again.
- The build and tests must pass.
- We merge with **rebase or squash**, so `main` stays linear. You don't need to do anything for that.
- After it's merged, delete your branch and pull `main`.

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
