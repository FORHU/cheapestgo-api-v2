import React from 'react';
import { readFileSync } from 'node:fs';
import { receiptLogo } from '@/lib/receipts/artwork';
import { Document, Page, View, Text, Image, StyleSheet } from '@react-pdf/renderer';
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
 * **The registered address was removed on 2026-12-14, by decision.** It had been added on
 * 2026-12-10 for the opposite reason - a receipt carried the brand and one line of small print
 * and nothing else, while the supplier's invoice for the same booking carried a name, an
 * address and a tax number. It came out again when the same New York address was removed from
 * the storefront footer and the legal pages: the site now names the entity and no more, and a
 * receipt saying more than the site did was the inconsistency being closed.
 *
 * Worth knowing if it is ever reinstated: an invoice is usually held to a stricter standard
 * than a web page on naming the seller, and `COMPANY_ADDRESS` was the way in. That variable is
 * no longer read anywhere.
 *
 * `taxId` stays. It comes from the environment and is omitted when unset: a wrong tax number
 * on a receipt is worse than an absent one, and it is not ours to guess.
 */
const SELLER = {
    legalName: 'FORHU Inc.',
    taxId:     process.env.COMPANY_TAX_ID ?? null,
};

export interface InvoicePdfProps {
    brand?: string | null;
    invoiceNumber: string;
    issuedDate: string;
    billedTo: { name: string; email: string };
    isHotel: boolean;
    hotelDetails: {
        photo?: Buffer;
        propertyName: string;
        roomName: string;
        dates: string;
        nights: number;
        guests: string;
    } | null;
    flightDetails: {
        segments: { airline: string; route: string; date: string; logo?: Buffer }[];
        passengers: { name: string; type: string; ticketNumber: string }[];
    } | null;
    /** A golf tee time. Hotel and flight leave it out. */
    golfDetails?: {
        photo?: Buffer;
        courseName: string;
        place: string;
        /** Date and time on the course's clock, with the zone named. */
        teeTime: string;
        players: string;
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
    /** ISO 4217, printed beside the amount. A bare dollar sign is four currencies in this market. */
    currencyCode: string;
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

const s = StyleSheet.create({
    page:          { fontFamily: 'Helvetica', backgroundColor: colors.white, paddingHorizontal: 48, paddingVertical: 40, fontSize: 10, color: colors.mediumText },
    headerRow:     { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', paddingBottom: 20, borderBottomWidth: 1, borderBottomColor: colors.border },
    propertyPhoto: { width: 124, height: 76, objectFit: 'cover', borderRadius: 5, marginRight: 14 },
    carrierLogo:   { width: 22, height: 22, objectFit: 'contain', marginRight: 6 },
    tagline:       { fontSize: 8, color: colors.lightText, marginTop: 2 },
    receiptTitle:  { fontSize: 16, fontFamily: 'Helvetica-Bold', color: colors.darkText, textAlign: 'right' as const },
    receiptMeta:   { fontSize: 8, color: colors.lightText, textAlign: 'right' as const, marginTop: 2 },
    section:       { paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: colors.border },
    sectionLabel:  { fontSize: 7, fontFamily: 'Helvetica-Bold', color: colors.lightText, textTransform: 'uppercase' as const, letterSpacing: 1.5, marginBottom: 6 },
    nameText:      { fontSize: 11, fontFamily: 'Helvetica-Bold', color: colors.darkText },
    emailText:     { fontSize: 9, color: colors.mediumText, marginTop: 2 },
    tableHeaderRow:  { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: colors.border, paddingBottom: 6, marginBottom: 4 },
    tableHeaderCell: { fontSize: 7, fontFamily: 'Helvetica-Bold', color: colors.lightText, textTransform: 'uppercase' as const, letterSpacing: 1 },
    tableRow:        { flexDirection: 'row', paddingVertical: 6, borderBottomWidth: 0.5, borderBottomColor: '#f1f5f9' },
    tableCell:       { fontSize: 9, color: colors.mediumText },
    tableCellBold:   { fontSize: 9, fontFamily: 'Helvetica-Bold', color: colors.darkText },
    hotelPropName:   { fontSize: 11, fontFamily: 'Helvetica-Bold', color: colors.darkText },
    hotelSub:        { fontSize: 9, color: colors.mediumText, marginTop: 2 },
    passengerRow:    { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 3 },
    passengerName:   { fontSize: 9, color: colors.mediumText },
    passengerType:   { fontSize: 8, color: colors.lightText },
    ticketLabel:     { fontSize: 7, fontFamily: 'Helvetica-Bold', color: colors.emerald },
    refRow:   { flexDirection: 'row', gap: 32, paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: colors.border },
    refBlock: {},
    refLabel: { fontSize: 7, fontFamily: 'Helvetica-Bold', color: colors.lightText, textTransform: 'uppercase' as const, letterSpacing: 1, marginBottom: 3 },
    refValue: { fontSize: 9, color: colors.darkText },
    totalRow:   { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 18 },
    totalLabel: { fontSize: 11, fontFamily: 'Helvetica-Bold', color: colors.mediumText },
    totalValue: { fontSize: 20, fontFamily: 'Helvetica-Bold', color: colors.darkText },
    paidStamp: { position: 'absolute', top: 140, right: 48, borderWidth: 2, borderColor: '#10b981', borderRadius: 4, paddingHorizontal: 12, paddingVertical: 4, transform: 'rotate(-12deg)' },
    paidText:  { color: '#10b981', fontSize: 14, fontFamily: 'Helvetica-Bold', letterSpacing: 2 },
    footer:     { marginTop: 16, backgroundColor: colors.bgLight, borderRadius: 8, paddingVertical: 14, paddingHorizontal: 20 },
    footerText: { fontSize: 8, color: colors.lightText, textAlign: 'center' as const },
    footerEmail: { fontSize: 8, color: colors.indigo },
});

export function InvoicePdfDocument(props: InvoicePdfProps) {
    const { invoiceNumber, issuedDate, billedTo, hotelDetails, flightDetails, bookingRef, bookingType, provider, formattedTotal, paymentState, currencyCode, paidOn, lines, locale } = props;
    const t = documentText(locale);
    const logo = receiptLogo(props.brand);
    const showHotel  = !!hotelDetails;
    const showFlight = !!flightDetails;
    const golfDetails = props.golfDetails ?? null;

    return (
        <Document title={`${logo.brand} Receipt ${invoiceNumber}`} author={logo.brand}>
            <Page size="A4" style={s.page}>

                <View style={s.headerRow}>
                    <View>
                        <Image src={readFileSync(logo.file)} style={{ width: logo.width * 0.78, height: 25 }} />
                        <Text style={s.tagline}>{t('receipt.tagline')}</Text>
                    </View>
                    <View>
                        <Text style={s.receiptTitle}>{t('receipt.title')}</Text>
                        <Text style={s.receiptMeta}>{invoiceNumber}</Text>
                        <Text style={s.receiptMeta}>Issued: {issuedDate}</Text>
                    </View>
                </View>

                <View style={[s.paidStamp, { borderColor: STAMP_COLOUR[paymentState] }]}>
                    <Text style={[s.paidText, { color: STAMP_COLOUR[paymentState] }]}>{t(STAMP_KEY[paymentState].stamp)}</Text>
                </View>

                <View style={s.section}>
                    <Text style={s.sectionLabel}>{t('receipt.billedTo')}</Text>
                    <Text style={s.nameText}>{billedTo.name || 'Guest'}</Text>
                    {billedTo.email ? <Text style={s.emailText}>{billedTo.email}</Text> : null}
                </View>

                {showHotel && hotelDetails && (
                    <View style={s.section}>
                        <Text style={s.sectionLabel}>{t('receipt.hotelAccommodation')}</Text>
                        <View wrap={false} style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: colors.bgLight, padding: 10, borderRadius: 6 }}>
                            {hotelDetails.photo && <Image src={hotelDetails.photo} style={s.propertyPhoto} />}
                            <View style={{ flex: 1 }}>
                                <Text style={s.hotelPropName}>{hotelDetails.propertyName}</Text>
                                {hotelDetails.roomName ? <Text style={s.hotelSub}>{hotelDetails.roomName}</Text> : null}
                                <Text style={s.hotelSub}>{hotelDetails.dates} · {hotelDetails.nights} night{hotelDetails.nights !== 1 ? 's' : ''}</Text>
                                <Text style={s.hotelSub}>{hotelDetails.guests}</Text>
                            </View>
                        </View>
                    </View>
                )}

                {golfDetails && (
                    <View style={s.section}>
                        <Text style={s.sectionLabel}>{t('receipt.golfTeeTime')}</Text>
                        <View wrap={false} style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: colors.bgLight, padding: 10, borderRadius: 6 }}>
                            {golfDetails.photo && <Image src={golfDetails.photo} style={s.propertyPhoto} />}
                            <View style={{ flex: 1 }}>
                                <Text style={s.hotelPropName}>{golfDetails.courseName}</Text>
                                <Text style={s.hotelSub}>{golfDetails.place}</Text>
                                <Text style={s.hotelSub}>{golfDetails.teeTime}</Text>
                                <Text style={s.hotelSub}>{golfDetails.players}</Text>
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
                            <View key={i} wrap={false} style={[s.tableRow, { alignItems: 'center', backgroundColor: colors.bgLight, paddingHorizontal: 6 }]}>
                                <View style={{ width: '35%', flexDirection: 'row', alignItems: 'center' }}>
                                    {seg.logo && <Image src={seg.logo} style={s.carrierLogo} />}
                                    <Text style={[s.tableCellBold, { flexShrink: 1 }]}>{seg.airline}</Text>
                                </View>
                                <Text style={[s.tableCellBold, { width: '35%' }]}>{seg.route.replace(' → ', '  -  ')}</Text>
                                <Text style={[s.tableCell, { width: '30%' }]}>{seg.date}</Text>
                            </View>
                        ))}
                        {flightDetails.passengers.length > 0 && (
                            <View style={{ marginTop: 14 }}>
                                <Text style={s.sectionLabel}>{t('receipt.passengers')}</Text>
                                {flightDetails.passengers.map((p, i) => (
                                    <View key={i} style={s.passengerRow}>
                                        <View style={{ flexDirection: 'row', gap: 6 }}>
                                            <Text style={s.passengerName}>{p.name}</Text>
                                            <Text style={s.passengerType}>({p.type})</Text>
                                        </View>
                                        {p.ticketNumber ? <Text style={s.ticketLabel}>E-TKT: {p.ticketNumber}</Text> : null}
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
                    <Text style={s.totalValue}>{formattedTotal} {currencyCode}</Text>
                </View>

                <View style={s.footer}>
                    <Text style={s.footerText}>
                        Thank you for booking with {logo.brand}. For support, contact{' '}
                        <Text style={s.footerEmail}>{SUPPORT_EMAIL}</Text>
                    </Text>
                    <Text style={[s.footerText, { marginTop: 6 }]}>
                        {SELLER.legalName}
                    </Text>
                    {SELLER.taxId ? (
                        <Text style={[s.footerText, { marginTop: 2 }]}>Tax identification number: {SELLER.taxId}</Text>
                    ) : null}
                    <Text style={[s.footerText, { marginTop: 4, opacity: 0.6 }]}>
                        {/* The operating entity, confirmed 2026-09-18: FORHU Inc., which is
                            what the storefront footer, all four legal pages and the
                            TravelgateX contract name. This line previously read "a trading
                            name of CheapestGo Travel Services" — a company that appears
                            nowhere else in any of the three codebases. */}
                        {logo.brand} is a trading name of FORHU Inc.
                    </Text>
                </View>

            </Page>
        </Document>
    );
}
