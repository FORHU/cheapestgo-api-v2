import { afterAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

const state = vi.hoisted(() => ({ tx: null as Prisma.TransactionClient | null }));
vi.mock('@/lib/prisma', () => ({
    get prisma() {
        return state.tx;
    },
}));
vi.mock('@/lib/admin/audit', () => ({ logAdminAction: vi.fn() }));

import { platformConnections, setOauthClientActive } from '@/services/platformConnections.service';

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('partner sign-ins in PostgreSQL', () => {
    const db = new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL });
    afterAll(() => db.$disconnect());

    it('counts consents and linked accounts, hides secrets, and switches an app off', async () => {
        const rollback = new Error('discard fixtures');
        await expect(db.$transaction(async (tx) => {
            state.tx = tx;
            const tag = randomUUID();
            const clientId = `app-${tag}`;
            const user = await tx.users.create({ data: { email: `${tag}@example.test` }, select: { id: true } });
            await tx.$executeRaw`INSERT INTO oauth_clients (client_id, client_secret_hash, name) VALUES (${clientId}, 'not-a-real-hash', 'Partner app')`;
            await tx.$executeRaw`INSERT INTO oauth_consents (user_id, client_id) VALUES (${user.id}::uuid, ${clientId})`;
            await tx.$executeRaw`INSERT INTO identity_links (user_id, provider, external_subject) VALUES (${user.id}::uuid, ${'shopro-' + tag}, ${'sub-' + tag})`;

            const view = await platformConnections();
            const app = view.oauthClients.find(c => c.clientId === clientId);
            expect(app).toMatchObject({ name: 'Partner app', active: true, activeConsents: 1 });
            expect(JSON.stringify(view)).not.toContain('not-a-real-hash');
            expect(JSON.stringify(view)).not.toContain('sub-' + tag);
            expect(view.linkedAccounts.find(l => l.provider === 'shopro-' + tag)).toMatchObject({ linked: 1 });

            await setOauthClientActive(clientId, false, { email: 'admin@example.test' });
            expect((await platformConnections()).oauthClients.find(c => c.clientId === clientId)?.active).toBe(false);
            await expect(setOauthClientActive('missing-' + tag, false, {})).rejects.toMatchObject({ statusCode: 404 });
            throw rollback;
        })).rejects.toBe(rollback);
    });
});
