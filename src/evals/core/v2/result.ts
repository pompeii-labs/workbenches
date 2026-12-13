import { WorkbenchError } from '../error.js';
import { EvalV2ResultShape } from './resultshape.js';
import type { EvalV2ResultData, EvalV2ResultDocument } from './resulttypes.js';
import { EvalV2SummaryBuilder } from './summary.js';

/** Builds a portable document and strictly reads its public JSON format. */
export class EvalV2Result {
    private constructor(private readonly source: EvalV2ResultData) {}

    static build(data: EvalV2ResultData): EvalV2ResultDocument {
        return new EvalV2Result(data).build();
    }

    private build(): EvalV2ResultDocument {
        const data = this.source;
        const cases = data.cases.map((entry) => ({
            ...entry,
            steps: entry.steps.map((step) => ({
                ...step,
                checks: step.checks.map((check) => ({ ...check })),
            })),
        }));
        const attempts = data.attempts.map((row) => ({
            ...row,
            steps: row.steps.map((step) => ({
                ...step,
                agent: {
                    ...step.agent,
                    cost: step.agent.billing === 'api' ? step.agent.cost : 0,
                },
                judge: {
                    ...step.judge,
                    cost: step.judge.billing === 'api' ? step.judge.cost : 0,
                },
            })),
        }));
        for (const [index, row] of attempts.entries()) {
            const entry = cases.find((entry) => entry.name === row.case);
            if (!entry) EvalV2Result.fail(`$.attempts[${index}].case`, 'unknown case');
            for (const [number, step] of row.steps.entries()) {
                const target = entry.steps[number];
                if (!target)
                    EvalV2Result.fail(
                        `$.attempts[${index}].steps[${number}]`,
                        'unknown step'
                    );
                for (const answer of step.answers)
                    if (!target.checks.some((check) => check.id === answer.id))
                        target.checks.push({
                            id: answer.id,
                            optional: answer.optional,
                            source: answer.source,
                        });
            }
        }
        const source = { ...data, cases, attempts };
        const document: EvalV2ResultDocument = {
            ...source,
            spec: 2,
            summary: new EvalV2SummaryBuilder(source).build(),
        };
        return EvalV2Result.parse(JSON.stringify(document));
    }

    static parse(text: string): EvalV2ResultDocument {
        let value: unknown;
        try {
            value = JSON.parse(text);
        } catch {
            EvalV2Result.fail('$', 'invalid JSON');
        }
        if (
            typeof value === 'object' &&
            value !== null &&
            'spec' in value &&
            value.spec !== 2
        )
            throw new WorkbenchError(
                'EVAL_VERSION_UNSUPPORTED',
                `$.spec: result spec ${String(value.spec)} is not supported; update the engine`
            );
        if (!new EvalV2ResultShape().read(value))
            EvalV2Result.fail('$', 'invalid result');
        EvalV2Result.references(value);
        EvalV2Result.same(
            new EvalV2SummaryBuilder(value).build(),
            value.summary,
            '$.summary'
        );
        return value;
    }

    private static references(value: EvalV2ResultDocument): void {
        EvalV2Result.unique(
            value.setups.map((row) => row.name),
            '$.setups'
        );
        EvalV2Result.unique(
            value.cases.map((row) => row.name),
            '$.cases'
        );
        if (
            value.baseline !== null &&
            !value.setups.some((row) => row.name === value.baseline)
        )
            EvalV2Result.fail('$.baseline', 'unknown setup');
        EvalV2Result.unique(
            value.attempts.map((row) => `${row.case}/${row.setup}/${row.number}`),
            '$.attempts'
        );
        for (const [index, row] of value.attempts.entries()) {
            const place = `$.attempts[${index}]`;
            const entry = value.cases.find((entry) => entry.name === row.case);
            if (!entry) EvalV2Result.fail(`${place}.case`, 'unknown case');
            if (!value.setups.some((entry) => entry.name === row.setup))
                EvalV2Result.fail(`${place}.setup`, 'unknown setup');
            if (row.status === 'graded' && row.steps.length !== entry.steps.length)
                EvalV2Result.fail(
                    `${place}.steps`,
                    'graded attempt must answer every step'
                );
            for (const [number, step] of row.steps.entries()) {
                const target = entry.steps[number];
                if (!target)
                    EvalV2Result.fail(`${place}.steps[${number}]`, 'unknown step');
                EvalV2Result.unique(
                    step.answers.map((answer) => answer.id),
                    `${place}.steps[${number}].answers`
                );
                if (row.status === 'graded' && !step.answers.length)
                    EvalV2Result.fail(
                        `${place}.steps[${number}].answers`,
                        'graded step needs answers'
                    );
                for (const answer of step.answers) {
                    if (row.status === 'graded' && answer.pass === null)
                        EvalV2Result.fail(
                            `${place}.steps[${number}].answers`,
                            'graded answers must be yes or no'
                        );
                    const check = target.checks.find((check) => check.id === answer.id);
                    if (
                        !check ||
                        check.source !== answer.source ||
                        check.optional !== answer.optional
                    )
                        EvalV2Result.fail(
                            `${place}.steps[${number}].answers`,
                            'answer must match its check'
                        );
                }
                for (const charge of [step.agent, step.judge])
                    if (charge.billing !== 'api' && charge.cost !== 0)
                        EvalV2Result.fail(
                            `${place}.steps[${number}]`,
                            'subscription and unused charges must be zero'
                        );
            }
        }
        for (const [index, entry] of value.cases.entries())
            for (const [number, step] of entry.steps.entries())
                EvalV2Result.unique(
                    step.checks.map((check) => check.id),
                    `$.cases[${index}].steps[${number}].checks`
                );
    }

    private static unique(values: string[], place: string): void {
        if (new Set(values).size !== values.length)
            EvalV2Result.fail(place, 'duplicate identity');
    }

    private static same(expected: unknown, actual: unknown, place: string): void {
        if (Array.isArray(expected) && Array.isArray(actual)) {
            if (expected.length !== actual.length)
                EvalV2Result.fail(place, 'does not match the recorded attempts');
            expected.forEach((value: unknown, index: number) => {
                EvalV2Result.same(value, actual[index], `${place}[${index}]`);
            });
        } else if (
            typeof expected === 'object' &&
            expected !== null &&
            typeof actual === 'object' &&
            actual !== null
        ) {
            const left = Object.entries(expected);
            const right = new Map(Object.entries(actual));
            if (left.length !== right.size)
                EvalV2Result.fail(place, 'does not match the recorded attempts');
            for (const [key, value] of left)
                EvalV2Result.same(value, right.get(key), `${place}.${key}`);
        } else if (expected !== actual)
            EvalV2Result.fail(place, 'does not match the recorded attempts');
    }

    private static fail(place: string, message: string): never {
        throw new WorkbenchError('EVAL_RESULT_INVALID', `${place}: ${message}`);
    }
}
