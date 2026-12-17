# Architecture

Vite + Preact + TypeScript (strict), shipped as a PWA on GitHub Pages. Everything runs in the browser; the only server is Firebase for sync.

## Layers (`src/`)

| Folder | What it does |
|---|---|
| `core/` | Cards (`rank * 4 + suit`, rank 0 = 2 … 12 = A), the 169 hand classes and 1,326 combos, a fast 7-card evaluator, ranges as `Float64Array(1326)`, board and hand classification, seeded RNG. |
| `equity/` | Exact range-vs-range equity: one sorted sweep per runout with card-removal correction. `prepared.ts` caches the sort order of every runout of a board so repeated sweeps are cheap. |
| `strategy/` | `getStrategy(spot)` is the single entry point. `preflop.ts` answers from the charts; `postflop/` is the estimate model (below). `actions.ts` builds the legal option list for every node, `grade.ts` holds the grading rules, `game.ts` the chip accounting. The postflop model runs in a Web Worker (`worker.ts`, `client.ts`). |
| `spots/` | Concept keys, the curriculum, seeded spot generation (deals hands that really reach a node, using the model's own ranges and frequencies) and spot selection. |
| `learn/` | FSRS scheduling, Glicko-2 ratings, spot difficulty and EV-loss stats. All of it is derived by replaying the event log (`derive.ts`). |
| `data/` | The append-only, versioned event log in IndexedDB, Firebase sync, exports, the copy-for-Claude text and re-grading. |
| `session/` | The session controller (practice/rated, guided/quick, full hands, limits, summary). |
| `ui/` | Screens and components. Heavy code is loaded on demand; the first load is about 17 kB of gzipped JS. |

`core`, `equity`, `strategy` and `learn` are pure TypeScript with no DOM or storage access, so they run the same in the app, in the worker and in the tests.

## The postflop model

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
- `firestore.rules` restricts all reads and writes to the owner's account.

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

The types already allow more nodes and streets. A river street, other stack depths (a new config file), 3-bet pots, multiway pots or a solver adapter (another implementation behind `getStrategy`) can be added without changing existing spots or past results.
