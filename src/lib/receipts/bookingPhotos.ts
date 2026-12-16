import { prisma } from '@/lib/prisma';
import { hotelPhotoUrl } from './artwork';

export async function bookedHotelPhoto(saved: unknown, hotelCode?: string | null) {
    const snapshot = hotelPhotoUrl(saved);
    if (snapshot || !hotelCode) return snapshot;
    try {
        const hotel = await prisma.hotel_content.findUnique({ where: { hotel_id: hotelCode }, select: { images: true } });
        return hotel?.images?.map(hotelPhotoUrl).find(Boolean) ?? null;
    } catch { return null; }
}

// Only these public image services are fetched by the API when building a PDF.
// Other suppliers' HTTPS photos can still be displayed directly by email clients.
const IMAGE_HOSTS = new Set(['cdn.worldota.net', 'photos.hotelbeds.com', 'images.trvl-media.com', 'pics.avs.io']);
const MAX_BYTES = 2 * 1024 * 1024;

export async function pdfImage(src: string | null): Promise<Buffer | undefined> {
    if (!src) return;
    try {
        const url = new URL(src);
        if (url.protocol !== 'https:' || url.port || url.username || url.password || !IMAGE_HOSTS.has(url.hostname)) return;
        const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(2500) });
        if (!response.ok || Number(response.headers.get('content-length')) > MAX_BYTES) {
            await response.body?.cancel();
            return;
        }
        if (!response.body) return;
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let length = 0;
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            length += value.length;
            if (length > MAX_BYTES) { await reader.cancel(); return; }
            chunks.push(value);
        }
        const bytes = Buffer.concat(chunks);
        if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
            bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return bytes;
    } catch { /* A missing supplier image must not prevent a guest receiving their receipt. */ }
}
