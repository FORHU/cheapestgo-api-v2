# Support Managers assign conversations

Accepted for the v2 desk in #110 and #135. This supersedes the assignment authority in the legacy ADR-0041.

Only the Support Manager role receives `support.conversations.assign`. The assignment endpoint and its roster both check the current grant. Managers give waiting or active chats to another eligible staff member, including when reassigning a chat between colleagues.

Replying leaves ownership unchanged. The current holder can return a conversation to the queue. Administrators can monitor the desk. Support Managers sign in with staff MFA and receive the four support conversation permissions by default.
