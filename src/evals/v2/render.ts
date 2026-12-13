import type { EvalV2Planner } from '../core/v2/planner.js';

export class EvalV2Render {
    constructor(private readonly plan: Awaited<ReturnType<EvalV2Planner['build']>>) {}

    text(): string {
        const plan = this.plan;
        return [
            `Eval plan (spec 2): ${plan.cases.length} cases; ${plan.trials} trials`,
            `Cases: ${plan.cases.join(', ')}`,
            ...(plan.reason ? [`Comparison: ${plan.reason}`] : []),
            ...plan.setups.map(({ name, record }) => {
                const identity =
                    record.kind === 'release'
                        ? `released Workbench ${record.reference}@${record.version}`
                        : record.kind === 'self'
                          ? 'evaluated Workbench, frozen self'
                          : record.kind === 'candidate'
                            ? `candidate Workbench ${record.reference}`
                            : 'plain model, no Workbench expertise';
                const swaps = Object.entries(record.swaps).map(
                    ([key, value]) =>
                        `${key}=${Array.isArray(value) ? `[${value.join(', ')}]` : value}`
                );
                return `Setup ${name}: ${identity}; swaps: ${swaps.join('; ') || 'none'}; runner: ${record.runner}; model: ${record.model}; route: ${record.route.provider} (${record.route.nativeProvider}/${record.route.nativeModel}); image: ${record.image ?? 'none (local)'}; digest: ${record.digest}`;
            }),
            `Baseline: ${plan.baseline}; runtime: ${plan.runtime}`,
            `Attempts per setup: ${plan.attemptsPerSetup}; total agent runs: ${plan.totalAgentRuns}`,
            `Judge sessions: ${plan.judgeSessions}${plan.judge ? ` (${plan.judgeModel} via ${plan.judge.route.provider})` : ''}; parallelism: ${plan.parallel}; cap: ${plan.maxCost === undefined ? 'none' : `$${plan.maxCost}`}`,
        ].join('\n');
    }
}
