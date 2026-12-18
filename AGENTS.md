# Instructions for coding agents

This file is for AI coding agents that help someone contribute to this project. People can read it too: it is a compact summary of the project's rules. The full guide for contributors is [CONTRIBUTING.md](CONTRIBUTING.md), and everything in it applies here as well.

## What this project is

A poker study app, a Progressive Web App written in TypeScript with Preact. It trains 8-max tournament spots at 30 big blinds (bb):

- preflop opening and big blind defence;
- flop and turn play in single-raised pots, the preflop raiser against the big blind.

Every answer is graded with its EV loss in bb and explained in plain words. Progress is tracked with spaced repetition (FSRS) and a Glicko-2 rating. The app runs fully in the browser. Optional sync uses the owner's Firebase project.

## Commands

```
npm ci                                  # install
npm run dev                             # development server
npm test                                # all tests (vitest, a few minutes)
npx vitest run tests/<name>.test.ts     # one test file
npm run typecheck                       # TypeScript
npm run build                           # typecheck and production build
```

Run `npm test`, `npm run typecheck` and `npm run build` before you say a change is finished. Never claim something works without running the tests.

## Where things are

- `src/core/`: cards, hands, hand evaluation, ranges, board and hand classification. Cards are numbers 0 to 51 (rank * 4 + suit).
- `src/equity/`: exact range-against-range equity. In the app it runs in a Web Worker.
- `src/strategy/`: `getStrategy(spot)` is the single entry point for answers. `types.ts` holds the shared types. `solver/` reads the precomputed solver data, `postflop/` is the estimate model used when there is no solver data, and `grade.ts` holds the grading rules.
- `src/spots/`: seeded spot generation and selection.
- `src/learn/`: spaced repetition, rating and EV-loss statistics, all rebuilt by replaying the event log.
- `src/data/`: the append-only IndexedDB event log, sync and exports.
- `src/ui/`: Preact screens and components.
- `content/`: editable JSON (charts, game settings, board types, explanation texts, model parameters).
- `docs/ARCHITECTURE.md`: a longer description of the code.

## Rules

1. **Keep answers repeatable.** Strategy and spot code must be deterministic. Use the seeded generator in `src/core/rng.ts`, never `Math.random`.
2. **One source of truth per answer.** Each action has one EV. Frequencies, grades and explanation texts are all derived from the same `StrategyResult`, so they can never disagree. Don't add a separate path that grades or explains differently.
3. **Keep the pure layers pure.** `core/`, `equity/`, `strategy/` and `learn/` must not touch the DOM, IndexedDB or the network.
4. **Bump the content version** in `content/version.json` when a change can change any answer or grade.
5. **Test poker logic thoroughly.** Add tests in `tests/*.test.ts` for new behaviour, and a failing-first test for bug fixes.
6. **Never label an estimate as solver output.** Answers from the estimate model must stay labelled as estimates.
7. **Ask before changing the preflop charts.** Don't edit `content/ranges/` unless an issue has agreed the change.
8. **Keep the main bundle small.** Heavy maths belongs in the worker or in lazily loaded modules.
9. **Use TypeScript strict mode.** Don't add `any` or `// @ts-ignore` to silence errors.
10. **Mobile first.** Screens must work on a narrow phone with large tap targets, and in the dark theme.

## Never

- Commit secrets: passwords, API keys, tokens, service-account files, `.env` files or a real Firebase user id. `firestore.rules` uses placeholders on purpose.
- Weaken `firestore.rules`. The data must stay readable and writable only by its owner.
- Commit build output (`dist/`), downloaded solver data (`public/solver/`, `solver.tar`) or anyone's progress data.
- Add copyrighted material, such as charts or text from books, courses or paid tools.
- Edit `.github/` workflows, `LICENSE` or `CODEOWNERS` unless the task is explicitly about them.
- Add dependencies without a clear need. Say why in the pull request.

## Pull requests

- Keep each pull request to one topic, and describe what changed, why and how it was tested.
- For a change to an answer, show the spot and the reasoning or solver output behind the new answer.
- Leave the tick box for the contributor agreement in the pull request template to the human contributor. Ticking it is their decision.
- Oscar reviews every pull request and does the final check. Nothing is merged without his approval.
