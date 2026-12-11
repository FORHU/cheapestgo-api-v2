# A booking's property is captured when it is sold

Accepted 2026-12-11, after CG-EK8YNF.

Every document a guest keeps — the confirmation email, the receipt, the voucher they carry to a front desk, the trips page — names the property: its address, telephone, and check-in and check-out hours. Those are now captured from the supplier at confirm and stored on the booking as `hotel_bookings.property_snapshot`. Documents read that snapshot first and the `hotel_content` catalogue only as a fallback, for bookings made before this existed.

## Why not read the catalogue

`hotel_content` is a catalogue of what can be searched, not a record of what was sold. Three jobs write it and they write different columns. The OTV portfolio sync fills 1,275,667 rows with name, address, coordinates and stars, and no contact details at all. The content backfill adds images, and says of itself that it is deliberately shallower. Only `refresh-hotel-content` fetches a telephone and a check-in schedule, and it covers the thirty most-searched cities. Across Jakarta's 6,085 properties, 314 have a telephone.

So a hotel somebody books can sit in the catalogue indefinitely with a null phone number and nothing will ever fill it. The Grand Mansion Menteng had been there since 14 November. TravelgateX held its telephone and both schedules the whole time — verified by querying it live on 11 December — and the guest's voucher printed a hotel name and nothing else, the day before he arrived.

Enriching the catalogue would not have been enough, and would have been the wrong shape of work: 1.27M properties are listed and the ones that matter here are the ones somebody is sleeping in.

## Why not look it up when the document is rendered

A catalogue row can change underneath a booking. A re-sync, a delisting, or the hotel changing its number rewrites what a guest was told months ago, silently and retroactively. A booking is a contract at a point in time and its paperwork has to hold still. This is the rule the cancellation terms already follow ([ADR-0023](../../cheapest-go-app/docs/adr/0023-a-cancellation-refunds-what-the-recorded-terms-allow.md)); the property is the same kind of fact.

A live lookup would also put a supplier call on the path that renders an email and a PDF. A voucher has to open in five years, offline, after the property has left the supplier's inventory. And three separate times in the week before this was written, a step added downstream of a captured payment could throw into it.

## What this costs

One supplier call per booking, at confirm, after the money has moved and the booking is recorded. It cannot throw: a supplier that will not answer costs a telephone number, not a booking, and `property-snapshot-backfill` picks up anything it missed.

The snapshot is never refreshed. A property that changes its number leaves existing bookings naming the old one, which is the intended behaviour — it is what the guest was told — and support can reach the property either way through the supplier.

## Consequences

Documents are deterministic and testable: they depend on a row, not on a catalogue's coverage on the day. `deskDetailsFor()` is the single read path, so the email, the receipt, the voucher, the confirmation screen and the trips page all inherit this from one place. Bookings predating the snapshot keep working through the catalogue fallback and are repaired, oldest first, by the backfill.
