import React from 'react';
import { resolve } from 'node:path';
import { normaliseLocale } from '@/lib/i18n/locale';
import { canonicalBrandName } from '@/lib/brand';

// A receipt is a financial record, so it must name the company the customer actually paid.
// Both the visible brand and the PDF's own title and author metadata were literals, so a
// Korean customer downloaded a receipt from a company they had never transacted with.
const BRAND = canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME);
import { Document, Page, View, Text, StyleSheet, Font } from '@react-pdf/renderer';
import { documentText } from '@/lib/i18n/t';

/**
 * Where a receipt sends someone who needs help.
 *
 * This read `crm@myfarebox.com` until 2026-12-10 - myfarebox.com is Mystifly's domain, the
 * flight supplier, so every receipt this platform has ever issued pointed guests at a
 * supplier's inbox rather than ours. Left as a constant because the receipt is the one
 * document a guest keeps, and the address on it should be findable from one place.
 */
const SUPPORT_EMAIL = 'cheapestgo@forhu.ai';

/**
 * The company the customer actually paid, as a financial record has to name it.
 *
 * A receipt carried the brand and one line of small print until 2026-12-10 - no registered
 * address, no tax identification - while the supplier's own invoice for the same booking
 * carried all three. `taxId` comes from the environment and is omitted when unset: a wrong
 * tax number on a receipt is worse than an absent one, and it is not ours to guess.
 */
const registeredAddress = documentText('en')('receipt.registeredAddress');
const SELLER = {
    legalName: 'FORHU Inc.',
    // Confirmed by the business 2026-12-10. The Goshen Land address that appears on the
    // supplier's invoice for CG-EK8YNF is out of date; do not copy it back from there.
    address:   process.env.COMPANY_ADDRESS ?? registeredAddress,
    taxId:     process.env.COMPANY_TAX_ID ?? null,
};

export interface InvoicePdfProps {
    invoiceNumber: string;
    issuedDate: string;
    billedTo: { name: string; email: string };
    isHotel: boolean;
    hotelDetails: {
        propertyName: string;
        roomName: string;
        dates: string;
        nights: number;
        guests: string;
    } | null;
    flightDetails: {
        segments: { airline: string; route: string; date: string }[];
        passengers: { name: string; type: string; ticketNumber: string }[];
    } | null;
    bookingRef: string;
    bookingType: string;
    provider: string;
    formattedTotal: string;
    /**
     * What actually happened to the money.
     *
     * The stamp read PAID unconditionally until 2026-12-10, and nothing in this document
     * or its generator ever looked at a payment. On the day that was found, 18 of the 20
     * bookings on production were cancelled or refunded, and each of them still produced
     * a receipt claiming the full amount had been paid - reachable by anyone holding the
     * booking's UUID, and captioned in our own email as something to put on an expense
     * claim.
     */
    paymentState: PaymentState;
    /** When the money actually moved. Not the booking date, which is what `issuedDate` is. */
    paidOn?: string | null;
    /** What the total is made of. Rendered above it; omitted when there is nothing to split. */
    lines?: Array<{ label: string; amount: string }>;
    /** The language the booking recorded (#247). Absent or unknown renders English. */
    locale?: string | null;
}

export type PaymentState = 'paid' | 'refunded' | 'cancelled' | 'unpaid';

const colors = {
    indigo:     '#4f46e5',
    darkText:   '#1e293b',
    mediumText: '#475569',
    lightText:  '#94a3b8',
    border:     '#e2e8f0',
    bgLight:    '#f8fafc',
    emerald:    '#059669',
    rose:       '#e11d48',
    slate:      '#64748b',
    white:      '#ffffff',
};

