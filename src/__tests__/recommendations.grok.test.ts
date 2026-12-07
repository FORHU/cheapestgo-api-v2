import { describe, it, expect, vi, afterEach } from 'vitest';

const cfg = vi.hoisted(() => ({ XAI_API_KEY: 'xai-key', XAI_MODEL: 'grok-test' }));
vi.mock('@/config', () => ({ config: cfg }));

import { rankWithGrok, systemPrompt } from '@/lib/recommendations/grok';
import type { Candidate, Trip } from '@/lib/recommendations/types';

const TRIP: Trip = {
    destination: { city: 'Seoul', countryCode: 'KR', iata: 'SEL' },
    checkIn: '2027-01-10', checkOut: '2027-01-17',
    adults: 2, currency: 'USD', locale: 'ko',
};

const CANDIDATES: Candidate[] = [
    {
        id: 'c1', kind: 'hotel', source: 'cheapestgo', network: null, title: 'Cheap Hotel', brand: null,
        facts: { stars: 3 }, price: { amount: 60, currency: 'USD', basis: 'nightly' },
        target: { type: 'hotel', hotelId: 'h1' },
    },
    {
        id: 'c2', kind: 'activity', source: 'partner', network: 'travelpayouts', title: 'GetYourGuide', brand: 'GetYourGuide',
        facts: {}, price: null,
        target: { type: 'external', url: 'https://www.getyourguide.com/s/?q=Seoul' },
    },
];

function replyWith(content: unknown, status = 200) {
    const fetchMock = vi.fn(async () => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => ({ choices: [{ message: { content } }] }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

function sentBody(fetchMock: ReturnType<typeof replyWith>) {
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    return JSON.parse(init.body as string);
}

afterEach(() => vi.unstubAllGlobals());

describe('rankWithGrok', () => {
    it('returns the picks Grok chose, in its order', async () => {
        replyWith(JSON.stringify({ picks: [{ id: 'c2', reason: '서울 시내 투어.' }, { id: 'c1', reason: '가장 저렴한 숙소.' }] }));
        expect(await rankWithGrok(TRIP, CANDIDATES, 4)).toEqual([
            { id: 'c2', reason: '서울 시내 투어.' },
            { id: 'c1', reason: '가장 저렴한 숙소.' },
        ]);
    });

    it('asks xAI for the picks schema with the configured model and key', async () => {
        const fetchMock = replyWith(JSON.stringify({ picks: [] }));
        await rankWithGrok(TRIP, CANDIDATES, 4);
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('https://api.x.ai/v1/chat/completions');
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer xai-key');
        expect(init.signal).toBeInstanceOf(AbortSignal);
        const body = sentBody(fetchMock);
        expect(body.model).toBe('grok-test');
        expect(body.response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'picks', strict: true } });
    });

    it('sends the trip without personal data, and the candidates without URLs or networks', async () => {
        const fetchMock = replyWith(JSON.stringify({ picks: [] }));
        await rankWithGrok(TRIP, CANDIDATES, 4);
        const body = sentBody(fetchMock);
        const user = JSON.parse(body.messages[1].content);
        expect(Object.keys(user.trip).sort()).toEqual(['adults', 'checkIn', 'checkOut', 'children', 'currency', 'destination']);
        expect(user.candidates[1]).not.toHaveProperty('target');
        expect(user.candidates[1]).not.toHaveProperty('network');
        expect(body.messages[1].content).not.toContain('getyourguide.com');
    });

    it('cuts a reason that runs past 140 characters', async () => {
        replyWith(JSON.stringify({ picks: [{ id: 'c1', reason: 'x'.repeat(300) }] }));
        const [pick] = await rankWithGrok(TRIP, CANDIDATES, 4);
        expect(pick.reason).toHaveLength(140);
    });

    it.each([
        ['a non-200 answer', () => replyWith('{}', 503)],
        ['a reply with no content', () => replyWith(undefined)],
        ['content that is not JSON', () => replyWith('not json')],
        ['JSON in the wrong shape', () => replyWith(JSON.stringify({ choices: 'x' }))],
    ])('throws on %s', async (_label, arrange) => {
        arrange();
        await expect(rankWithGrok(TRIP, CANDIDATES, 4)).rejects.toThrow();
    });
});

describe('systemPrompt', () => {
    it("asks for reasons in the traveller's language and states the limit", () => {
        const prompt = systemPrompt('ko', 3);
        expect(prompt).toContain('Korean');
        expect(prompt).toContain('up to 3');
    });
});
