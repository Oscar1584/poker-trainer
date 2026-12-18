import { describe, expect, it } from 'vitest';
import { parseCards, type Card } from '../src/core/cards';
import { detectPlatform, historyLines, openClaudeUrl, PROMPT_MAX_CHARS, spotPromptForClaude } from '../src/data/aiprompt';
import { buildReport, spotDetails } from '../src/data/report';
import type { Feedback } from '../src/session/types';
import { legalActions } from '../src/strategy/actions';
import { configFor, replay, spotId, srpPreflopHistory } from '../src/strategy/game';
import { confidenceFromGap, freqsFromEvs, gradeAction } from '../src/strategy/grade';
import type { ActionId, HistoryItem, NodeId, Seat, Spot, StrategyResult } from '../src/strategy/types';

const cfg = configFor(30);

function makeSpot(node: NodeId, opener: Seat, hero: Seat, hole: string, board: string, extra: HistoryItem[], bbAction: 'call' | 'none' = 'call'): Spot {
  const history = [...srpPreflopHistory(cfg, opener, bbAction), ...extra];
  const st = replay(cfg, history);
  const villain: Seat = hero === opener ? 'BB' : opener;
  const toCall = Math.max(0, (st.streetBets[villain] ?? 0) - (st.streetBets[hero] ?? 0));
  const base: Omit<Spot, 'id'> = {
    node,
    depth: 30,
    opener,
    defender: 'BB',
    hero,
    heroCards: parseCards(hole) as [Card, Card],
    board: board ? parseCards(board) : [],
    history,
    pot: st.pot,
    stacks: { [opener]: st.stacks[opener], BB: st.stacks.BB },
    toCall: Math.round(toCall * 100) / 100,
  };
  return { ...base, id: spotId(base) };
}

function fakeResult(spot: Spot, evs: Record<ActionId, number>, source: StrategyResult['source'] = 'model-v1'): StrategyResult {
  const legal = legalActions(spot);
  const list = legal.map((l) => ({ id: l.id, action: l.action, label: l.label, ev: evs[l.id] ?? -1, freq: 0 }));
  const freqs = freqsFromEvs(
    list.map((a) => a.ev),
    spot.pot,
  );
  list.forEach((a, i) => (a.freq = freqs[i]));
  list.sort((a, b) => b.ev - a.ev);
  return {
    spotId: spot.id,
    node: spot.node,
    actions: list,
    bestId: list[0].id,
    confidence: confidenceFromGap(list, spot.pot),
    facts: { heroEquity: 0.81, rangeEquity: { hero: 0.58, villain: 0.42 }, heroHandClass: 'top pair, top kicker' },
    reasons: [],
    source,
    contentVersion: 'test',
  };
}

function feedbackFor(spot: Spot, result: StrategyResult, chosen: ActionId, short: string[]): Feedback {
  return {
    presented: {
      spot,
      legal: legalActions(spot),
      variant: 'new',
      context: {
        module: 'flop',
        matchup: `${spot.opener} vs BB`,
        heroRole: spot.hero === spot.opener ? 'raiser' : 'defender',
        boardType: 'ace_high_rainbow',
        boardTypeName: 'Ace-high, dry',
        conceptKey: 'k',
        conceptName: 'BTN c-bet · Ace-high, dry · strong value',
      },
      table: { seats: [], board: spot.board, boardSlots: 3, pot: spot.pot, spr: 4.54 },
      historyText: [],
      guided: [],
      index: 0,
    },
    grade: gradeAction(result, chosen, spot.pot),
    result,
    explanation: { headline: 'h', short, detail: ['detail line that is not needed'], yourChoice: 'y', caveats: [] },
  };
}

const cbet = makeSpot('flop_cbet', 'BTN', 'BTN', 'AsKd', 'Ah7c2d', [{ street: 'flop', seat: 'BB', action: { kind: 'check' } }]);

