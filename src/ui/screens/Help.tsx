import { useEffect } from 'preact/hooks';
import { ReportButton } from '../components/ReportButton';
import { CONFIDENCE } from '../names';

const SECTIONS = [
  { id: 'how', title: 'How the trainer works' },
  { id: 'turn', title: 'Turn and Full hand' },
  { id: 'grades', title: 'Grades and confidence' },
  { id: 'ev', title: 'Where the answers come from' },
  { id: 'install', title: 'Install the app' },
  { id: 'sync', title: 'Sync setup' },
  { id: 'keys', title: 'Keyboard shortcuts' },
  { id: 'report', title: 'Report a problem' },
];

export default function HelpScreen({ query }: { query: URLSearchParams }) {
  const target = query.get('s');
  useEffect(() => {
    if (target) document.getElementById(`help-${target}`)?.scrollIntoView({ block: 'start' });
  }, [target]);

  return (
    <main class="page help">
      <h1>Help</h1>
      <nav class="panel toc" aria-label="Contents">
        {SECTIONS.map((s) => (
          <a key={s.id} href={`#/help?s=${s.id}`}>
            {s.title}
          </a>
        ))}
      </nav>

      <section class="panel" id="help-how">
        <h2>How the trainer works</h2>
        <p>
          Every spot is an 8-max tournament hand at 30bb. Someone opens to 2.2bb from UTG, HJ or the button and the big blind defends, so after a call the
          pot is 5.9bb with 26.8bb behind: a stack-to-pot ratio (SPR) of about 4.5. You play either the raiser or the big blind.
        </p>
        <ul class="bullets">
          <li>
            <b>Concepts, not hands.</b> What you learn is a concept, for example "button c-bet on an ace-high dry board with a weak hand". Each time a concept
            comes back you get a fresh hand from it.
          </li>
          <li>
            <b>Practice</b> mixes due reviews with new concepts, in random order. After a mistake the exact same spot comes back a few spots later, so
            you can fix it while it is fresh.
          </li>
          <li>
            <b>Rated</b> deals fresh spots from concepts you have already met and moves your rating more. The concept name stays hidden until you answer.
          </li>
          <li>
            <b>Default</b> goes straight to the decision. <b>Guided</b> asks two or three short questions first (who has the range advantage, who has
            the strongest hands, what your hand wants). Rated sessions always use the Default style, because the guided questions can hint at the answer.
          </li>
          <li>
            <b>Sessions have no length.</b> Play as long as you like. <b>End</b> shows a summary; going back to Train ends the session without one. Every
            answer is saved as you go.
          </li>
          <li>
            Your history is stored on this device as a log of decisions. Your rating, EV-loss charts, leaks and review schedule are all worked out from it.
          </li>
        </ul>
      </section>

      <section class="panel" id="help-turn">
        <h2>Turn and Full hand</h2>
        <ul class="bullets">
          <li>
            <b>Turn</b> spots follow a flop line: the raiser's second barrel after a called c-bet and the big blind facing it, a delayed c-bet after the flop
            was checked through, the big blind's probe bet, and the raiser facing that probe. Turn concepts are named by what the turn card changes (a blank,
            an overcard, a paired board, a flush or straight that completes, a new flush draw) and come after the flop concepts they build on. Bets are 60% or
            85% of the pot, plus all-in once the stack-to-pot ratio is below 3.2.
          </li>
          <li>
            <b>Full hand</b> plays one hand from your seat, from preflop to the turn (the river isn't trained). Choose positions in the filters: UTG, HJ or the
            button as the opener, or the big blind against them. Every decision is graded and scheduled like a normal spot.
          </li>
          <li>
            <b>Best or acceptable</b>: the hand goes on with your action. <b>Mistake</b>: the feedback explains it and the hand goes on with the best action
            instead, so you always see the line a good player would reach.
          </li>
          <li>
            Some lines aren't trained yet: a 3-bet pot ends after preflop, and a called flop check-raise ends after the flop. Decisions that aren't trained
            spots (for example calling an all-in over your own check-raise) are played by the trainer, shown in the history and not graded.
          </li>
          <li>
            At the end you see the opponent's cards, the whole line and the EV lost in that hand. The board isn't run out after an all-in: judge the
            decisions, not the cards that come. A hand in progress always finishes, even when the session time is up.
          </li>
        </ul>
      </section>

      <section class="panel" id="help-grades">
        <h2>Grades and confidence</h2>
        <ul class="bullets">
          <li>
            <b class="grade-s best">Best</b>: the option with the highest EV.
          </li>
          <li>
            <b class="grade-s acceptable">Acceptable</b>: played at least 25% of the time in the strategy, or within max(0.1bb, 2% of the pot) of the best.
            Preflop, the chart decides which options are acceptable.
          </li>
          <li>
            <b class="grade-s mistake">Mistake</b>: anything else. The bb amount shows how big it was.
          </li>
        </ul>
        <p>
          <b>EV loss</b> is how many big blinds the choice gives up on average compared with the best option. The stats show it per 100 decisions (bb/100),
          and lower is better. <b>Accuracy</b> means the share of best or acceptable answers.
        </p>
        <p>Every answer also gets a confidence level:</p>
        <ul class="bullets">
          {(Object.keys(CONFIDENCE) as (keyof typeof CONFIDENCE)[]).map((k) => (
            <li key={k}>
              <span class={`chip ${k}`}>{CONFIDENCE[k].label}</span> {CONFIDENCE[k].help.replace(/^[^:]+:\s*/, '')}
            </li>
          ))}
        </ul>
        <p>
          On solver answers the level says how consistently the solver plays your hand: clear-cut when it takes the same kind of action (check or bet;
          fold, call or raise) at least 90% of the time, standard at 70-90%, close when it mixes. Solver EV differences are often only cents, so how
          often the solver does something is the better guide to what to learn as a rule. The bet size is rated separately in the explanation.
        </p>
        <p>
          Grading on solver answers works the same way. Choosing a kind of play the solver uses 10% of the time or less with your hand is a mistake,
          even when it costs only a fraction of a big blind (anything above 0.02bb), because the habit is what matters. A different bet size of the right kind of play is
          judged by its cost alone. The explanation says what job your hand is doing (value, protection, bluff, pot control, bluff-catching) and why
          the other plays are worse, using who folds and who calls against each one.
        </p>
      </section>

      <section class="panel" id="help-ev">
        <h2>Where the answers come from</h2>
        <p>Every answer is labelled with where it comes from: solver output, an estimate from the trainer's model, or the preflop chart.</p>
        <ul class="bullets">
          <li>
            <b>Postflop on solved boards (labelled "Solver output").</b> A few hundred flops per matchup, each with a set of turn cards, were solved ahead of
            time on exactly the betting options the trainer offers (flop bets of 33% and 75%, turn bets of 60% and 85%, raises to 3x, and all-in). The
            river is solved with the turn's sizes. Flop and turn spots and full hands are dealt from these boards, and the EVs and frequencies shown are the
            solver's for your exact hand.
          </li>
          <li>
            <b>Postflop elsewhere (labelled "Estimate (model v1)").</b> Used when a spot has no solver answer, such as a board that is not solved yet or a
            hand that the solver never plays to that point. The model computes exact equities for the real ranges on the real board, then estimates the
            value of each option from pot odds, how often the opponent folds, your equity when called, and how much of that equity your hand usually
            realises in position or out of position. The frequencies shown come from the EVs: options that are nearly as good as the best get a share, clearly
            worse ones get 0%. The grade, the frequencies and the explanation all come from the same numbers, so they cannot disagree.
          </li>
          <li>
            <b>Preflop (labelled "Chart answer").</b> The right answer is the range chart: 30bb opening ranges corrected for a 2.2bb open, and big blind
            defence ranges. The bb loss shown preflop is only a rough estimate of how much a deviation costs.
          </li>
          <li>
            <b>Big blind defence ranges are unverified.</b> Treat close big blind decisions with some caution.
          </li>
          <li>
            <b>Corrections.</b> If an answer looks wrong, use "Flag / I disagree" and say why. When the content is corrected, "Re-grade history" on the Flags
            screen grades your past decisions again with the new answers and shows what changed. Your original grades are kept in the log.
          </li>
        </ul>
      </section>

      <section class="panel" id="help-install">
        <h2>Install the app</h2>
        <p>Installed, the trainer opens full screen and works offline.</p>
        <ul class="bullets">
          <li>
            <b>iPad / iPhone:</b> open the site in Safari, tap the Share button, then <b>Add to Home Screen</b>.
          </li>
          <li>
            <b>Laptop (Edge or Chrome):</b> click the install icon at the right of the address bar (or the browser menu, then <b>Install</b>).
          </li>
          <li>When a new version is ready the app shows "Update available". Tap Reload to switch to it.</li>
        </ul>
      </section>

      <section class="panel" id="help-sync">
        <h2>Sync setup</h2>
        <p>
          Sync keeps your iPad, phone and laptop in step. It needs a build of the app that includes the sync project settings. In such a build:
        </p>
        <ol class="bullets">
          <li>Open Settings, then Sync between devices.</li>
          <li>Sign in with the email and password of your sync account. Use the same account on every device.</li>
          <li>The app syncs by itself every so often while open, and you can press Sync now at any time.</li>
        </ol>
        <p class="note">
          Without sync everything still works on one device. To move your history by hand, export a Backup in Settings and import it on the other device.
        </p>
      </section>

      <section class="panel" id="help-keys">
        <h2>Keyboard shortcuts</h2>
        <table class="data keys">
          <tbody>
            <tr>
              <td>
                <span class="kbd">1</span>–<span class="kbd">6</span>
              </td>
              <td>Choose an action (or a guided answer)</td>
            </tr>
            <tr>
              <td>
                <span class="kbd">Space</span> / <span class="kbd">Enter</span>
              </td>
              <td>Next spot / next question (in a full hand: continue the hand, or the next hand); Enter on the Train screen starts a session</td>
            </tr>
            <tr>
              <td>
                <span class="kbd">R</span>
              </td>
              <td>Show or hide the ranges</td>
            </tr>
            <tr>
              <td>
                <span class="kbd">D</span>
              </td>
              <td>More or less detail</td>
            </tr>
            <tr>
              <td>
                <span class="kbd">F</span>
              </td>
              <td>Flag the spot</td>
            </tr>
            <tr>
              <td>
                <span class="kbd">C</span>
              </td>
              <td>Copy the spot for AI review</td>
            </tr>
            <tr>
              <td>
                <span class="kbd">Esc</span>
              </td>
              <td>Close a dialog</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="panel" id="help-report">
        <h2>Report a problem</h2>
        <p>
          If an explanation is unclear, an answer looks wrong or something doesn't work, use <b>Report a problem</b> after any answer, or the button below. Reports
          made after an answer include the spot, so it can be repeated exactly.
        </p>
        <p>
          You see everything that will be sent before you send it. It contains no personal details unless you type them. Each report becomes a public issue on
          the project's{' '}
          <a href="https://github.com/Oscar1584/poker-trainer/issues" target="_blank" rel="noopener noreferrer">
            GitHub page
          </a>
          , where anyone can help with it. You can add your GitHub username so people can ask you follow-up questions.
        </p>
        <ReportButton class="btn" />
      </section>
    </main>
  );
}
