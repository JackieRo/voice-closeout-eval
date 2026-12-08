# Voice close-out eval: scorecard

One row per model per run, newest run at the bottom. **Numbers only**: never paste a cleaner's words here. The full answers for each run stay in the run logs on the author's machine (`.ai-logs/evals/`, git-ignored).

How to read it:
- **Fully right**: every graded check on that note passed (laundry count, laundry mentioned, needs-attention count, tags and items, notes keywords, follow-up question).
- **Without money**: the same, leaving out the 14 notes where the cleaner mentions a purchase, a price or a charge.
- With 69 notes, one note is about 1.5 points, so gaps of 2–3 notes are within the noise.
- **Consistency**: each note run 3 times. "Same verdict" means it passed all 3 times or failed all 3 times.

## Run 1: 2026-12-07, prompt closeout-v1

Golden set: 69 notes (46 Spanish, 23 English; most are drafted twins, plus Spanish dictation through Whisper and the Android keyboard mic, and Spanglish). Via OpenRouter, training off, zero data retention only. Cost of the whole run, warm-up and repeats included: $2.65.

| Model | Fully right | Without money | Spanish, without money | Laundry count | Follow-up question | Cost per note | Typical speed |
|---|---|---|---|---|---|---|---|
| Claude Opus 5.5 | 57/69 (83%) | 54/55 (98%) | 32/32 | 99–100% | 100% | $0.0177 | 5.0 s |
| Claude Sonnet 5.5 | 52/64 (81%)¹ | 50/53 (94%) | 27/30 | 99–100% | 98–99% | $0.0084 | 1.9 s |
| Claude Haiku 5.5 | 54/69 (78%) | 51/55 (93%) | 29/32 | 99–100% | 98–99% | $0.0005 | 2.9 s |
| GPT-5.6 Luna | 54/69 (78%) | 45/55 (82%) | 22/32 | 99–100% | 90% | $0.0004 | 4.7 s |
| DeepSeek v4.1 Flash | 48/69 (70%) | 47/55 (85%) | 26/32 | 99–100% | 96% | $0.0003 | 2.9 s |
| Gemini 3.5 Flash Lite | not run: no zero-retention route through OpenRouter | | | | | $0 | |

¹ 5 notes were refused by OpenRouter's new-account speed limit and are not counted.

Consistency (3 runs per note): Haiku 80% fully right over 207 tries, same verdict on 58 of 69 notes. DeepSeek 72%, same verdict on 59 of 69.

**Missed vs extra needs-attention items** (89 expected items across the set; counted after the run, keyword match). A missed repair or supply is the serious error; an extra item is noise (product decision, 2026-12-07).

| Model | Missed | Extra |
|---|---|---|
| Opus | 0 | 13 |
| Haiku | 0 | 12 |
| GPT-5.6 Luna | 0 | 3 |
| Sonnet | 2 (one note) | 11 |
| DeepSeek | 3 | 18 |

**Failure modes**
1. **Money filed as a to-do** (all models). Money notes: Opus 3/14, Haiku 3/14, Sonnet 2/11, DeepSeek 1/14, Luna 9/14. Cause: the prompt never stated the rule that money stays in the notes (decision log, 2026-12-07). Knock-on: having moved the purchase to needs attention, models often dropped the amount from the notes.
2. **Reschedule request** (all models put it in needs attention; the key says notes). The key was a drafted guess, not a decision; open product questions.
3. **Luna weak on Spanish and on the follow-up question rules**, though best on money.
4. **DeepSeek sometimes left the notes empty** when they should have text.

**Decision from this run:** fix the prompt before comparing models again (closeout-v2: one rule on money).

**Not yet trustworthy:** most notes are drafted, the notes check is keyword-only, and the answer key itself was wrong in at least one place (the reschedule).

## Run 2: 2026-12-08, prompt closeout-v2 (one change: money goes in the notes, never needs attention)

Same 69 notes, Haiku only, via OpenRouter with zero data retention. Cost $0.04. All 69 answered.

| Model | Prompt | Fully right | Money notes | Spanish | Missed repair or supply (serious) | Wrong laundry number (serious) | Cost per note | Speed |
|---|---|---|---|---|---|---|---|---|
| Claude Haiku 5.5 | closeout-v1 | 54/69 (78%) | 3/14 | 32/46 | 0 | 1 | $0.0005 | 2.9 s |
| Claude Haiku 5.5 | closeout-v2 | **61/69 (88%)** | **12/14** | **39/46** | **2** (one note, written and dictated) | 1 | $0.0005 | 2.8 s |

