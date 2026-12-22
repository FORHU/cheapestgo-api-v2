/**
 * The scheduled jobs an administrator may run now from the console (`POST /admin/run-cron`).
 *
 * An allowlist rather than a free-form name: that endpoint turns an admin session into the
 * authority to call a cron, and a cron is a supplier account. The list is also the honest
 * inventory of what may be triggered — jobs that cost money per call are absent from it. The
 * scheduled-jobs screen reads it too, so it offers Run now only where the API will accept it.
 */
export const RUNNABLE_CRONS: ReadonlySet<string> = new Set([
    'cache-cleanup',
    'check-price-alerts',
    'cleanup-sessions',
    'cleanup-orphaned-duffel-orders',
    'etg-reviews-sync',
    'fill-dest-cache',
    'geocode-hotels',
    // Moves only bookings already past their deadline, so running it early changes nothing.
    'golf-booking-sweep',
    // Adds missing tee times only; never changes or removes one, so a second run is a no-op.
    'golf-generate-tee-times',
    // Both read-only reporters — they notify and stop, never repair, so running one by hand
    // is safe and is often exactly what is wanted after a suspected discrepancy.
    'hotel-reconciliation',
    'otv-credit-check',
    'platform-cost-reconciliation',
    'poll-pending-tickets',
    'refresh-hotel-content',
    'seed-room-groups',
    'sync-dest-cache',
    'sync-flight-deals',
]);
