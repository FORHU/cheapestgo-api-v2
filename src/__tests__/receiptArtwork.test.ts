import { readFile } from 'node:fs/promises';
import { renderToBuffer } from '@react-pdf/renderer';
import { describe, expect, it, vi } from 'vitest';
import { InvoicePdfDocument, type InvoicePdfProps } from '@/components/InvoicePdfDocument';
import { receiptLogo, hotelPhotoUrl, airlineLogoUrl } from '@/lib/receipts/artwork';
import { pdfImage } from '@/lib/receipts/bookingPhotos';
import { communication } from '@/services/adminOperations.service';

describe('booking receipt artwork', () => {
    it.each(['CheapestGo', 'AirangGo'] as const)('shows the %s wordmark and booked item inside the staff preview sandbox', async brand => {
        const wordmark = (await readFile(receiptLogo(brand).file)).toString('base64');
        for (const template of ['hotel-confirmation', 'flight-confirmation'] as const) {
            const { html } = await communication(template, 'en', brand);
            expect(html).toContain(`src="data:image/png;base64,${wordmark}"`);
            const sources = [...html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)].map(match => match[1]);
            expect(sources).toHaveLength(2);
            expect(sources.every(src => src.startsWith('data:image/'))).toBe(true);
            expect(html).toContain(template === 'hotel-confirmation' ? 'Sample hotel' : 'MNL → ICN');
        }
    });

    it('selects a hotel photo or airline only from usable booking information', () => {
        expect(hotelPhotoUrl('https://cdn.worldota.net/t/{size}/booked.jpg')).toBe('https://cdn.worldota.net/t/640x400/booked.jpg');
        expect(hotelPhotoUrl('unknown')).toBeNull();
        expect(airlineLogoUrl('Philippine Airlines', 'PR 468')).toContain('/PR.png');
        expect(airlineLogoUrl('Philippine Airlines')).toBeNull();
    });

    it('skips downloading an unsupported PDF image host', async () => {
        const fetcher = vi.spyOn(globalThis, 'fetch');
        try {
            expect(await pdfImage('https://example.org/photo.jpg')).toBeUndefined();
            expect(fetcher).not.toHaveBeenCalled();
        } finally { fetcher.mockRestore(); }
    });

    it.each(['hotel', 'flight'])('embeds both wordmark and booked %s artwork into the PDF', async type => {
        const isHotel = type === 'hotel';
        const props: InvoicePdfProps = {
            brand: isHotel ? 'CheapestGo' : 'AirangGo', bookingRef: 'SAMPLE', bookingType: type,
            invoiceNumber: 'INV-PREVIEW', issuedDate: 'June 4, 2030', billedTo: { name: 'Sample guest', email: '' },
            isHotel, hotelDetails: isHotel ? {
                propertyName: 'Sample hotel', roomName: 'Twin', dates: 'June 4 – June 6', nights: 2, guests: '2 adults',
                photo: await readFile('data/receipts/preview-hotel.jpg'),
            } : null,
            flightDetails: isHotel ? null : {
                segments: [{ airline: 'Philippine Airlines PR 468', route: 'MNL → ICN', date: 'June 4, 2030', logo: await readFile('data/receipts/preview-pr.png') }],
                passengers: [{ name: 'Sample passenger', type: 'ADT', ticketNumber: '' }],
            },
            provider: 'Sample', formattedTotal: '$240.00', paymentState: 'paid', currencyCode: 'USD',
        };
        const pdf = await renderToBuffer(InvoicePdfDocument(props));
        const document = pdf.toString('latin1');
        expect(document).toContain('%PDF-');
        // An RGBA logo also creates a grayscale mask. Count the colour image objects only.
        const images = document.match(/\d+ 0 obj\s*<<(?:(?!endobj)[\s\S])*?\/Subtype \/Image(?:(?!endobj)[\s\S])*?stream/g) ?? [];
        expect(images.filter(image => !image.includes('/DeviceGray')).length).toBeGreaterThanOrEqual(2);
    });
});
