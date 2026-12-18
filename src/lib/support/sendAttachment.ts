import type { RequestHandler, Response } from 'express';
import { pipeline } from 'node:stream/promises';
import { ALLOWED_CONTENT_TYPES, sanitiseFileName } from './attachments';
import { getObject } from './attachmentStorage';

export const privateAttachmentResponse: RequestHandler = (_req, res, next) => {
    res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
    next();
};

type File = { storageKey: string; contentType: string; fileName: string };

/** Serve a private object without forwarding its storage URL, metadata, or credentials. */
export async function sendAttachment(res: Response, file: File): Promise<void> {
    const abort = new AbortController();
    const stop = () => { if (!res.writableFinished) abort.abort(); };
    res.once('close', stop);
    try {
        const { body, length } = await getObject(file.storageKey, abort.signal);
        const type = ALLOWED_CONTENT_TYPES.find(value => value === file.contentType) ?? 'application/octet-stream';
        const disposition = type.startsWith('image/') ? 'inline' : 'attachment';
        const name = Buffer.from(sanitiseFileName(file.fileName)).toString('utf8');
        const encoded = encodeURIComponent(name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
        res.set({
            'Content-Type': type,
            'Content-Disposition': `${disposition}; filename*=UTF-8''${encoded}`,
            'Content-Security-Policy': "sandbox; default-src 'none'",
            'X-Content-Type-Options': 'nosniff',
            'Accept-Ranges': 'none',
        });
        if (length !== undefined) res.set('Content-Length', String(length));
        if (res.req.method === 'HEAD') {
            body.destroy();
            res.end();
            return;
        }
        await pipeline(body, res, { signal: abort.signal });
    } catch (err) {
        if (!res.destroyed && !res.headersSent) throw err;
        res.destroy();
    } finally {
        res.off('close', stop);
    }
}