/** Stamp wording and colour per state. `label` also retitles the total line. */
const STAMP_COLOUR: Record<PaymentState, string> = {
    paid: colors.emerald, refunded: colors.rose, cancelled: colors.rose, unpaid: colors.slate,
};
const STAMP_KEY: Record<PaymentState, { stamp: string; label: string }> = {
    paid:      { stamp: 'receipt.stampPaid',      label: 'receipt.totalPaid' },
    refunded:  { stamp: 'receipt.stampRefunded',  label: 'receipt.amountRefunded' },
    cancelled: { stamp: 'receipt.stampCancelled', label: 'receipt.amountCharged' },
    unpaid:    { stamp: 'receipt.stampUnpaid',    label: 'receipt.amountDue' },
};

// Static, licensed assets shipped with the server. Lato supplies the peso sign missing from Noto CJK.
const fontDir = resolve('assets/receipt-fonts');
for (const [family, extension] of [['NotoSansCJKkr', 'otf'], ['Lato', 'ttf']]) {
    Font.register({
        family,
        fonts: [
            { src: resolve(fontDir, `${family}-Regular.${extension}`), fontWeight: 400 },
            { src: resolve(fontDir, `${family}-Bold.${extension}`), fontWeight: 700 },
        ],
    });
}

const cjkFonts = ['NotoSansCJKkr', 'Lato'];
const englishFonts = ['Helvetica', ...cjkFonts];

