# Architecture

Vite + Preact + TypeScript (strict), shipped as a PWA on GitHub Pages. Everything runs in the browser; the only server is Firebase for sync.

## Layers (`src/`)

| Folder | What it does |
|---|---|
| `core/` | Cards (`rank * 4 + suit`, rank 0 = 2 … 12 = A), the 169 hand classes and 1,326 combos, a fast 7-card evaluator, ranges as `Float64Array(1326)`, board and hand classification, seeded RNG. |
| `equity/` | Exact range-vs-range equity: one sorted sweep per runout with card-removal correction. `prepared.ts` caches the sort order of every runout of a board so repeated sweeps are cheap. |
| `strategy/` | `getStrategy(spot)` is the single entry point. `preflop.ts` answers from the charts; `solver/` answers from precomputed solver data and `postflop/` is the estimate model (both below); `postflop/router.ts` tries the solver first and falls back to the model. `actions.ts` builds the legal option list for every node, `grade.ts` holds the grading rules, `game.ts` the chip accounting. The postflop model runs in a Web Worker (`worker.ts`, `client.ts`). |
| `spots/` | Concept keys, the curriculum, seeded spot generation (deals hands that really reach a node, using the solver's or the model's ranges and frequencies), the solved-board deck (`solved.ts`) and spot selection. |
| `learn/` | FSRS scheduling, Glicko-2 ratings, spot difficulty and EV-loss stats. All of it is derived by replaying the event log (`derive.ts`). |
| `data/` | The append-only, versioned event log in IndexedDB, Firebase sync, exports, the Copy for AI Review text, re-grading and problem reports (`report.ts` builds a report and its pre-filled GitHub issue link; `report-send.ts` saves it to Firestore, and `scripts/reports-to-issues.mjs`, run hourly by a GitHub Action, turns saved reports into issues). |
| `session/` | The session controller (practice/rated, guided/quick, full hands, summary; sessions run until the player stops). |
| `ui/` | Screens and components. Heavy code is loaded on demand; the main entry is about 17 kB of gzipped JS. After building, `npm run check:build` checks the 20 KiB entry budget and service worker caches. |

`core`, `equity`, `strategy` and `learn` are pure TypeScript with no DOM or storage access, so they run the same in the app, in the worker and in the tests.

## Solver data

Flops and turns are solved offline on the trainer's exact tree and published as a GitHub release asset (`solver.tar`). The release name and the SHA-256 checksum of the archive are pinned together in `content/solver-data.json`. The installer checks the checksum and reads the staged index before replacing `public/solver/`. Update both pins when publishing new data, and bump the content version when answers can change.

The app and the strategy worker register `data/solver-loader.ts` to download and decompress files. The strategy store shares requests in flight and allows retries after temporary errors.

- `solver/index.json` lists the solved flops per opener and the turn cards stored for each. Every other file sits under a versioned folder, `solver/<dataVersion>/30/<opener>/<flop>/`, so a new data set never mixes with cached old files.
- `flop.bin.gz` holds every flop decision node; `{x,s,l}-<card>.bin.gz` hold the turn after check-check or a called 33% or 75% bet. The binary format is read by `strategy/solver/format.ts`.
- Boards are stored in one suit-canonical form; `suits.ts` maps the dealt board onto it and the answer's grids back to the dealt suits.
- `answer.ts` builds the same `StrategyResult` as the model: EVs per action (relative to folding), the solver's frequencies for the exact hand, range aggregates and facts for the explanation. Best is the most-played action among those within 0.02bb of the top EV. Lines the solver reaches less than 2% of the time are labelled `uncertain`.
- `reasoning.ts` turns the solver's numbers into words: the hand's job (value, protection, bluff, pot control, bluff-catch, ...) from what the opponent does against each bet (fold share and the hand's equity against the hands that fold and the hands that continue, with card removal), and a reason for every other option. Templates live in `content/explanations/postflop.json`.
- Grading on solver answers: a kind of play (fold, check or call, bet or raise) the solver uses 10% of the time or less is a mistake once it costs more than 0.02bb; otherwise the EV-loss rule applies.
- `spots/solved.ts` deals boards by the natural frequency of their board type and turns by the natural frequency of their turn type, among the stored ones.
- The service worker caches data files as they are used (cache first), so solved boards keep working offline once loaded.

## The postflop model

Used where there is no solver data.

One model for every flop and turn node, driven by `content/strategy/params.json`:

1. Ranges reaching the node come from the preflop charts and the model's own earlier-street frequencies.
2. Each side's range is split into buckets by hand group and equity; one exact sweep gives every combo's equity against every opponent bucket.
3. Each action's EV uses fold equity from the opponent's response, the share of the pot a hand realises (by hand group, position and SPR; called pots are split so both shares add up to the pot) and, for raises and all-ins, the follow-up decisions.
4. Both players best-respond to each other's averaged strategy over a fixed number of passes, so the result is deterministic.
5. Frequencies come from the EVs (`freqsFromEvs`); grades come from EV loss (`gradeAction`); explanations are rendered from the same result.

Spots where the model is known to be weak (anchor misses, rare lines, oscillation) are labelled `uncertain`. The anchor tests in `tests/anchors.test.ts` hold it to a set of well-known 30bb results.

## Data and sync

- Every answer, flag and setting is an event in an append-only log. Stats are never stored, only derived.
- Sync writes one Firestore document per device per day (`users/{uid}/logs/{day}_{device}`) and pulls by a server-timestamp cursor. Merging is a union of events by id.
- Only the owner can read, write or reset their progress. Signed-in players (including anonymous accounts) can submit one report per minute per account. Only the reports bot can read or delete reports.
- Deploy the app before publishing `firestore.rules`. The sender writes the new report ID and a server timestamp to `reportLimits/{uid}` in the same batch as the report. During rollout it retries a refused batch once with the old timestamp-only format. After the rules update, older clients need to reload the app.

## Content

| File | Contents |
|---|---|
| `content/config/30bb.json` | Stacks, blinds and ante, open size, bet and raise menus. |
| `content/ranges/30bb/` | Opening and big blind defence charts (CSV) and the preflop equity tables (`scripts/preflop-equity.mjs` rebuilds them). |
| `content/boards/board-types.json` | The 22 flop board types with teaching notes. |
| `content/explanations/` | Explanation templates. |
| `content/strategy/params.json` | Postflop model parameters. |
| `content/version.json` | Content version; bump it after any change that affects answers. |

`src/spots/coverage.json` records which hand groups really occur at each node. Rebuild it after changing model parameters: `BUILD_SPOT_COVERAGE=1 npx vitest run tests/spots-coverage.test.ts`.

## Adding later

The types already allow more nodes and streets. A river street, other stack depths (a new config file), 3-bet pots, multiway pots or more solver data can be added without changing existing spots or past results.
