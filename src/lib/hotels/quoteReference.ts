import { canonicalBrandName } from '@/lib/brand';

export function hotelPricingBrand() {
    return canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME);
}

// Suppliers can reissue the same token. Keep distinct quote rows for each brand and
// pricing policy while preserving the provider prefix used by existing clients.
export function hotelQuoteReference(supplierRef: string, enabled: boolean) {
    return supplierRef + '~cg-quote:' + hotelPricingBrand() + ':' + (enabled ? '1' : '0');
}

const policySuffix = /~cg-quote:([^:~]+):[01]$/;

export function supplierQuoteReference(reference: string) {
    return reference.replace(policySuffix, '');
}

export function quoteBelongsToStorefront(reference: string) {
    const brand = reference.match(policySuffix)?.[1];
    return !brand || brand === hotelPricingBrand();
}
