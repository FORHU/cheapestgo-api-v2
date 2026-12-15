import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { config } from '@/config';
import { AppError } from '@/middleware/error.middleware';

const text = z.string().trim().min(1).max(300);
const common = { type: z.literal('question'), id: z.string().min(1).max(100), prompt: text };
const question = z.discriminatedUnion('input', [
    z.object({ ...common, input: z.literal('date_range') }),
    z.object({ ...common, input: z.literal('guests') }),
    z.object({ ...common, input: z.literal('choice'), options: z.array(z.object({ value: text, label: text })).min(1).max(32) }),
]);
export const previewTurn = z.object({
    message: z.string().trim().min(1).max(4000), turnId: z.string().uuid(),
    conversationId: z.string().max(180).optional(), questionId: z.string().max(100).optional(),
});
const providerReply = z.object({ message: z.string().optional(), response: z.string().optional(),
    ui: z.array(z.unknown()).max(100).default([]) });

// Bind the provider's session to the admin who opened it, across API instances.
export async function previewReply(actorId: string, input: z.infer<typeof previewTurn>) {
    const key = config.CHAT_WONDER_API_KEY;
    if (!key) throw new AppError(503, 'Connected chat needs a Chat-wonder API key. The example conversation is available.');
    const sign = (sid: string) => createHmac('sha256', key).update(JSON.stringify(['staff-preview', actorId, sid])).digest('hex');
    const call = async (path: string, body?: object) => {
        try {
            const res = await fetch(new URL(path, config.CHAT_WONDER_API_URL), { method: body ? 'POST' : 'GET',
                headers: { 'x-api-key': key, 'Content-Type': 'application/json' }, redirect: 'error',
                body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
            if (!res.ok) throw new Error();
            return await res.json() as unknown;
        } catch {
            throw new AppError(502, 'Chat-wonder could not complete this turn.');
        }
    };
    let sid: string;
    if (input.conversationId) {
        const parts = /^([a-zA-Z0-9_-]{1,100})\.([a-f0-9]{64})$/.exec(input.conversationId);
        if (!parts || !timingSafeEqual(Buffer.from(parts[2]), Buffer.from(sign(parts[1])))) {
            throw new AppError(400, 'This chat session is no longer available. Start a new conversation.');
        }
        sid = parts[1];
    } else {
        const session = z.object({ session_id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/) }).safeParse(await call('/session-id'));
        if (!session.success) throw new AppError(502, 'Chat-wonder could not start a conversation.');
        sid = session.data.session_id;
    }
    const reply = providerReply.safeParse(await call('/chat', { session_id: sid, user_input: input.message,
        persona: 'travel', turn_id: input.turnId, question_id: input.questionId }));
    if (!reply.success) throw new AppError(502, 'Chat-wonder returned an unreadable reply.');
    const ui = reply.data.ui.flatMap(block => {
        const parsed = question.safeParse(block);
        return parsed.success ? [parsed.data] : [];
    });
    const message = reply.data.message || reply.data.response || '';
    if (!message && !ui.length) throw new AppError(502, 'Chat-wonder returned an empty reply.');
    return { conversationId: sid + '.' + sign(sid), message, ui };
}
