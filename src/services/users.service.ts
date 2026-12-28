import bcrypt from 'bcryptjs';
import { AppError } from '@/middleware/error.middleware';
import { usersRepository, UsersRepository } from '@/repositories/users.repository';
import { checkName } from '@/lib/users/names';
import { assertPasswordAcceptable } from '@/lib/auth/password';
import { checkBirthDate, checkNationality, checkPhone, FieldCheck } from '@/lib/users/travellerDetails';
import { isStaffRole } from '@/lib/auth/roles';
import { accountDeletedEvents } from '@/services/partnerEvents.service';

/**
 * What an account holder may change about their own account: their name, their password, their
 * preferences.
 *
 * The rules live here rather than in the route because the same ones are enforced from more than
 * one entry point, and because a rule in a route file is a rule nobody finds twice.
 */
export class UsersService {
    constructor(private readonly repo: UsersRepository = usersRepository) {}

    async getPreferences(userId: string): Promise<unknown> {
        return this.repo.findPreferences(userId);
    }

    async savePreferences(userId: string, body: unknown): Promise<unknown> {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new AppError(400, 'Request body must be a JSON object', 'VALIDATION_ERROR');
        }
        return this.repo.savePreferences(userId, body as object);
    }

    /**
     * A password change proves the current one first.
     *
     * An account with no password — created through Google — cannot change one here; it has
     * nothing to verify against, and accepting the request would let a stolen session set a
     * password and take the account over.
     */
    async changePassword(userId: string, currentPassword?: string, newPassword?: string): Promise<void> {
        if (!currentPassword || !newPassword) {
            throw new AppError(400, 'currentPassword and newPassword are required', 'VALIDATION_ERROR');
        }
        assertPasswordAcceptable(newPassword, 'New password');

        const hash = await this.repo.findPasswordHash(userId);
        if (!hash) throw new AppError(400, 'No password set on this account', 'VALIDATION_ERROR');

        const valid = await bcrypt.compare(currentPassword, hash);
        if (!valid) throw new AppError(400, 'Current password is incorrect', 'INVALID_CREDENTIALS');

        await this.repo.savePasswordHash(userId, await bcrypt.hash(newPassword, 10));
    }

    /**
     * Rename the account holder.
     *
     * Each field is checked on its own, because a partial update may carry either. The length
     * cap is enforced here and not only in the form: this endpoint is the authority, and in v1 a
     * 13,708-character name reached the database through exactly this path (QA BG-9).
     */
    async updateProfile(userId: string, firstName?: string, lastName?: string) {
        if (firstName === undefined && lastName === undefined) {
            throw new AppError(400, 'Nothing to update', 'VALIDATION_ERROR');
        }

        const checked: { firstName?: string; lastName?: string } = {};
        for (const [key, label, value] of [
            ['firstName', 'First name', firstName],
            ['lastName',  'Last name',  lastName],
        ] as const) {
            if (value === undefined) continue;
            const result = checkName(value, label);
            if (!result.ok) throw new AppError(400, result.error!, 'VALIDATION_ERROR');
            checked[key] = result.value;
        }

        const updated = await this.repo.saveName(userId, checked);
        return { firstName: updated.first_name, lastName: updated.last_name };
    }

    /** Everything the account holds about the person, for a profile screen to fill itself from. */
    async getDetails(userId: string) {
        const details = await this.repo.findDetails(userId);
        if (!details) throw new AppError(404, 'User not found', 'NOT_FOUND');
        return details;
    }

    /**
     * Birth date, phone and nationality, any subset of them. See mobile #62.
     *
     * Partial by design: onboarding offers all three on one step and lets a traveller skip it,
     * so one field arriving alone is the normal case and not a half-filled form. An absent field
     * is left alone, which is also what makes this safe to call from a profile screen that only
     * knows about one of them.
     *
     * Every field is checked before any is written, so a bad nationality cannot leave a birth
     * date stored and an error on screen.
     */
    async updateDetails(
        userId: string,
        input: { birthDate?: string; phone?: string; nationality?: string },
    ) {
        const { birthDate, phone, nationality } = input;
        if (birthDate === undefined && phone === undefined && nationality === undefined) {
            throw new AppError(400, 'Nothing to update', 'VALIDATION_ERROR');
        }

        const checked: { birthDate?: string; phone?: string; nationality?: string } = {};
        for (const [key, value, check] of [
            ['birthDate',   birthDate,   checkBirthDate],
            ['phone',       phone,       checkPhone],
            ['nationality', nationality, checkNationality],
        ] as const satisfies readonly (readonly [string, string | undefined, (v: string) => FieldCheck])[]) {
            if (value === undefined) continue;
            const result = check(value);
            if (!result.ok) throw new AppError(400, result.error!, 'VALIDATION_ERROR');
            checked[key as keyof typeof checked] = result.value;
        }

        return this.repo.saveDetails(userId, checked);
    }

    /**
     * The account holder deletes their own account.
     *
     * Asked for twice: `confirm` is the box the person ticked, and an account with a password
     * proves it again, so a session left open on a shared computer cannot delete the account.
     * An account with no password (made through Google or SHOPRO) has nothing to prove it with;
     * its session is the proof, and a SHOPRO session is re-checked with SHOPRO every few minutes.
     *
     * Staff accounts are refused: a back-office account is removed by an administrator, with
     * the audit that comes with it, never by itself.
     */
    async deleteAccount(userId: string, input: { confirm?: unknown; password?: unknown }): Promise<void> {
        if (input.confirm !== true) {
            throw new AppError(400, 'Confirm that you want to delete your account', 'CONFIRMATION_REQUIRED');
        }

        const account = await this.repo.findForDeletion(userId);
        if (!account) throw new AppError(404, 'User not found', 'NOT_FOUND');
        if (isStaffRole(account.role)) {
            throw new AppError(403, 'Staff accounts are removed by an administrator', 'FORBIDDEN');
        }

        if (account.password_hash) {
            if (typeof input.password !== 'string' || !input.password) {
                throw new AppError(400, 'Enter your password to delete your account', 'PASSWORD_REQUIRED');
            }
            if (!await bcrypt.compare(input.password, account.password_hash)) {
                throw new AppError(400, 'Password is incorrect', 'INVALID_CREDENTIALS');
            }
        }

        // Signed before the consents that name the partners are deleted with the account.
        const partnerEvents = await accountDeletedEvents(userId);
        await this.repo.deleteAccountData(userId, partnerEvents);
    }
}

export const usersService = new UsersService();
