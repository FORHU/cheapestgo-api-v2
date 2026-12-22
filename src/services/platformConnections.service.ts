import { prisma } from '@/lib/prisma';
import { logAdminAction } from '@/lib/admin/audit';
import { AppError } from '@/middleware/error.middleware';

export interface StaffActor { id?: string; email?: string; role?: string }

/**
 * The sign-ins other systems have with us: apps that use "Sign in with CheapestGo" (OAuth
 * clients), and partner accounts linked to ours (SHOPRO on AirangGo).
 *
 * Counts and dates only. No secret, no external subject and no IP address leaves this.
 */
export async function platformConnections() {
    const [clients, links, partnerEvents, recentEvents] = await Promise.all([
        prisma.$queryRaw<{ client_id: string; name: string; redirect_uris: string[]; allowed_scopes: string[]; is_active: boolean;
            created_at: Date; active_consents: number; last_event: Date | null }[]>`
            SELECT c.client_id, c.name, c.redirect_uris, c.allowed_scopes, c.is_active, c.created_at,
                (SELECT count(*)::int FROM oauth_consents s WHERE s.client_id = c.client_id AND s.revoked_at IS NULL) AS active_consents,
                (SELECT max(e.created_at) FROM oauth_events e WHERE e.client_id = c.client_id) AS last_event
            FROM oauth_clients c ORDER BY c.created_at DESC`,
        prisma.$queryRaw<{ provider: string; linked: number; latest: Date | null }[]>`
            SELECT provider, count(*)::int AS linked, max(created_at) AS latest FROM identity_links GROUP BY provider ORDER BY provider`,
        prisma.$queryRaw<{ provider: string; total: number; unfinished: number; latest: Date | null }[]>`
            SELECT provider, count(*)::int AS total, (count(*) FILTER (WHERE completed_at IS NULL))::int AS unfinished,
                max(received_at) AS latest
            FROM partner_identity_events WHERE received_at > now() - interval '30 days' GROUP BY provider ORDER BY provider`,
        prisma.$queryRaw<{ event: string; client_id: string | null; created_at: Date }[]>`
            SELECT event, client_id, created_at FROM oauth_events ORDER BY created_at DESC LIMIT 20`,
    ]);
    return {
        oauthClients: clients.map(c => ({ clientId: c.client_id, name: c.name, redirectUris: c.redirect_uris,
            scopes: c.allowed_scopes, active: c.is_active, createdAt: c.created_at, activeConsents: c.active_consents,
            lastActivity: c.last_event })),
        linkedAccounts: links,
        partnerEvents,
        recentOauthEvents: recentEvents.map(e => ({ event: e.event, clientId: e.client_id, at: e.created_at })),
    };
}

/**
 * Switch an app's "Sign in with CheapestGo" access off or on. Off stops new sign-ins and token
 * refreshes for that app; it does not delete it, so switching it back on restores it.
 */
export async function setOauthClientActive(clientId: string, active: boolean, actor: StaffActor) {
    const updated = await prisma.$executeRaw`
        UPDATE oauth_clients SET is_active = ${active}, updated_at = now() WHERE client_id = ${clientId}`;
    if (updated === 0) throw new AppError(404, 'App not found', 'NOT_FOUND');
    await logAdminAction({ action: active ? 'oauth_client_enabled' : 'oauth_client_disabled', adminId: actor.id,
        adminEmail: actor.email, actorRole: actor.role, targetId: clientId, newValue: { active } });
    return { clientId, active };
}