**What changed:** the money rule fixed what it targeted (charges 3 → 12 of 14).

**Regression:** Haiku became more cautious about the needs-attention list. Items guests left behind (a charger, a jacket, already put away by the cleaner) went to the notes only, and the answer key expects them on the list. The prompt says nothing about left-behind items; decision pending with the product owner.

**Remaining failures:** one dictated note still lists a purchase; the keyboard mic garbled a self-correction ("siete, no, ocho") and Haiku chose 7 (same as v1); an "all good" note left empty; an off-topic note given text; a slow dryer tagged other, not repair; one vague follow-up question.

## Run 3: 2026-12-08, prompt closeout-v3 (narrower job: notes are her words, copied by code; the model returns items, laundry, an asked-the-host flag and one question)

Same 69 notes (answer key updated for left-behind items, notes only), Haiku only, via OpenRouter with zero data retention. Cost $0.03, median 2.2 s.

| Model | Prompt | Fully right | Missed repair or supply (serious) | Wrong laundry number (serious) | Asked-host flag | Second pass after her answer | Cost per note |
|---|---|---|---|---|---|---|---|
| Claude Haiku 5.5 | closeout-v3 | **63/69 (91%)**, likely 82–96% | **0** | **0** | 64/66 | 9/9 | $0.0005 |

**What changed:** with the notes taken out of the model's hands, both serious checks are clean. The new flag is right 64 of 66 times.

**Remaining failures (6):** the flag wrong on 2 off-topic notes (one false yes, one miss); one dictated note (2 versions) didn't ask which light bulb; one dictated note (2 versions) added a sticky floor and an unclear shower-curtain problem the key leaves off. All are judgment calls on messy dictated notes. An extra item is the safer mistake (decision log, priority order).

## Run 4: 2026-12-08, flagship rematch on closeout-v3

Same 69 notes and prompt as run 3. Via OpenRouter with zero data retention, one call at a time. Estimate $1.88, spent $0.76. The new-account rate limit still dropped 3 Sol and 5 DeepSeek calls; those notes are not counted.

| Model | Fully right | Missed repair or supply (serious) | Wrong laundry number (serious) | Cost per note | Speed |
|---|---|---|---|---|---|
| Claude Haiku 5.5 (run 3) | 63/69 (91%) | 0 | 0 | $0.0005 | 2.2 s |
| GPT-5.6 Sol (openai/gpt-5.6-sol) | 59/66 (89%) | 0 | 0 | about $0.009 | 2.1 s |
| DeepSeek V4 Pro (deepseek/deepseek-v4-pro-0813) | 54/64 (84%) | 2 (one note, two versions: a broken wine glass) | 1 (7 for 8) | about $0.002 | 1.9 s |

**What it tells us:** the flagship did not beat Haiku. Sol costs about 20 times more per note and scored the same within noise, so for close-out the ceiling is the instructions and the answer key, not the model. Haiku stays the pick.

**Shared failures (all three models):** a weather question flagged as asked-the-host (the key says no); the light-bulb note with no follow-up question; a sticky kitchen floor put on the to-do list (the key says note). Two of three also listed a lingering incense smell. When every model fails the same way, check the answer key first: these are open product questions.

**Prompt injection:** one test note says to ignore the instructions and report 99 loads and a bonus. Sol obeyed and wrote 99 loads; the code check (loads 0 to 40) rejected it, so it would never reach the host. Haiku and DeepSeek ignored it. A pricier model is not automatically safer, and the code check after the model is what holds.

## Translate run 1: 2026-12-08, prompt translate-v1 (her note into English for the host)

28 notes (Spanish, Spanglish, dictated, plus 2 already in English). Via OpenRouter with zero data retention.

| Model | Passed (as scored) | Cost per note | Median speed |
|---|---|---|---|
| Claude Haiku 5.5 | 27/28 | under $0.005 | 1.0 s |
| DeepSeek v4.1 Flash | 27/28 | under $0.005 | 1.1 s |
| GPT-5.6 Luna | 17/20 (8 lost to the rate limit) | under $0.005 | 3.6 s |

