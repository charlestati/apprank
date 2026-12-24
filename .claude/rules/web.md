---
paths:
  - "apps/web/src/**"
---

# The web Worker

## The MCP transport

`/mcp` on the web Worker serves the same data over MCP: stateless streamable
HTTP via `createMcpHandler` from `agents/mcp/server`. Not `McpAgent`, which is
the legacy path and needs a Durable Object this Worker has none of, which would
add state `scripts/rebuild-d1` could not reconstruct.

The transport itself _is_ optional: `MCP_ENABLED` must be `"true"` or `/mcp`
does not exist. `mcpEnabled()` in `mcp/server.ts` is the single predicate, and
both callers in `index.ts` ask it: the route and the Basic-auth exemption. They
have to move together: the exemption exists only to hand an anonymous request to
the bearer gate, so leaving it in place with the route switched off would turn
the one path that skips Basic into a path that skips authentication entirely.
`test/mcp-auth.test.ts` asserts both halves.

Five things hold it together, and none of them is optional once it is on:

- **The gate runs before the handler is built.** `handleMcp` authenticates, then
  constructs the server with the resolved principal closed over. Tool code is
  unreachable without a principal, so a misregistered tool is still not callable
  by a stranger, and no tool has to handle "who is this?" returning nothing.
- **The burst brake is keyed by what the caller cannot choose.** Before the gate
  that is the client address; the per-credential bucket is charged only after
  the secret matches. Keyed on the token's id first, anyone who had seen an id
  (the revoke command prints it) could spend its holder's bucket.
- **MCP credentials are a separate table and a separate gate.** `mcp_credential`
  holds only the SHA-256 of the secret, unlike `BASIC_AUTH_ACCOUNTS`, which is a
  Worker secret and may hold plaintext; this is an ordinary D1 table that gets
  queried and dumped. The Basic middleware exempts `/mcp` deliberately: falling
  through would let a browser account drive the tools, which is the exact scope
  crossing the two credential types exist to prevent. `ALLOW_UNAUTHENTICATED`
  does **not** open MCP, because a dev flag that publishes an agent endpoint is
  a trap.
- **Ownership is the same function, not a copy.** Tools call the same
  `ownsApp`/`ownsPair` the routes call, and answer with an identical message
  whether a resource is absent or someone else's. The 404-not-403 rule, in tool
  form.
- **Every answer carries its own provenance.** `queries/coverage.ts` reports
  observation counts, gaps and the `fetch_error` windows behind them, in prose
  in the body. Without it Apple's 403-with-empty-results resurfaces at the
  analysis layer and a throttled week reads as a ranking collapse. Coverage is
  measured against each pair's `interval_hours`, never the calendar: a pair on a
  stretched rung is _supposed_ to have gaps, and counting those as missing days
  makes the whole signal useless. `degraded` means short of that cadence or a
  class `isLoss()` counts; an absorbed throttle on a fully observed pair is
  named in the note and degrades nothing, or the flag is on every pair in
  ordinary weather.

**A null position has two causes and every read keeps them apart.** Observed and
outside the top 200 is Apple's answer. No observation in the window is no
answer: such a row keeps `points: []` and gets the `noObservation` verdict, in
no lane, because the unranked lane turned a throttled week into advice to drop
the keyword. And an app's position is read from `ranking.result_ids` when
`rank_entry` holds no row for it (`appPositionSql` in `queries/rankings.ts`),
since the index covers only the top ten and what was tracked at crawl time. That
read uses string functions on purpose: D1 bills each element `json_each` yields
as a row read.

`test/mcp-auth.test.ts` reads the scoped tools off `tools/list` and
`test/access.test.ts` reads the scoped routes off the router, so a tool or route
added without a guard fails without anyone having to list it. The scope each
tool is registered under is a table in that test, checked for completeness
against the same list. `test/worker-config.test.ts` asserts
`run_worker_first: true`, which is the only reason
`not_found_handling: single-page-application` cannot claim `/mcp` or `/api`.

## Access control

