import { WorkbenchError } from './error.js';
import { EvalResultShape } from './resultshape.js';
import type { EvalResultData, EvalResultDocument } from './resulttypes.js';
import { EvalSummaryBuilder } from './summary.js';

/** Builds a portable document and strictly reads its public JSON format. */
export class EvalResult {
    private constructor(private readonly source: EvalResultData) {}

    static build(data: EvalResultData): EvalResultDocument {
        return new EvalResult(data).build();
    }

    private build(): EvalResultDocument {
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
            if (!entry) EvalResult.fail(`$.attempts[${index}].case`, 'unknown case');
            for (const [number, step] of row.steps.entries()) {
                const target = entry.steps[number];
                if (!target)
                    EvalResult.fail(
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
        const document: EvalResultDocument = {
            ...source,
            spec: 2,
            summary: new EvalSummaryBuilder(source).build(),
        };
        return EvalResult.parse(JSON.stringify(document));
    }

    static parse(text: string): EvalResultDocument {
        let value: unknown;
        try {
            value = JSON.parse(text);
        } catch {
            EvalResult.fail('$', 'invalid JSON');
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
        if (!new EvalResultShape().read(value)) EvalResult.fail('$', 'invalid result');
        EvalResult.references(value);
        EvalResult.same(
            new EvalSummaryBuilder(value).build(),
            value.summary,
            '$.summary'
        );
        return value;
    }

    private static references(value: EvalResultDocument): void {
        EvalResult.unique(
            value.setups.map((row) => row.name),
            '$.setups'
        );
        EvalResult.unique(
            value.cases.map((row) => row.name),
            '$.cases'
        );
        if (
            value.baseline !== null &&
            !value.setups.some((row) => row.name === value.baseline)
        )
            EvalResult.fail('$.baseline', 'unknown setup');
        EvalResult.unique(
            value.attempts.map((row) => `${row.case}/${row.setup}/${row.number}`),
            '$.attempts'
        );
        for (const [index, row] of value.attempts.entries()) {
            const place = `$.attempts[${index}]`;
            const entry = value.cases.find((entry) => entry.name === row.case);
            if (!entry) EvalResult.fail(`${place}.case`, 'unknown case');
            if (!value.setups.some((entry) => entry.name === row.setup))
                EvalResult.fail(`${place}.setup`, 'unknown setup');
            if (row.status === 'graded' && row.steps.length !== entry.steps.length)
                EvalResult.fail(
                    `${place}.steps`,
                    'graded attempt must answer every step'
                );
            for (const [number, step] of row.steps.entries()) {
                const target = entry.steps[number];
                if (!target)
                    EvalResult.fail(`${place}.steps[${number}]`, 'unknown step');
                EvalResult.unique(
                    step.answers.map((answer) => answer.id),
                    `${place}.steps[${number}].answers`
                );
                if (row.status === 'graded' && !step.answers.length)
                    EvalResult.fail(
                        `${place}.steps[${number}].answers`,
                        'graded step needs answers'
                    );
                for (const answer of step.answers) {
                    if (row.status === 'graded' && answer.pass === null)
                        EvalResult.fail(
                            `${place}.steps[${number}].answers`,
                            'graded answers must be yes or no'
                        );
                    const check = target.checks.find((check) => check.id === answer.id);
                    if (
                        !check ||
                        check.source !== answer.source ||
                        check.optional !== answer.optional
                    )
                        EvalResult.fail(
                            `${place}.steps[${number}].answers`,
                            'answer must match its check'
                        );
                }
                for (const charge of [step.agent, step.judge])
                    if (charge.billing !== 'api' && charge.cost !== 0)
                        EvalResult.fail(
                            `${place}.steps[${number}]`,
                            'subscription and unused charges must be zero'
                        );
            }
        }
        for (const [index, entry] of value.cases.entries())
            for (const [number, step] of entry.steps.entries())
                EvalResult.unique(
                    step.checks.map((check) => check.id),
                    `$.cases[${index}].steps[${number}].checks`
                );
    }

    private static unique(values: string[], place: string): void {
        if (new Set(values).size !== values.length)
            EvalResult.fail(place, 'duplicate identity');
    }

    private static same(expected: unknown, actual: unknown, place: string): void {
        if (Array.isArray(expected) && Array.isArray(actual)) {
            if (expected.length !== actual.length)
                EvalResult.fail(place, 'does not match the recorded attempts');
            expected.forEach((value: unknown, index: number) => {
                EvalResult.same(value, actual[index], `${place}[${index}]`);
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
                EvalResult.fail(place, 'does not match the recorded attempts');
            for (const [key, value] of left)
                EvalResult.same(value, right.get(key), `${place}.${key}`);
        } else if (expected !== actual)
            EvalResult.fail(place, 'does not match the recorded attempts');
    }

    private static fail(place: string, message: string): never {
        throw new WorkbenchError('EVAL_RESULT_INVALID', `${place}: ${message}`);
    }
}
