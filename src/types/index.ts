/** What `users.role` can hold (see lib/auth/roles). A token's copy is only ever as old as its sign-in. */
export type UserRole = import('@/lib/auth/roles').Role;

export interface JwtPayload {
    sub: string;
    email: string;
    role: UserRole;
    sid?: string;
    /** A session SHOPRO sign-in opened, checked against SHOPRO's own (`services/shopro.service.ts`). */
    sso?: string;
    iat?: number;
    exp?: number;
}

declare global {
    // eslint-disable-next-line @typescript-eslint/no-namespace
    namespace Express {
        interface Request {
            user?: JwtPayload;
        }
    }
}
