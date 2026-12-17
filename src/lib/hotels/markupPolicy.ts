import { prisma } from '@/lib/prisma';
import { hotelPricingBrand } from './quoteReference';

export const markupBrands = ['CheapestGo', 'AirangGo'] as const;

export async function hotelMarkupEnabled(brand = hotelPricingBrand()) {
    const setting = await prisma.hotel_markup_settings.findUnique({ where: { brand } });
    return setting?.enabled ?? true;
}
