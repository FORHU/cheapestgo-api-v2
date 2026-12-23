/**
 * Generate the RSA keypair that signs partner ID tokens.
 *
 *   npm run oidc:keygen
 *
 * Deliberately imports **nothing** but `node:crypto` — no config, no Prisma, no database.
 * Generating a key is not an operation on the system, and making it depend on a working
 * `DATABASE_URL` would mean it could only be run from a machine that already had one, which
 * is the opposite of where a key should be minted.
 *
 * The private key goes into the deploy environment as `OIDC_PRIVATE_KEY` and is never
 * committed and never sent to a partner. Partners read the public half from
 * `/.well-known/jwks.json`, which is served from this key — so there is nothing to send them
 * and nothing for them to keep in step.
 *
 * 2048 bits because RS256 requires at least that and every OIDC client library supports it.
 * 4096 would be slower to sign on a path hit at every partner sign-in, for no threat anyone
 * has articulated against a token that lives an hour.
 */

import { generateKeyPairSync } from 'crypto';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding:  { type: 'spki',  format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

// Escaped to one line: a PEM's newlines do not survive an env file, and the deploy workflow
// writes exactly that. `oidcKeys.ts` unescapes `\n` on the way back in.
const oneLine = privateKey.replace(/\n/g, '\\n');

console.log(`
── OIDC signing keypair ──────────────────────────────────────────────

Put this in the deploy environment. Never commit it, and never send it to a
partner — they verify against /.well-known/jwks.json, which is served from it.

OIDC_PRIVATE_KEY=${oneLine}

Set alongside it, per brand:

  OIDC_ISSUER=https://api.airanggo.com/api/v2

The issuer must be the exact base the partner sees: their client library compares
it byte for byte against the token's \`iss\`. AirangGo and CheapestGo each get
their own, because the session cookie is host-only and a user is only recognised
without re-login on the host their session is on.

OIDC_KEY_ID is optional — left unset it is derived from the key itself, which
cannot drift out of step with the key it names.

── Public key, for reference only ────────────────────────────────────

${publicKey}`);
