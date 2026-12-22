import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/prisma';
import { SupportRepository } from '@/repositories/support.repository';
import { toPublicConversation } from '@/services/support.service';
import { deliverCaseNotifications } from '@/lib/support/caseNotifications';
import { sendMail } from '@/lib/email/mailer';

vi.mock('@/lib/email/mailer', () => ({ sendMail: vi.fn().mockResolvedValue({ok: true}) }));
vi.mock('@/lib/prisma', async () => {
    const { PrismaClient } = await import('@prisma/client');
    return { prisma: new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL }) };
});

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('support case lifecycle on PostgreSQL', () => {
    const repo = new SupportRepository();
    const id = randomUUID();
    const users: string[] = [];
    afterAll(async () => {
        await prisma.$executeRaw`DELETE FROM support_conversations WHERE id=${id}::uuid`;
        await prisma.users.deleteMany({ where: { id: { in: users } } });
    });
    it('claims once, posts updates, reminds the owner, suppresses read email and reopens the original booking', async () => {
        for (const role of ['user','admin','admin']) {
            const u = await prisma.users.create({data:{role, first_name:'Sam',email:randomUUID()+'@example.test'}});
            users.push(u.id);
        }
        const [guest,a,b]=users;
        await prisma.$executeRaw`INSERT INTO support_conversations(id,user_id,source_brand,reference)
            VALUES (${id}::uuid,${guest}::uuid,'CheapestGo',${'CS-'+id.slice(0,8)})`;
        await repo.appendMessage({conversationId:id,sender:'guest',body:'When is my refund?'});
        await repo.appendMessage({conversationId:id,sender:'agent',body:'Checking.',senderAdminId:a,adminOverride:true});
        expect(await repo.assign(id,b,b,true)).toBe('taken');
        expect(toPublicConversation((await repo.findById(id))!)).toMatchObject({hasOwner:true,ownerName:'Sam',status:'human_active'});
        const expected = new Date(Date.now()+3600000);
        expect(await repo.setProgress(id,a,false,'hotel',expected)).toBe(true);
        expect(await repo.setProgress(id,b,false,'traveler',null)).toBe(false);
        await prisma.$executeRaw`UPDATE support_case_notifications SET due_at=now() WHERE conversation_id=${id}::uuid`;
        await deliverCaseNotifications();
        const mail = vi.mocked(sendMail).mock.calls.map(([m])=>m);
        expect(mail.some(m=>m.html.includes('supportCase='+id))).toBe(true);
        expect(mail.some(m=>m.html.includes('conversation='+id))).toBe(true);
        await deliverCaseNotifications();
        expect(vi.mocked(sendMail).mock.calls).toHaveLength(mail.length);
        const m=await repo.appendMessage({conversationId:id,sender:'agent',senderAdminId:a,body:'Could you confirm?'});
        await repo.setProgress(id,a,false,'traveler',null);
        await repo.markReplyRead(id,b,m.id);
        const pending=()=>prisma.$queryRaw<{n:number}[]>`SELECT count(*)::int AS n FROM support_case_notifications WHERE conversation_id=${id}::uuid`;
        expect((await pending())[0].n).toBe(1);
        await repo.markReplyRead(id,guest,m.id);
        expect((await pending())[0].n).toBe(0);
        await repo.appendMessage({conversationId:id,sender:'guest',body:'Yes'});
        expect((await repo.findById(id))?.waiting_on).toBe('team');
        await prisma.$executeRaw`INSERT INTO support_conversation_bookings(conversation_id,booking_reference) VALUES (${id}::uuid,'CG-TEST')`;
        await repo.setStatus(id,'resolved');
        await expect(repo.appendMessage({conversationId:id,sender:'guest',body:'Another question'})).rejects.toMatchObject({statusCode:409});
        await repo.appendMessage({conversationId:id,sender:'guest',followUp:true,body:'Same booking'});
        expect((await repo.findById(id))?.status).toBe('waiting_human');
        expect((await repo.listMessages(id)).map(m=>m.body)).toContain('When is my refund?');
        expect(await prisma.support_conversation_bookings.count({where:{conversation_id:id}})).toBe(1);
        const outcomes=await Promise.all([repo.assign(id,a,a,true),repo.assign(id,b,b,true)]);
        expect(outcomes.sort()).toEqual(['moved','taken']);
    });
});
