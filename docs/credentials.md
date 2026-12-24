# Credentials

Every credential the deployment runs on is a Worker secret, and the apps to
collect for come from the `tracked_app` table. The one set that is not a Worker
secret belongs to a script you run by hand, at the end of the table.

| Name                                                            | Lives on                                                    | Purpose                                                                                                                                                                                                                                  |
| --------------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ACCESS_USERS`              | `apps/web` Worker                                           | Cloudflare Access sign-in, the recommended wall in front of the whole origin: the team domain, the application's audience tag, and a JSON array mapping each email to a `userId`. Set all three or none; see [access control](access.md) |
| `BASIC_AUTH_ACCOUNTS`                                           | `apps/web` Worker                                           | The Basic-auth alternative, used only when Access is not configured. A JSON array of accounts, listed in [access control](access.md). With neither set the Worker serves nothing at all, deliberately: it fails closed rather than open  |
| `ADMIN_TOKEN`                                                   | `apps/collector` Worker, `.dev.vars`, GitHub                | Gates `POST /admin/run?job=…`, the collector's only public route. Not a debug convenience: every collection run drives the collector through it, so no token means no collection                                                         |
| `ASC_ISSUER_ID`, `ASC_KEY_ID`, `ASC_PRIVATE_KEY`                | `apps/collector` Worker                                     | App Store Connect analytics. Optional; the daily job skips them quietly when absent                                                                                                                                                      |
| `ADS_CLIENT_ID`, `ADS_TEAM_ID`, `ADS_KEY_ID`, `ADS_PRIVATE_KEY` | `apps/collector` Worker                                     | Apple Ads search-term popularity, the only official volume figure Apple gives, though it covers only head terms. Optional in the same way                                                                                                |
| `MCP_ENABLED`                                                   | `apps/web/wrangler.local.jsonc` (a var, not a secret)       | Off unless set to `true`. The MCP endpoint at `/mcp` is opt-in: without it the route 404s and nothing is published                                                                                                                       |
| `COLLECTION_MODE`                                               | `apps/collector/wrangler.local.jsonc` (a var, not a secret) | `all` by default. Set it to `credentialed` on a deployment whose egress Apple rejects, which is every Cloudflare Worker                                                                                                                  |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`     | Your shell, only while running `pnpm rebuild:d1`            | An R2 API token with read access to the archive bucket. The rebuild lists and reads the archive over the S3 API, which Wrangler's login does not cover. Never a Worker secret, and nothing deployed reads them                           |

```sh
cd apps/collector   # or apps/web
npx wrangler secret put <NAME> -c wrangler.local.jsonc
```

`wrangler secret put` publishes a new Worker version by itself, so **no deploy
is needed** and the value takes effect immediately. Reading a secret back is
impossible by design, so rotation always means overwriting, never comparing.

## Rotating

Most secrets live in one place, so `wrangler secret put` is the whole procedure.
Two are exceptions.

**`ADMIN_TOKEN` lives in three places**: the deployed Worker, the local
`.dev.vars`, and the GitHub secret. A local or scheduled run checks itself
against its own copy: `wrangler dev` reads `.dev.vars` to tell the Worker what
to expect, and `scripts/local-refresh/refresh.sh` reads the same file (written
from the GitHub secret on a runner) to build its `Authorization` header. So a
stale copy breaks no run, but it stays a valid token wherever it is still in
place: rotate all three.

```sh
openssl rand -base64 24        # generate the new value
cd apps/collector

# 1. the deployed Worker
npx wrangler secret put ADMIN_TOKEN -c wrangler.local.jsonc

# 2. local runs: wrangler dev and refresh.sh both read this file
printf 'ADMIN_TOKEN=%s\n' 'THE_NEW_VALUE' > .dev.vars

# 3. GitHub, by hand: Settings → Secrets and variables → Actions
```

Rotate outside the collection window. Verify the deployed Worker with the old
value (expect `401`) and the new one against `?job=cadence`, which recomputes
from data already held and costs no Apple traffic.

**`BASIC_AUTH_ACCOUNTS` carries identity, not just a password.** The `userId`
field is what `tracked_app.user_id` and every ownership check compare against,
so passwords rotate freely but changing a `userId` re-points that person at a
different set of apps. They will sign in successfully and see an empty
dashboard, because a resource you do not own answers 404 rather than an error.

## App Store Connect key

