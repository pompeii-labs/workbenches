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
    cases: string[];
    setups: CloudEvalSetup[];
    baseline: string | null;
    trials: number;
    parallel: number;
    max_cost: number | null;
    runtime: string;
    agent_sessions: number;
    judge_sessions: number;
    judge: { model: string; route: { provider: string }; image?: string | null } | null;
    reason?: string | null;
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
            `  ${count(plan.agent_sessions, 'agent run')}, ${count(plan.judge_sessions, 'judge session')}${plan.judge ? ` with ${plan.judge.model} through ${plan.judge.route.provider}` : ''}`,
            `  ${plan.runtime}, ${plan.parallel} at a time, ${plan.max_cost === null ? 'no cost cap' : `stops starting work at $${plan.max_cost}`}`,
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
                    `  ${''.padEnd(width)}${setup.runner}, ${setup.model} through ${setup.route.provider}`,
                ];
            }),
            ...(plan.reason ? ['', plan.reason] : []),
            ...(plan.baseline
                ? []
                : ['', 'No baseline, so no setup is called better or worse.']),
            '',
            `Cases: ${plan.cases.join(', ')}`,
            ...(plan.judge
                ? [
                      `Judge: ${plan.judge.model} through ${plan.judge.route.provider}, image ${plan.judge.image ?? 'local'}`,
                      ...(plan.setups.some((setup) => setup.model === plan.judge?.model)
                          ? ['The judge model is also a compared setup model.']
                          : []),
                  ]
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
        return (
            record(value) &&
            value.spec === 2 &&
            Array.isArray(value.cases) &&
            value.cases.length > 0 &&
            value.cases.every((name: unknown) => CloudEvalPlanning.name(name)) &&
            Array.isArray(value.setups) &&
            value.setups.length > 0 &&
            value.setups.every(
                (setup: unknown) =>
                    record(setup) &&
                    ['name', 'runner', 'model', 'kind', 'reference'].every(
                        (key) => typeof setup[key] === 'string'
                    ) &&
                    CloudEvalPlanning.name(setup.name) &&
                    ['self', 'release', 'candidate', 'plain'].includes(
                        String(setup.kind)
                    ) &&
                    record(setup.route) &&
                    typeof setup.route.provider === 'string' &&
                    record(setup.swaps) &&
                    (setup.version === null || typeof setup.version === 'string')
            ) &&
            (value.baseline === null || typeof value.baseline === 'string') &&
            typeof value.trials === 'number' &&
            Number.isSafeInteger(value.trials) &&
            value.trials > 0 &&
            typeof value.parallel === 'number' &&
            Number.isSafeInteger(value.parallel) &&
            value.parallel > 0 &&
            (value.max_cost === null ||
                (typeof value.max_cost === 'number' &&
                    Number.isFinite(value.max_cost) &&
                    value.max_cost >= 0)) &&
            typeof value.runtime === 'string' &&
            typeof value.agent_sessions === 'number' &&
            Number.isSafeInteger(value.agent_sessions) &&
            value.agent_sessions >= 0 &&
            typeof value.judge_sessions === 'number' &&
            Number.isSafeInteger(value.judge_sessions) &&
            value.judge_sessions >= 0 &&
            (value.judge === null ||
                (record(value.judge) &&
                    typeof value.judge.model === 'string' &&
                    record(value.judge.route) &&
                    typeof value.judge.route.provider === 'string' &&
                    (value.judge.image === undefined ||
                        value.judge.image === null ||
                        typeof value.judge.image === 'string'))) &&
            (value.reason === undefined ||
                value.reason === null ||
                typeof value.reason === 'string')
        );
    }

    private static name(value: unknown): boolean {
        return (
            typeof value === 'string' && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value)
        );
    }
}
