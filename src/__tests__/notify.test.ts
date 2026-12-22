import { describe, it, expect, vi, beforeEach } from 'vitest';

const create = vi.fn();
vi.mock('@/lib/prisma', () => ({ prisma: { get notifications() { return holder.model; } } }));

/** Lets a test take `prisma.notifications` away entirely, not merely make the insert fail. */
const holder: { model: any } = { model: { create } };

import { createNotification } from '@/lib/admin/notify';

beforeEach(() => {
    vi.clearAllMocks();
    holder.model = { create };
    create.mockResolvedValue({});
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

/**
 * `createNotification`'s callers are the booking money paths: a hotel attempt that has reached
 * NEEDS_REVIEW has already happened, and the supplier reservation already exists. A
 * notification that cannot be written has to stay a logged non-event. It used to only catch a
 * rejected insert, so an absent `prisma.notifications` threw synchronously, straight through
 * the "never throws" promise and into the caller.
 */
describe('createNotification', () => {
    it('writes the notification', async () => {
        await createNotification('t', 'd');
        expect(create).toHaveBeenCalledWith({ data: { title: 't', description: 'd', type: 'alert', user_id: null } });
    });

    it('swallows a rejected insert', async () => {
        create.mockRejectedValue(new Error('deadlock'));
        await expect(createNotification('t', 'd')).resolves.toBeUndefined();
    });

    it('swallows a prisma client with no notifications model', async () => {
        holder.model = undefined;
        await expect(createNotification('t', 'd')).resolves.toBeUndefined();
    });
});
