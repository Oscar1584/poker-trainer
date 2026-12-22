# Architecture

Vite + Preact + TypeScript (strict), hosted on GitHub Pages, with a service worker for offline use. Everything runs in the browser; the only server is Firebase, for sync and problem reports.

## Layers (`src/`)

| Folder | What it does |
|---|---|
| `core/` | Cards (`rank * 4 + suit`, rank 0 = 2 … 12 = A), the 169 hand classes and 1,326 combos, a fast 7-card evaluator, ranges as `Float64Array(1326)`, board and hand classification, seeded RNG. |
| `equity/` | Exact range-vs-range equity on one board (`prepared.ts`): one sorted sweep per runout with card-removal correction. The sort order of every runout is kept, so repeated sweeps are cheap. |
| `strategy/` | `getStrategy(spot)` is the single entry point. `preflop.ts` answers from the charts and `solver/` from precomputed solver data (below). There is no fallback: a spot without an answer throws `UnsolvedSpotError`, and one whose file can't be loaded throws `SolverUnavailableError`. `actions.ts` builds the legal option list for every node, `grade.ts` holds the grading rules, `game.ts` the chip accounting. Postflop answers are built in a Web Worker (`worker.ts`, `client.ts`). |
| `spots/` | Concept keys, the curriculum, seeded spot generation (deals hands that really reach a node, using the solver's ranges and frequencies), the solved-board deck (`solved.ts`) and spot selection (`select.ts`). |
| `learn/` | FSRS scheduling, Glicko-2 ratings, spot difficulty, EV-loss stats and weakness scores. All of it is derived by replaying the event log (`derive.ts`). |
| `data/` | The append-only, versioned event log in IndexedDB, saved boards for offline training (`boards.ts`), Firebase sync, exports, the Copy for AI Review text, re-grading and problem reports (`report.ts` builds a report and its pre-filled GitHub issue link; `report-send.ts` saves it to Firestore, and `scripts/reports-to-issues.mjs`, run by a GitHub Action on a schedule, turns saved reports into issues). |
| `session/` | The session controller (practice/rated, focused practice, guided/quick, full hands, summary; sessions run until the player stops). |
| `ui/` | Screens and components. Heavy code is loaded on demand; the main entry is about 20 kB of gzipped JS. After building, `npm run check:build` checks the 20 KiB entry budget and service worker caches. Looks are listed in `looks.ts`: the base look is in `styles.css`, the others are sets of CSS variables in `looks.css`, loaded with their fonts only when one is chosen. `motion/` draws the switch animations in a temporary layer over a `Seg`, so the real buttons never change. |

`core`, `equity`, `strategy` and `learn` are pure TypeScript with no DOM or storage access, so they run the same in the app, in the worker and in the tests.

## Solver data

Flops and turns are solved offline on the trainer's exact tree and published as a GitHub release asset (`solver.tar`). The release name and the SHA-256 checksum of the archive are pinned together in `content/solver-data.json`. The installer checks the checksum and reads the staged index before replacing `public/solver/`. Update both pins when publishing new data, and bump the content version when answers can change.

The app and the strategy worker register `data/solver-loader.ts` to download and decompress files. The strategy store shares requests in flight and allows retries after temporary errors.

- `solver/index.json` lists the solved flops per opener and the turn cards stored for each. Every other file sits under a versioned folder, `solver/<dataVersion>/30/<opener>/<flop>/`, so a new data set never mixes with cached old files.
- `flop.bin.gz` holds every flop decision node; `{x,s,l}-<card>.bin.gz` hold the turn after check-check or a called 33% or 75% bet. The binary format is read by `strategy/solver/format.ts`.
- Boards are stored in one suit-canonical form; `suits.ts` maps the dealt board onto it and the answer's grids back to the dealt suits.
- `answer.ts` builds the `StrategyResult`: EVs per action (relative to folding), the solver's frequencies for the exact hand, range aggregates and facts for the explanation. Best is the most-played action among those within 0.02bb of the top EV. Lines the solver reaches less than 2% of the time are labelled `uncertain`.
- `coach.ts` writes the explanation. `jobOf` decides the one job the hand has (value, protection, bluff, pot control, bluff-catching, ...) from who folds and who calls against each option, and the text, the idea to remember and the guided questions all follow from it. `preflop-coach.ts` does the same for the charts. Both return the `Explanation` in `explanation.ts`: why the best play is right, one other option, one idea, and the numbers as detail.
- Grading on solver answers: a kind of play (fold, check or call, bet or raise) the solver uses 10% of the time or less is a mistake once it costs more than 0.02bb; otherwise the EV-loss rule applies.
- `spots/solved.ts` deals boards by the natural frequency of their board type and turns by the natural frequency of their turn type, among the stored ones.
- Loaded files are kept in the browser's Cache Storage, one cache per data version; caches of older versions are removed. `data/boards.ts` saves whole boards (the flop and all its turns) for offline training and keeps a list of them. Without a connection, only saved boards are dealt.

## Weak spots

There are over a thousand concepts and few answers for each, so `learn/weakness.ts` scores a concept from its parts: position, matchup, decision, board or turn card, hand type and the concept itself.

- The expected EV loss is the player's average plus what each part adds. The parts are fitted together, so a leak on paired boards is not blamed on the seat it was played from.
- Each part starts with 30 average spots, so small samples move it little. An answer counts half as much after 300 later ones.
- `FocusPicker` in `spots/select.ts` turns the scores into picks: each kind of decision (open, c-bet, turn probe, ...) gets an equal share, then the weakest concepts come up 3 times as often as the strongest. Under 20 answers it picks evenly. The Train button in Leaks uses the same picker, evenly, on the spots of one row.
- A missed concept comes back 5 to 10 spots later. The hands (preflop) and flops missed most recently are left out while at least half of the options remain.

## Data and sync

- Every answer, flag and setting is an event in an append-only log. Stats are never stored, only derived.
- Sync writes one Firestore document per device per day (`users/{uid}/logs/{day}_{device}`) and pulls by a server-timestamp cursor. Merging is a union of events by id.
- Anyone can create an email and password account in the app. Each account can read, write and reset only its own folder, and anonymous accounts cannot touch logs. Signed-in players (including anonymous accounts) can submit one report per minute per account. Only the reports bot can read or delete reports.
- Deploy the app before publishing `firestore.rules`. The sender writes the new report ID and a server timestamp to `reportLimits/{uid}` in the same batch as the report. During rollout it retries a refused batch once with the old timestamp-only format. After the rules update, older clients need to reload the app.

## Content

| File | Contents |
|---|---|
| `content/config/30bb.json` | Stacks, blinds and ante, open size, bet and raise menus. |
| `content/ranges/30bb/` | Opening and big blind defence charts (CSV) and the preflop equity tables (`scripts/preflop-equity.mjs` rebuilds them). |
| `content/boards/board-types.json` | The 22 flop board types with teaching notes. |
| `content/explanations/lessons.json` | The ideas to remember, one per kind of decision. |
| `content/version.json` | Content version; bump it after any change that affects answers. |

`src/spots/coverage.json` records which hand groups really occur at each node. Rebuild it after new solver data (it needs the full data installed): `BUILD_SPOT_COVERAGE=1 npx vitest run tests/spots-coverage.test.ts`.

## Adding later

The types already allow more nodes and streets. A river street, other stack depths (a new config file), 3-bet pots, multiway pots or more solver data can be added without changing existing spots or past results.
