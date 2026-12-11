/**
 * The confirmation emails, as pure functions.
 *
 * No database, no network, and deliberately no `@/config` — importing that validates the
 * whole environment and exits the process when a database URL is missing, which would make
 * rendering a template in a test or a preview script impossible. A template takes what it is
 * told and returns HTML, so it can be eyeballed without sending anything to a real address.
 *
 * Every value that reaches the markup is escaped. These templates carry a guest's own name,
 * a property name straight from a supplier feed and free-text special requests, none of which
 * is ours to trust, and an email client renders HTML.
 */

import { escapeHtml } from '@/lib/html';
import { canonicalBrandName } from '@/lib/brand';
import { boardLabel } from '@/lib/hotels/property';
import { documentText } from '@/lib/i18n/t';

const BRAND = canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME);

/**
 * Where the links in an email point.
 *
 * A localhost URL in a real email is a dead link, so a development SITE_URL falls back to the
 * public site: the mail is worth nothing to the recipient if "Manage my booking" does not open.
 */
function siteUrl(): string {
    const configured = process.env.SITE_URL ?? 'http://localhost:3000';
    return /localhost|127\.0\.0\.1/.test(configured) ? 'https://cheapestgo.com' : configured;
}

/**
 * Deliberately a hosted URL rather than an inlined `data:` URI: Gmail does not render base64
 * images in HTML mail at all, and a large inlined image pushes the message past Gmail's ~102KB
 * clipping threshold. (v1 learned both of these the hard way.)
 */
/**
 * Named per brand, because the file is per brand.
 *
 * This returned `/cheapestgo-favico.png` unconditionally, and app-v2's `public/` has never
 * held that file - it lives in v1's. It therefore worked only while the apex served v1, and
 * 404'd on both storefronts from the cutover on 2026-11-19. Nothing noticed, because nothing
 * fetches what an email points at. `emailAssets.test.ts` in app-v2 now asserts each of these
 * exists on disk.
 */
const BRAND_ICONS: Record<string, string> = {
    CheapestGo: 'cheapestgo-favico.png',
    AirangGo:   'Airang_Fav.png',
};

function brandIconUrl(): string {
    return `${siteUrl()}/${BRAND_ICONS[BRAND] ?? BRAND_ICONS.CheapestGo}`;
}

/** Intl tags for the locales the document catalogue covers. */
const INTL: Record<string, string> = { en: 'en-US', ko: 'ko-KR', ja: 'ja-JP', zh: 'zh-CN' };
const intlTag = (locale?: string | null) => (locale && INTL[locale]) || INTL.en;

/**
 * An amount, with the currency named after it.
 *
 * The symbol is kept and the code added, rather than the code replacing the symbol. `₱` is
 * uniquely the Philippine peso and reads better than `PHP`; `$` is four currencies in this
 * market and a guest in Jakarta reading a USD charge cannot tell which. Appending covers the
 * ambiguous case without making the unambiguous one worse (#250), and matches the receipt.
 */
function money(amount: number, currency: string, locale?: string | null): string {
    const code = (currency || 'PHP').toUpperCase();
    try {
        const shown = new Intl.NumberFormat(intlTag(locale), { style: 'currency', currency: code }).format(amount);
        // A symbol that already carries letters — `US$`, `JP¥`, `PHP` — is unambiguous on its
        // own, and appending the code reads as a stutter: `US$313.19 USD`. Only a bare symbol
        // like `$` or `₱` needs naming, and `₱` is kept because it reads better than `PHP`.
        return /[A-Za-z]/.test(shown) ? shown : `${shown} ${code}`;
    } catch {
        return `${code} ${amount.toFixed(2)}`;
    }
}