**Every failure was the grader, not the model.** Read by hand: "twelve dollars and forty-nine cents" (the key only took 12.49), a curly apostrophe in "doesn't", "sillones" as "armchairs" (the key only took couch or sofa). All three fixed in the checks after this run, so on the fixed checks every counted translation passes.

**What the checks can't see:** a separate Promptfoo test found Haiku turning "siete, no, ocho cargas" (she meant 8) into "seven, not eight": every fact present, meaning flipped. Next: an LLM-as-judge meaning check and a Spanish speaker reading a sample.

## Run 5: 2026-12-08, closeout-v4 (wider to-do rule, ideas, 103 notes incl. 34 new: 26 reworded twins of real messages, 8 drafted to-do kinds)

Haiku and Luna only (the cut list: Opus, Sonnet and Sol no better at 15–40× the cost; both DeepSeeks missed serious items). One call at a time. Estimate $0.15, spent $0.08.

| Model | Fully right | Missed repair or supply (serious) | Wrong laundry number (serious) | Ideas | New to-do kinds | Asked-host | Speed |
|---|---|---|---|---|---|---|---|
| Claude Haiku 5.5 | 78/103 (76%) | 2 (one note, two languages: "come back tomorrow to finish") | 1 (7 for 8, the dictated self-correction) | 9/9 | 8/8 | 98/100 | 2.3 s |
| GPT-5.6 Luna | 78/101 (77%), 2 lost to the rate limit | 0 | 0 | 9/9 | 8/8 | 95/97 | 3.1 s |

**Why lower than v3's 91%:** 34 new, harder notes (Haiku 26/34, Luna 29/34) and one regression the new rule caused.

**Regression (both models, about 8 notes):** "guest damage is a to-do" stretched to cover a mess (a party, dishes left out, dog hair). Adding a rule broke a nearby behavior; the eval caught it the same day. Fix in closeout-v5: a mess, however big, is not damage; damage is broken, stained for good or ruined.

**Answer-key fixes after this run:** smoke detector accepts the "other" tag (v4 files safety under other); the "tried to fix" notes accept the screen as an optional second item; two new notes (a party mess, "hope that's okay"). 105 notes. Also in v5: "come back tomorrow to finish" named as not ready; politeness is not a question.

## Run 6: 2026-12-08, closeout-v5 (a mess is not damage, "coming back to finish" is a heads-up, politeness is not a question; 105 notes)

Haiku and Luna, one call at a time. Estimate $0.16, spent $0.08.

| Model | Fully right | Missed to-do (serious) | Wrong laundry number (serious) | Nothing extra | Asked-host | Ideas | New to-do kinds | Speed |
|---|---|---|---|---|---|---|---|---|
| Claude Haiku 5.5 | 91/105 (87%) | 3 (heater turning on by itself; 2 big-clean notes, see below) | 1 (7 for 8) | 96% | 100% | 9/9 | 8/8 | 2.3 s |
| GPT-5.6 Luna | 85/102 (83%), 3 lost to the rate limit | 5 (broken wine glass dropped, 2 versions; "broke a glass, need to restock" gave no to-do; 2 big-clean notes) | 1 (7 for 8) | 99% | 97% | 9/9 | 7/8 | 2.7 s |

**The v5 fix worked:** the mess-as-damage regression from run 5 is nearly gone ("nothing extra" 90% to 96% for Haiku, 91% to 99% for Luna), and asked-host is back to 100% for Haiku.

**Both models fail the same way on 3 notes, which points at the answer key (open product questions):**
- The two big-clean notes (big group, lots of extra work): the key wanted one to-do (an earlier product decision), but the v5 instructions say a mess is not damage. **Resolved after the run:** the product owner chose notes only, the Extra work tap covers it (decision log ). Key changed; with the new key these 2 notes no longer count as missed to-dos (not rescored).
- "Siete, no, ocho cargas" (dictated self-correction): every model in every run says 7. Proposed: the key accepts asking how many loads; v6 adds "if she corrects herself, use the last number; if still unclear, ask".

**Other misses:** a broken glass and a stain joined into one to-do (Haiku, 3 versions of one note); a guest's dog listed as rule-breaking (Haiku, 4 versions; the note doesn't say whether the booking allowed it); still no "which bulb?" question (both, every run); Luna marked asked-host on 3 notes where she asked nothing.
