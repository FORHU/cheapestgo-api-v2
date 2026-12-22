/**
 * What each role may do, in one place.
 *
 * Every guard compares against the literal `'admin'`. That is safe with two roles — anything
 * else is denied by default — but it means the answer to "what can this role reach?" is spread
 * across every route file and can only be got by reading all of them.
 *
 * `users.role` is the authority (ADR-0003); this module is only the reading of it. Every
 * function refuses a value it does not recognise, so a role invented in a newer deployment, or
 * a typo in a hand-written UPDATE, loses access rather than gaining it.
 *
 * **`support_agent` grants no back-office access.** It was absent while v2's `users_role_check`
 * admitted only `user` and `admin` — writing it then would have passed validation and failed at
 * the database as an opaque 500. The constraint now admits it, so the role is real here too.
 * What it does *not* do is administer: `canAdminister` names `admin` alone, on purpose. An agent
 * reaches the Support Desk because screens are built for them, never because a role check
 * widened underneath (ADR-0041).
 */

export const SUPPORT_DESK_ROLES = ['admin', 'support_agent', 'support_manager'] as const;
export const STAFF_ROLES = [...SUPPORT_DESK_ROLES, 'finance_manager', 'operations_manager', 'monitoring_reader'] as const;
export const ROLES = ['user', ...STAFF_ROLES] as const;

export type Role = (typeof ROLES)[number];

export function isStaffRole(role: unknown): role is Exclude<Role, 'user'> {
    return typeof role === 'string' && (STAFF_ROLES as readonly string[]).includes(role);
}

/** Narrow an unvalidated value — a session field, a request body — to a known role. */
export function isRole(value: unknown): value is Role {
    return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** May reach the back office: bookings, revenue, Stripe, settings, everyone's data. */
export function canAdminister(role: Role | null | undefined): boolean {
    return role === 'admin';
}

/** How a role is written where a person reads it. */
export function roleLabel(role: Role | null | undefined): string {
    if (role === 'admin') return 'Administrator';
    if (role === 'support_manager') return 'Support Manager';
    if (role === 'support_agent') return 'Support Agent';
    if (role === 'finance_manager') return 'Finance Manager';
    if (role === 'operations_manager') return 'Operations Manager';
    if (role === 'monitoring_reader') return 'Monitoring Reader';
    return 'Standard User';
}
