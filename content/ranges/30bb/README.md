# 30bb preflop ranges

Two editable CSV files. The app bundles them at build time (`src/core/rangedata.ts`) and checks every row when it loads them.

| File | Contents |
|-|-|
| `rfi.csv` | 30bb RFI, corrected for a 2.2x open. Seats UTG, UTG+1, LJ, HJ, CO, BTN. |
| `bb_defence.csv` | BB defence vs a 2.2x open from each of those seats (unverified). |

Every chart has exactly one row for each of the 169 hand classes. Hands are written as usual: `AA`, `AKs`, `AKo`, `T9s`. The higher rank comes first, and `T` is ten.

## rfi.csv

`seat,hand,action,accepted,mix_raise,note`

| Column | Meaning |
|-|-|
| `seat` | `UTG`, `UTG+1`, `LJ`, `HJ`, `CO` or `BTN` |
| `hand` | Hand class |
| `action` | What we play: `raise` or `fold` |
| `accepted` | Answers that count as correct, joined with `\|`. `raise\|fold` marks a borderline open: both answers are fine. Must include `action`. |
| `mix_raise` | Reference mixed raise frequency, 0 to 1. Shown for information only; grading uses `action` and `accepted`. |
| `note` | Empty, or `corrected` when the play deliberately differs from the reference mix |

Opening ranges are built from this file with weights: `raise` = 1, a borderline hand (`raise\|fold` accepted) = 0.5, `fold` = 0.

## bb_defence.csv

`opener,hand,allin,raise,call,fold,action,accepted,verified,note`

| Column | Meaning |
|-|-|
| `opener` | Seat that opened (2.2bb) |
| `hand` | BB's hand class |
| `allin`, `raise`, `call`, `fold` | Mixed frequencies, 0 to 1. Three decimals, summing to 1. `allin` is a 30bb jam; `raise` is a 3-bet to 8bb. |
| `action` | The single action we play |
| `accepted` | Answers that count as correct, joined with `\|`. Must include `action`. |
| `verified` | `no` until the chart has been checked, then `yes` |
| `note` | Empty, or `widened for 2.2x` |

How `action` and `accepted` are derived from the frequencies:
1. Drop any action under 10% of the hand, then renormalise.
2. `action` is the largest remaining action. If two are within 2 points, the earlier one in the order allin, raise, call, fold wins.
3. `accepted` is every action with at least 35% after step 1.

**Widened for 2.2x.** The unadjusted frequencies assume a 2.3bb open. There the BB needs 1.3 / 6.1 = 21.3% to call; against our 2.2bb open it needs 1.2 / 5.9 = 20.3%.
- Some marginal hands, mostly weak offsuit hands at the edge of the calling range, had part of their fold frequency moved to call. The amount is at most half of the fold share.
- The method: equity is compared with the chart's own call/fold boundary, row by row.
- Every changed row says `widened for 2.2x`. Each chart has 4 to 8 such hands, together adding about 1–2% of all hands to the defence.

## Editing

1. Edit the CSV in any text editor or spreadsheet. Keep the header, the column order and all 169 hands per chart, and save as plain UTF-8 CSV.
2. Keep `action` inside `accepted`. In `bb_defence.csv`, keep the four frequencies summing to 1, to within 0.0015.
3. Run `npm test`. The tests check every chart, including that the files parse, that nothing is missing, and that the totals add up.
4. **Bump `contentVersion` in `content/version.json`.** Past decisions are re-graded against the newest content version, and the original grade is kept.
