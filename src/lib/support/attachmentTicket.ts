import { createHash, randomBytes } from 'node:crypto';
import { redis } from '@/lib/redis';

// Only the hash is held in Redis. Each ticket can open one file from the mobile app once.
function ticketKey(attachmentId: string, ticket: string) {
    return `support:open:${attachmentId}:${createHash('sha256').update(ticket).digest('hex')}`;
}

export async function issueAttachmentTicket(attachmentId: string, userId: string): Promise<string> {
    const ticket = randomBytes(32).toString('base64url');
    const stored = await redis.set(ticketKey(attachmentId, ticket), userId, 'EX', 60, 'NX');
    if (stored !== 'OK') throw new Error('Could not create the attachment link.');
    return ticket;
}

export async function redeemAttachmentTicket(attachmentId: string, ticket: unknown): Promise<string | null> {
    if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) return null;
    return redis.getdel(ticketKey(attachmentId, ticket));
}
