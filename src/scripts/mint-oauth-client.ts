/**
 * Register a partner, and print its secret once.
 *
 * Only the bcrypt hash is stored, so the plaintext shown here cannot be recovered afterwards —
 * losing it means minting a replacement, which is the correct trade. A secret that can be
 * read back out of the database is one a database dump hands to whoever took it.
 *
 *   npm run oidc:client -- shopro "Shopro" https://shopro.co.kr/auth/callback
 *
 * In a deployed container, where there is no source tree, the same script is bundled:
 *   docker exec -it <api container> node dist/scripts/mint-oauth-client.js <client_id> <name> <uri...>
 */

import { randomBytes } from 'crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '@/lib/prisma';

async function mint(clientId: string, name: string, redirectUris: string[]) {
    if (!redirectUris.length) {
        console.error('At least one redirect URI is required, and it must match what the partner sends exactly.');
        process.exit(1);
    }

    for (const uri of redirectUris) {
        let parsed: URL;
        try {
            parsed = new URL(uri);
        } catch {
            console.error(`Not a URL: ${uri}`);
            process.exit(1);
        }
        // An authorization code is redeemable for a session, so it must not travel in clear
        // text. localhost is exempt because that is where the bundled test client runs.
        if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
            console.error(`Refusing a non-HTTPS redirect URI: ${uri}`);
            process.exit(1);
        }
    }

    const secret = randomBytes(32).toString('base64url');
    const hash   = await bcrypt.hash(secret, 12);

    await prisma.$executeRaw`
        INSERT INTO oauth_clients (client_id, client_secret_hash, name, redirect_uris)
        VALUES (${clientId}, ${hash}, ${name}, ${redirectUris})
        ON CONFLICT (client_id) DO UPDATE
        SET client_secret_hash = EXCLUDED.client_secret_hash,
            name               = EXCLUDED.name,
            redirect_uris      = EXCLUDED.redirect_uris,
            is_active          = true,
            updated_at         = now()
    `;

    console.log('\n── Partner registered ────────────────────────────────────────────\n');
    console.log(`  client_id:     ${clientId}`);
    console.log(`  client_secret: ${secret}`);
    console.log(`  redirect_uris: ${redirectUris.join('\n                 ')}\n`);
    console.log('The secret is shown once and is not recoverable. Send it to the partner over a');
    console.log('channel you would send a password over — not the same email as the client_id.\n');
}

async function main() {
    const [first, ...rest] = process.argv.slice(2);

    if (!first || rest.length < 2) {
        console.error('Usage: mint-oauth-client.ts <client_id> <name> <redirect_uri...>');
        process.exit(1);
    }

    const [name, ...uris] = rest;
    await mint(first, name, uris);
}

main()
    .catch(err => { console.error(err); process.exit(1); })
    .finally(() => prisma.$disconnect());
