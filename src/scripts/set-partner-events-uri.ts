/**
 * Set where a partner receives our signed account events (docs/partner-account-events.md).
 *
 *   npm run oidc:events -- shopro-qa https://partner.example/events
 *
 * In a deployed container, where there is no source tree, the same script is bundled:
 *   docker exec -it <api container> node dist/scripts/set-partner-events-uri.js <client_id> <uri>
 *
 * `none` in place of the address stops sending; queued events wait until one is set again.
 * HTTPS only: an event names a person, so it is not sent in clear text.
 */

import { prisma } from '@/lib/prisma';

async function main() {
    const [clientId, uri] = process.argv.slice(2);
    if (!clientId || !uri) {
        console.error('Usage: set-partner-events-uri.ts <client_id> <https uri | none>');
        process.exit(1);
    }

    let value: string | null = null;
    if (uri !== 'none') {
        let parsed: URL;
        try {
            parsed = new URL(uri);
        } catch {
            console.error(`Not a URL: ${uri}`);
            process.exit(1);
        }
        if (parsed.protocol !== 'https:') {
            console.error(`Refusing a non-HTTPS events address: ${uri}`);
            process.exit(1);
        }
        value = parsed.toString();
    }

    const updated = await prisma.$executeRaw`
        UPDATE oauth_clients SET events_uri = ${value}, updated_at = now() WHERE client_id = ${clientId}
    `;
    if (updated === 0) {
        console.error(`No partner with client_id ${clientId}. Register it first with mint-oauth-client.`);
        process.exit(1);
    }
    console.log(value ? `${clientId} now receives account events at ${value}` : `${clientId} receives no account events`);
}

main()
    .catch(err => { console.error(err); process.exit(1); })
    .finally(() => prisma.$disconnect());
