import type { CrewConfig } from '../config/config.js';
import { CrewError } from '../errors.js';

export type BudgetLimits = CrewConfig['budget'];

export interface BudgetStatus {
  tokens: number;
  /** 费用未知时为 undefined，此时费用上限无法生效。 */
  cost: number | undefined;
  limits: BudgetLimits;
}

export type BudgetAnswer = { action: 'raise'; limits: BudgetLimits } | { action: 'stop' };

export interface BudgetGuardOptions {
  read: () => { limits: BudgetLimits; warned: boolean };
  write: (state: { limits: BudgetLimits; warned: boolean }) => void;
  spent: () => { tokens: number; cost: number | undefined };
  onWarning: (status: BudgetStatus) => void;
  /** 达到上限时询问用户，得到回答之前不会再调用模型。 */
  ask: (status: BudgetStatus) => Promise<BudgetAnswer>;
}

const WARN_AT = 0.8;

/** 在每次调用模型之前检查预算。用量要等调用结束才知道，所以最后一次调用可能略微超出。 */
export class BudgetGuard {
  constructor(private readonly options: BudgetGuardOptions) {}

  async check(): Promise<void> {
    while (true) {
      const { limits, warned } = this.options.read();
      const status: BudgetStatus = { ...this.options.spent(), limits };
      const used = usedFraction(status);
      if (used < 1) {
        if (used >= WARN_AT && !warned) {
          this.options.write({ limits, warned: true });
          this.options.onWarning(status);
        }
        return;
      }
      const answer = await this.options.ask(status);
      if (answer.action === 'stop') throw new CrewError('BUDGET_EXHAUSTED', `${status.tokens} token`);
      // 新上限如果仍不够，会再问一次。
      this.options.write({ limits: answer.limits, warned: false });
    }
  }
}

function usedFraction({ tokens, cost, limits }: BudgetStatus): number {
  return Math.max(limits.maxTokens === null ? 0 : tokens / limits.maxTokens, limits.maxCost === null || cost === undefined ? 0 : cost / limits.maxCost);
}
