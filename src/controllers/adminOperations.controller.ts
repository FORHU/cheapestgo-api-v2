import { RUNNABLE_CRONS } from '@/lib/admin/runnableCrons';
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { readBrand } from '@/lib/admin/staffBrand';
import * as operations from '@/services/adminOperations.service';

type Read = (req: Request) => unknown;
function read(load: Read) {
    return async (req: Request, res: Response, next: NextFunction) => {
        try {
            res.json(await load(req));
        } catch (error) {
            next(error);
        }
    };
}
const beforeId = z
    .string()
    .regex(/^[1-9]\d{0,18}$/)
    .transform(BigInt)
    .refine((n) => n <= 9223372036854775807n);
const preview = z.object({
    template: z.enum(operations.emailTemplates).default('hotel-confirmation'),
    locale: z.enum(['en', 'ko', 'ja', 'zh']).default('en'),
});

export const adminOperations = {
    reviews: read((req) => operations.reviews(beforeId.optional().parse(req.query.before))),
    suppliers: read(req => operations.supplierHealth(readBrand(req.query.brand))),
    travelgatex: read(req => operations.travelgatex(readBrand(req.query.brand))),
    duffel: read(req => operations.duffel(readBrand(req.query.brand))),
    mobile: read(operations.mobile),
    crons: read(async () => ({ jobs: await operations.scheduledJobs(), runnable: [...RUNNABLE_CRONS] })),
    settings: read(operations.settings),
    communication: read((req) => {
        const { template, locale } = preview.parse(req.query);
        return operations.communication(template, locale, readBrand(req.query.brand));
    }),
};
