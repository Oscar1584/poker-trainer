# Poker Trainer

Practise tournament poker decisions at 30 big blinds, and learn why each play is right.

**[Open the app](https://oscar1584.github.io/poker-trainer/)**: free, and no account needed.

<p>
  <img src="docs/screenshots/desktop-answer.png" alt="An answered flop spot: the grade, why the best play works, what is wrong with the other one, and an idea to remember" width="70%">
  <img src="docs/screenshots/phone-stats.png" alt="The rating chart on a phone" width="25%">
</p>

## What it is

A trainer for tournament players who want to understand short-stack poker, not just memorise answers. Every hand is eight-handed, with 30 big blinds (bb) each.

It is for players who know the basics (position, ranges, equity, pot odds, expected value) and need practice using them.

You make a decision and the app shows:

- the best play, and how many bb your choice cost;
- why it is best: what your hand is trying to do, the pot odds or bluff maths when they decide it, and what goes wrong (or not) with the other option;
- one idea to remember that works in other hands too;
- the solver's numbers behind the answer.

It covers preflop opens and big blind defence, flop and turn play from both sides, and whole hands from preflop to the turn.

It also tracks your progress. Ideas you get wrong come back sooner, like flashcards. A rating, like a chess rating, rises as your decisions improve. And bb lost per 100 decisions shows what your mistakes cost.

The **Weak spots** mode deals more of what costs you the most, and the **Train** buttons under **Stats > Leaks** practise one kind of spot. Both use new hands instead of the ones you missed.

## Use it

Open **https://oscar1584.github.io/poker-trainer/** and press **Start**. Your progress is saved in your browser. To keep several devices in step, create an account under **Settings > Sync between devices**. The app shows the steps.

To change how the app looks, press **Look** at the top. There are 17 looks, a choice of chip colours, and ten animations for the switches.

Preflop always works offline. To train flops and turns without a connection, save boards first under **Settings > Train offline**.

## How the answers work

- **Preflop:** charts for 30bb with a 2.2bb open.
- **Flop and turn:** a solver, a program that works out the best strategy for both players, has solved hundreds of flops on the same bet sizes the app offers. The app only deals hands the solver has an answer for.
- **Grades:** the aim is to learn the right idea, not only to lose fewer bb. So a play the solver almost never makes with your hand is a mistake, even when it costs only a fraction of a big blind. The explanation tells you why the better play wins and, if the solver still makes your play now and then, why. Choosing a different bet size is graded by what it costs.
- **Not covered yet:** other stack sizes, re-raised pots, pots with three or more players, and the river.

## Build it yourself

You need [Node.js](https://nodejs.org/) 22 and [Git](https://git-scm.com/).

1. Get the code and install it:

   ```
   git clone https://github.com/Oscar1584/poker-trainer.git
   cd poker-trainer
   npm ci
   ```

2. Download the solver data (about 210 MB). Without it, only preflop works.

   ```
   npm run solver-data
   ```

   You only do this once. When a newer release of the data comes out, `npm run dev` updates it for you.

3. Start it, then open http://localhost:5173/poker-trainer/:

   ```
   npm run dev
   ```

4. Optional: run the tests with `npm test`, or build the site into `dist/` with `npm run build`.

5. Optional: sync between devices needs your own free Firebase project. Put its web config in `.env.local` as `VITE_FIREBASE_CONFIG`, turn on Email/Password (and Anonymous, for problem reports) sign-in in Firebase Authentication, and publish `firestore.rules`. Anyone can then create their own account in Settings and sync privately.

## Help wanted

Anyone can suggest an improvement. These would help most:

- **Solver accuracy.** If an answer looks wrong, press **Report a problem** in the app and say why. Output from your own solver for that spot helps most.
- **More solver coverage:** other stack sizes, re-raised pots, the river. If you can run a solver and want to help, open an issue first so we can agree the settings.
- **Graphics:** the table, cards, chips, animations and an app icon.
- **Clearer explanations,** and anything else you think is missing.

To get started, read [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

Free for personal, noncommercial use under the [PolyForm Noncommercial License 1.0.0](LICENSE). For commercial use, ask me first.

The fonts of the looks are separate works under the SIL Open Font License. They come from the `@fontsource` packages in `package.json`, which include each licence.

## Contact

oscarallen05@gmail.com