const s = StyleSheet.create({
    page:          { backgroundColor: colors.white, paddingHorizontal: 48, paddingVertical: 40, fontSize: 10, color: colors.mediumText },
    headerRow:     { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', paddingBottom: 20, borderBottomWidth: 1, borderBottomColor: colors.border },
    brand:         { fontSize: 22, fontWeight: 700, color: colors.indigo, letterSpacing: -0.5 },
    tagline:       { fontSize: 8, color: colors.lightText, marginTop: 2 },
    receiptTitle:  { fontSize: 16, fontWeight: 700, color: colors.darkText, textAlign: 'right' as const },
    receiptMeta:   { fontSize: 8, color: colors.lightText, textAlign: 'right' as const, marginTop: 2 },
    section:       { paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: colors.border },
    sectionLabel:  { fontSize: 7, fontWeight: 700, color: colors.lightText, textTransform: 'uppercase' as const, letterSpacing: 1.5, marginBottom: 6 },
    nameText:      { fontSize: 11, fontWeight: 700, color: colors.darkText },
    billedRow:      { flexDirection: 'row', alignItems: 'center', gap: 18 },
    guestDetails:   { flex: 1 },
    emailText:     { fontSize: 9, color: colors.mediumText, marginTop: 2 },
    tableHeaderRow:  { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: colors.border, paddingBottom: 6, marginBottom: 4 },
    tableHeaderCell: { fontSize: 7, fontWeight: 700, color: colors.lightText, textTransform: 'uppercase' as const, letterSpacing: 1 },
    tableRow:        { flexDirection: 'row', paddingVertical: 6, borderBottomWidth: 0.5, borderBottomColor: '#f1f5f9' },
    tableCell:       { fontSize: 9, color: colors.mediumText },
    tableCellBold:   { fontSize: 9, fontWeight: 700, color: colors.darkText },
    hotelPropName:   { fontSize: 11, fontWeight: 700, color: colors.darkText },
    hotelSub:        { fontSize: 9, color: colors.mediumText, marginTop: 2 },
    passengerRow:    { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 3 },
    passengerName:   { flex: 1, paddingRight: 12, fontSize: 9, color: colors.mediumText },
    passengerType:   { fontSize: 8, color: colors.lightText },
    ticketLabel:     { flexShrink: 0, fontSize: 7, fontWeight: 700, color: colors.emerald },
    refRow:   { flexDirection: 'row', gap: 32, paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: colors.border },
    refBlock: {},
    refLabel: { fontSize: 7, fontWeight: 700, color: colors.lightText, textTransform: 'uppercase' as const, letterSpacing: 1, marginBottom: 3 },
    refValue: { fontSize: 9, color: colors.darkText },
    totalRow:   { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 18 },
    totalLabel: { fontSize: 11, fontWeight: 700, color: colors.mediumText },
    totalValue: { fontSize: 20, fontWeight: 700, color: colors.darkText },
    paidStamp: { flexShrink: 0, borderWidth: 2, borderColor: '#10b981', borderRadius: 4, paddingHorizontal: 12, paddingVertical: 4, transform: 'rotate(-12deg)' },
    paidText:  { color: '#10b981', fontSize: 14, fontWeight: 700, letterSpacing: 2 },
    footer:     { marginTop: 16, backgroundColor: colors.bgLight, borderRadius: 8, paddingVertical: 14, paddingHorizontal: 20 },
    footerText: { fontSize: 8, color: colors.lightText, textAlign: 'center' as const },
});

export function InvoicePdfDocument(props: InvoicePdfProps) {
    const { invoiceNumber, issuedDate, billedTo, hotelDetails, flightDetails, bookingRef, bookingType, provider, formattedTotal, paymentState, paidOn, lines, locale } = props;
    const language = normaliseLocale(locale) ?? 'en';
    const t = documentText(language);
    const showHotel  = !!hotelDetails;
    const showFlight = !!flightDetails;

    return (
        <Document title={t('receipt.documentTitle', { brand: BRAND, ref: invoiceNumber })} author={BRAND} language={language}>
            <Page size="A4" style={[s.page, { fontFamily: language === 'en' ? englishFonts : cjkFonts }]}>

                <View style={s.headerRow}>
                    <View>
                        <Text style={s.brand}>{BRAND}</Text>
                        <Text style={s.tagline}>{t('receipt.tagline')}</Text>
                    </View>
                    <View>
                        <Text style={s.receiptTitle}>{t('receipt.title')}</Text>
                        <Text style={s.receiptMeta}>{invoiceNumber}</Text>
                        <Text style={s.receiptMeta}>{t('receipt.issued')}: {issuedDate}</Text>
                    </View>
                </View>

                <View style={[s.section, s.billedRow]} wrap={false}>
                    <View style={s.guestDetails}>
                        <Text style={s.sectionLabel}>{t('receipt.billedTo')}</Text>
                        <Text style={s.nameText}>{billedTo.name || t('common.guest')}</Text>
                        {billedTo.email ? <Text style={s.emailText}>{billedTo.email}</Text> : null}
                    </View>
                    <View style={[s.paidStamp, { borderColor: STAMP_COLOUR[paymentState] }]}>
                        <Text style={[s.paidText, { color: STAMP_COLOUR[paymentState] }]}>{t(STAMP_KEY[paymentState].stamp)}</Text>
                    </View>
                </View>

                {showHotel && hotelDetails && (
                    <View style={s.section}>
                        <Text style={s.sectionLabel}>{t('receipt.hotelAccommodation')}</Text>
                        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                            <View style={{ flex: 1 }}>
                                <Text style={s.hotelPropName}>{hotelDetails.propertyName}</Text>
                                {hotelDetails.roomName ? <Text style={s.hotelSub}>{hotelDetails.roomName}</Text> : null}
                                <Text style={s.hotelSub}>{hotelDetails.dates} · {t(hotelDetails.nights === 1 ? 'common.nightOne' : 'common.nights', { count: hotelDetails.nights })}</Text>
                                <Text style={s.hotelSub}>{hotelDetails.guests}</Text>
                            </View>
                        </View>
                    </View>
                )}

                {showFlight && flightDetails && (
                    <View style={s.section}>
                        <Text style={s.sectionLabel}>{t('receipt.flightItinerary')}</Text>
                        <View style={s.tableHeaderRow}>
                            <Text style={[s.tableHeaderCell, { width: '35%' }]}>{t('receipt.flight')}</Text>
                            <Text style={[s.tableHeaderCell, { width: '35%' }]}>{t('receipt.route')}</Text>
                            <Text style={[s.tableHeaderCell, { width: '30%' }]}>{t('receipt.date')}</Text>
                        </View>
                        {flightDetails.segments.map((seg, i) => (
                            <View key={i} style={s.tableRow}>
                                <Text style={[s.tableCellBold, { width: '35%' }]}>{seg.airline}</Text>
                                <Text style={[s.tableCell, { width: '35%' }]}>{seg.route}</Text>
                                <Text style={[s.tableCell, { width: '30%' }]}>{seg.date}</Text>
                            </View>
                        ))}
                        {flightDetails.passengers.length > 0 && (
                            <View style={{ marginTop: 14 }}>
                                <Text style={s.sectionLabel}>{t('receipt.passengers')}</Text>
                                {flightDetails.passengers.map((p, i) => (
                                    <View key={i} style={s.passengerRow}>
                                        <Text style={s.passengerName}>
                                            {p.name}{' '}<Text style={s.passengerType}>({p.type})</Text>
                                        </Text>
                                        {p.ticketNumber ? <Text style={s.ticketLabel}>{t('receipt.ticket', { number: p.ticketNumber })}</Text> : null}
                                    </View>
                                ))}
                            </View>
                        )}
                    </View>
                )}

                <View style={s.refRow}>
                    <View style={s.refBlock}><Text style={s.refLabel}>{t('receipt.bookingRef')}</Text><Text style={s.refValue}>{bookingRef}</Text></View>
                    <View style={s.refBlock}><Text style={s.refLabel}>{t('receipt.type')}</Text><Text style={s.refValue}>{bookingType}</Text></View>
                    <View style={s.refBlock}><Text style={s.refLabel}>{t('receipt.provider')}</Text><Text style={s.refValue}>{provider}</Text></View>
                </View>

                <View style={s.section}>
                    <Text style={s.sectionLabel}>{t('receipt.paymentDetails')}</Text>
                    <View style={s.tableRow}>
                        <Text style={[s.tableCell, { width: '35%' }]}>{t('receipt.paymentProvider')}</Text>
                        <Text style={[s.tableCellBold, { width: '65%' }]}>Stripe</Text>
                    </View>
                    {paidOn ? (
                        <View style={s.tableRow}>
                            <Text style={[s.tableCell, { width: '35%' }]}>{t('receipt.paidOn')}</Text>
                            <Text style={[s.tableCellBold, { width: '65%' }]}>{paidOn}</Text>
                        </View>
                    ) : null}
                </View>

                {(lines ?? []).map((line) => (
                    <View key={line.label} style={s.tableRow}>
                        <Text style={[s.tableCell, { width: '65%' }]}>{line.label}</Text>
                        <Text style={[s.tableCellBold, { width: '35%', textAlign: 'right' }]}>{line.amount}</Text>
                    </View>
                ))}

                <View style={s.totalRow}>
                    <Text style={s.totalLabel}>{t(STAMP_KEY[paymentState].label)}</Text>
                    <Text style={s.totalValue}>{formattedTotal}</Text>
                </View>

                <View style={s.footer}>
                    <Text style={s.footerText}>
                        {t('receipt.thanks', { brand: BRAND, email: SUPPORT_EMAIL })}
                    </Text>
                    <Text style={[s.footerText, { marginTop: 6 }]}>
                        {SELLER.legalName} · {SELLER.address === registeredAddress ? t('receipt.registeredAddress') : SELLER.address}
                    </Text>
                    {SELLER.taxId ? (
                        <Text style={[s.footerText, { marginTop: 2 }]}>{t('receipt.taxId', { id: SELLER.taxId })}</Text>
                    ) : null}
                    <Text style={[s.footerText, { marginTop: 4, opacity: 0.6 }]}>
                        {/* The operating entity, confirmed 2026-09-18: FORHU Inc., which is
                            what the storefront footer, all four legal pages and the
                            TravelgateX contract name. This line previously read "a trading
                            name of CheapestGo Travel Services" — a company that appears
                            nowhere else in any of the three codebases. */}
                        {t('receipt.tradingName', { brand: BRAND, entity: SELLER.legalName })}
                    </Text>
                </View>

            </Page>
        </Document>
    );
}
