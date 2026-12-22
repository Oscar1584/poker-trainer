# Contributing

Thanks for wanting to help. Anyone can propose an improvement: a bug fix, a clearer explanation, more accurate solver output, better graphics, or a new feature.

This page covers:

1. [Before you start](#before-you-start)
2. [Run the app](#run-the-app)
3. [Run the tests](#run-the-tests)
4. [What a good pull request looks like](#what-a-good-pull-request-looks-like)
5. [How review works](#how-review-works)
6. [Licence](#licence)
7. [Contributor agreement](#contributor-agreement)

## Before you start

- **Small fixes** (a typo, a clear bug, a confusing sentence): open a pull request straight away.
- **Bigger changes** (a new feature, a change to how answers are worked out, new training spots): open an issue first and describe the idea. That saves you work if it doesn't fit the project.
- **Preflop charts** in `content/ranges/` are fixed. Please don't change them without discussing it in an issue first.
- **Using a coding agent?** Point it at [AGENTS.md](AGENTS.md). It holds the project's rules in a form agents follow well, and it is a useful summary for people too.

## Run the app

You need [Node.js](https://nodejs.org/) 22 and [Git](https://git-scm.com/).

1. Get the code:

   ```
   git clone https://github.com/Oscar1584/poker-trainer.git
   cd poker-trainer
   ```

2. Install the dependencies:

   ```
   npm ci
   ```

3. Start the development server, then open the address it prints (usually http://localhost:5173/poker-trainer/):

   ```
   npm run dev
   ```

Two parts are optional:

- **Solver answers.** Flop and turn answers come from solver data that is too large for the repository, so it is published as a GitHub release. Without it you can train preflop and run the tests, which bring one solved board of their own. To download it (about 210 MB):

  ```
  npm run solver-data
  ```

  Once it is installed, `npm run dev` updates it by itself whenever `content/solver-data.json` names a newer release, for example after a `git pull`.

- **Sync between devices.** Sync needs your own Firebase project and is off unless `VITE_FIREBASE_CONFIG` is set. You don't need it to work on the app: progress is saved in the browser either way.

## Run the tests

```
npm test            # unit and integration tests (takes a few minutes)
npm run typecheck   # TypeScript checks
npm run build       # typecheck and production build
```

To run one test file while you work:

```
npx vitest run tests/hand.test.ts
```

All three commands must pass before a pull request can be merged. They also run automatically on every pull request, and so do the database rules tests when a change touches the rules.

To run the database rules tests yourself, use `npm run test:rules` with the Firebase CLI and Java 25 on your PATH. This starts a local Firestore emulator with the placeholder IDs. It takes just over a minute to check the reporting cooldown. No Firebase account is needed.

## What a good pull request looks like

- **One topic.** A pull request that fixes one thing is quick to review. Split unrelated changes into separate pull requests.
- **Says what and why.** Describe the problem, what you changed and how you checked it. For a change to an answer, include the spot (positions, cards, board, the action line) and why the new answer is better: solver output, or clear poker reasoning.
- **Has tests.** Poker logic (cards, equity, strategy, grading, spaced repetition) needs tests for the new behaviour. Bug fixes need a test that failed before the fix.
- **Keeps answers repeatable.** Strategy and spot code must give the same answer every time: use the seeded random generator in `src/core/rng.ts`, never `Math.random`.
- **Bumps the content version.** If your change can change any answer or grade, bump `contentVersion` in `content/version.json`. The app then re-grades past decisions against the new content in the background, and keeps the results.
- **Works on a phone.** For screen changes, check a narrow phone-width window as well as a desktop one, and add before and after screenshots to the pull request.
- **Contains nothing private.** No passwords, keys or tokens, and no personal data.

AI tools are welcome. Whatever tools you use, you are responsible for every line you submit, and you should understand it well enough to answer questions about it.

## How review works

Nothing is merged without approval from Oscar, who owns the project and does the final check on every pull request. He may ask for changes, make small edits himself, or decline a change that doesn't fit the project. The `main` branch is protected, so no change reaches it without that review.

If you are contributing for the first time, the automatic test run on your pull request waits until it is approved to start.

## Licence

This project is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE). In short, anyone may use, change and share it for noncommercial purposes. Any commercial use needs a separate licence from Oscar Allen first.

Oscar Allen owns the project and may release future versions under a different licence.

By opening a pull request, you agree that your contribution is published under the project's licence and you accept the contributor agreement below. Every pull request has a tick box to confirm this, and nothing is merged until it is ticked.

## Contributor agreement

This short agreement lets the project keep its licence options open, including relicensing your contribution later.

1. **Words used here.** "You" means the person submitting a contribution. "Contribution" means anything you submit for inclusion in this project, such as code, text, data or images, through a pull request or any other way.
2. **You keep your copyright.** You remain the owner of your contribution.
3. **Licence to the project.** You grant Oscar Allen a perpetual, worldwide, non-exclusive, royalty-free and irrevocable licence to use, copy, change, publish, distribute, sublicense and relicense your contribution, on any terms. This includes commercial terms and licences other than the one the project uses today.
4. **Patents.** If you own patents that your contribution would infringe, you grant the same licence under those patents for the contribution as you submitted it.
5. **You have the right to contribute.** Your contribution is your own work, or you have the right to submit it under these terms. As far as you know, it does not infringe anyone else's rights. If your employer has rights to what you create, you have its permission to contribute.
6. **No warranty.** You give your contribution as it is, without any warranty.
7. **Credit.** You stay credited as the author of your commits in the project's history.
