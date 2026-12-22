import { emitEvent } from '@/lib/observability/events';
import { randomUUID } from 'crypto';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '@prisma/client';

/**
 * Every privileged action, written down. The one writer (#118) — `adminSettingsService.logAction`
 * used to duplicate this with its own inline `prisma.admin_audit_log.create`; it now delegates
 * here instead of keeping a second copy of the same write to drift from.
 *
 * The database is the restricted audit destination. Monitoring receives only the failure
 * classification. A transactional audit failure rolls back its associated action.
 */

export interface AuditEvent {
    action:         string;
    adminId?:       string;
    adminEmail?:    string;
    /** The actor's role at the time — `adminId` alone goes stale the moment a role changes. */
    actorRole?:     string;
    targetId?:      string;
    details?:       Record<string, unknown>;
    /** Why, for an action that asks the actor to say (a refund override, a manual intervention). */
    reason?:        string;
    ip?:            string;
    userAgent?:     string;
    /** Groups every row one request produced. Generated when the caller doesn't have one yet. */
    correlationId?: string;
    previousValue?: unknown;
    newValue?:      unknown;
}

export async function logAdminAction(event: AuditEvent, transaction?: Prisma.TransactionClient): Promise<void> {
    const correlationId = event.correlationId ?? randomUUID();

    await (transaction ?? prisma).admin_audit_log.create({
        data: {
            action:         event.action,
            admin_id:       event.adminId ?? null,
            admin_email:    event.adminEmail ?? null,
            actor_role:     event.actorRole ?? null,
            target_id:      event.targetId ?? null,
            details:        (event.details ?? {}) as any,
            reason:         event.reason ?? null,
            ip:             event.ip ?? null,
            user_agent:     event.userAgent ?? null,
            correlation_id: correlationId,
            previous_value: (event.previousValue ?? null) as any,
            new_value:      (event.newValue ?? null) as any,
        },
    }).catch((err: Error) => {
        emitEvent('ERROR', 'audit.write_failed');
        if (transaction) throw err;
        console.error('[audit] could not write admin_audit_log');
    });
}
