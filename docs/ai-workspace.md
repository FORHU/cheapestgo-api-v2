# Staff AI workspace

The staff console serves `/ai-usage`, `/ai-routing` and `/ai-preview`. The example chat runs locally and records no spend. Connected preview uses the configured Chat-wonder server. The customer chat is separate.

## Chat-wonder integration

Use the same server-side `CHAT_WONDER_API_KEY` in both services. Send it in the `x-api-key` header on these requests to API v2.

- `GET /api/v2/internal/persona-routing` returns `{ "items": [...] }`. Each row has `persona`, `routingMode`, `pinnedModel` and `toolOverrides` (tool ID to model ID). The absence of an override means automatic routing. Refresh the snapshot periodically. The settings apply across both brands.
- `POST /api/v2/internal/llm-usage` records one completed turn. Report asynchronously after the chat response. Generate a globally unique `turnId` once and reuse it for redelivery. The first delivery returns 201. A duplicate returns 200 and preserves the original. Additional fields are ignored.

```json
{
  "turnId": "turn-43edc218",
  "conversationId": "conversation-a32d1a92",
  "persona": "travel",
  "brand": "AirangGo",
  "provider": "example-provider",
  "modelUsed": "example-model",
  "routingMode": "auto",
  "decisionSource": "default",
  "inputTokens": 1200,
  "cachedInputTokens": 200,
  "outputTokens": 150,
  "estimatedCostUsd": 0.0025,
  "bookingId": null,
  "success": true
}
```

Include cached input in the input token count. Report unknown cost as null. Send the stable booking ID when a booking is attributed to the conversation. The dashboard divides the filtered spend by distinct conversations and distinct attributed bookings, respectively. Missing costs or a zero denominator leave the corresponding average blank. Optional `createdAt` is the UTC event timestamp, with ingestion time as its default. Events without brand attribution appear under All brands.

## Questions in connected preview

The staff API opens a provider session at `GET /session-id` and sends each turn to `POST /chat` on `CHAT_WONDER_API_URL`. Requests carry the server key. Chat requests include `session_id`, `user_input`, `persona: "travel"`, a stable `turn_id` for retries, and `question_id` for answers. A provider implementing side effects should deduplicate by turn ID. The browser receives an admin-bound conversation handle.

Return text in `message` (or `response`) and optional ordered question blocks in `ui`. Other block types are skipped. Each question needs its own ID within a reply.

```json
{
  "message": "Let's plan your stay.",
  "ui": [{
    "type": "question",
    "id": "travel-dates",
    "prompt": "Which dates would you like to stay?",
    "input": "date_range"
  }]
}
```

Use `guests` for adult and child counts. Use `choice` with `options: [{ "label": "Hotel", "value": "hotel" }]` for a selection. The next message carries the date range, guest counts or selected value in the same session.
