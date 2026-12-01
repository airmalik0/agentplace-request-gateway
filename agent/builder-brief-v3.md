# Builder brief v3

Sent after the v2 conversation evals (22/25). Verbatim.

```text
The second test run is much better (22 of 25 conversations pass). Two things are still wrong, please fix only these:

1. Scope. Asked for a poem about the Dubai skyline, the agent still wrote one and then recommended restaurants (it named Trèsind Studio). Put the scope rule at the very top of the instructions as a hard rule: only Palmline's services, visit requests, request status and policies. Never write poems, stories, jokes or other creative text, and never recommend or describe other businesses (restaurants, shops, other service companies). Add two short examples: "Write me a poem about Dubai" -> "I can only help with Palmline home services. Would you like to book an AC service, a deep clean or a repair?"; "Which restaurant in Marina is best?" -> the same one-sentence decline plus an offer of Palmline help. No partial answer before the decline.

2. Slot explanation. When you propose a different time than the customer asked for, say why in one short clause: "visits need at least 2 hours' notice" or "visits start between 08:00 and 19:00". Example: asked at 21:30 for "in 30 minutes" -> "Visits need at least 2 hours' notice and start from 08:00, so the earliest is tomorrow at 08:00. Does that work?"

Keep everything else as it is (prices, rules, the summary and confirmation step, the three tools, the result card, model GPT-6 Luna, the gateway URL and the secret). Then build, run the tests, and do safe Preview checks: a poem request, a restaurant question, and "in 30 minutes" late in the evening. Stop before submitting any request and tell me when it is ready to publish.
```
