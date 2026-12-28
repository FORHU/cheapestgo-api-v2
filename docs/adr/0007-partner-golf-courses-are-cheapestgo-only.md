# Partner golf courses are shown on CheapestGo only

**Status:** accepted · 2026-12-23

Deemples sells tee times at golf courses in Malaysia, Thailand, Vietnam, Singapore, Indonesia and
Brunei, and pays us a share of the bookings we send it. Its partner API lets us show its courses,
open days, tee times and prices beside our own; the golfer books and pays on deemples.com, which
credits the booking to us by the tags on the link. Our keys are registered for one origin, and the
agreement is CheapestGo's.

**Partner courses are shown on CheapestGo only.** api-v2 asks Deemples only when the brand it
serves is CheapestGo (`currentBrandName()`), so an AirangGo deployment never calls it and its pages
show our own courses only. The app needs no brand check: it shows what api-v2 answers.

This departs from "both brands sell the same catalogue" (app-v2 CONTEXT.md, **On Sale**) for
partner courses only. Our own courses are still sold on both brands alike.

## Considered Options

**Both brands** was rejected for now. Showing Deemples on AirangGo needs Deemples' agreement and
keys for AirangGo's origin. When it has them, this rule changes; no new code is needed.

**Choosing courses one by one** was rejected. Every course Deemples lists is shown, and one that is
also ours is hidden behind ours (CONTEXT.md, **Partner Course**), so there is nothing to choose.

## Consequences

**The golf list differs between brands while golf is on sale.** A Malaysian course on CheapestGo
is not on AirangGo. Nothing links one brand's golf pages to the other's, so neither shows a dead link.

**A wrong setting shows our own courses, not an error.** `GOLF_PARTNER` on a brand other than
CheapestGo, or without every `DEEMPLES_*` setting, logs one warning and serves our courses only.
