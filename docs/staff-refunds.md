# Staff refunds

One approval covers a full or partial refund at any amount. Admin and Finance Manager have the same authority and no role-specific ceiling. Approval and execution are separate actions. Stripe limits the total refunded to the captured payment. This records the refund decisions for #117 and #122.

Apply the `20261207000001_staff_refunds.sql` migration with the API release. Configure the existing signed Stripe endpoint to receive `refund.created`, `refund.updated` and `refund.failed`. The handler also accepts `charge.refund.updated` on older Stripe API versions.

## Verify on staging with a Stripe test payment

1. As the assigned Support Agent, open a conversation with a linked booking. Choose **Request refund**, select the booking, and enter a partial amount, the charge currency and the reason. Staff with booking access can also open the booking reference under **Bookings** and request a refund there.
2. As Admin or Finance Manager, open **Refunds → Awaiting approval**. Check the booking, amount, currency and reason, then approve. The request moves to **Ready to execute**. Choose **Execute refund** to submit it to Stripe.
3. A pending confirmation is visible under **Pending at Stripe**. **Check attempt** reads the provider status. A confirmed success appears under **Complete** and in the booking history. A confirmed failure appears under **Failed**, with its reason and a **Retry refund** action.

After an uncertain provider response, **Processing → Check attempt** uses the existing Stripe idempotency key. Once the key approaches expiry, it looks for the original refund on the PaymentIntent. If no result can be confirmed, staff need to reconcile that payment with Stripe. A fresh attempt is available after a confirmed failure.