describe('history in words', () => {
  it('describes a c-bet spot', () => {
    expect(historyLines(cbet)).toEqual(['Preflop: folds to BTN, BTN opens to 2.2bb, SB folds, BB calls 1.2bb', 'Flop A♥ 7♣ 2♦ (pot 5.9bb): BB checks']);
  });

  it('describes a BB facing a c-bet, a UTG open and a first-in spot', () => {
    const bet = legalActions(cbet).find((a) => a.id === 'bet:small')!.action;
    const vs = makeSpot('flop_bb_vs_cbet', 'UTG', 'BB', 'Td9d', 'Ah7c2d', [
      { street: 'flop', seat: 'BB', action: { kind: 'check' } },
      { street: 'flop', seat: 'UTG', action: bet },
    ]);
    const lines = historyLines(vs);
    expect(lines[0]).toBe('Preflop: UTG opens to 2.2bb, folds to BB, BB calls 1.2bb');
    expect(lines[1]).toMatch(/^Flop A♥ 7♣ 2♦ \(pot 5\.9bb\): BB checks, UTG bets 2bb \(33% pot\)$/);

    const rfi = makeSpot('pf_rfi', 'UTG', 'UTG', 'AhKh', '', [], 'none');
    rfi.history = [];
    expect(historyLines(rfi)).toEqual(['Preflop: UTG is first to act']);

    const bbVsOpen = makeSpot('pf_bb_vs_open', 'HJ', 'BB', 'QsJs', '', [], 'none');
    expect(historyLines(bbVsOpen)).toEqual(['Preflop: folds to HJ, HJ opens to 2.2bb, folds to BB']);
  });

  it('adds a line for the street the hero is on when nobody has acted yet', () => {
    const probe = makeSpot('turn_bb_probe', 'BTN', 'BB', '8h8d', 'Ah7c2d5s', [
      { street: 'flop', seat: 'BB', action: { kind: 'check' } },
      { street: 'flop', seat: 'BTN', action: { kind: 'check' } },
    ]);
    const lines = historyLines(probe);
    expect(lines[1]).toBe('Flop A♥ 7♣ 2♦ (pot 5.9bb): BB checks, BTN checks');
    expect(lines[2]).toBe('Turn 5♠ (pot 5.9bb): BB to act first');
  });
});

describe('spotPromptForClaude', () => {
  const result = fakeResult(cbet, { check: 3.05, 'bet:small': 3.31, 'bet:medium': 3.2, 'bet:large': 2.4 });
  const fb = feedbackFor(cbet, result, 'check', ['The raiser has far more strong aces here (58% vs 42% range equity).', 'A small bet gets called by worse aces and folds out overcards.']);
  const text = spotPromptForClaude(fb);

  it('contains every key fact', () => {
    for (const s of [
      '8-max MTT',
      '30bb',
      '1bb big-blind ante',
      'Opens are 2.2bb',
      'Single-raised pot',
      'BTN (the preflop raiser) with A♠ K♦',
      'Villain: BB',
      'Board: A♥ 7♣ 2♦ (Ace-high, dry)',
      '- Preflop: folds to BTN, BTN opens to 2.2bb, SB folds, BB calls 1.2bb',
      '- Flop A♥ 7♣ 2♦ (pot 5.9bb): BB checks',
      'pot 5.9bb, nothing to call',
      'Stacks behind: BTN 27.8bb, BB 26.8bb',
      'SPR 4.5',
      "estimates from the trainer's model, not solver output",
      'Check: EV +3.05',
      '(best)',
      "Trainer's best answer: Bet 33% (2bb)",
      'Confidence:',
      'My choice: Check, graded',
      '58% vs 42% range equity',
      "my equity vs villain's range 81%",
      'Explain why the best play is right, whether you agree with the trainer, and what concept I should learn; be concrete.',
    ]) {
      expect(text, s).toContain(s);
    }
    for (const a of result.actions) expect(text).toContain(a.label);
    expect(text).not.toContain('detail line that is not needed');
    expect(text.length).toBeLessThanOrEqual(PROMPT_MAX_CHARS);
  });

  it('states the grade and the EV loss of the choice', () => {
    expect(fb.grade.grade).not.toBe('best');
    expect(text).toMatch(/graded (acceptable|a mistake) \(0\.\d+bb worse than the best play\)/);
  });

  it('stays under the cap with a huge explanation', () => {
    const long = feedbackFor(cbet, result, 'bet:large', Array.from({ length: 12 }, (_, i) => `Bullet ${i} `.padEnd(900, 'x')));
    const t = spotPromptForClaude(long);
    expect(t.length).toBeLessThanOrEqual(PROMPT_MAX_CHARS);
    expect(t).toContain('be concrete.');
    expect(t).toContain('Bullet 0');
  });

  it('labels chart answers for preflop spots', () => {
    const spot = makeSpot('pf_bb_vs_open', 'BTN', 'BB', 'Kc9c', '', [], 'none');
    const r = fakeResult(spot, { fold: 0, call: 0.4, 'raise:3bet': 0.1, allin: -2 }, 'chart');
    const t = spotPromptForClaude(feedbackFor(spot, r, 'fold', ['K9s defends against a button open.']));
    expect(t).toContain("preflop chart");
    expect(t).toContain('1.2bb to call');
    expect(t).not.toContain('Board:');
  });

  it('has no attribution text', () => {
    expect(text).not.toMatch(/\bAI\b|LLM|Claude|Anthropic/i);
  });
});