function longDate(value: string | Date, locale?: string | null): string {
    try {
        const d = value instanceof Date ? value : new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value);
        if (isNaN(d.getTime())) return String(value);
        return d.toLocaleDateString(intlTag(locale), { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' });
    } catch {
        return String(value);
    }
}

/**
 * A departure or arrival, in the airport's own local time.
 *
 * Read in UTC on purpose. Airlines quote a flight in local wall-clock time with no zone —
 * "departs 22:11" — and `insertFlightSegments` stores exactly that string in a `timestamptz`
 * column, so Postgres tags it `+00`. Reading it back in UTC recovers the wall clock the
 * traveller was shown; reading it in whatever zone the process happens to run in shifts it by
 * that offset. The production container runs UTC, which made this right by accident there and
 * eight hours wrong everywhere else — including in every local test of this email.
 */
function dateTime(value: string | Date): string {
    try {
        const d = value instanceof Date ? value : new Date(value);
        if (isNaN(d.getTime())) return String(value);
        return d.toLocaleString('en-GB', {
            day: 'numeric', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
        });
    } catch {
        return String(value);
    }
}

// ─── Shared chrome ────────────────────────────────────────────────────────────

/** The masthead, wordmark and outer table every email shares. */
function shell(p: { preheader: string; greetingName: string; panels: string; footerNote: string; locale?: string | null }): string {
    const t = documentText(p.locale);
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(BRAND)}</title>
<style>
  @media only screen and (max-width: 620px) {
    .container { width: 100% !important; }
    .px { padding-left: 20px !important; padding-right: 20px !important; }
    .stack { display: block !important; width: 100% !important; }
    .stack-pad { padding: 0 0 18px 0 !important; }
    .col2 { display: block !important; width: 100% !important; padding: 0 0 18px 0 !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background-color:#eef2f7;">
<span style="display:none;font-size:1px;color:#eef2f7;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;">${escapeHtml(p.preheader)}</span>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#eef2f7;">
<tr><td align="center" style="padding:20px 12px 32px 12px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" class="container" style="width:600px;max-width:600px;">

  <tr><td class="px" style="padding:8px 4px 14px 4px;font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
      <tr>
        <td align="left">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
            <td style="padding-right:9px;line-height:0;"><img src="${brandIconUrl()}" width="26" height="26" alt="${escapeHtml(BRAND)}" style="display:block;width:26px;height:26px;border:0;border-radius:13px;"></td>
            <td style="font-family:Arial,Helvetica,sans-serif;font-size:18px;font-weight:bold;color:#0f172a;letter-spacing:-0.4px;">${escapeHtml(BRAND)}</td>
          </tr></table>
        </td>
        <td align="right" style="font-size:15px;font-weight:bold;color:#0f172a;letter-spacing:-0.2px;">${escapeHtml(t('common.greeting', { name: p.greetingName }))}</td>
      </tr>
    </table>
  </td></tr>

${p.panels}

  <tr><td class="px" style="padding:16px 8px 8px 8px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:19px;color:#94a3b8;">
    ${escapeHtml(p.footerNote)}<br>
    ${escapeHtml(t('footer.rights', { year: new Date().getFullYear(), brand: BRAND }))}<br>
    <a href="${siteUrl()}/account" style="color:#64748b;text-decoration:underline;">${escapeHtml(t('footer.emailPrefs'))}</a>
  </td></tr>

</table>
</td></tr>
</table>
</body>
</html>`;
}

function panel(inner: string): string {
    return `  <tr><td style="padding:0 0 12px 0;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#ffffff;border:1px solid #e2e8f0;border-radius:18px;">
${inner}
    </table>
  </td></tr>`;
}

/** A label/value table. Values are pre-escaped by the caller so a row can carry markup. */
function rows(pairs: Array<[string, string] | null>): string {
    const kept = pairs.filter((r): r is [string, string] => !!r && r[1] !== '');
    return kept.map(([label, value], i) => {
        const border = i === 0 ? '' : 'border-top:1px solid #eef2f7;';
        return `          <tr>
            <td style="padding:14px 0;${border}color:#64748b;">${escapeHtml(label)}</td>
            <td align="right" style="padding:14px 0;${border}color:#0f172a;font-weight:bold;">${value}</td>
          </tr>`;
    }).join('\n');
}

function firstNameOf(fullName: string): string {
    return (fullName || '').trim().split(/\s+/)[0] || 'there';
}

// ─── Hotel confirmation ───────────────────────────────────────────────────────

export interface HotelConfirmationParams {
    /** The customer-facing reference, e.g. `FORHU-…`. */
    bookingRef:   string;
    /** The row's UUID — what the self-service links address (ADR-0027). */
    bookingDbId?: string | null;
    guestName:    string;
    propertyName: string;
    propertyImage?: string | null;
    propertyAddress?: string | null;
    roomName:     string;
    checkIn:      string;
    checkOut:     string;
    nights:       number;
    adults?:      number;
    children?:    number;
    totalPrice:   number;
    currency:     string;
    /** Credit already netted out of `totalPrice`, shown as its own line. */
    discountAmount?: number;
    /** What the recorded terms say, in a sentence. */
    policyText:   string;
    specialRequests?: string | null;
    /**
     * The supplier's own reservation number.
     *
     * The property holds the booking under this and nothing else; our reference means nothing
     * at their front desk. CG-EK8YNF reached a guest checking in the next day carrying only
     * ours, which proves he paid us but not that a room is held for him.
     */
    supplierReference?: string | null;
    propertyPhone?:     string | null;
    /** The property's own times, when the content carries them. */
    checkInTime?:       string | null;
    checkOutTime?:      string | null;
    /** Everyone on the reservation, as the supplier holds them - not only the lead guest. */
    guestNames?:        string[];
    /** The board code the rate was bought with, e.g. `nomeal`. */
    board?:             string | null;
    /**
     * The language the booking recorded (#247). Null, absent or unrecognised all render
     * English — the common case, since nothing captured a language before 2026-12-11.
     */
    locale?: string | null;
}

/**
 * The meal plan in the reader's language.
 *
 * `boardLabel` is ours, not the supplier's — it maps `nomeal` to words — so unlike a room
 * name it can be translated. Falls through to the English label for a board code the
 * catalogue has no key for, which is better than printing the raw `nomeal`.
 */
function localisedBoard(t: ReturnType<typeof documentText>, board: string): string {
    const key = `board.${board.toLowerCase()}`;
    const translated = t(key);
    return translated === key ? boardLabel(board) : translated;
}

export function buildHotelConfirmationHtml(p: HotelConfirmationParams): string {
    const t         = documentText(p.locale);
    const site      = siteUrl();
    const manageUrl = p.bookingDbId ? `${site}/trips/${p.bookingDbId}` : null;
    const receiptUrl = p.bookingDbId ? `${site}/trips/invoice/${p.bookingDbId}?type=hotel` : null;
    const hasCredit = !!p.discountAmount && p.discountAmount > 0;
    const occupancy = p.adults
        ? (p.adults === 1 ? t('common.adultsOne') : t('common.adults', { count: p.adults }))
        : '';
    const mapQuery = encodeURIComponent(p.propertyAddress || p.propertyName);

    const confirmationPanel = panel(`      <tr><td class="px" style="padding:28px 28px 26px 28px;font-family:Arial,Helvetica,sans-serif;">
        <div style="font-size:20px;line-height:26px;font-weight:bold;color:#0f172a;letter-spacing:-0.4px;">${escapeHtml(t('confirm.heading'))}</div>
        <div style="height:12px;line-height:12px;">&nbsp;</div>
        <div style="font-size:14px;line-height:22px;color:#475569;">${escapeHtml(t(manageUrl ? 'confirm.refLead' : 'confirm.refLeadNoLink', { ref: p.bookingRef }))}</div>
        ${manageUrl ? `
        <div style="height:22px;line-height:22px;">&nbsp;</div>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center">
          <tr><td align="center" bgcolor="#2563eb" style="border-radius:14px;">
            <a href="${manageUrl}" style="display:block;padding:14px 34px;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:14px;mso-line-height-rule:exactly;line-height:18px;">${escapeHtml(t('confirm.manage'))}</a>
          </td></tr>
        </table>` : ''}
      </td></tr>`);

    const propertyPanel = panel(`      <tr><td class="px" style="padding:20px 28px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
          <tr>
            ${p.propertyImage ? `<td width="150" class="stack stack-pad" style="width:150px;padding-right:20px;vertical-align:top;">
              <img src="${escapeHtml(p.propertyImage)}" width="150" height="104" alt="${escapeHtml(p.propertyName)}" style="display:block;width:150px;height:104px;border:0;border-radius:10px;object-fit:cover;background-color:#e2e8f0;">
            </td>` : ''}
            <td class="stack" style="font-family:Arial,Helvetica,sans-serif;vertical-align:top;">
              <div style="font-size:16px;font-weight:bold;color:#0f172a;line-height:21px;">${escapeHtml(p.propertyName)}</div>
              ${p.propertyAddress ? `<div style="height:6px;line-height:6px;">&nbsp;</div><div style="font-size:12px;line-height:18px;color:#94a3b8;">${escapeHtml(p.propertyAddress)}</div>` : ''}
              ${p.propertyPhone ? `<div style="height:4px;line-height:4px;">&nbsp;</div><div style="font-size:12px;line-height:18px;color:#94a3b8;"><a href="tel:${escapeHtml(p.propertyPhone.replace(/[^0-9+]/g, ''))}" style="color:#94a3b8;text-decoration:none;">${escapeHtml(p.propertyPhone)}</a></div>` : ''}
              <div style="height:8px;line-height:8px;">&nbsp;</div>
              <a href="https://www.google.com/maps/search/?api=1&amp;query=${mapQuery}" style="font-size:13px;font-weight:bold;color:#2563eb;text-decoration:none;">${escapeHtml(t('common.directions'))}</a>
            </td>
          </tr>
        </table>
      </td></tr>`);

    const reservationPanel = panel(`      <tr><td class="px" style="padding:8px 28px 10px 28px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="font-family:Arial,Helvetica,sans-serif;font-size:14px;">
${rows([
    [t('common.reservation'), escapeHtml(p.nights === 1 ? t('common.roomNightsOne') : t('common.roomNights', { nights: p.nights }))],
    p.supplierReference ? [t('common.hotelReference'), escapeHtml(p.supplierReference)] : null,
    [t('common.roomType'), escapeHtml(p.roomName)],
    [t('common.checkIn'),  escapeHtml(longDate(p.checkIn, p.locale))  + (p.checkInTime  ? ' ' + escapeHtml(t('confirm.fromTime',  { time: p.checkInTime }))  : '')],
    [t('common.checkOut'), escapeHtml(longDate(p.checkOut, p.locale)) + (p.checkOutTime ? ' ' + escapeHtml(t('confirm.untilTime', { time: p.checkOutTime })) : '')],
    (p.guestNames && p.guestNames.length > 1)
        ? [t('common.guests'), p.guestNames.map(escapeHtml).join(', ')]
        : [t('common.leadGuest'), escapeHtml(p.guestName)],
    occupancy ? [t('common.occupancy'), escapeHtml(occupancy)] : null,
    p.board ? [t('common.meals'), escapeHtml(localisedBoard(t, p.board))] : null,
    p.specialRequests ? [t('common.specialRequests'), escapeHtml(p.specialRequests)] : null,
])}
        </table>
      </td></tr>`);

    const paymentPanel = panel(`      <tr><td class="px" style="padding:24px 28px 8px 28px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;color:#2563eb;">${escapeHtml(t('confirm.paidHeading'))}</td></tr>
      <tr><td class="px" style="padding:8px 28px 4px 28px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="font-family:Arial,Helvetica,sans-serif;font-size:14px;">
          ${hasCredit ? `
          <tr>
            <td style="padding:12px 0;color:#64748b;">${escapeHtml(t('confirm.roomTotal'))}</td>
            <td align="right" style="padding:12px 0;font-family:'Courier New',Courier,monospace;color:#0f172a;">${escapeHtml(money(p.totalPrice + p.discountAmount!, p.currency, p.locale))}</td>
          </tr>
          <tr>
            <td style="padding:12px 0;border-top:1px solid #eef2f7;color:#64748b;">${escapeHtml(t('confirm.credit', { brand: BRAND }))}</td>
            <td align="right" style="padding:12px 0;border-top:1px solid #eef2f7;font-family:'Courier New',Courier,monospace;color:#16a34a;">&minus; ${escapeHtml(money(p.discountAmount!, p.currency, p.locale))}</td>
          </tr>` : ''}
          <tr>
            <td style="padding:14px 0;${hasCredit ? 'border-top:1px solid #e2e8f0;' : ''}font-size:15px;font-weight:bold;color:#0f172a;">${escapeHtml(t('confirm.youPay'))}</td>
            <td align="right" style="padding:14px 0;${hasCredit ? 'border-top:1px solid #e2e8f0;' : ''}font-family:'Courier New',Courier,monospace;font-size:17px;font-weight:bold;color:#0f172a;">${escapeHtml(money(p.totalPrice, p.currency, p.locale))}</td>
          </tr>
        </table>
      </td></tr>
      <tr><td class="px" style="padding:8px 28px 24px 28px;font-family:Arial,Helvetica,sans-serif;">
        <div style="height:1px;line-height:1px;background-color:#eef2f7;">&nbsp;</div>
        <div style="height:18px;line-height:18px;">&nbsp;</div>
        <div style="font-size:14px;font-weight:bold;color:#0f172a;">${escapeHtml(t('confirm.policyHeading'))}</div>
        <div style="height:8px;line-height:8px;">&nbsp;</div>
        <div style="font-size:13px;line-height:21px;color:#64748b;">${escapeHtml(p.policyText)}</div>
      </td></tr>`);

    const selfServicePanel = manageUrl ? panel(`      <tr><td class="px" style="padding:24px 28px 0 28px;font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:bold;letter-spacing:1.2px;text-transform:uppercase;color:#0f172a;">${escapeHtml(t('confirm.manage'))}</td></tr>
      <tr><td class="px" style="padding:22px 28px 26px 28px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="font-family:Arial,Helvetica,sans-serif;">
          <tr>
            <td width="50%" class="col2" style="width:50%;padding-right:16px;vertical-align:top;">
              <a href="${receiptUrl}" style="font-size:13px;font-weight:bold;color:#2563eb;text-decoration:none;">${escapeHtml(t('confirm.downloadReceipt'))}</a>
              <div style="height:6px;line-height:6px;">&nbsp;</div>
              <div style="font-size:12px;line-height:18px;color:#94a3b8;">${escapeHtml(t('confirm.downloadReceiptHint'))}</div>
            </td>
            <td width="50%" class="col2" style="width:50%;vertical-align:top;">
              <a href="${site}/trips" style="font-size:13px;font-weight:bold;color:#e11d48;text-decoration:none;">${escapeHtml(t('confirm.cancelBooking'))}</a>
              <div style="height:6px;line-height:6px;">&nbsp;</div>
              <div style="font-size:12px;line-height:18px;color:#94a3b8;">${escapeHtml(t('confirm.cancelHint'))}</div>
            </td>
          </tr>
        </table>
      </td></tr>`) : '';

    return shell({
        preheader:    p.nights === 1
            ? t('confirm.preheader', { ref: p.bookingRef, hotel: p.propertyName, nights: 1 })
            : t('confirm.preheader', { ref: p.bookingRef, hotel: p.propertyName, nights: p.nights }),
        greetingName: firstNameOf(p.guestName),
        locale:       p.locale,
        panels:       [confirmationPanel, propertyPanel, reservationPanel, paymentPanel, selfServicePanel].filter(Boolean).join('\n'),
        footerNote:   t('footer.transactional', { ref: p.bookingRef }),
    });
}

// ─── Hotel cancellation / refund ──────────────────────────────────────────────

export interface HotelCancellationParams {
    bookingRef:    string;
    bookingDbId?:  string | null;
    guestName:     string;
    propertyName:  string;
    checkIn:       string;
    checkOut:      string;
    /** The supplier's reservation number, so the property can be told it is gone too. */
    supplierReference?: string | null;
    currency:      string;
    /** What was charged originally. */
    totalPrice:    number;
    /** What is coming back. Zero on a non-refundable rate. */
    refundAmount:  number;
    penaltyAmount: number;
    /** 'refunded' when the money is on its way, 'failed' when it could not be returned yet. */
    outcome:       'refunded' | 'no_refund' | 'failed';
    /**
     * The language the booking recorded (#247). Null, absent or unrecognised all render
     * English — the common case, since nothing captured a language before 2026-12-11.
     */
    locale?: string | null;
}

/**
 * The email a guest gets when their stay is cancelled.
 *
 * There was none until 2026-12-10. `refund` and `cancellation` were declared in `EmailType`
 * and no code ever sent either, so a hotel or flight booking could be cancelled and the money
 * returned in silence - thirteen customers on production had been refunded without being told.
 * Golf had all four of its emails from the start; this is the gap that left.
 */
export function buildHotelCancellationHtml(p: HotelCancellationParams): string {
    const t         = documentText(p.locale);
    const site      = siteUrl();
    const manageUrl = p.bookingDbId ? `${site}/trips/${p.bookingDbId}` : null;

    const headline = t(p.outcome === 'refunded' ? 'cancel.headingRefunded'
        : p.outcome === 'failed' ? 'cancel.headingFailed'
        : 'cancel.headingNoRefund');

    // Said plainly, because the next thing the guest does is look at their bank.
    const moneyLine = p.outcome === 'refunded'
        ? t('cancel.moneyRefunded', { amount: money(p.refundAmount, p.currency, p.locale) })
        : p.outcome === 'failed' ? t('cancel.moneyFailed')
        : t('cancel.moneyNoRefund');

    const leadPanel = panel(`      <tr><td class="px" style="padding:28px 28px 26px 28px;font-family:Arial,Helvetica,sans-serif;">
        <div style="font-size:20px;line-height:26px;font-weight:bold;color:#0f172a;letter-spacing:-0.4px;">${escapeHtml(headline)}</div>
        <div style="height:12px;line-height:12px;">&nbsp;</div>
        <div style="font-size:14px;line-height:22px;color:#475569;">${escapeHtml(moneyLine)}</div>
      </td></tr>`);

    const detailPanel = panel(`      <tr><td class="px" style="padding:8px 28px 10px 28px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="font-family:Arial,Helvetica,sans-serif;font-size:14px;">
${rows([
    [t('cancel.cancelledBooking'), escapeHtml(p.bookingRef)],
    p.supplierReference ? [t('common.hotelReference'), escapeHtml(p.supplierReference)] : null,
    [t('common.property'), escapeHtml(p.propertyName)],
    [t('cancel.originalDates'), `${escapeHtml(longDate(p.checkIn, p.locale))} — ${escapeHtml(longDate(p.checkOut, p.locale))}`],
    [t('cancel.originallyCharged'), escapeHtml(money(p.totalPrice, p.currency, p.locale))],
    p.penaltyAmount > 0 ? [t('cancel.fee'), escapeHtml(money(p.penaltyAmount, p.currency, p.locale))] : null,
    [t('cancel.refund'), escapeHtml(money(p.refundAmount, p.currency, p.locale))],
])}
        </table>
      </td></tr>`);

    const helpPanel = panel(`      <tr><td class="px" style="padding:24px 28px;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:21px;color:#64748b;">
        ${escapeHtml(t('cancel.receiptNote'))}
        ${manageUrl ? `<a href="${manageUrl}" style="color:#2563eb;text-decoration:none;font-weight:bold;">${escapeHtml(t('cancel.tripsLink'))}</a>` : ''}
      </td></tr>`);

    return shell({
        preheader:    t('cancel.preheader', { ref: p.bookingRef, hotel: p.propertyName }),
        locale:       p.locale,
        greetingName: firstNameOf(p.guestName),
        panels:       [leadPanel, detailPanel, helpPanel].join('\n'),
        footerNote:   t('footer.transactional', { ref: p.bookingRef }),
    });
}

// ─── Flight confirmation / awaiting ticket ────────────────────────────────────

export interface FlightSegmentForEmail {
    airline:       string;
    flightNumber?: string | null;
    origin:        string;
    destination:   string;
    departure?:    string | Date | null;
    arrival?:      string | Date | null;
}

export interface FlightConfirmationParams {
    bookingId:  string;
    pnr:        string;
    passengerName: string;
    provider?:  string;
    segments:   FlightSegmentForEmail[];
    totalPrice: number;
    currency:   string;
    ticketNumbers?: string[];
    /**
     * The airline has the booking but has not issued the ticket yet. The email says so rather
     * than claiming a confirmed seat, because "ticketed" is the thing that actually flies.
     */
    awaitingTicket?: boolean;
}

export function buildFlightConfirmationHtml(p: FlightConfirmationParams): string {
    const site      = siteUrl();
    const manageUrl = `${site}/trips/${p.bookingId}`;
    const awaiting  = !!p.awaitingTicket;

    const headline = awaiting ? 'Your flight is booked — ticket on the way' : 'Your flight is confirmed';
    const blurb    = awaiting
        ? 'The airline has your booking and is issuing the ticket. You will get the ticket numbers by email as soon as it is done; no action is needed from you.'
        : 'Your ticket has been issued. Keep your booking reference handy at check-in.';

    const headerPanel = panel(`      <tr><td class="px" style="padding:28px 28px 26px 28px;font-family:Arial,Helvetica,sans-serif;">
        <div style="font-size:20px;line-height:26px;font-weight:bold;color:#0f172a;letter-spacing:-0.4px;">${escapeHtml(headline)}</div>
        <div style="height:12px;line-height:12px;">&nbsp;</div>
        <div style="font-size:14px;line-height:22px;color:#475569;">Your booking reference is <span style="font-family:'Courier New',Courier,monospace;font-weight:bold;color:#0f172a;">${escapeHtml(p.pnr)}</span>. ${escapeHtml(blurb)}</div>
        <div style="height:22px;line-height:22px;">&nbsp;</div>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center">
          <tr><td align="center" bgcolor="#2563eb" style="border-radius:14px;">
            <a href="${manageUrl}" style="display:block;padding:14px 34px;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:14px;mso-line-height-rule:exactly;line-height:18px;">View my trip</a>
          </td></tr>
        </table>
      </td></tr>`);

    const segmentRows = p.segments.map((s, i) => {
        const border = i === 0 ? '' : 'border-top:1px solid #eef2f7;';
        const flight = [s.airline, s.flightNumber].filter(Boolean).join(' ');
        // A segment whose departure never made it into the booking row prints no time at all
        // rather than today's date — a wrong departure time in a confirmation is worse than a
        // missing one.
        const when   = s.departure ? dateTime(s.departure) : '';
        return `          <tr>
            <td style="padding:14px 0;${border}color:#64748b;">${escapeHtml(flight || 'Flight')}</td>
            <td align="right" style="padding:14px 0;${border}color:#0f172a;font-weight:bold;">${escapeHtml(`${s.origin} → ${s.destination}`)}${when ? `<div style="font-weight:normal;color:#64748b;font-size:13px;">${escapeHtml(when)}</div>` : ''}</td>
          </tr>`;
    }).join('\n');

    const itineraryPanel = panel(`      <tr><td class="px" style="padding:8px 28px 10px 28px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="font-family:Arial,Helvetica,sans-serif;font-size:14px;">
${segmentRows || rows([['Itinerary', 'Details are on your trip page']])}
        </table>
      </td></tr>`);

    const detailsPanel = panel(`      <tr><td class="px" style="padding:8px 28px 10px 28px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="font-family:Arial,Helvetica,sans-serif;font-size:14px;">
${rows([
    ['Passenger',   escapeHtml(p.passengerName)],
    ['Reference',   `<span style="font-family:'Courier New',Courier,monospace;">${escapeHtml(p.pnr)}</span>`],
    p.ticketNumbers?.length ? ['Ticket number' + (p.ticketNumbers.length === 1 ? '' : 's'), escapeHtml(p.ticketNumbers.join(', '))] : null,
    p.provider ? ['Issued by', escapeHtml(p.provider)] : null,
    ['Total paid',  escapeHtml(money(p.totalPrice, p.currency))],
])}
        </table>
      </td></tr>`);

    return shell({
        preheader:    awaiting
            ? `Booking ${p.pnr} is confirmed with the airline — ticket to follow.`
            : `Booking ${p.pnr} is ticketed.`,
        greetingName: firstNameOf(p.passengerName),
        panels:       [headerPanel, itineraryPanel, detailsPanel].join('\n'),
        footerNote:   `This is a transactional message about booking ${p.pnr}.`,
    });
}
