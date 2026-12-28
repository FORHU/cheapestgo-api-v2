# Account-deleted events from AirangGo to partners

When a person deletes their AirangGo account, AirangGo tells every partner where that person
signs in with AirangGo (our OpenID provider, `routes/oauth.route.ts`). The partner removes its
"AirangGo login" for that person and keeps its own membership. SHOPRO asked for this in December
2026. The format mirrors SHOPRO's own withdrawal events to us (`docs/shopro-sign-in.md`).

This is the document to share with a partner. Code: `src/services/partnerEvents.service.ts`.

## Delivery

- **Transport:** RFC 8935 push. One HTTPS `POST` per event to the partner's events address.
  - `Content-Type: application/secevent+jwt`
  - Body: the signed token, nothing else.
- **Answer we expect:** `202 Accepted` once the partner has acted on the event. Any 2xx counts as
  accepted.
- **Refusal:** `400` with an RFC 8935 error body, for example `{"err":"invalid_key"}`. We don't send
  that event again. Any other 4xx, except 408 and 429, is also treated as a refusal.
- **Retries:** on 408, 429, any 5xx, a timeout (10 s) or no connection, we send the same event
  again. We wait 1, 2, 4, 8 … minutes between tries, up to 6 hours apart, and stop after 12 tries,
  about three days.
- **Repeats:** the same event can arrive more than once. De-duplicate by `jti`.
- **Order:** events carry no ordering. Each one is complete on its own.

## The token

A Security Event Token (RFC 8417), a JWT signed RS256 with the same key as our ID tokens. Verify
it with the JWKS you already use for "Continue with AirangGo".

Header:

```json
{ "alg": "RS256", "kid": "<from our JWKS>", "typ": "secevent+jwt" }
```

Claims:

```json
{
  "iss": "https://dev.airanggo.com/api/v2",
  "aud": "shopro-qa",
  "iat": 1798000000,
  "jti": "0b6c5c8e-6f1a-4f7e-9d0a-2f0d6a4b9c11",
  "events": {
    "https://airanggo.com/events/account-deleted": {
      "subject": {
        "format": "iss_sub",
        "iss": "https://dev.airanggo.com/api/v2",
        "sub": "a697d24f-4669-4187-a568-e23f6f3bea4b"
      }
    }
  }
}
```

- `iss`: our issuer, the same value as in our discovery document and ID tokens. Production is
  `https://airanggo.com/api/v2`.
- `aud`: your client ID with us. QA and production clients are separate, so are their events.
- `jti`: unique per event.
- `events`: exactly one event, `https://airanggo.com/events/account-deleted`.
  - `subject` uses the RFC 9493 `iss_sub` format. `iss` and `sub` are the same pair your system
    received in the person's ID token, which is how you find the AirangGo login to remove.
- No `exp`, by design: an event states that something happened, and a late delivery is still
  true. No personal data beyond the subject.

What a receiver checks: signature against our JWKS, `alg` RS256, `typ` `secevent+jwt`, `iss`, `aud`
equals its own client ID, `jti` not seen before, then the event type.

## Who is told

Every active partner the person gave consent to on AirangGo's consent screen, in other words
every partner that holds an AirangGo login for them. Nobody else.

The events are signed and stored in the same database transaction that deletes the account, so
an account can't be deleted without its notices being kept. The first try happens right after
the deletion, and the `partner-events` cron (every 5 minutes) handles retries.

## Setting a partner's events address

On the deployment's API container, with the address the partner gives:

```sh
docker exec -it airanggo-v2-api-dev node dist/scripts/set-partner-events-uri.js \
  shopro-qa https://partner.example/events
```

- HTTPS only.
- `none` in place of the address stops sending.
- Events queued before an address is set are sent once it is, and are dropped after 30 days
  without one.

Delivery outcomes are kept in `partner_event_deliveries` and audited in `oauth_events` as
`partner_event_delivered` and `partner_event_failed`.
