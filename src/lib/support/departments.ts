import { hasPermission } from '@/lib/auth/permissions';
import { prisma } from '@/lib/prisma';

export const DEPARTMENTS = ['support_manager', 'finance', 'operations'] as const;
export type Department = typeof DEPARTMENTS[number];

export function departmentForRole(role?: string): Department | null {
    switch (role) {
        case 'support_manager': return 'support_manager';
        case 'finance_manager': return 'finance';
        case 'operations_manager': return 'operations';
        default: return null;
    }
}

/** A department can revisit the transcript of a case it has already handled. */
export async function canReadDepartmentConversation(role: string | undefined, conversationId: string) {
    const department = departmentForRole(role);
    if (!department || !role || !await hasPermission(role, 'support.escalations.receive')) return false;
    return Boolean(await prisma.support_escalations.findFirst({
        where: { department, conversation_id: conversationId }, select: { id: true },
    }));
}
