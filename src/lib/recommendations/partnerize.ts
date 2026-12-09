/**
 * A Partnerize tracking link to `destination`. Partnerize needs no API call: the link is built from
 * the campaign's camref (Partnerize → Tracking, the `camref:` part of its tracking link), a pubref
 * that splits clicks and conversions in its reports, and the deep link. Partnerize reads the
 * segments in this order, destination last. The destination is encoded so that its own query string
 * reaches the partner instead of becoming the query string of the prf.hn link.
 */
export function partnerizeLink(camref: string, pubref: string, destination: string): string {
    return `https://prf.hn/click/camref:${camref}/pubref:${encodeURIComponent(pubref)}/destination:${encodeURIComponent(destination)}`;
}
