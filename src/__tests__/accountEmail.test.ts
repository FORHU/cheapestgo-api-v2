/**
 * Accounts with no email (made by SHOPRO sign-in, deleted, withdrawn) hold a reserved `.invalid`
 * placeholder. It is never mailed, never shown, and never given to a partner as an address.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('@/config', () => ({ config: { NODE_ENV: 'test', EMAIL_TRANSPORT: 'log', OIDC_ISSUER: 'https://airanggo.com/api/v2' } }));

describe('accounts with no email', () => {
    it('tells a real address from a placeholder', async () => {
        const { isDeliverableEmail, publicEmail, noEmailAddress } = await import('@/lib/users/accountEmail');
        const id = '7f2c8a62-6a0e-4d7b-9a51-3c1f9e2b5d10';
        expect(noEmailAddress(id)).toBe(`partner+${id}@no-email.invalid`);
        for (const placeholder of [noEmailAddress(id), `deleted+${id}@deleted.invalid`, `withdrawn+${id}@withdrawn.invalid`, 'x@INVALID']) {
            expect(isDeliverableEmail(placeholder)).toBe(false);
            expect(publicEmail(placeholder)).toBeNull();
        }
        expect(publicEmail('ji@example.com')).toBe('ji@example.com');
        // A domain that only looks like the reserved one is a real domain.
        expect(isDeliverableEmail('ji@invalid-mail.com')).toBe(true);
        expect(isDeliverableEmail(null)).toBe(false);
        expect(isDeliverableEmail('')).toBe(false);
    });

    it('is never mailed, alone or in a blast', async () => {
        const log = vi.spyOn(console, 'info').mockImplementation(() => {});
        const { sendMail, sendBulk } = await import('@/lib/email/mailer');
        expect(await sendMail({ to: 'partner+1@no-email.invalid', subject: 's', html: 'h' })).toEqual({ ok: false, error: 'no deliverable address' });
        expect(await sendBulk(['a@example.com', 'partner+1@no-email.invalid'], { subject: 's', html: 'h' })).toEqual({ sent: 1, failed: [] });
        expect(log.mock.calls.flat().join(' ')).not.toContain('no-email.invalid');
        log.mockRestore();
    });

    it('is never given to a partner in an ID token', async () => {
        const { claimsFor } = await import('@/services/oauth.service');
        const base = { id: 'u1', role: 'user', banned_at: null, first_name: null, last_name: null, avatar_url: null };
        expect(claimsFor({ ...base, email: 'partner+u1@no-email.invalid' }, ['openid', 'email'])).toEqual({ sub: 'u1' });
        expect(claimsFor({ ...base, email: 'ji@example.com', email_verified: true }, ['openid', 'email'])).toEqual({ sub: 'u1', email: 'ji@example.com', email_verified: true });
        // Typed at sign-up and never proved: sent, but not as verified.
        expect(claimsFor({ ...base, email: 'ji@example.com', email_verified: false }, ['openid', 'email'])).toEqual({ sub: 'u1', email: 'ji@example.com', email_verified: false });
    });
});
