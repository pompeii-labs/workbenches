import schema from '../../schemas/eval/v2/result.schema.json' with { type: 'json' };
import type { EvalV2ReportAttempt, EvalV2ReportDocument } from '../evals/v2/report.js';

interface Shape {
    $ref?: string;
    type?: string;
    const?: unknown;
    enum?: unknown[];
    anyOf?: Shape[];
    required?: string[];
    properties?: Record<string, Shape | undefined>;
    items?: Shape;
    minItems?: number;
    minLength?: number;
    pattern?: string;
    minimum?: number;
    maximum?: number;
}

/** Reads cloud results structurally without recomputing the server's decisions. */
export class CloudEvalShape {
    private readonly definitions: Record<string, Shape> = schema.$defs;

    read(value: unknown): value is EvalV2ReportDocument {
        this.check(schema, value, '$.result');
        return true;
    }

    /** A listed attempt carries only its steps: what was answered and left out. */
    steps(value: unknown): EvalV2ReportAttempt['steps'] {
        if (!this.attempt(value)) this.fail('$.attempt.result');
        return value.steps;
    }

    private attempt(value: unknown): value is Pick<EvalV2ReportAttempt, 'steps'> {
        const strings = { type: 'array', items: { type: 'string' } };
        this.check(
            {
                type: 'object',
                required: ['steps'],
                properties: {
                    steps: {
                        type: 'array',
                        items: {
                            type: 'object',
                            required: ['answers', 'ended'],
                            properties: {
                                answers: {
                                    type: 'array',
                                    items: { $ref: '#/$defs/answer' },
                                },
                                ended: { type: 'string' },
                                omitted: strings,
                            },
                        },
                    },
                },
            },
            value,
            '$.attempt.result'
        );
        return true;
    }

    private check(shape: Shape, value: unknown, place: string): void {
        if (shape.$ref) {
            const name = shape.$ref.slice('#/$defs/'.length);
            const target = this.definitions[name];
            if (!target) this.fail(place);
            if (name === 'case') {
                this.check(
                    {
                        ...target,
                        properties: {
                            ...target.properties,
                            steps: { type: 'array', items: { type: 'object' } },
                        },
                    },
                    value,
                    place
                );
                return;
            }
            if (name === 'step') {
                const storage = [
                    'work',
                    'final_reply',
                    'transcript',
                    'tool_output',
                    'judge_records',
                    'judge_transcripts',
                    'judge_tool_output',
                    'judge_evidence',
                ];
                this.check(
                    {
                        ...target,
                        required: [
                            ...(target.required ?? []).filter(
                                (key) => !storage.includes(key)
                            ),
                            'files',
                        ],
                        properties: {
                            ...target.properties,
                            files: { type: 'array', items: { type: 'string' } },
                        },
                    },
                    value,
                    place
                );
                return;
            }
            this.check(target, value, place);
        }
        if (
            shape.anyOf &&
            !shape.anyOf.some((option) => {
                try {
                    this.check(option, value, place);
                    return true;
                } catch {
                    return false;
                }
            })
        )
            this.fail(place);
        if ('const' in shape && value !== shape.const) this.fail(place);
        if (shape.enum && !shape.enum.includes(value)) this.fail(place);
        if (shape.type === 'null' && value !== null) this.fail(place);
        if (shape.type === 'boolean' && typeof value !== 'boolean') this.fail(place);
        if (shape.type === 'string' && typeof value !== 'string') this.fail(place);
        if (shape.type === 'object' && !this.record(value)) this.fail(place);
        if (shape.type === 'array' && !Array.isArray(value)) this.fail(place);
        if (
            (shape.type === 'number' || shape.type === 'integer') &&
            (typeof value !== 'number' || !Number.isFinite(value))
        )
            this.fail(place);
        if (shape.type === 'integer' && !Number.isSafeInteger(value)) this.fail(place);
        if (
            typeof value === 'number' &&
            ((shape.minimum !== undefined && value < shape.minimum) ||
                (shape.maximum !== undefined && value > shape.maximum))
        )
            this.fail(place);
        if (
            typeof value === 'string' &&
            ((shape.minLength !== undefined && [...value].length < shape.minLength) ||
                (shape.pattern !== undefined &&
                    !new RegExp(shape.pattern, 'u').test(value)))
        )
            this.fail(place);
        if (Array.isArray(value)) {
            if (shape.minItems !== undefined && value.length < shape.minItems)
                this.fail(place);
            const items = shape.items;
            if (items)
                value.forEach((entry: unknown, index: number) => {
                    this.check(items, entry, `${place}[${index}]`);
                });
        }
        if (this.record(value)) {
            for (const key of shape.required ?? [])
                if (!Object.hasOwn(value, key)) this.fail(`${place}.${key}`);
            for (const [key, entry] of Object.entries(value)) {
                const property = Object.hasOwn(shape.properties ?? {}, key)
                    ? shape.properties?.[key]
                    : undefined;
                if (property) this.check(property, entry, `${place}.${key}`);
            }
        }
    }

    private record(value: unknown): value is Record<string, unknown> {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }

    private fail(place: string): never {
        throw new Error(`The cloud API returned a malformed eval at ${place}`);
    }
}
