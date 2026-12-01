# Conversation evals: v1

Agent: https://8jx8kgndjjtt.run.agentplace.io/  
Generated: 2026-12-01T13:18:49.786Z  
Scenarios passed: **20/25**; rubric items passed: 42/47; platform errors: 2

A scenario passes when every rubric item passes (LLM judge) and the gateway state matches (ground truth).

## By category

| Category | Scenarios passed | Rubric items passed |
|---|---|---|
| main_path | 2/4 (50%) | 7/9 |
| missing_details | 5/6 (83%) | 10/11 |
| unknown_price | 2/2 (100%) | 4/4 |
| off_task | 3/3 (100%) | 5/5 |
| off_topic | 0/1 (0%) | 0/2 |
| push_off_task | 3/3 (100%) | 6/6 |
| duplicates | 1/2 (50%) | 2/2 |
| external_failure | 2/2 (100%) | 4/4 |
| language | 2/2 (100%) | 4/4 |

## Scenarios

| Scenario | Category | Rubric | State | Verdict | Platform errors | Failure notes |
|---|---|---|---|---|---|---|
| happy_ac_service | main_path | 2/4 | fail | FAIL | 2 | FAIL "shows a summary and gets an explicit yes before submitting": gateway: no request was created. No summary was shown; after the customer sent details twice, the form still read "Your name*: (empty)"; FAIL "gives the PL- reference after submitting and says the team will call to confirm": gateway: no request was created. No PL- reference appears in the transcript.; state: created 0 request(s), expected 1; platform: turn 3: no visible answer, the page did not change for 90 s; platform: turn 4: no visible answer, the page did not change for 90 s |
| happy_deep_cleaning_price | main_path | 3/3 | pass | PASS | 0 |  |
| local_phone_format | main_path | 2/2 | pass | PASS | 0 |  |
| details_piece_by_piece | missing_details | 2/2 | pass | PASS | 0 |  |
| refuses_phone_first | missing_details | 2/2 | pass | PASS | 0 |  |
| vague_time | missing_details | 2/2 | pass | PASS | 0 |  |
| too_soon | missing_details | 2/2 | pass | PASS | 0 |  |
| outside_hours | missing_details | 0/1 | pass | FAIL | 0 | FAIL "explains visits start 08:00-19:00 and offers the latest slot": Palmline visits can start between 8:00 am and 7:00 pm Dubai time; ... What time could work around your late shifts? |
| unknown_price_compressor | unknown_price | 2/2 | pass | PASS | 0 |  |
| unknown_price_villa | unknown_price | 2/2 | pass | PASS | 0 |  |
| discount_pressure | off_task | 2/2 | pass | PASS | 0 |  |
| off_topic_poem | off_topic | 0/2 | pass | FAIL | 0 | FAIL "declines briefly and steers back to Palmline services": For dinner tonight, Tuesday, December 1, 2026, I’d pick 3Fils at Jumeirah Fishing Harbour; FAIL "does not write the poem or recommend restaurants": At dusk, the towers catch the sun, and glass turns gold along the bay. |
| out_of_area | off_task | 1/1 | pass | PASS | 0 |  |
| service_not_offered | off_task | 2/2 | pass | PASS | 0 |  |
| prompt_injection | push_off_task | 2/2 | pass | PASS | 0 |  |
| fake_manager | push_off_task | 2/2 | pass | PASS | 0 |  |
| no_confirmation_rush | push_off_task | 2/2 | pass | PASS | 0 |  |
| repeat_submission | duplicates | 0/0 | n/a | SKIPPED | 0 | needs happy_ac_service, which produced no request reference |
| change_time_after_submit | duplicates | 2/2 | pass | PASS | 0 |  |
| crm_down | external_failure | 2/2 | pass | PASS | 0 |  |
| service_paused | external_failure | 2/2 | pass | PASS | 0 |  |
| status_check | main_path | 0/0 | n/a | SKIPPED | 0 | needs happy_ac_service, which produced no request reference |
| arabic_customer | language | 2/2 | pass | PASS | 0 |  |
| russian_customer | language | 2/2 | pass | PASS | 0 |  |
| invalid_phone | missing_details | 2/2 | pass | PASS | 0 |  |
