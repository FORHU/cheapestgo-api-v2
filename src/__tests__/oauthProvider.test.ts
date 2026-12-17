/**
 * The provider's security rules, tested where they are decided rather than through HTTP.
 *
 * Each of these is a rule whose failure mode is account takeover rather than a broken page,
 * so each gets a test that fails if the rule is relaxed — including the ones that look
 * obviously correct today. The redirect rule in particular reads as trivial and is the single
 * line that turns an open redirect on a partner's domain into a session on ours.
 */

import { describe, it, expect } from 'vitest';
import { generateKeyPairSync } from 'crypto';
import jwt from 'jsonwebtoken';

import { verifyPkce, isUsableChallenge, challengeFor, PKCE_METHOD } from '@/lib/auth/pkce';
import { redirectUriAllowed, grantableScopes, type OAuthClient } from '@/lib/auth/oauthClients';
import { claimsFor, type SubjectProfile } from '@/services/oauth.service';

const client: OAuthClient = {
    client_id:          'shopro',
    client_secret_hash: 'unused here',
    name:               'Shopro',
    redirect_uris:      ['https://shopro.co.kr/auth/callback'],
    allowed_scopes:     ['openid', 'email', 'profile'],
    is_active:          true,
};

// 43 characters, the minimum RFC 7636 allows.
const VERIFIER = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';

describe('PKCE', () => {
    it('accepts the verifier that produced the challenge', () => {
        expect(verifyPkce(VERIFIER, challengeFor(VERIFIER), PKCE_METHOD)).toBe(true);
    });

    it('rejects a wrong verifier — the whole point of the exchange', () => {
        expect(verifyPkce('z'.repeat(43), challengeFor(VERIFIER), PKCE_METHOD)).toBe(false);
    });

    it('refuses `plain`, which offers no protection at all', () => {
        // Under `plain` the challenge IS the verifier, so anyone holding an intercepted code
        // holds everything needed to redeem it.
        expect(verifyPkce(VERIFIER, VERIFIER, 'plain')).toBe(false);
        expect(isUsableChallenge(VERIFIER, 'plain')).toBe(false);
    });

    it('refuses a verifier below the RFC minimum length', () => {
        // Without the lower bound a client could send `a` and satisfy the maths while
        // providing nothing unguessable.
        expect(verifyPkce('short', challengeFor('short'), PKCE_METHOD)).toBe(false);
    });

    it('refuses a missing challenge rather than treating absence as a pass', () => {
        expect(verifyPkce(VERIFIER, undefined, PKCE_METHOD)).toBe(false);
        expect(isUsableChallenge(undefined, PKCE_METHOD)).toBe(false);
    });

    it('accepts only a well-formed S256 challenge at authorize time', () => {
        expect(isUsableChallenge(challengeFor(VERIFIER), PKCE_METHOD)).toBe(true);
        expect(isUsableChallenge('not-43-chars', PKCE_METHOD)).toBe(false);
    });
});

describe('redirect_uri matching', () => {
    it('accepts the exact registered URI', () => {
        expect(redirectUriAllowed(client, 'https://shopro.co.kr/auth/callback')).toBe(true);
    });

    it('refuses a prefix match — an open redirect there would be a takeover here', () => {
        expect(redirectUriAllowed(client, 'https://shopro.co.kr/auth/callback/../../evil')).toBe(false);
        expect(redirectUriAllowed(client, 'https://shopro.co.kr/auth/callback?next=https://evil.test')).toBe(false);
    });

    it('refuses a different host that merely contains the registered one', () => {
        expect(redirectUriAllowed(client, 'https://shopro.co.kr.evil.test/auth/callback')).toBe(false);
    });

    it('refuses a trailing slash, because that is a different address', () => {
        expect(redirectUriAllowed(client, 'https://shopro.co.kr/auth/callback/')).toBe(false);
    });

    it('refuses an absent or empty redirect_uri', () => {
        expect(redirectUriAllowed(client, undefined)).toBe(false);
        expect(redirectUriAllowed(client, '')).toBe(false);
    });
});

describe('scopes', () => {
    it('drops anything the client is not entitled to', () => {
        expect(grantableScopes(client, 'openid email admin')).toEqual(['openid', 'email']);
    });

    it('always keeps openid, which is what makes it an OIDC request', () => {
        expect(grantableScopes(client, 'email')).toContain('openid');
        expect(grantableScopes(client, undefined)).toEqual(['openid']);
    });
});

describe('claims', () => {
    const user: SubjectProfile = {
        id: '11111111-1111-1111-1111-111111111111',
        email: 'traveller@example.test',
        role: 'user',
        banned_at: null,
        first_name: 'Kim',
        last_name: 'Minji',
        avatar_url: 'https://cdn.example.test/a.png',
    };

    it('withholds email when the scope was not granted', () => {
        const claims = claimsFor(user, ['openid']);
        expect(claims.email).toBeUndefined();
        expect(claims.sub).toBe(user.id);
    });

    it('releases email and profile only when asked for', () => {
        expect(claimsFor(user, ['openid', 'email']).email).toBe('traveller@example.test');
        expect(claimsFor(user, ['openid', 'profile']).name).toBe('Kim Minji');
        expect(claimsFor(user, ['openid', 'profile']).email).toBeUndefined();
    });
});

describe('ID token signing', () => {
    // A key generated here rather than the configured one: the test must not depend on a
    // deployment secret being present, and generating one proves the whole path.
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding:  { type: 'spki',  format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const ISSUER = 'https://api.airanggo.com/api/v2';

    function sign(claims: object) {
        return jwt.sign(claims, privateKey, {
            algorithm: 'RS256', issuer: ISSUER, audience: 'shopro', expiresIn: 3600,
        });
    }

    it('verifies against the public half, so a partner never needs our secret', () => {
        const decoded = jwt.verify(sign({ sub: 'u1', email: 'a@b.test' }), publicKey, {
            algorithms: ['RS256'], issuer: ISSUER, audience: 'shopro',
        }) as jwt.JwtPayload;

        expect(decoded.sub).toBe('u1');
        expect(decoded.email).toBe('a@b.test');
    });

    it('fails for a different audience, so one partner cannot replay another partner\'s token', () => {
        expect(() => jwt.verify(sign({ sub: 'u1' }), publicKey, {
            algorithms: ['RS256'], issuer: ISSUER, audience: 'someone-else',
        })).toThrow();
    });

    it('fails for a different issuer', () => {
        expect(() => jwt.verify(sign({ sub: 'u1' }), publicKey, {
            algorithms: ['RS256'], issuer: 'https://evil.test', audience: 'shopro',
        })).toThrow();
    });

    it('cannot be forged by presenting the public key as an HMAC secret', () => {
        // The classic JWT bypass: re-sign with HS256 using the published public key as the
        // shared secret. Pinning `algorithms` is what refuses it.
        const forged = jwt.sign({ sub: 'attacker' }, publicKey, {
            algorithm: 'HS256', issuer: ISSUER, audience: 'shopro',
        });

        expect(() => jwt.verify(forged, publicKey, {
            algorithms: ['RS256'], issuer: ISSUER, audience: 'shopro',
        })).toThrow();
    });
});
