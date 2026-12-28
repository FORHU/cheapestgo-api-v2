import { prisma } from '@/lib/prisma';
import { queueEvents, type QueuedEvent } from '@/services/partnerEvents.service';
import { publicEmail } from '@/lib/users/accountEmail';
import type { Prisma } from '@prisma/client';

/**
 * The account rows: the user's own name, password and preferences.
 *
 * Reached only through UsersService. Nothing above this file writes to `users` or `profiles`
 * directly — the Layer Contract, and the reason the account rules can be read in one place.
 */
export class UsersRepository {
    async findPreferences(userId: string): Promise<unknown> {
        const profile = await prisma.profiles.findUnique({
            where:  { id: userId },
            select: { preferences: true },
        });
        return profile?.preferences ?? {};
    }

    /**
     * Preferences are replaced, not merged: the client sends the whole object it wants stored,
     * so a key it omits is a key it deleted. Upserted because a profile row may not exist yet
     * for an account that has never set one.
     */
    async savePreferences(userId: string, preferences: object): Promise<unknown> {
        const profile = await prisma.profiles.upsert({
            where:  { id: userId },
            update: { preferences },
            create: { id: userId, preferences },
            select: { preferences: true },
        });
        return profile.preferences ?? {};
    }

    async findPasswordHash(userId: string): Promise<string | null> {
        const user = await prisma.users.findUnique({
            where:  { id: userId },
            select: { password_hash: true },
        });
        return user?.password_hash ?? null;
    }

    async savePasswordHash(userId: string, passwordHash: string): Promise<void> {
        await prisma.users.update({
            where: { id: userId },
            data:  { password_hash: passwordHash, updated_at: new Date() },
        });
    }

    /**
     * The account holder's own details, across both rows that hold them.
     *
     * Birth date sits on `users` and phone and nationality on `profiles`, which is a split this
     * repository hides rather than inherits: nothing above it should have to know which table a
     * field of someone's profile happens to live in.
     */
    async findDetails(userId: string) {
        const [user, profile, links] = await Promise.all([
            prisma.users.findUnique({
                where:  { id: userId },
                select: { first_name: true, last_name: true, email: true, birth_date: true, password_hash: true },
            }),
            prisma.profiles.findUnique({
                where:  { id: userId },
                select: { phone: true, nationality: true },
            }),
            // SHOPRO is the only partner that signs people in to AirangGo (`identity_links`).
            prisma.$queryRaw<{ n: number; verified: boolean }[]>`
                SELECT (SELECT count(*)::int FROM identity_links WHERE user_id = ${userId}::uuid) AS n,
                       (SELECT email_verified_at IS NOT NULL FROM users WHERE id = ${userId}::uuid) AS verified`,
        ]);

        if (!user) return null;
        return {
            firstName:   user.first_name,
            lastName:    user.last_name,
            email:       publicEmail(user.email),
            // The column is a date, and a date is what the client asked for: sending the
            // midnight instant invites a timezone behind UTC to render the day before.
            birthDate:   user.birth_date ? user.birth_date.toISOString().slice(0, 10) : null,
            phone:       profile?.phone ?? null,
            nationality: profile?.nationality ?? null,
            // Whether deleting the account asks for the password. Never the hash itself.
            hasPassword: user.password_hash !== null,
            // Whether account settings offers "Connect SHOPRO" or says it is connected.
            shoproLinked: (links[0]?.n ?? 0) > 0,
            // Whether the address has been proved; the account page offers a code when it has not.
            emailVerified: links[0]?.verified === true,
        };
    }

