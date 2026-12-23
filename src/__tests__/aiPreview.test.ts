import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { previewReply } from '@/services/aiPreview.service';
vi.mock('@/config', () => ({ config: { CHAT_WONDER_API_KEY:'fixture', CHAT_WONDER_API_URL:'https://provider.test' } }));
afterEach(() => vi.unstubAllGlobals());

describe('connected staff question preview', () => {
    it('sends the answer to the original provider session and binds the handle to the staff member', async () => {
        const request = vi.fn()
            .mockResolvedValueOnce(Response.json({ session_id:'session-1' }))
            .mockResolvedValueOnce(Response.json({ ui:[{ type:'unknown' }, { type:'question', input:'guests', id:'party', prompt:'Guests?' }] }))
            .mockResolvedValueOnce(Response.json({ response:'Thank you' }));
        vi.stubGlobal('fetch', request);
        const first = await previewReply('alice', { message:'Find a hotel', turnId:randomUUID() });
        expect(first.ui).toHaveLength(1);
        const answer = { conversationId:first.conversationId, message:'2 adults, 0 children', questionId:'party', turnId:randomUUID() };
        await expect(previewReply('bob', answer)).rejects.toThrow('session');
        const second = await previewReply('alice', answer);
        expect(second).toMatchObject({ conversationId:first.conversationId, message:'Thank you' });
        expect(request).toHaveBeenCalledTimes(3);
        const [url, init] = request.mock.calls[2];
        expect(url.toString()).toBe('https://provider.test/chat');
        expect(init.headers['x-api-key']).toBe('fixture');
        expect(JSON.parse(init.body)).toMatchObject({ session_id:'session-1', question_id:'party', turn_id:answer.turnId, user_input:answer.message });
    });
});
