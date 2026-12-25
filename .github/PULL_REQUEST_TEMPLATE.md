## What changed

<!-- One or two sentences. What does this pull request do? -->

## Why

<!-- The problem it solves, or the issue it closes. -->

Fixes #

## How I tested it

<!-- Commands you ran, screens you checked. -->

## Checklist

- [ ] Branch is named `<type>/<issue>-<short-description>` and is rebased on the latest `main`
- [ ] Commits are plain imperative sentences ("Fix the cart total…"), one logical change each
- [ ] `npx tsc --noEmit -p .` and `npm test` pass
- [ ] New behaviour has a test; any new query filters by `tenant_id`
- [ ] No secrets, `.env` files, build output or large media are included
- [ ] Docs updated if behaviour or setup changed
