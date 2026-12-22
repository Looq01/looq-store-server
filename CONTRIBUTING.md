# Contributing to looq-store-server

Thanks for helping. This is the platform server behind every looq store: catalogue sources, orders, the AI assistant and the admin API. It runs on Cloudflare Workers or plain Node. The frontends live in [looq-store](https://github.com/Mayank06711/looq-store).

## Getting set up

```sh
npm install
npm run dev        # builds, then serves http://localhost:5100 with demo data
npm test           # must pass before you open a pull request
```

Copy `.env.example` to `.env` for local settings. Never commit `.env` or any real key.

## What we look for

- **Tests with every change.** Add or update a test in `tests/` for the behaviour you change.
- **Tenants stay apart.** Every query is scoped to one store; the tenant isolation tests must keep passing.
- **The AI never takes payment.** Don't add a path that lets the assistant pay or check out on its own.
- **Small pull requests**, with a short note on what changed and why.

## Security

Please don't open public issues for security problems: see [docs/SECURITY.md](docs/SECURITY.md).

## Licence

By contributing you agree that your work is released under the [AGPL-3.0](LICENSE).
