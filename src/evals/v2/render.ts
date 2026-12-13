import type { EvalV2BuiltSetup, EvalV2Planner } from '../core/v2/planner.js';

/** The plan a person confirms. Digests and pinned images stay in the recorded setups. */
export class EvalV2Render {
    constructor(private readonly plan: Awaited<ReturnType<EvalV2Planner['build']>>) {}

    document() {
        const plan = this.plan;
        return {
            spec: 2,
            cases: plan.cases,
            setups: plan.setups.map((setup) => ({ name: setup.name, ...setup.record })),
            baseline: plan.baseline ?? null,
            reason: plan.reason ?? null,
            trials: plan.trials,
            parallel: plan.parallel,
            max_cost: plan.maxCost ?? null,
            runtime: plan.runtime,
            agent_sessions: plan.totalAgentRuns,
            judge_sessions: plan.judgeSessions,
            judge: plan.judge ?? null,
            starting: [...(plan.starting ?? [])].map(([name, start]) => ({
                case: name,
                commit: start.workspace?.commit ?? null,
            })),
        };
    }

    text(): string {
        const plan = this.plan;
        const width = Math.max(...plan.setups.map(({ name }) => name.length)) + 2;
        return [
            `Eval plan: ${this.count(plan.cases.length, 'case')}, ${this.count(plan.setups.length, 'setup')}, ${this.count(plan.trials, 'attempt')} each`,
            `  ${this.count(plan.totalAgentRuns, 'agent run')}, ${this.count(plan.judgeSessions, 'judge session')}${plan.judge ? ` with ${plan.judgeModel} through ${plan.judge.route.provider}` : ''}`,
            `  ${plan.runtime}, ${plan.parallel} at a time, ${plan.maxCost === undefined ? 'no cost cap' : `stops starting work at $${plan.maxCost}`}`,
            '',
            'Setups',
            ...plan.setups.flatMap((setup) => [
                `  ${setup.name.padEnd(width)}${this.identity(setup)}${setup.name === plan.baseline ? ' (baseline)' : ''}`,
                `  ${''.padEnd(width)}${setup.record.runner}, ${setup.record.model} through ${setup.record.route.provider}`,
            ]),
            ...(plan.reason ? ['', plan.reason] : []),
            ...(plan.localRepositoryAccess
                ? [
                      '',
                      "Local repository cases can still use your own Git login; the agent's GITHUB_TOKEN and GH_TOKEN are withheld.",
                  ]
                : []),
            ...(plan.baseline
                ? []
                : ['', 'No baseline, so no setup is called better or worse.']),
            '',
            `Cases: ${plan.cases.join(', ')}`,
            ...(plan.judge
                ? [
                      `Judge: ${plan.judgeModel} through ${plan.judge.route.provider}, image ${plan.judge.image ?? 'local'}`,
                      ...(plan.setups.some(
                          (setup) => setup.record.model === plan.judgeModel
                      )
                          ? ['The judge model is also a compared setup model.']
                          : []),
                  ]
                : []),
            ...[...(plan.starting ?? [])].flatMap(([name, start]) =>
                (['workspace', 'solution', 'mistake'] as const).flatMap((key) => {
                    const commit = start[key];
                    return commit
                        ? [`  ${name} ${key}: ${commit.repository}@${commit.commit}`]
                        : [];
                })
            ),
        ].join('\n');
    }

    private identity({ record }: EvalV2BuiltSetup): string {
        const swaps = Object.entries(record.swaps).map(
            ([key, value]) =>
                `${key.replace('_', ' ')} ${Array.isArray(value) ? value.join(', ') || 'none' : value}`
        );
        const source = {
            self: 'this Workbench',
            release: `${record.reference}@${record.version}`,
            candidate: record.reference,
            plain: 'plain model',
        }[record.kind];
        return swaps.length ? `${source} with ${swaps.join('; ')}` : source;
    }

    private count(value: number, noun: string): string {
        return `${value} ${noun}${value === 1 ? '' : 's'}`;
    }
}
