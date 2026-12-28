import { recordBrand, type StaffBrand } from '@/lib/admin/staffBrand';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { logAdminAction, type AuditEvent } from '@/lib/admin/audit';
import { AppError } from '@/middleware/error.middleware';
import { canWriteIn, type SupportActor } from '@/services/support.service';
import type { Department } from '@/lib/support/departments';
import { publicEmail } from '@/lib/users/accountEmail';

const person = { select: { first_name: true, last_name: true, email: true } } as const;
const include = { requester: person, handler: person, conversation: { select: { reference: true } } } as const;
type Escalation = Prisma.support_escalationsGetPayload<{ include: typeof include }>;
type AuditActor = Pick<AuditEvent, 'adminEmail' | 'ip' | 'userAgent'>;
const newest = [{ created_at: 'desc' }, { id: 'desc' }] satisfies Prisma.support_escalationsOrderByWithRelationInput[];
const pageSize = 25;

function name(user: Escalation['requester']) {
    return user && ([user.first_name, user.last_name].filter(Boolean).join(' ') || publicEmail(user.email) || 'No email on file');
}
function view(row: Escalation) {
    return { id: row.id, conversationId: row.conversation_id, reference: row.conversation.reference,
        department: row.department, reason: row.reason, status: row.status, createdAt: row.created_at,
        requestedBy: name(row.requester), handledBy: name(row.handler), handledAt: row.handled_at };
}

export async function threadEscalations(conversationId: string) {
    const rows = await prisma.support_escalations.findMany({ where: { conversation_id: conversationId }, include, orderBy: newest });
    return rows.map(view);
}

export async function departmentQueue(department: Department, status: 'open' | 'handled', page: number, brand: StaffBrand = 'All') {
    const ids = brand === 'All' ? undefined : await prisma.$queryRaw<{ id: string }[]>`
        SELECT e.id FROM support_escalations e JOIN support_conversations c ON c.id = e.conversation_id
        WHERE e.department=${department} AND e.status=${status} AND ${recordBrand(Prisma.sql`c.source_brand`)}=${brand}
        ORDER BY e.created_at DESC,e.id DESC LIMIT ${pageSize + 1} OFFSET ${(page - 1) * pageSize}`;
    const rows = await prisma.support_escalations.findMany({ where: { department, status, id: ids && { in: ids.map(r => r.id) } }, include,
        orderBy: newest, skip: ids ? 0 : (page - 1) * pageSize, take: pageSize + 1 });
    return { department, items: rows.slice(0, pageSize).map(view), hasMore: rows.length > pageSize };
}

export function createEscalation(actor: SupportActor, conversationId: string, department: Department, reason: string, audit: AuditActor) {
    return prisma.$transaction(async tx => {
        // Serialize against reassignment, resolution and other requests for this conversation.
        const [chat] = await tx.$queryRaw<{ assigned_admin_id: string | null; status: string }[]>`
            SELECT assigned_admin_id, status FROM support_conversations WHERE id = ${conversationId}::uuid FOR UPDATE`;
        if (!chat) throw new AppError(404, 'Conversation not found.', 'NOT_FOUND');
        if (!canWriteIn(actor, chat.assigned_admin_id)) throw new AppError(403, 'This conversation is assigned to another agent.', 'SUPPORT_NOT_YOURS');
        if (chat.status === 'resolved') throw new AppError(409, 'This conversation is resolved.', 'SUPPORT_RESOLVED');
        const existing = await tx.support_escalations.findFirst({ where: { conversation_id: conversationId, department, status: 'open' }, include });
        if (existing) {
            if (existing.created_by === actor.id && existing.reason === reason) return { created: false, item: view(existing) };
            throw new AppError(409, 'This department already has an open escalation for this conversation.', 'ESCALATION_OPEN');
        }
        const row = await tx.support_escalations.create({ data: { conversation_id: conversationId, department, reason, created_by: actor.id }, include });
        await logAdminAction({ ...audit, action: 'support_department_escalated', adminId: actor.id, actorRole: actor.role,
            targetId: conversationId, reason, details: { escalationId: row.id, resourceType: 'support_conversation' },
            newValue: { department, status: row.status } }, tx);
        return { created: true, item: view(row) };
    });
}

export function handleEscalation(actor: SupportActor, department: Department, id: string, audit: AuditActor) {
    return prisma.$transaction(async tx => {
        const updated = await tx.support_escalations.updateMany({ where: { id, department, status: 'open' },
            data: { status: 'handled', handled_at: new Date(), handled_by: actor.id } });
        const row = await tx.support_escalations.findFirst({ where: { id, department }, include });
        if (!row) throw new AppError(404, 'Escalation not found.', 'NOT_FOUND');
        if (updated.count) {
            await logAdminAction({ ...audit, action: 'support_department_escalation_handled', adminId: actor.id, actorRole: actor.role,
                targetId: row.conversation_id, reason: row.reason, details: { escalationId: id, resourceType: 'support_conversation' },
                previousValue: { department, status: 'open' }, newValue: { department, status: row.status } }, tx);
        }
        return view(row);
    });
}
