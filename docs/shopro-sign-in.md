# SHOPRO sign-in (AirangGo only)

SHOPRO runs a central sign-in (OpenID Connect, a Keycloak realm). AirangGo is a confidential
client of it. This is the reverse of the provider in `routes/oauth.route.ts`, which lets SHOPRO
sign people in *with us*; both exist side by side.

Source: SHOPRO's "SHOPRO × AirangGo Production Integration Guide" (December 2026).

## Values AirangGo gives SHOPRO

| What | Production | QA |
|---|---|---|
| Callback (exact, no trailing slash) | `https://airanggo.com/api/v2/auth/shopro/callback` | `https://dev.airanggo.com/api/v2/auth/shopro/callback` |
| Withdrawal event URL | `https://airanggo.com/api/v2/auth/shopro/withdrawal` | `https://dev.airanggo.com/api/v2/auth/shopro/withdrawal` |
| Sign-in start route (SHOPRO's button opens it) | `https://airanggo.com/api/v2/auth/shopro/start` | `https://dev.airanggo.com/api/v2/auth/shopro/start` |

Also owed to SHOPRO: display name, operator, purpose, and consent copy with its version.

## Settings (api-v2, AirangGo environments only)

`SHOPRO_ISSUER`, `SHOPRO_CLIENT_ID`, `SHOPRO_CLIENT_SECRET` (secret), `SHOPRO_REDIRECT_URI`.
All four, and `BRAND_NAME=AirangGo`, or every `/auth/shopro/*` route answers 404. Production
issuer: `https://auth.shopro.co.kr/realms/shopro`. QA has its own issuer, client and callback.

Before switching it on, check `https://airanggo.com/api/v2/health` says `"brand":"AirangGo"`:
if airanggo.com's `/api/v2` still reaches the CheapestGo container, the routes answer 404.

## AirangGo staging (dev.airanggo.com)

Staging used to run only as CheapestGo, where every SHOPRO route answers 404. The
`staging-airanggo` target runs AirangGo on the dev host beside it:

| | API (this repo) | Storefront (app-v2) |
|---|---|---|
| Container | `airanggo-v2-api-dev` | `airanggo-v2-app-dev` |
| Host port | `127.0.0.1:4042` | `127.0.0.1:4044` |
| Served at | `https://dev.airanggo.com/api/v2/*` | `https://dev.airanggo.com` |

Deployed by `.github/workflows/deploy-staging-airanggo.yml` on every push to `staging` and
`main`, through `deploy-dev.yml`. It reads the `staging` GitHub environment, so it has dev's
secrets, database and Redis; brand and address are fixed in the workflow. It runs no migrations
and no scheduler: CheapestGo's dev container owns both.

SHOPRO's QA client goes on the `staging` environment as `STAGING_AIRANGGO_SHOPRO_ISSUER`,
`STAGING_AIRANGGO_SHOPRO_CLIENT_ID` and `STAGING_AIRANGGO_SHOPRO_CLIENT_SECRET` (secret). Only
the AirangGo container receives them. The callback is fixed to
`https://dev.airanggo.com/api/v2/auth/shopro/callback`.

## The other direction: signing in to SHOPRO with AirangGo (QA)

SHOPRO's QA realm brokers to our OpenID provider (`routes/oauth.route.ts`) on dev.airanggo.com:

| What | QA |
|---|---|
| Issuer | `https://dev.airanggo.com/api/v2` |
| Discovery | `https://dev.airanggo.com/api/v2/.well-known/openid-configuration` |
| SHOPRO's callback, registered on our client | `https://auth-qa.shopro.co.kr/realms/shopro/broker/airanggo/endpoint` |

Their broker must send PKCE (S256): the authorize endpoint refuses a request without it.

Partners live in the `oauth_clients` table of the database that container uses (dev's), and only a
bcrypt hash of the secret is stored. Register SHOPRO's QA client from the dev host:

```sh
docker exec -it airanggo-v2-api-dev node dist/scripts/mint-oauth-client.js \
  shopro-qa "SHOPRO" https://auth-qa.shopro.co.kr/realms/shopro/broker/airanggo/endpoint
```

It prints the client ID and the secret once, in that terminal. The secret cannot be read back
later; running the same command again replaces it, and the old one stops working. `name` is
what the consent screen shows the customer.

## How it works

1. **Start** (`GET /auth/shopro/start`): state, nonce and a PKCE verifier are made and sealed into
   a `__Host-` cookie, so the sign-in is bound to this browser; the browser goes to SHOPRO with
   scope `openid` and S256.
2. **Callback** (`GET /auth/shopro/callback`): state must match the cookie; SHOPRO's `error` and
   `iss` are checked; the code is redeemed server-side; the ID token's signature (SHOPRO's JWKS),
   issuer, audience/`azp`, expiry, nonce and subject are checked.
3. **Account**: `identity_links(provider = issuer, external_subject = sub)`. Linked: signed in.
   Not linked: an account is made and signed in at once, and the browser lands on `returnTo`.
   SHOPRO shares no email, so the account holds a reserved `.invalid` placeholder that is never
   mailed or shown (`src/lib/users/accountEmail.ts`); every checkout asks for the address its
   confirmation goes to. Decided with the business on 2026-12-28, replacing the first-visit email
   step, so SHOPRO's Travel button opens AirangGo already signed in.
   - **Connecting an account the person already had:** signed in to it, they press "Connect SHOPRO"
     in account settings (`GET /auth/shopro/start?connect=1&returnTo=/account`). SHOPRO is attached
     to that account; if SHOPRO sign-in had made an account for them earlier, its bookings, saved
     trips, alerts and support cases move across and it is closed (`mergeInto`), and partners it
     signed in to with AirangGo get our account-deleted event. Owning both accounts is proved by
     signing in to both, never by a matching address. The browser returns to
     `/account?shopro=connected` or `?shopro=merged`.
4. **Session**: our usual session cookie, carrying an `sso` claim that names a Redis record with
   SHOPRO's refresh token (sealed). At the earlier of SHOPRO's token expiry and five minutes after
   the last check, the next request redeems the refresh token; if SHOPRO refuses, our session
   ends. Fails closed if SHOPRO or Redis cannot answer when a check is due.
5. **Withdrawal** (`POST /auth/shopro/withdrawal`): a JWT signed with SHOPRO's keys, `aud` our
   client id, unique `jti`, subject in `sub` or in `events`. SHOPRO marks its deletion request
   completed only on HTTP 200 with `{"eventId": "<jti>", "status": "completed"}` (SHOPRO,
   2026-12-31). That is the answer once the deletion has finished, again on a resend of a
   finished event, and for a member with no account here (nothing to delete). 400 when it cannot
   be verified, 503 when SHOPRO's keys could not be fetched, 500 when handling failed part way
   (nothing is kept half done) so SHOPRO retries. Two sends of one event at once are handled
   once: the event's row is locked while it is handled. All
   sessions end and the link is removed. An account SHOPRO sign-in made has its name, email,
   phone, photo, date of birth and nationality removed; bookings and payments are kept. An
   account the person had before linking is only unlinked.

Failures in the browser end at `/login?error=shopro_<category>&ref=<trace>`; the trace is in
`oauth_events.detail->>'trace'`.

## Trying it locally

```
node tools/fake-shopro/server.mjs      # prints the SHOPRO_* values for api-v2
```

Run api-v2 with those values and `BRAND_NAME=AirangGo`, and the storefront with
`NEXT_PUBLIC_BRAND_NAME=AirangGo`. Open `http://localhost:4600`, sign in to the fake SHOPRO, and
press "Go to AirangGo". The fake can also refuse refreshes (SHOPRO session ended) and send a
withdrawal event.

## Not yet known from SHOPRO

- The exact shape of the withdrawal event. We accept a Security Event Token (RFC 8417), raw or
  wrapped in JSON. Confirm with SHOPRO and adjust `verifySignedEvent` if theirs differs.
- Whether a refresh token is issued to this client. Without one, the session ends at the first
  revalidation and the person signs in again (silently, if their SHOPRO session stands).
- Single logout: signing out of AirangGo does not sign out of SHOPRO.