describe('openClaudeUrl', () => {
  const win = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36', platform: 'Win32', maxTouchPoints: 0 };
  const mac = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 0 };
  const ipad = { ...mac, maxTouchPoints: 5 };
  const iphone = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148', platform: 'iPhone', maxTouchPoints: 5 };
  const android = { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36', platform: 'Linux armv81', maxTouchPoints: 5 };
  const linux = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/133.0', platform: 'Linux x86_64', maxTouchPoints: 0 };

  it('detects platforms, including iPadOS with a Mac user agent', () => {
    expect(detectPlatform(win)).toBe('windows');
    expect(detectPlatform(mac)).toBe('mac');
    expect(detectPlatform(ipad)).toBe('ios');
    expect(detectPlatform(iphone)).toBe('ios');
    expect(detectPlatform(android)).toBe('android');
    expect(detectPlatform(linux)).toBe('other');
  });

  it('prefills the desktop app and opens the web app on mobile', () => {
    const t = 'Line one\nA♠ K♦ & 50% pot?';
    const url = openClaudeUrl(t, win)!;
    expect(url.startsWith('claude://claude.ai/new?q=')).toBe(true);
    expect(decodeURIComponent(url.slice('claude://claude.ai/new?q='.length))).toBe(t);
    expect(openClaudeUrl(t, mac)).toBe(url);
    expect(openClaudeUrl('x'.repeat(12_000), win)!.length).toBeGreaterThan(12_000);
    expect(openClaudeUrl('x'.repeat(12_001), win)).toBe('claude://claude.ai/new');
    expect(openClaudeUrl(t, iphone)).toBe('https://claude.ai/new');
    expect(openClaudeUrl(t, ipad)).toBe('https://claude.ai/new');
    expect(openClaudeUrl(t, android)).toBe('https://claude.ai/new');
    expect(openClaudeUrl(t, linux)).toBeNull();
    expect(openClaudeUrl(t, null)).toBeNull();
  });
});

describe('report spot details', () => {
  const result = fakeResult(cbet, { check: 3.05, 'bet:small': 3.31, 'bet:medium': 3.2, 'bet:large': 2.4 });
  const fb = feedbackFor(cbet, result, 'check', ['short']);
  it('describes the spot and carries the exact data to replay it', () => {
    const text = spotDetails(fb);
    expect(text).toContain('BTN vs BB');
    expect(text).toContain('Flop A♥ 7♣ 2♦ (pot 5.9bb): BB checks');
    expect(text).toMatch(/Chosen: Check, graded \w+/);
    expect(text).toContain(`Spot id: ${cbet.id}`);
    const data = JSON.parse(text.split('Spot data: ')[1]);
    expect(data).toMatchObject({ node: 'flop_cbet', opener: 'BTN', hero: 'BTN', cards: 'AsKd', board: 'Ah7c2d' });
    expect(data.history).toEqual(cbet.history);
    expect(buildReport({ category: 'explanation', text: 'x', feedback: fb }).spot).toBe(text);
  });
});