Needs the **Admin** role, and keeps needing it: the collector creates report
requests (`POST /v1/analyticsReportRequests`) and re-creates them when Apple
kills one with `stoppedDueToInactivity`. Apple's own documentation is explicit
that "an Admin role is required to request a new Analytics Report type for the
first time"; Sales and Reports or Finance can only download what already exists.
Note what that grants: an ASC **Team Key** with Admin is account-wide.

1. App Store Connect → **Users and Access → Integrations → App Store Connect API
   → Team Keys**
2. **+**, name it, Access = **Admin**
3. Download the `.p8`. **Once only**, Apple never shows it again
4. Copy the **Key ID** (that row) and the **Issuer ID** (top of the page)

```sh
cd apps/collector
npx wrangler secret put ASC_ISSUER_ID -c wrangler.local.jsonc
npx wrangler secret put ASC_KEY_ID    -c wrangler.local.jsonc
npx wrangler secret put ASC_PRIVATE_KEY -c wrangler.local.jsonc < ~/Downloads/AuthKey_XXXXXXXXXX.p8
```

The `.p8` is already PKCS#8, so it feeds `ASC_PRIVATE_KEY` verbatim, BEGIN and
END lines included.

Set this early. The first poll fires a `ONE_TIME_SNAPSHOT` that captures every
day App Store Connect still retains, and that window shrinks daily.

## Apple Ads key

**Decide whether it is worth it first.** Apple publishes popularity for roughly
the top 500 terms per _top-level_ category per storefront, so a specific
long-tail phrase competing inside GAMES or PRODUCTIVITY usually returns nothing.
On the tracked set here, 4 of 25 keywords came back with a number; the rest are
stored `present = 0`, meaning asked and unpublished. Head terms fare much
better. Everything else in the report works without this, and keywords with no
published volume are judged on rank and difficulty alone.

Two traps below, either of which will cost you an evening.

**An Account Admin cannot mint API credentials.** The public-key field only
appears for a user holding an API role. Create one first: Apple Ads → **Account
Settings → User Management → Add Users**, role **API Account Manager** (Apple's
recommended choice) or **API Account Read Only**, which is enough here since
this only reads. It needs its own Apple Account, a different address from the
admin's, then sign in **as that user**.

**The key must be PKCS#8.** `openssl ecparam -genkey` emits SEC1
(`BEGIN EC PRIVATE KEY`), and `packages/core/src/apple/jwt.ts` imports as
`pkcs8`. Skip the conversion and every Ads call fails at key import, before
Apple is ever contacted.

```sh
openssl ecparam -genkey -name prime256v1 -noout -out ads-ec.pem
openssl pkcs8 -topk8 -nocrypt -in ads-ec.pem -out ads-private-key.pem   # required
openssl ec -in ads-private-key.pem -pubout -out ads-public-key.pem
rm ads-ec.pem
```

Paste `ads-public-key.pem` (BEGIN and END included) into **Account Settings →
API**. Apple returns a **clientId**, **teamId** and **keyId**.

```sh
cd apps/collector
npx wrangler secret put ADS_CLIENT_ID -c wrangler.local.jsonc
npx wrangler secret put ADS_TEAM_ID   -c wrangler.local.jsonc
npx wrangler secret put ADS_KEY_ID    -c wrangler.local.jsonc
npx wrangler secret put ADS_PRIVATE_KEY -c wrangler.local.jsonc < ads-private-key.pem
```

The public half is never deployed. Apple keeps it and verifies your signature
against it. No ad account id is needed either: the collector discovers it
through `GET /v1/acls`, one of only two endpoints that work without the
`X-AP-Context` header, and caches it.

## Verifying either credential

```sh
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
  "https://<collector>.workers.dev/admin/run?job=asc"
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
  "https://<collector>.workers.dev/admin/run?job=ads"
```

`job=ads` verifies without writing: it runs the first unit inline, archives the
response to R2 and reports the outcome. The rest of the fan-out (the other genre
units and the by-name chunks) is queued in the same verify mode, so it archives
and writes nothing to D1. Add `&write=1` for the full pull.

`job=ads_backfill` recovers popularity for every tracked keyword a recent week
holds no answer for, including keywords tracked after that week was pulled,
which is worth running once after the credential first works. Apple serves past
weeks for this one endpoint, so a week nobody collected is a request away rather
than a permanent hole. It reaches back thirteen weeks by default, the report's
longest window; set the `ads:backfill_weeks` row in `collector_state` to go
further. It queues the by-name pass only, so it costs one request per 100
tracked keywords per storefront per week and writes no `seed_term` rows.