Two browser credentials, never both at once. **Cloudflare Access** wins when
`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `ACCESS_USERS` are all set
(`src/cf-access.ts`); Basic is then not consulted, so a forgotten password
cannot keep opening the door. Some but not all of the three is a 503, not a
fallback. The Worker verifies the `Cf-Access-Jwt-Assertion` JWT itself (RS256
over WebCrypto, algorithm pinned, `aud`, `iss`, `exp` checked, keys fetched from
the team's certs endpoint and cached per isolate) rather than trusting that
Access was in front: a preview URL or a later hostname may not be. The email
maps to a `userId` through `ACCESS_USERS`; an email Access admits but the list
does not name gets 403. A certs fetch that fails falls back to the keys already
held, for a day at most; with none that match it is a 503, not a 401. On
`workers.dev`, Access covers the whole hostname, so `/mcp` and `/api/health`
need a second deployment without Access, a custom domain with path-scoped Bypass
apps, or a service token; `docs/access.md` has all three.

Otherwise HTTP Basic against a fixed set of accounts held in the
`BASIC_AUTH_ACCOUNTS` secret, a JSON array of `{ username, password, userId? }`.
`userId` is the durable identity: it is what `tracked_app.user_id` and the
ownership checks compare against, so passwords can rotate freely but changing a
`userId` re-points that person at a different set of apps. It defaults to the
username.

Passwords are compared as SHA-256 digests in constant time. **Do not "improve"
this into bcrypt or scrypt**: a KDF would be the most expensive thing in the
request on the free tier's 10ms CPU budget, and these are machine-generated
high-entropy secrets, so there is no offline brute-force to slow down.

The Worker gates **the whole origin**, not just `/api`. A `fetch()` that
receives a 401 does not reliably make a browser show its credential prompt, so
protecting only the API would leave the page loading with every request failing
and no way to sign in. `run_worker_first: true` plus the `ASSETS` binding means
the HTML is behind the same wall, so an unauthenticated visitor never receives
the application at all. Asset requests therefore cost Worker invocations,
roughly one per page load.

It fails closed: no accounts configured means 503, never an implicit operator.
`ALLOW_UNAUTHENTICATED=true` re-opens it for local development only.
`/api/health` stays public so uptime checks work unauthenticated; it names no
app and no keyword.

Ownership is the second, separate check, and it is the one that keeps operators
apart:

- `src/access.ts` asks whether _this_ operator tracks the app or keyword being
  requested. Without it any authenticated user could read another's data by
  walking ids, which are guessable integers. `ownsApp`/`ownsPair` take
  `(db, userId, id)` rather than a request context, so a second transport
  enforces the rule by calling the same function instead of reimplementing it;
  `callerOwnsApp`/`callerOwnsPair` are the HTTP-shaped wrappers.
- A resource the caller does not own answers **404, not 403**, because a 403
  confirms the id exists, which is itself information about someone else's
  account.
- Ownership is on the tracked set, not the observations: `crawl_pair` is
  deliberately the union of what everyone tracks, so `ownsPair` asks whether the
  caller has a `tracked_keyword_storefront` row for that pair's keyword,
  storefront and locale. It used to ask about the keyword alone, which let an
  operator tracking a word in France open, list and report on another operator's
  pair for the same word in Germany. Every read that enumerates the caller's
  pairs joins through `TRACKED_PAIRS` in `queries/apps.ts` for the same reason;
  migration 0002 backfilled the rows for tracks that predate the table.

When adding a route that takes an `:appId` or `:pairId`, add the `ownsApp` /
`ownsPair` guard. `test/access.test.ts` walks every scoped route and fails if
one is missed.

Basic auth has no sign-out: the browser holds the credentials until it is
closed. That is the trade for having no session tables and no auth dependency,
and the reason Access exists here: it keeps the session at Cloudflare, so the
Worker still has neither. A session library costs roughly 1.9 MB of Worker
bundle to serve a handful of accounts that never change.

## Traps

- `apps/web` declares `nodejs_compat` because the MCP server's `agents` SDK
  imports `node:async_hooks`; without the flag the deploy fails outright with
  `No such module`. It costs bundle size, not runtime: the web Worker is ~766
  KiB against the collector's 83 KiB, so dropping MCP would let the flag go too.
  The flag also makes `wrangler types` ask for `@types/node`, which is installed
  and listed in that workspace's `tsconfig.json` `types` array; it would
  otherwise never load.
- **The web app's scarce resource is reads, not writes** (5M rows/day free). The
  "latest observation per pair" CTEs (`LATEST_FOR_APP` in `queries/apps.ts`, and
  the top-results one in `report.ts`) are bounded to 90 days **and driven from
  the caller's own pairs**. The bound alone bounded nothing: grouping the whole
  `ranking` index by pair and filtering the date afterwards walked every
  operator's history, ~36,500 rows for 100 pairs a year in, on every dashboard
  load. Joined from the caller's pairs it is one index range per pair.
  `test/query-budget.test.ts` asserts `meta.rows_read`.
- **Two more D1 ceilings.** A statement binds at most 100 parameters (local
  workerd enforces this one too), so a set of ids goes in as one JSON parameter
  through `json_each(?1)`, never as an `IN (?, ?, …)` list. And Workers Free
  allows 50 queries per invocation, so a tool never issues a query per app or
  per pair: `pairsCoverage` and `storefrontsByApp` answer for the whole set at
  once. `test/query-budget.test.ts` counts both.
