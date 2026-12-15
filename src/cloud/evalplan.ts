import { stripVTControlCharacters } from 'node:util';
import { RegistryClient } from '../registry/client.js';

interface CloudEvalSetup {
    name: string;
    runner: string;
    model: string;
    route: { provider: string };
    kind: string;
    reference: string;
    version: string | null;
    swaps: Record<string, unknown>;
}

export interface CloudEvalPlan {
    spec: 2;
    cases: { name: string }[];
    setups: CloudEvalSetup[];
    baseline: string | null;
    comparison_reason: string | null;
    trials: number;
    parallel: number;
    max_cost_usd: number | null;
    counts: { agent_sessions: number; judge_sessions: number };
    runtime: string;
    /** A worker runs every session, so the plan has no sandbox hours. */
    worker?: { slug: string };
    sandbox_hours?: number;
    judge: { model: string; route: { provider: string } } | null;
}

/** The service's plan, in the same terminal layout as the local eval plan. */
export class CloudEvalPlanning {
    constructor(private readonly plan: CloudEvalPlan) {}

    static parse(value: unknown): CloudEvalPlan {
        if (!CloudEvalPlanning.valid(value))
            throw new Error('The cloud API returned a malformed eval plan');
        return value;
    }

    text(): string {
        const plan = this.plan;
        const count = (value: number, noun: string) =>
            `${value} ${noun}${value === 1 ? '' : 's'}`;
        const width = Math.max(...plan.setups.map(({ name }) => name.length)) + 2;
        const lines = [
            `Eval plan: ${count(plan.cases.length, 'case')}, ${count(plan.setups.length, 'setup')}, ${count(plan.trials, 'attempt')} each`,
            `  ${count(plan.counts.agent_sessions, 'agent run')}, ${count(plan.counts.judge_sessions, 'judge session')}${plan.judge ? ` with ${plan.judge.model} through ${plan.judge.route.provider}` : ''}`,
            `  ${plan.worker ? `Worker ${plan.worker.slug}, ${plan.runtime}` : 'workbenches.dev'}, ${plan.parallel} at a time, ${plan.max_cost_usd === null ? 'no cost cap' : `stops starting work at $${plan.max_cost_usd}`}`,
            ...(plan.sandbox_hours === undefined
                ? []
                : [
                      `  At most ${plan.sandbox_hours.toFixed(1)} sandbox hours, if every session runs to its time limit`,
                  ]),
            ...(plan.worker
                ? [
                      `  Agents use your own sign-in on ${plan.worker.slug} when there is one, else the organization's keys`,
                  ]
                : []),
            '',
            'Setups',
            ...plan.setups.flatMap((setup) => {
                const swaps = Object.entries(setup.swaps).map(
                    ([key, value]) =>
                        `${key.replace('_', ' ')} ${Array.isArray(value) ? value.join(', ') || 'none' : value}`
                );
                const source =
                    setup.kind === 'self'
                        ? 'this Workbench'
                        : setup.kind === 'plain'
                          ? 'plain model'
                          : setup.kind === 'release'
                            ? `${setup.reference}@${setup.version}`
                            : setup.reference;
                return [
                    `  ${setup.name.padEnd(width)}${source}${swaps.length ? ` with ${swaps.join('; ')}` : ''}${setup.name === plan.baseline ? ' (baseline)' : ''}`,
                    `  ${''.padEnd(width)}${setup.runner}, ${setup.model}${plan.worker ? '' : ` through ${setup.route.provider}`}`,
                ];
            }),
            ...(plan.comparison_reason ? ['', plan.comparison_reason] : []),
            ...(plan.baseline
                ? []
                : ['', 'No baseline, so no setup is called better or worse.']),
            '',
            `Cases: ${plan.cases.map(({ name }) => name).join(', ')}`,
            ...(plan.judge &&
            plan.setups.some((setup) => setup.model === plan.judge?.model)
                ? ['The judge model is also a compared setup model.']
                : []),
        ];
        return lines.map((line) => CloudEvalPlanning.clean(line)).join('\n');
    }

    static clean(value: string): string {
        return [...stripVTControlCharacters(value)]
            .filter((character) => {
                const code = character.codePointAt(0) ?? 0;
                return (
                    code >= 32 &&
                    !(code >= 127 && code <= 159) &&
                    !(code >= 0x202a && code <= 0x202e) &&
                    !(code >= 0x2066 && code <= 0x2069) &&
                    code !== 0xfeff
                );
            })
            .join('');
    }

    private static valid(value: unknown): value is CloudEvalPlan {
        const record = RegistryClient.isRecord;
        const text = (entry: unknown) => typeof entry === 'string';
        const amount = (entry: unknown) =>
            typeof entry === 'number' && Number.isFinite(entry) && entry >= 0;
        const whole = (entry: unknown) => amount(entry) && Number.isSafeInteger(entry);
        const routed = (entry: unknown) =>
            record(entry) &&
            text(entry.model) &&
            record(entry.route) &&
            text(entry.route.provider);
        return (
            record(value) &&
            value.spec === 2 &&
            Array.isArray(value.cases) &&
            value.cases.length > 0 &&
            value.cases.every(
                (entry: unknown) => record(entry) && CloudEvalPlanning.name(entry.name)
            ) &&
            Array.isArray(value.setups) &&
            value.setups.length > 0 &&
            value.setups.every(
                (setup: unknown) =>
                    routed(setup) &&
                    record(setup) &&
                    CloudEvalPlanning.name(setup.name) &&
                    text(setup.runner) &&
                    text(setup.kind) &&
                    text(setup.reference) &&
                    record(setup.swaps) &&
                    (setup.version === null || text(setup.version))
            ) &&
            (value.baseline === null || text(value.baseline)) &&
            (value.comparison_reason === null || text(value.comparison_reason)) &&
            whole(value.trials) &&
            whole(value.parallel) &&
            (value.max_cost_usd === null || amount(value.max_cost_usd)) &&
            record(value.counts) &&
            whole(value.counts.agent_sessions) &&
            whole(value.counts.judge_sessions) &&
            text(value.runtime) &&
            (value.worker === undefined
                ? amount(value.sandbox_hours)
                : record(value.worker) && text(value.worker.slug)) &&
            (value.judge === null || routed(value.judge))
        );
    }

    private static name(value: unknown): boolean {
        return (
            typeof value === 'string' && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value)
        );
    }
}
