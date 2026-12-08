import type { RacoonsConfig } from "../config.js";
import { SealRule } from "./seal.js";
import { SupersededReadRule } from "./superseded.js";
import type { Rule, RuleContext, RulePlan } from "./types.js";

/**
 * The verdict rule: a declaration, not a planner. Verdict operations come from
 * `verdicts/plan.ts` on a settled batch and never from `RuleContext`, which
 * carries no protocol state (design-protocol §3). Registering the id keeps the
 * default rule vocabulary complete for the guard, which accepts a `verdict`
 * plan only under this rule id; this class always plans nothing.
 */
export class VerdictRule implements Rule {
  readonly id = "verdict" as const;

  plan(_context: RuleContext): RulePlan | null {
    return null;
  }
}

/**
 * The default rule set: append-mode Seal, the verdict protocol, and the one
 * read-side proof rule left (superseded-read). The entry-time cap is not
 * registered — ADR-0014 (2026-10-23) scrapped it. The stale-read rule is gone
 * on purpose (ADR-0123, 2026-12-08): a later write never removes an earlier
 * read by proof, whatever the write, and whether a read goes is the model's
 * decision on its ask turn. The proof rules come after `verdict` (the protocol
 * they extend, ADR-0018).
 */
export function createDefaultRules(_config: RacoonsConfig): readonly Rule[] {
  return [new SealRule(), new VerdictRule(), new SupersededReadRule()];
}