    /**
     * Save any of the traveller details. An absent field is left as it was rather than blanked.
     *
     * Both rows are written in one transaction because they are one thing to the person who
     * typed them: a traveller who filled in all three and saw it half-stored would have no way
     * of telling which half, and would be asked again for details already held.
     *
     * The profile row is upserted — an account that has never set a preference has no row yet —
     * while the user row is updated, since it cannot be missing for a caller holding a token.
     */
    async saveDetails(
        userId: string,
        details: { birthDate?: string; phone?: string; nationality?: string },
    ) {
        const profileFields = {
            ...(details.phone       !== undefined && { phone:       details.phone       }),
            ...(details.nationality !== undefined && { nationality: details.nationality }),
        };

        await prisma.$transaction(async tx => {
            if (details.birthDate !== undefined) {
                await tx.users.update({
                    where: { id: userId },
                    data:  { birth_date: new Date(`${details.birthDate}T00:00:00Z`), updated_at: new Date() },
                });
            }
            if (Object.keys(profileFields).length > 0) {
                await tx.profiles.upsert({
                    where:  { id: userId },
                    update: { ...profileFields, updated_at: new Date() },
                    create: { id: userId, ...profileFields },
                });
            }
        });

        return this.findDetails(userId);
    }

    /** Either name, or both. An absent field is left as it was rather than blanked. */
    async saveName(userId: string, names: { firstName?: string; lastName?: string }) {
        return prisma.users.update({
            where: { id: userId },
            data: {
                ...(names.firstName !== undefined && { first_name: names.firstName }),
                ...(names.lastName  !== undefined && { last_name:  names.lastName  }),
                updated_at: new Date(),
            },
            select: { first_name: true, last_name: true },
        });
    }

    /** What deciding whether an account may delete itself needs: its role and password hash. */
    async findForDeletion(userId: string) {
        return prisma.users.findUnique({
            where:  { id: userId },
            select: { role: true, password_hash: true },
        });
    }

    /**
     * Delete the account holder's personal data, keeping the booking and payment records the
     * law requires (see the delete-account page in app-v2).
     *
     * The `users` row stays, emptied, because bookings, payments and refunds point at it and
     * must keep pointing somewhere. Its address becomes unique and undeliverable (`.invalid` is
     * reserved by RFC 2606), so nothing is ever sent to it, nobody can sign in as it, and a new
     * account can be made with the old address. Everything else that exists only to serve the
     * person, and not a booking, is deleted outright. One transaction: half-deleted would leave
     * an account that is neither usable nor gone.
     */
    async deleteAccountData(userId: string, partnerEvents: QueuedEvent[] = []): Promise<void> {
        await prisma.$transaction(tx => clearAccount(tx, userId, partnerEvents));
    }
}

/**
 * Everything `deleteAccountData` does, inside a transaction the caller owns: also how an account
 * made by SHOPRO sign-in is closed once its bookings have moved to the account it merged into
 * (shopro.service `mergeInto`).
 */
export async function clearAccount(tx: Prisma.TransactionClient, userId: string, partnerEvents: QueuedEvent[] = []): Promise<void> {
    const now = new Date();
    // The notices to partners go with the deletion or not at all (partnerEvents.service).
    await queueEvents(tx, partnerEvents);

    // Raw SQL for the two tables the OIDC migrations own outside the Prisma schema.
    await tx.$executeRaw`DELETE FROM identity_links WHERE user_id = ${userId}::uuid`;
    await tx.$executeRaw`DELETE FROM oauth_consents WHERE user_id = ${userId}::uuid`;

    await tx.saved_trips.deleteMany({ where: { user_id: userId } });
    await tx.price_alerts.deleteMany({ where: { user_id: userId } });
    await tx.flight_searches.deleteMany({ where: { user_id: userId } });
    await tx.notifications.deleteMany({ where: { user_id: userId } });
    await tx.device_push_tokens.deleteMany({ where: { user_id: userId } });
    await tx.password_reset_tokens.deleteMany({ where: { user_id: userId } });
    await tx.api_keys.deleteMany({ where: { user_id: userId } });
    await tx.sessions.deleteMany({ where: { user_id: userId } });

    await tx.users.update({
        where: { id: userId },
        data: {
            email:         `deleted+${userId}@deleted.invalid`,
            password_hash: null,
            first_name:    null,
            last_name:     null,
            avatar_url:    null,
            birth_date:    null,
            updated_at:    now,
        },
    });
    await tx.profiles.updateMany({
        where: { id: userId },
        data: {
            email: null, full_name: null, phone: null, avatar_url: null, nationality: null,
            preferences: {}, updated_at: now,
        },
    });
}

export const usersRepository = new UsersRepository();
