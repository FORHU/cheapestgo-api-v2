/** Prisma reports startup failures on errorCode and query failures on code. */
export function databaseUnavailable(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const err = error as { code?: string; errorCode?: string; meta?: { code?: string } };
    if (['DATABASE_UNAVAILABLE', 'P1001', 'P1002', 'P1017', 'P2024'].includes(err.code ?? err.errorCode ?? '')) return true;
    // A raw query can surface the PostgreSQL connection/shutdown SQLSTATE instead.
    return err.code === 'P2010' && /^(08[0-9A-Z]{3}|57P0[123])$/.test(err.meta?.code ?? '');
}
