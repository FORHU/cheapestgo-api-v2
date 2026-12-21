import { Router, json } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { recordClientEvent } from '@/lib/observability/exporter';
import { uuid } from '@/lib/observability/request';
import { surfaces } from '@/lib/monitoring/source';

const event = z.object({
    surface: z.enum(surfaces),
    kind: z.enum(['exception', 'rejection', 'http', 'network', 'next.error']),
    requestId: z.string().regex(uuid),
}).strict();
const clientEvents = Router();
clientEvents.post('/', rateLimit({ windowMs: 60_000, limit: 30 }), json({ limit: '1kb' }), (req, res) => {
    const parsed = event.safeParse(req.body);
    if (!parsed.success) { res.sendStatus(400); return; }
    recordClientEvent(parsed.data);
    res.status(204).end();
});
export default clientEvents;
