import type { GameConfig } from './game';
import { configFor, replay, round2, villainOf } from './game';
import type { Action, ActionId, NodeId, Spot } from './types';

export interface LegalAction {
  id: ActionId;
  action: Action;
  label: string;
  /** UI hint for colouring: fold, passive (check/call), aggressive (bet/raise), allin. */
  style: 'fold' | 'passive' | 'aggr' | 'allin';
}

export const actionId = (a: Action): ActionId => (a.kind === 'bet' || a.kind === 'raise' ? `${a.kind}:${a.size}` : a.kind);

const fmt = (x: number): string => {
  const r = Math.round(x * 10) / 10;
  return Number.isInteger(r) ? r.toFixed(0) : r.toFixed(1);
};

/**
 * The legal (offered) actions for a spot, from the config's size menus. Every module uses this one
 * function, so the strategy, the UI and the grader always agree on the option list.
 */
export function legalActions(spot: Spot): LegalAction[] {
  const cfg = configFor(spot.depth);
  const st = replay(cfg, spot.history);
  const hero = spot.hero;
  const villain = villainOf(spot);
  const heroIn = st.streetBets[hero] ?? 0;
  const villainIn = st.streetBets[villain] ?? 0;
  const toCall = round2(Math.max(0, villainIn - heroIn));
  const heroBehind = st.stacks[hero];
  const villainBehind = st.stacks[villain];
  const effBehind = Math.min(heroBehind, villainBehind + villainIn - heroIn); // what hero can usefully put in
  const pot = st.pot;
  const out: LegalAction[] = [];
  const allin = (): LegalAction => ({ id: 'allin', action: { kind: 'allin', to: round2(heroIn + effBehind) }, label: `All-in (${fmt(heroIn + effBehind)}bb)`, style: 'allin' });

  switch (spot.node as NodeId) {
    case 'pf_rfi': {
      const to = (cfg.openSize as Record<string, number>)[hero];
      out.push({ id: 'fold', action: { kind: 'fold' }, label: 'Fold', style: 'fold' });
      out.push({ id: 'raise:open', action: { kind: 'raise', size: 'open', to }, label: `Open ${fmt(to)}bb`, style: 'aggr' });
      return out;
    }
    case 'pf_bb_vs_open': {
      out.push({ id: 'fold', action: { kind: 'fold' }, label: 'Fold', style: 'fold' });
      out.push({ id: 'call', action: { kind: 'call' }, label: `Call ${fmt(toCall)}bb`, style: 'passive' });
      const tb = cfg.bbVsOpen.threeBetTo;
      out.push({ id: 'raise:3bet', action: { kind: 'raise', size: '3bet', to: tb }, label: `3-bet to ${fmt(tb)}bb`, style: 'aggr' });
      if (cfg.bbVsOpen.jam) out.push(allin());
      return out;
    }
    default:
      break;
  }

  const street = spot.board.length === 3 ? 'flop' : 'turn';
  const sizes = (cfg.postflop.betSizes as Record<string, { id: string; label: string; potFraction: number }[]>)[street] ?? [];
  const spr = pot > 0 ? effBehind / pot : 99;

  if (toCall === 0) {
    // Checked to the hero (or first to act): check / bet sizes / all-in.
    out.push({ id: 'check', action: { kind: 'check' }, label: 'Check', style: 'passive' });
    let offerJam = spr <= cfg.postflop.offerAllInWhenSprBelow;
    for (const s of sizes) {
      const amt = round2(s.potFraction * pot);
      if (amt >= effBehind * Math.min(1, cfg.postflop.jamWhenRaiseCommitsFraction * 2)) {
        offerJam = true;
        continue;
      }
      out.push({ id: `bet:${s.id}`, action: { kind: 'bet', size: s.id, to: amt }, label: `Bet ${Math.round(s.potFraction * 100)}% (${fmt(amt)}bb)`, style: 'aggr' });
    }
    if (offerJam) out.push(allin());
    return out;
  }

  // Facing a bet: fold / call / raise / all-in.
  out.push({ id: 'fold', action: { kind: 'fold' }, label: 'Fold', style: 'fold' });
  out.push({ id: 'call', action: { kind: 'call' }, label: `Call ${fmt(toCall)}bb`, style: 'passive' });
  const canReraise = !spot.history.some((h) => h.street === street && h.seat === hero && (h.action.kind === 'bet' || h.action.kind === 'raise'));
  const raiseTo = round2(villainIn * cfg.postflop.raiseMultiplier); // raise to 3x the bet
  const raiseCommits = raiseTo - heroIn >= effBehind * cfg.postflop.jamWhenRaiseCommitsFraction;
  if (canReraise && !raiseCommits && raiseTo < heroIn + effBehind) {
    out.push({ id: 'raise:3x', action: { kind: 'raise', size: '3x', to: raiseTo }, label: `Raise to ${fmt(raiseTo)}bb`, style: 'aggr' });
  }
  // Rounded like toCall: facing a shorter all-in, a float tail must not offer "All-in" next to "Call".
  if (round2(effBehind) > toCall) out.push(allin());
  return out;
}

export function findLegal(spot: Spot, id: ActionId): LegalAction | undefined {
  return legalActions(spot).find((a) => a.id === id);
}

export type { GameConfig };
