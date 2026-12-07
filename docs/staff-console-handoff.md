# Staff Console policy handoff

The [Staff Console decision ticket](https://github.com/FORHU/cheapestgo-api-v2/issues/122) covers the following seven business decisions.

| Decision | Policy |
| --- | --- |
| Network access | Awaiting a business decision on how staff may reach the shared host from the office and from home. |
| Customer payment data | Awaiting a field-level decision for Support Agents and Support Managers viewing a conversation. |
| Refund approval | A full or partial refund requires one approval at any amount. Admin and Finance Manager may approve. Execution is a separate action. |
| Refund limits | Admin and Finance Manager have no role-specific ceiling. The maximum refundable amount is the remaining captured balance in the charge currency. |
| Permission administration | Awaiting a decision on who may create roles and grant sensitive permissions, including `staff.permissions.manage`. |
| MFA | Every staff account must complete MFA. This includes Admin, Support Agent, Support Manager, Finance Manager and Operations Manager. |
| Record retention and access | Awaiting separate retention periods and authorized reader roles for staff audit events and financial transactions. |

## Delivery references

- The staging API enforces the refund decision through the request, approval and execution endpoints. The [refund guide](staff-refunds.md) includes a walkthrough with a Stripe test payment.
- The [staff authentication guide](staff-authentication.md) covers MFA enrollment, sign-in and session revocation.
- The PR linked to the closed customer context ticket changed navigation permissions and tests. The staging desk can look up linked booking references. The conversation still needs the customer context panel and a server-side payment projection for each support role. [Customer context ticket](https://github.com/FORHU/cheapestgo-api-v2/issues/114) · [Linked staff PR](https://github.com/FORHU/cheapestgo-staff/pull/6)
- `staff.permissions.manage` is seeded for Admin. The API currently assigns predefined roles, and the role catalogue lives in code. [Permission seed](../db/migrations/20261127000004_role_permissions.sql) · [Role catalogue](../src/lib/auth/roles.ts)
- The audit viewer requires `audit_logs.view`. Payment and refund history have their own access checks. The audit logging ticket explicitly leaves retention to the business. [Audit routes](../src/routes/admin-audit.route.ts) · [Financial routes](../src/routes/admin.route.ts) · [Audit logging ticket](https://github.com/FORHU/cheapestgo-api-v2/issues/118)
