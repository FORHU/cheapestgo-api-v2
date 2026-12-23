/**
 * Authenticated encryption for values that leave the process and must come back unchanged and
 * unread: the SHOPRO sign-in's browser cookie, and the SHOPRO refresh token held in Redis.
 *
 * AES-256-GCM, so a value that was altered fails to open rather than opening as something else.
 * The key is derived from `JWT_SECRET` with HKDF and a label per use, so it needs no new
 * setting, and a value sealed for one purpose cannot be opened as another: the cookie key and
 * the refresh-token key are different keys.
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'crypto';
import { config } from '@/config';

const keys = new Map<string, Buffer>();

function keyFor(purpose: string): Buffer {
    let key = keys.get(purpose);
    if (!key) {
        key = Buffer.from(hkdfSync('sha256', config.JWT_SECRET, 'cheapestgo-sealed-v1', purpose, 32));
        keys.set(purpose, key);
    }
    return key;
}

/** `iv.tag.ciphertext`, each base64url. */
export function seal(purpose: string, value: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', keyFor(purpose), iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), body].map(b => b.toString('base64url')).join('.');
}

/** The sealed value, or null if it is malformed, altered, or sealed for another purpose. */
export function unseal<T>(purpose: string, sealed: unknown): T | null {
    if (typeof sealed !== 'string') return null;
    const parts = sealed.split('.');
    if (parts.length !== 3) return null;
    try {
        const [iv, tag, body] = parts.map(p => Buffer.from(p, 'base64url'));
        if (iv.length !== 12 || tag.length !== 16) return null;
        const decipher = createDecipheriv('aes-256-gcm', keyFor(purpose), iv);
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
        return JSON.parse(plain) as T;
    } catch {
        return null;
    }
}
