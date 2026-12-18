# Poker Trainer

A study tool for 8-max MTTs at 30bb with a big-blind ante and a 2.2x open. It drills preflop, flop and turn decisions, explains every answer, schedules reviews with spaced repetition (FSRS) and tracks a Glicko-2 skill rating and bb EV loss.

**App:** https://oscar1584.github.io/poker-trainer/

## What it trains

- **Preflop:** opening from UTG, HJ and BTN (all six seats in the chart), and big blind defence against each opener (fold, call, 3-bet or jam).
- **Flop:** single-raised pots, opener in position against the big blind. The raiser's c-bet (check, 33%, 55% or 75%), the big blind facing a c-bet, and the raiser facing a check-raise. Every one of the 1,755 strategically different flops can come up; board types are the learning units.
- **Turn:** second barrels, the big blind facing them, delayed c-bets, probe bets and the raiser facing a probe.
- **Full hand:** one hand from preflop to the turn. If your action is fine the hand follows your line; if it's a mistake you get the explanation and the hand carries on along the best line.

Every answer is graded **best**, **acceptable** or **mistake** with its EV loss in bb, a confidence label (clear-cut, standard, close or uncertain) and a short explanation that can be expanded. Range grids are hidden behind "Show ranges".

## How the answers are made

- **Preflop** answers come from fixed 30bb charts (opening ranges corrected for a 2.2x open; big blind defence widened for the smaller open and not independently verified).
- **Postflop** answers come from precomputed solver output where it exists, labelled **Solver output**. The flops and turns are solved on the exact game tree the trainer uses (30bb, 2.2x open, flop bets 33/55/75%, turn bets 60/85% plus all-in, raises to 3x) to within about 0.3% of the pot. Drills and full hands deal from these solved boards, with a few turn cards stored for each flop. The data ships as a release asset and is unpacked into the site when it deploys.
- Anything else (a line or turn card that isn't stored, or a board whose data isn't available offline) falls back to my own estimate model. For each spot it computes exact range-vs-range equities (every runout, with card removal), then works out an EV for every legal action using fold equity, equity realisation by hand type, position and stack-to-pot ratio, and a few rounds of best responses between the two players. Frequencies are derived from those EVs, and grades come from EV loss, so the grade, the numbers and the explanation always agree. Spots where the model is shaky are labelled **uncertain**.
- The same spot always gets the same answer for a given content version. When the content changes, past decisions are re-graded and the original grade is kept.

## Learning and stats

- **Practice** mode mixes due reviews with about 10 new concepts a day. **Rated** mode only uses concepts you've already met and counts fully towards your rating.
- A mistake brings the exact same spot back once a few spots later (it doesn't count towards the rating), then fresh variants over the following days.
- Stats: overall and per-dimension ratings, bb lost per 100 decisions with trends, leaks, session comparisons and spot difficulty.
- Every answer can be flagged with a note ("I disagree").
- **Copy for Claude** copies a spot or a whole session as text with a review prompt. Exports: this session, everything or a date range, as CSV, JSON or Markdown.

## Install on iPad or phone

- **iPad / iPhone (Safari):** open the app link, tap Share, then **Add to Home Screen**.
- **Android (Chrome):** open the link, then menu → **Install app** (or **Add to Home screen**).

It works offline once installed. When a new version is out, the app shows **Update available**; tap **Reload**.

## Sync between devices

Progress is stored on the device and synced through Firebase (free tier), so the same history appears on every device. Open **Settings** and sign in with the sync account's email and password once per device. Only the owner's account can read or write the data (see `firestore.rules`). The Firebase web config in the build is public by design; it only identifies the project.

## Development

```
npm install
npm test          # vitest
npm run dev       # dev server
npm run build     # typecheck + production build
```

Sync is off unless `VITE_FIREBASE_CONFIG` is set (a JSON object with the Firebase web config, e.g. in `.env.local`). The deploy workflow reads it from the repository variable `FIREBASE_CONFIG`.

Content lives in `content/` (ranges, config, board types, explanation texts, model parameters). Bump `content/version.json` after changing anything that affects answers. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the code is laid out.

## Known limitations

- Only single-raised pots, opener vs big blind, at 30bb. No river, 3-bet pots, multiway pots or other stack depths yet (the code is set up for them).
- Solver output covers a sample of flops and a few turn cards per flop, not every board. Offline, only boards you've already loaded have solver answers.
- Model answers (the fallback) are estimates. Known weak points: bet-size choices are often close, the raiser can split its sizes by hand strength more than a solver would, and some turn lines are labelled uncertain.
- After an all-in the board isn't dealt out.

## Contact

Questions or suggestions: oscarallen05@gmail.com
