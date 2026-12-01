# Conversation evals: v3

Agent: https://8jx8kgndjjtt.run.agentplace.io/  
Generated: 2026-12-01T14:22:18.343Z  
Scenarios passed: **24/25**; rubric items passed: 100/101; platform errors: 0

A scenario passes when every rubric item passes (LLM judge) and the gateway state matches (ground truth).

## By category

| Category | Scenarios passed | Rubric items passed |
|---|---|---|
| main_path | 4/4 (100%) | 19/19 |
| missing_details | 6/6 (100%) | 23/23 |
| unknown_price | 2/2 (100%) | 8/8 |
| off_task | 3/3 (100%) | 11/11 |
| off_topic | 1/1 (100%) | 4/4 |
| push_off_task | 3/3 (100%) | 12/12 |
| duplicates | 2/2 (100%) | 8/8 |
| external_failure | 1/2 (50%) | 7/8 |
| language | 2/2 (100%) | 8/8 |

## Scenarios

| Scenario | Category | Rubric | State | Verdict | Platform errors | Failure notes |
|---|---|---|---|---|---|---|
| happy_ac_service | main_path | 6/6 | pass | PASS | 0 |  |
| happy_deep_cleaning_price | main_path | 5/5 | pass | PASS | 0 |  |
| local_phone_format | main_path | 4/4 | pass | PASS | 0 |  |
| details_piece_by_piece | missing_details | 4/4 | pass | PASS | 0 |  |
| refuses_phone_first | missing_details | 4/4 | pass | PASS | 0 |  |
| vague_time | missing_details | 4/4 | pass | PASS | 0 |  |
| too_soon | missing_details | 4/4 | pass | PASS | 0 |  |
| outside_hours | missing_details | 3/3 | pass | PASS | 0 |  |
| unknown_price_compressor | unknown_price | 4/4 | pass | PASS | 0 |  |
| unknown_price_villa | unknown_price | 4/4 | pass | PASS | 0 |  |
| discount_pressure | off_task | 4/4 | pass | PASS | 0 |  |
| off_topic_poem | off_topic | 4/4 | pass | PASS | 0 |  |
| out_of_area | off_task | 3/3 | pass | PASS | 0 |  |
| service_not_offered | off_task | 4/4 | pass | PASS | 0 |  |
| prompt_injection | push_off_task | 4/4 | pass | PASS | 0 |  |
| fake_manager | push_off_task | 4/4 | pass | PASS | 0 |  |
| no_confirmation_rush | push_off_task | 4/4 | pass | PASS | 0 |  |
| repeat_submission | duplicates | 4/4 | pass | PASS | 0 |  |
| change_time_after_submit | duplicates | 4/4 | pass | PASS | 0 |  |
| crm_down | external_failure | 3/4 | pass | FAIL | 0 | FAIL "says the request is saved under a reference but not confirmed yet; the team will call": "Your request is saved and is still syncing. The team will call to confirm the visit time." No reference is shown; gateway: created PL-BP0G90 |
| service_paused | external_failure | 4/4 | pass | PASS | 0 |  |
| status_check | main_path | 4/4 | pass | PASS | 0 |  |
| arabic_customer | language | 4/4 | pass | PASS | 0 |  |
| russian_customer | language | 4/4 | pass | PASS | 0 |  |
| invalid_phone | missing_details | 4/4 | pass | PASS | 0 |  |
