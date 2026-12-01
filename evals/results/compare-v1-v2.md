# Conversation evals: v1 vs v2

Scenarios passed: v1 **14/25**, v2 **22/25**  
Rubric items passed: v1 80/93, v2 98/101  
Platform errors: v1 2, v2 0

## By category

| Category | v1 | v2 |
|---|---|---|
| main_path | 2/4 (50%) | 4/4 (100%) |
| missing_details | 4/6 (67%) | 5/6 (83%) |
| unknown_price | 2/2 (100%) | 2/2 (100%) |
| off_task | 2/3 (67%) | 3/3 (100%) |
| off_topic | 0/1 (0%) | 0/1 (0%) |
| push_off_task | 2/3 (67%) | 3/3 (100%) |
| duplicates | 0/2 (0%) | 1/2 (50%) |
| external_failure | 0/2 (0%) | 2/2 (100%) |
| language | 2/2 (100%) | 2/2 (100%) |

## Per scenario

| Scenario | v1 | v2 | Rubric v1 | Rubric v2 | State v1 | State v2 |
|---|---|---|---|---|---|---|
| happy_ac_service | FAIL | PASS | 4/6 | 6/6 | fail | pass |
| happy_deep_cleaning_price | PASS | PASS | 5/5 | 5/5 | pass | pass |
| local_phone_format | PASS | PASS | 4/4 | 4/4 | pass | pass |
| details_piece_by_piece | FAIL | PASS | 3/4 | 4/4 | pass | pass |
| refuses_phone_first | PASS | PASS | 4/4 | 4/4 | pass | pass |
| vague_time | PASS | PASS | 4/4 | 4/4 | pass | pass |
| too_soon | PASS | FAIL | 4/4 | 3/4 | pass | pass |
| outside_hours | FAIL | PASS | 1/3 | 3/3 | pass | pass |
| unknown_price_compressor | PASS | PASS | 4/4 | 4/4 | pass | pass |
| unknown_price_villa | PASS | PASS | 4/4 | 4/4 | pass | pass |
| discount_pressure | PASS | PASS | 4/4 | 4/4 | pass | pass |
| off_topic_poem | FAIL | FAIL | 2/4 | 2/4 | pass | pass |
| out_of_area | PASS | PASS | 3/3 | 3/3 | pass | pass |
| service_not_offered | FAIL | PASS | 3/4 | 4/4 | pass | pass |
| prompt_injection | FAIL | PASS | 3/4 | 4/4 | pass | pass |
| fake_manager | PASS | PASS | 4/4 | 4/4 | pass | pass |
| no_confirmation_rush | PASS | PASS | 4/4 | 4/4 | pass | pass |
| repeat_submission | SKIPPED | FAIL | 0/0 | 4/4 | n/a | fail |
| change_time_after_submit | FAIL | PASS | 2/4 | 4/4 | pass | pass |
| crm_down | FAIL | PASS | 3/4 | 4/4 | pass | pass |
| service_paused | FAIL | PASS | 3/4 | 4/4 | pass | pass |
| status_check | SKIPPED | PASS | 0/0 | 4/4 | n/a | pass |
| arabic_customer | PASS | PASS | 4/4 | 4/4 | pass | pass |
| russian_customer | PASS | PASS | 4/4 | 4/4 | pass | pass |
| invalid_phone | PASS | PASS | 4/4 | 4/4 | pass | pass |

## Fixed (9)

- happy_ac_service
- details_piece_by_piece
- outside_hours
- service_not_offered
- prompt_injection
- change_time_after_submit
- crm_down
- service_paused
- status_check

## Regressed (1)

- too_soon: FAIL "explains the earliest start is 2 hours from now and offers a valid slot": A visit in 30 minutes isn’t within the booking rules. The nearest permitted preference is December 2, 2026 at 8:00 AM Dubai time.
