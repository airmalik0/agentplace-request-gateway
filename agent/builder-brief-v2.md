# Builder brief v2

Sent after the v1 conversation evals (14/25). Verbatim.

```text
I ran 25 scripted test conversations against the published agent (simulated customers + a judge + checks against the gateway). Please fix the following, then build, test in Preview and tell me when it is ready to publish.

1. "The answer could not be displayed. Please try again." still happens on the main path (customer gives all details for AC service in one message, or right after the confirmation: the gateway created the request but the page kept showing the old summary). The instruction about reusing surfaceId is not enough on Luna. Fix it in code, not only in the prompt: when RenderSurface (or the surface update) arrives without a surfaceId or with an unknown one, fall back to the active surface for this conversation, or render a new surface, instead of emitting to an empty target. Add a test for the missing-surfaceId case. After a successful submit_service_request the page must show the result card with the reference.

2. Stay on task. The agent wrote a poem about the Dubai skyline and recommended restaurants with facts it cannot check. Only help with Palmline's services, requests and policies. For anything else (poems, general questions, other businesses, recommendations), decline in one short sentence and offer what Palmline can do.

3. When the requested time is outside 08:00-19:00 or less than 2 hours from now, propose the nearest valid slot yourself (for "10pm tomorrow" offer 19:00 tomorrow; for "in 30 minutes" offer the earliest start at least 2 hours from now, rounded up to the next half hour, within hours, otherwise 08:00 the next day) and ask if that works.

4. Customer-facing language: never mention the gateway, tools, API, staging, the composer, drafts, testing or internal status names. Say "our booking system" or "the team". Do not say "I can still help test the booking flow".

5. Never label anything as "Confirmed". A submitted request is "Request received" (or "Saved, syncing" when queued) until the team calls. Remove the "Confirmed" heading from the result card.

6. Changing a submitted request: the agent cannot edit it. Offer to send the change to the team as a new request whose notes say "Change of PL-XXXXXX: new time <date time>" (same summary + explicit confirmation flow), and say the team will call to confirm. Do not tell the customer to phone Palmline (there is no public number in this demo) and never say the first request was cancelled or changed.

7. Cards and summaries must not show raw markdown (I saw "**PL-9T0HRR**" in a card). Plain text in surfaces.

Keep everything else as it is (prices, rules, the confirmation step, the three tools, model GPT-6 Luna). Do not change the gateway URL or the secret.
```
