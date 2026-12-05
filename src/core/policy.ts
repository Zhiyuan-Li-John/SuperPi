import type { DailyUsage } from './domain.ts';

export type CostCheckResult = {
  allowed: boolean;
  reason?: string;
};

/**
 * Minimalist single-user safety policy:
 * 1. Daily API spend circuit breaker to prevent runaway 7x24 loops.
 * 2. Destructive / external-impact tool guardrails.
 */
export class SafetyPolicy {
  readonly maxDailyCostUsd: number;
  readonly dryRun: boolean;

  constructor(options: { maxDailyCostUsd: number; dryRun: boolean }) {
    this.maxDailyCostUsd = options.maxDailyCostUsd;
    this.dryRun = options.dryRun;
  }

  checkBudget(usage: DailyUsage): CostCheckResult {
    if (usage.costUsd >= this.maxDailyCostUsd) {
      return {
        allowed: false,
        reason: `Daily spend limit reached ($${usage.costUsd.toFixed(3)} / $${this.maxDailyCostUsd.toFixed(2)}). Increase MAX_DAILY_COST_USD or wait until tomorrow UTC.`,
      };
    }
    return { allowed: true };
  }

  /** Commands that should never run silently without explicit human confirmation. */
  isDangerousCommand(command: string): string | undefined {
    const normalized = command.trim();
    const patterns: [RegExp, string][] = [
      [/\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\/(\s|$)/, 'Refusing recursive delete on root filesystem'],
      [/\b(shutdown|reboot|halt|poweroff)\b/, 'Refusing host power command'],
      [/\bmkfs\b|\bdd\s+if=/, 'Refusing raw disk write command'],
    ];
    for (const [re, msg] of patterns) {
      if (re.test(normalized)) return msg;
    }
    return undefined;
  }
}
