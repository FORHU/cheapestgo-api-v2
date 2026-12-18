# A guest was shown a booking failure, then charged six days later

**CG-EK8YNF · 4–18 December 2026 · one customer · USD 313.19 refunded in full**

A hotel reservation was confirmed by the supplier, refused by our own price guard, hidden from
the guest behind a failure screen, and then captured and confirmed six days later — the day
before check-in. The guest did not travel, and asked for his money back a week after the stay
had passed.

Three things were wrong, and they are three separate fixes. The cause is the least interesting
of them.

## What happened

Times below are as the staff console renders them, except where a UTC timestamp is given.

| When | |
|---|---|
| **4 Dec, 04:19** | Payment created, authorised with Stripe, claimed for supplier booking |
| **4 Dec, 04:20** | TravelgateX confirms the room. The price guard then refuses it: `supplier booked at a higher price than quoted`. Booking parked at `NEEDS_REVIEW`; `confirm` returns `price_changed` |
| | The guest's browser shows the **"price moved — accept the new price, or choose another room"** panel. From where he is sitting, the booking failed |
| **4 → 10 Dec** | Six days. USD 313.19 authorised and uncaptured, a live reservation at the hotel, and nothing watching |
| **10 Dec, 14:26** | Booking row rebuilt from reconciliation |
| **10 Dec, 14:41** | Manually captured and confirmed: *"the price guard misfired on a currency mismatch; the supplier never repriced"* |
| **11 Dec** | Free cancellation expires. Check-in |
| **11–13 Dec** | Stay dates pass. The guest does not travel |
| **18 Dec** | He contacts support: he booked on the 4th, we sent a confirmation on the 10th for a stay starting the 11th, and that is not acceptable. He was right. Refunded in full the same day |

## Why it happened

The guard compared **the browser's placeholder total in the Charge Currency** against **the
supplier's own figure in the Supplier Currency**. Those are routinely different units, so the
comparison was meaningless whenever the two currencies differed.

Here it compared a ₱20,014 room against a $375.07 supplier quote. The 5% threshold was cleared
on the unit mismatch alone. The supplier had not moved its price by a single peso.

The guard has worked this way since the first commit of api-v2 (`1aad80e`, 10 August 2026). It
misfired on every cross-currency booking in that whole period — which is every PHP booking
against a USD-quoting supplier, and the whole of AirangGo, which charges KRW. The reason only
one guest was affected is that v2 hotel bookings were rare, not that the guard was nearly right.

## Why nobody noticed for six days

**Nothing was watching.** The `HotelBookingsNeedReview` alert — critical, fires on any hotel
booking older than 30 minutes still at `NEEDS_REVIEW` — did not exist on 4 December. It was
added on 13 December in `44ad254`, nine days after this booking stranded.

A booking in `NEEDS_REVIEW` is, by design, one that needs a person. There was no mechanism to
tell a person. It was found by hand.

**This is the finding that generalises.** The price guard was one bug in one comparison. The
absence of detection is what turned a bad comparison into a customer being charged for a stay
he had been told he did not have.

## What the guest experienced

Worth stating plainly, because it is the part that cost money and trust rather than the part
that was technically wrong:

- His card was authorised, and he was told the booking had failed.
- For six days he had no booking, as far as he knew, and no reason to cancel one.
- The free-cancellation deadline was 11 December. It expired while he believed there was
  nothing to cancel.
- On 10 December we took his money and confirmed a stay starting the next day, without asking
  whether that was still any use to him.

"Past the cancellation deadline" was not a defence. He was looking at a failure screen for the
entire window in which he could have acted.

## The fixes

**Cause.** `18478bc`, *fix(hotels): compare the supplier with itself in the price guard*. PR #298
→ staging 16 Dec 06:40 UTC, PR #299 → main 06:55 UTC, **deployed to production 16 Dec 06:55 UTC**.

The guard now compares `hotel_prebook_quotes` — what the supplier quoted when the option was
held — against the supplier's book price, both in the Supplier Currency. Like with like.

An interim change on 10 Dec (`a64d6ac`) skipped the comparison whenever the currencies differed.
That stopped the misfire but left the guard switched off for every cross-currency booking, which
is the whole of AirangGo. Comparing like with like is what makes it safe to run everywhere,
which is where a price guard belongs. If you are ever tempted to disable a guard to stop a false
positive, this is the shape of the trade you are making.

**Detection.** `44ad254`, 13 Dec. `HotelBookingsNeedReview` fires on any hotel booking older than
30 minutes still at `NEEDS_REVIEW` or `SUPPLIER_BOOKING`. See
[alerts-and-incidents](../runbooks/alerts-and-incidents.md).

**The guest.** USD 313.19 refunded in full on 18 Dec through the staff refund queue — request,
approve, execute. The Stripe refund id is on the `staff_refunds` row; it is not reproduced here,
and neither are the guest's details — an incident record is read by more people than a booking
is. Not framed as goodwill. We charged a man for a booking we had told him failed.

## If you are reading this because it happened again

1. **Do not refund before the supplier confirms the reservation is gone.** Refunding a guest
   whose room the supplier still holds costs us the room. The cancel path enforces this
   ordering; a manual Stripe refund bypasses it.
2. **If the stay has already passed, there is nothing to cancel.** Cancelling returns nothing
   and changes nothing. The question is only whether we caused the loss.
3. **Check what the guest was actually shown.** A `price_changed` response puts a failure panel
   in front of them. A booking they were told had failed is not a booking they declined to
   cancel.
4. **Check `hotel_booking_events` for the reference**, but know that lifecycle writes are
   deliberately best-effort so the booking flow never waits on them. **Absence of a record is
   not evidence that nothing happened.** The API logs are the stronger source.
5. TravelgateX **cannot read a reservation back** — `getBooking` is intentionally absent and
   `capabilities.bookingRead` is `false`. To learn a reservation's real state, use the TGX
   portal, phone the hotel, or wait for the invoice. Nothing in the staff console will tell you.

## Still open

- **Was the room a no-show?** The property and the supplier reference are on the booking row.
  If it went unused, the charge is worth disputing with TGX: the reservation only survived to
  check-in because our guard misfired after they had already confirmed it.
- **Was anyone else caught?** The faulty comparison was live from 10 August to 16 December.
  Query for bookings that reached `NEEDS_REVIEW` with `PRICE_CHANGED_AFTER_BOOKING` in that
  window. One guest complained; another may have written the money off.
- **Markup and margin are unrecoverable for this booking.** Both read "Unavailable" — the
  reconciliation rebuild dropped them, so our own exposure here cannot be priced. That is a
  separate defect in the rebuild path.
- **ADR-0021, ADR-0023 and ADR-0026 are cited in `hotels.service.ts` but do not exist** in any
  repository. The reasoning this incident turns on — that the Charge Currency and the Supplier
  Currency are different units — is referenced as settled and written down nowhere.
