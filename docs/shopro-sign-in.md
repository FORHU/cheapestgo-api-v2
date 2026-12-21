# SHOPRO sign-in (AirangGo only)

SHOPRO runs a central sign-in (OpenID Connect, a Keycloak realm). AirangGo is a confidential
client of it. This is the reverse of the provider in `routes/oauth.route.ts`, which lets SHOPRO
sign people in *with us*; both exist side by side.

Source: SHOPRO's "SHOPRO × AirangGo Production Integration Guide" (December 2026).

## Values AirangGo gives SHOPRO

| What | Production | QA |
|---|---|---|
| Callback (exact, no trailing slash) | `https://airanggo.com/api/v2/auth/shopro/callback` | the QA host's same path |
| Withdrawal event URL | `https://airanggo.com/api/v2/auth/shopro/withdrawal` | the QA host's same path |
| Sign-in start route (SHOPRO's button opens it) | `https://airanggo.com/api/v2/auth/shopro/start` | the QA host's same path |

Also owed to SHOPRO: display name, operator, purpose, and consent copy with its version.

## Settings (api-v2, AirangGo environments only)

`SHOPRO_ISSUER`, `SHOPRO_CLIENT_ID`, `SHOPRO_CLIENT_SECRET` (secret), `SHOPRO_REDIRECT_URI`.
All four, and `BRAND_NAME=AirangGo`, or every `/auth/shopro/*` route answers 404. Production
issuer: `https://auth.shopro.co.kr/realms/shopro`. QA has its own issuer, client and callback.

Before switching it on, check `https://airanggo.com/api/v2/health` says `"brand":"AirangGo"`:
if airanggo.com's `/api/v2` still reaches the CheapestGo container, the routes answer 404.

## How it works

1. **Start** (`GET /auth/shopro/start`): state, nonce and a PKCE verifier are made and sealed into
   a `__Host-` cookie, so the sign-in is bound to this browser; the browser goes to SHOPRO with
   scope `openid` and S256.
2. **Callback** (`GET /auth/shopro/callback`): state must match the cookie; SHOPRO's `error` and
   `iss` are checked; the code is redeemed server-side; the ID token's signature (SHOPRO's JWKS),
   issuer, audience/`azp`, expiry, nonce and subject are checked.
3. **Account**: `identity_links(provider = issuer, external_subject = sub)`. Linked: signed in.
   Not linked: the person goes to `/auth/shopro` on the storefront and either signs in to the
   AirangGo account they have (`POST /auth/shopro/link`) or proves an email with a six-digit
   code (`POST /auth/shopro/email`, `POST /auth/shopro/verify`). A proved email that already has
   an account links that account; otherwise an account is made. Never linked by email alone.
4. **Session**: our usual session cookie, carrying an `sso` claim that names a Redis record with
   SHOPRO's refresh token (sealed). At the earlier of SHOPRO's token expiry and five minutes after
   the last check, the next request redeems the refresh token; if SHOPRO refuses, our session
   ends. Fails closed if SHOPRO or Redis cannot answer when a check is due.
5. **Withdrawal** (`POST /auth/shopro/withdrawal`): a JWT signed with SHOPRO's keys, `aud` our
   client id, unique `jti`, subject in `sub` or in `events`. Answered 202 when handled (and on a
   resend), 400 when it cannot be verified, 500 when handling failed so SHOPRO retries. All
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
