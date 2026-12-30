# Life Hub

Personal dashboard: today's calendar, TickTick Today list with checkboxes, add to Next, weekly habit %, Restart button.
You are the owner and long-term maintainer of this codebase, and its design is up to you.

Read `docs/design/v1.md` (the plan) and `DESIGN.md` (look and feel) before building a feature. If a request conflicts with them, stop and say so.

## Stack
- One Cloudflare Worker: static assets (the page) and `/api/*` routes. No cron in v1. TypeScript.
- Reads TickTick Open API and Google Calendar via OAuth2. Stores none of their data. Only exception: OAuth tokens, encrypted (AES-GCM, key in a Worker secret) in KV. KV also holds a 10-minute login state (provider, PKCE verifier, hash of the Access email, hash of the login cookie's value; `docs/design/v1.md` G6b).
- Protected by Cloudflare Access. The Worker also validates the `Cf-Access-Jwt-Assertion` header itself.
- Tests: Vitest with the Cloudflare Workers test pool.

## Docs (fetch these, don't guess APIs from memory)
- Cloudflare Workers: https://developers.cloudflare.com/workers/llms.txt
- Access JWT validation: https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/
- TickTick Open API: https://developer.ticktick.com/docs#/openapi
- Google Calendar API: https://developers.google.com/workspace/calendar/api/v3/reference
- Google OAuth (web server flow): https://developers.google.com/identity/protocols/oauth2/web-server

## Commands (use the npm scripts; raw `npx` asks for approval)
- Install: `npm install` (asks first)
- Dev: `npm run dev` (fake data + local-only Access skip via `.dev.vars`)
- Typecheck: `node --run typecheck` (no npm needed)
- Tests: `node --run test` (no npm needed; installs still go through npm and Safe Chain)
- Run node --run test, node --run typecheck and git diff/status/log as plain commands, with no pipes, redirects or --no-pager, so the allowlist matches.
- Run git from the repo folder; never use git -C.
- `node --run test` and `node --run typecheck` run inside the sandbox. The test pool takes its settings from `test/pool-options.ts` and reads no `.dev.vars`; when `wrangler.jsonc` changes, change that file too (`test/config-drift.test.ts` fails otherwise). `npm run dev` runs outside the sandbox.
- `git diff`, `git push`, `gh`, branch delete and a true `git status` run outside the sandbox.
- The guard hook denies `--no-index` and `--output` on git. It allows `git diff` only as a plain command on paths inside the repo: no wrapper (`env`, `xargs`, `bash -c`, `timeout`), no option before `diff`, no `GIT_` variable. Save a diff with a redirect.
- The guard hook denies any Bash command that names `.env*` or `.dev.vars`, also inside a `-m` message, and any pattern it cannot read (`[[:class:]]`, an unclosed `[`). Put such text in a `cat` heredoc that makes a `-m`, `--body` or `--title` value, or in a file (`-F`, `--body-file`), and search for those names with the Grep tool.
- Before a branch switch or pull, check `git diff --stat <from> <to> -- .claude`. If it lists `settings.json`, ask the owner to run the switch with `!`; in the sandbox it half-fails.

## Done means
- Tests pass and typecheck passes. If a route changed, you also hit it locally with `wrangler dev` and showed the result. Docs- or CI-only changes need tests and typecheck only.
- If you couldn't verify something, say so plainly. Never claim a check you didn't run.

## Security rules
- Never read, print, log or commit tokens, keys, auth headers, `.env*` or `.dev.vars`.
- Every route that changes data is POST-only and checks the Access JWT plus same origin. Two exceptions (`docs/design/v1.md` F5): the OAuth callback, a GET from the provider's redirect, guarded by `state`, cookie and Access email instead (G6b); and token refresh inside read routes, which writes or deletes only that provider's token record (G5).
- Smallest OAuth scopes that work: TickTick `tasks:read tasks:write`, Google `calendar.events.readonly`.
- OAuth flows use `state` and PKCE.
- The hub's own log lines hold status codes, timings, fixed-text labels and error names only. Never tokens, auth codes, secrets, emails, request bodies, full API responses or personal data. Exceptions: `docs/design/v1.md` G6.
- New dependency = one-line reason in the PR. Prefer none.
- In `wrangler.jsonc`, vars: only `TIME_ZONE` and `USE_FAKES`; the KV namespace ID may be committed (not a secret). Everything personal (allowed email, TickTick list IDs, calendar IDs, habit names) is set as Worker vars or secrets on Cloudflare, never in the repo (it's public).

## Workflow
- One feature per branch (`feat/<name>`), small commits. Code changes are test first (TDD skill); docs and config-only changes are not.
- Edit files one at a time with the Edit tool, never through shell or Python scripts, so every diff is visible.
- Before running any script you wrote, print it with `cat` for review. Never read session transcripts in `~/.claude`.
- Before asking to merge: `/code-review medium`. Before merging security-related work: `/code-review high` and `/security-review`.
- Never push, deploy or set secrets without asking.
- Use cheaper models for chores (Haiku) and routine features (Sonnet). Token/auth code is written by the top model.
- Pin or bump GitHub Actions and npm packages only to releases at least 7 days old (matches Dependabot's cooldown and .npmrc min-release-age). A security fix for a younger release: ask first.
