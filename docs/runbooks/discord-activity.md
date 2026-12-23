# Booking and support alerts in Discord

In the team's Discord server, create four private text channels. In each channel choose **Edit Channel → Integrations → Webhooks → New Webhook**. Give the team's on-call role access and allow it to receive mentions. Copy the role ID using Discord Developer Mode.

| Channel | What appears there | API repository GitHub environment secrets |
|---|---|---|
| `#cheapestgo-global` | Global bookings and brand incidents | `production` → `DISCORD_BOOKINGS_WEBHOOK_URL` |
| `#airanggo-kr` | Korean storefront bookings and brand incidents | `production-airanggo` → `DISCORD_BOOKINGS_WEBHOOK_URL` |
| `#support` | Both brands' waiting customers | Set the same `DISCORD_CHATS_WEBHOOK_URL` in both environments |
| `#platform-alerts` | Shared staff login and database incidents | `production` → `DISCORD_PLATFORM_WEBHOOK_URL` for the smoke test |

Set `DISCORD_ON_CALL_ROLE_ID` as a GitHub environment variable in both environments. Redeploy the corresponding API after configuring or rotating its webhooks. The incident receiver and off-host probe also need their webhook files. See the incident PR's `docs/runbooks/discord-incidents.md` for host setup. Test in the `staging` environment with separate test webhooks. Use `DISCORD_AIRANGGO_BOOKINGS_WEBHOOK_URL` there for the AirangGo smoke test.

When a customer starts a conversation or sends the first message after a staff reply, the API queues one alert. Committing that message wakes the sending brand’s Discord worker. The worker also checks for waiting alerts when it starts or reconnects. Additional customer messages in the same turn share the alert. Both brands respect the same support channel’s Discord retry deadline.

The scheduler calls authenticated `POST /api/v2/cron/discord-deliveries` on its own API every minute to send bookings and recover pending deliveries. Keep `START_CRON=false` on AirangGo. Deploying an activity webhook starts its Discord-only schedule, including on staging when the general scheduler is off. The chat listener registers its channel on startup and the scheduler registers all configured channels on its first tick. Confirm `SELECT brand, channel FROM discord_channels` lists each configured pair before testing. Routine confirmations are quiet. Requests, bookings needing review and waiting customers mention the role. Links open the shared, authenticated staff console.

Chat alerts show `[CheapestGo Global]` or `[AirangGo KR]` and a link to the conversation. Agents read, translate and reply at `staff.cheapestgo.com`. Customer messages and translations stay in the staff console.

Both brands share PostgreSQL. Each guest message records the storefront that received it, so a customer can resume a shared conversation from either brand. Discord uses the brand of the guest message that starts the turn. During rollout, messages from older API instances use the conversation's recorded brand. Bookings use their recorded brand, including AirangGo's historical `GeomeeGo` name. For older bookings with a missing brand, a valid `GG-` or `CG-` booking reference identifies the brand. Conflicting or unattributable bookings are skipped. Before enabling capture on production, confirm `airanggo.com/api/v2/` routes to `airanggo-v2-api` on port 4042 and CheapestGo to port 4041. With the incident monitoring change deployed, `curl -fsS https://airanggo.com/api/v2/health` should return `"brand":"AirangGo"`. If the wrong API handles the sale, the recorded brand can be wrong.

Check `SELECT brand, channel, count(*), min(occurred_at) FROM discord_deliveries WHERE delivered_at IS NULL GROUP BY brand, channel` for a backlog. Correct a revoked webhook in GitHub and redeploy. Discord can accept a post just before a connection breaks, so a retry can occasionally repeat a delivered message. Successful rows expire after 30 days. To retire a destination, remove its webhook, redeploy, then remove its delivery rows and registration in one transaction filtered by both brand and channel. To pause, retain the registration and rows.
