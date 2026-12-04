# Staff authentication

The MFA scope decision for #109 and #122 is **all staff**, including administrators, support agents and support managers. The v2 API requires an authenticator code after a password or Google sign-in. A customer promoted to staff must sign in again. Invitation acceptance creates the account and returns `signInRequired: true`.

## Sign-in contract

Paths below are relative to `/api/v2`. Keep cookies on each request. The short-lived challenge is an HttpOnly cookie, and successful responses containing enrollment material use `Cache-Control: no-store`.

| Request | Staff console behavior |
| --- | --- |
| `POST /auth/login` or `POST /auth/google/native` | On `202`, read `{ mfaRequired: true, step }`. Show the enrollment form for `enroll`, or the authenticator-code form for `verify`. Only a completed sign-in returns `200` with a user and session cookies. |
| Browser Google callback | The API redirects to the initiating host at `/login?mfa=enroll` or `/login?mfa=verify` with the same challenge cookie. |
| `POST /auth/mfa/enroll` with `{ "code": "12345678" }` | Exchange the code delivered to the registered staff mailbox for `{ uri }`. Display this `otpauth://` URI as a QR code generated locally. Avoid sending the URI to a QR service, analytics or logs. |
| `POST /auth/mfa/verify` with `{ "code": "123456" }` | Send the current authenticator code for either enrollment confirmation or subsequent login. A successful response sets the session cookies. |

A challenge expires after ten minutes. Starting sign-in again replaces the previous challenge for that account. `401 MFA_INVALID` means the code was invalid, replayed or the challenge expired. Staff accounts share a limit of ten first-factor and MFA attempts per fifteen minutes across instances. Successful MFA clears the counter. The admin audit log records staff failures and account throttling under `login_failed`, and IP throttling under `login_throttled`.

## Session management

Administrators with `staff.manage` can list a staff member’s active sessions with `GET /admin/staff/:userId/sessions` and end a specific one with `DELETE /admin/staff/:userId/sessions/:sessionId`. The list includes each session’s ID, browser user agent, creation time and absolute expiry. Revocation takes effect on commit. Active support streams receive a database notification, and each notification sent to a browser also checks the session.

Staff sessions expire twelve hours after MFA. Refresh keeps the same session ID and deadline. Logout ends that browser’s session. Changing a password, email, suspension status or role invalidates the account’s sessions and pending challenges. Password reset preserves the enrolled authenticator.

## Staging and production rollout

1. Configure `STAFF_MFA_ENCRYPTION_KEY` with a base64-encoded 32-byte random secret. All instances sharing staff accounts must use the same value. Back up the key in the secret store. Replacing it requires re-encrypting stored factors or re-enrolling their owners.
2. Configure SMTP or Resend for staff enrollment. The log-only mail transport cannot deliver enrollment codes.
3. Coordinate the console sign-in forms with the API deployment. Run the dbmate migration before starting the new API. Existing staff sessions require a new sign-in at rollout. Verify enrollment, a second sign-in and administrator revocation on staging before promoting the release.

For a lost authenticator, this release has no self-service factor reset. After the staff member’s identity has been independently verified through the organization’s recovery process, an authorized database operator can delete their `staff_sessions` and `staff_mfa` rows in one transaction while holding a `FOR UPDATE` lock on the corresponding `users` row. The next sign-in requires mailbox verification and enrollment again.
