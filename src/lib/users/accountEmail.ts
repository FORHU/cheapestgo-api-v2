/**
 * Accounts that have no email address of their own.
 *
 * `users.email` is required and unique, but three kinds of account have no address to put there:
 * one made by SHOPRO sign-in (SHOPRO shares no email, and its members go straight in without
 * typing one), one whose owner deleted it, and one SHOPRO withdrew. Each holds a unique address
 * under a `.invalid` domain, which RFC 2606 reserves so it can never be delivered to or belong to
 * anyone. Those addresses are bookkeeping: they are never shown and never mailed.
 *
 * - `sendMail` refuses them, so no caller can mail one by mistake.
 * - Everything that shows an account's email to its owner, to a partner or to staff goes through
 *   `publicEmail`, which answers `null` for them.
 * - In raw SQL, `public_email(u.email)` does the same (migration 20261228000002).
 */

/** The address an account made by a partner's sign-in holds until it has a real one. */
export function noEmailAddress(userId: string): string {
    return `partner+${userId}@no-email.invalid`;
}

/** True for an address mail can go to: not empty, and not one of the reserved placeholders. */
export function isDeliverableEmail(email: string | null | undefined): email is string {
    if (!email) return false;
    const at = email.lastIndexOf('@');
    if (at < 1) return false;
    return !/(^|\.)invalid$/i.test(email.slice(at + 1).trim());
}

/** The account's email as anyone may see it: the address, or null when it has none. */
export function publicEmail(email: string | null | undefined): string | null {
    return isDeliverableEmail(email) ? email : null;
}
