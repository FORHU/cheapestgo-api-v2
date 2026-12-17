import winston from 'winston';

/**
 * Unpack an `Error` passed as a metadata field, so it survives `format.json()`.
 *
 * `format.errors` below only looks at the log entry itself — an Error given as the message.
 * An Error handed over as metadata, which is how seven call sites do it
 * (`logger.error('[unhandled]', { err })`), is left as an object whose `message`, `stack` and
 * `name` are all non-enumerable, so `JSON.stringify` sees no own enumerable properties and
 * writes `{}`. Every unhandled 500 on production logged as
 * `{"err":{},"level":"error","message":"[unhandled]"}` — the same line whatever had failed,
 * which is how three separate cron jobs went on failing unnoticed.
 *
 * Top-level fields only: deliberately not recursive, so a nested object cannot cost an
 * unbounded walk or a cycle on a path that is already handling a failure.
 */
const expandErrors = winston.format(info => {
    for (const [key, value] of Object.entries(info)) {
        if (!(value instanceof Error)) continue;
        // `cause` is read through a cast rather than off `Error` directly: this tsconfig's
        // lib predates ES2022, where it was added to the type.
        const { code, cause } = value as Error & { code?: unknown; cause?: unknown };
        info[key] = {
            name:    value.name,
            message: value.message,
            stack:   value.stack,
            ...(code  !== undefined ? { code } : {}),
            ...(cause !== undefined ? { cause: String(cause) } : {}),
        };
    }
    return info;
});

export const logger = winston.createLogger({
    level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
    format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.errors({ stack: true }),
        expandErrors(),
        process.env.NODE_ENV === 'production'
            ? winston.format.json()
            : winston.format.prettyPrint(),
    ),
    transports: [new winston.transports.Console()],
});
