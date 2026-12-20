export interface Explanation {
  headline: string; // e.g. "Best: bet 33%. You checked: acceptable (−0.04bb)."
  short: string[]; // 2–4 bullets shown first (or paragraphs when prose is set)
  /** One rule to take to the table, shown under the main text. */
  rule?: string;
  /** Optional one-card change to try after answering a solver spot. */
  comparison?: { question: string; answer: string };
  /** short holds paragraphs of prose rather than bullets. */
  prose?: boolean;
  detail: string[]; // more detail
  yourChoice: string; // why the chosen action was better/worse
  caveats: string[]; // e.g. "Estimate (model v1)", "BB range unverified"
}

/** Replace {name} placeholders. Unknown names are left visible so missing data is easy to spot. */
export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}
