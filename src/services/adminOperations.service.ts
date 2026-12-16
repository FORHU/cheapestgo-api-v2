import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { receiptLogo, airlineLogoUrl } from '@/lib/receipts/artwork';
import { config } from '@/config';
import { type StaffBrand } from '@/lib/admin/staffBrand';
import { AppError } from '@/middleware/error.middleware';
import { canonicalBrandName, fromNoReply } from '@/lib/brand';
import { mailConfigured, mailTransport } from '@/lib/email/mailer';
import {
    buildHotelConfirmationHtml,
    buildHotelCancellationHtml,
    buildFlightConfirmationHtml,
} from '@/lib/email/templates';
import { getDuffelBalances } from '@/lib/flights/duffel';
import { schedule, lastScheduled } from '@/lib/monitoring/schedule';
import { localTelemetry, telemetryForBrand } from '@/lib/monitoring/local';
import {
    deviceVersions,
    jobHistory,
    latestSupplierCalls,
    publicSettings,
    recentReviews,
} from '@/repositories/adminOperations.repository';

export async function reviews(before?: bigint) {
    const rows = await recentReviews(before);
    return {
        rows: rows
            .slice(0, 50)
            .map(({ id, score, ...review }) => ({ ...review, id: String(id), score: score?.toString() ?? null })),
        next: rows.length > 50 ? String(rows[49].id) : null,
    };
}

function sourceCalls(brand: StaffBrand, provider?: string) {
    const store = telemetryForBrand(brand);
    if (brand !== 'All' && (!store || canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME) !== brand)) {
        throw new AppError(503, `Supplier activity for ${brand} is unavailable on this API.`, 'BRAND_SOURCE_UNAVAILABLE');
    }
    return store?.supplierCalls(provider);
}

export async function supplierHealth(brand: StaffBrand = 'All') {
    return { recentCalls: sourceCalls(brand), calls: brand === 'All' ? await latestSupplierCalls() : [] };
}

export async function travelgatex(brand: StaffBrand = 'All') {
    return {
        configured: Boolean(config.TRAVELGATEX_API_KEY),
        context: process.env.TRAVELGATEX_CONTEXT || 'OTV',
        recentCalls: sourceCalls(brand, 'travelgatex'),
        calls: brand === 'All' ? await latestSupplierCalls('travelgatex') : [],
    };
}

export async function duffel(brand: StaffBrand = 'All') {
    const token = config.DUFFEL_ACCESS_TOKEN;
    const recentCalls = sourceCalls(brand, 'duffel');
    const [calls, balances] = await Promise.all([
        brand === 'All' ? latestSupplierCalls('duffel') : [],
        token ? getDuffelBalances(token, false, AbortSignal.timeout(4000)).catch(() => null) : null,
    ]);
    return { configured: Boolean(token), balances, calls, recentCalls };
}

export async function mobile() {
    const groups = await deviceVersions();
    return {
        versions: groups.map((g) => ({
            platform: g.platform,
            version: g.app_version,
            devices: g._count.id,
            last: g._max.updated_at,
        })),
    };
}

export async function scheduledJobs() {
    const history = await jobHistory();
    const asOf = Date.now() - 120_000;
    return schedule().map((job) => {
        const saved = history.find((row) => row.endpoint === job.endpoint);
        return {
            ...job,
            expected: lastScheduled(job.schedule, asOf),
            last: localTelemetry ? localTelemetry.lastJob(job.endpoint, saved) : (saved ?? null),
        };
    });
}

export async function settings() {
    const values = Object.fromEntries((await publicSettings()).map((row) => [row.key, row.value]));
    return {
        brand: canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME),
        sender: fromNoReply(),
        maintenance: values.stays_maintenance === true || values.stays_maintenance === 'true',
        supplierStatus: typeof values.stays_health_status === 'string' ? values.stays_health_status : null,
        checked: typeof values.stays_health_checked_at === 'string' ? values.stays_health_checked_at : null,
    };
}

export const emailTemplates = ['hotel-confirmation', 'hotel-cancellation', 'flight-confirmation'] as const;
export async function communication(template: (typeof emailTemplates)[number], locale: string, scope: StaffBrand = 'All') {
    const logo = receiptLogo(scope === 'All' ? undefined : scope);
    const samplePhoto = 'https://example.invalid/preview-hotel.jpg';
    const stay = {
        bookingRef: 'PREVIEW',
        guestName: 'Sample guest',
        brand: logo.brand,
        propertyName: 'Sample hotel',
        propertyImage: samplePhoto,
        propertyAddress: 'Seoul, South Korea',
        roomName: 'Twin',
        checkIn: '2030-06-04',
        checkOut: '2030-06-06',
        nights: 2,
        totalPrice: 240,
        currency: 'USD',
        locale,
    };
    let html: string;
    switch (template) {
        case 'hotel-confirmation':
            html = buildHotelConfirmationHtml({ ...stay, policyText: 'Sample cancellation policy' });
            break;
        case 'hotel-cancellation':
            html = buildHotelCancellationHtml({ ...stay, refundAmount: 240, penaltyAmount: 0, outcome: 'refunded' });
            break;
        case 'flight-confirmation':
            html = buildFlightConfirmationHtml({
                brand: logo.brand,
                bookingId: 'PREVIEW',
                pnr: 'SAMPLE',
                passengerName: 'Sample passenger',
                segments: [{ airline: 'Philippine Airlines', flightNumber: 'PR 468', origin: 'MNL', destination: 'ICN', departure: '2030-06-04T05:10:00Z', arrival: '2030-06-04T09:25:00Z' }],
                totalPrice: 240,
                currency: 'USD',
            });
            break;
    }
    // Staff previews run in an iframe that allows only inline images. Only fixture
    // files are substituted here. Customer emails retain their hosted image URLs.
    const assets = [{ url: logo.url, path: logo.file, mime: 'image/png' }];
    if (template === 'hotel-confirmation') assets.push({ url: samplePhoto, path: join(process.cwd(), 'data/receipts/preview-hotel.jpg'), mime: 'image/jpeg' });
    if (template === 'flight-confirmation') assets.push({ url: airlineLogoUrl('PR')!, path: join(process.cwd(), 'data/receipts/preview-pr.png'), mime: 'image/png' });
    for (const asset of assets) {
        const bytes = await readFile(asset.path);
        html = html.replace(`src="${asset.url}"`, `src="data:${asset.mime};base64,${bytes.toString('base64')}"`);
    }
    return { transport: mailTransport(), configured: mailConfigured(), html };
}
