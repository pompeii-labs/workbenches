import schema from '../../../../schemas/eval/v2/result.schema.json' with {
    type: 'json',
};
import { WorkbenchError } from '../error.js';
import type { EvalV2ResultDocument } from './resulttypes.js';

interface Shape {
    $ref?: string;
    type?: string;
    const?: unknown;
    enum?: unknown[];
    anyOf?: Shape[];
    required?: string[];
    properties?: Record<string, Shape | undefined>;
    additionalProperties?: boolean;
    items?: Shape;
    minItems?: number;
    minLength?: number;
    pattern?: string;
    minimum?: number;
    maximum?: number;
}

/** Reads the published schema's structural vocabulary without a host dependency. */
export class EvalV2ResultShape {
    private readonly definitions: Record<string, Shape> = schema.$defs;

    read(value: unknown): value is EvalV2ResultDocument {
        this.check(schema, value, '$');
        return true;
    }

    private check(shape: Shape, value: unknown, place: string): void {
        if (shape.$ref) {
            const target = this.definitions[shape.$ref.slice('#/$defs/'.length)];
            if (!target) this.fail(place, 'unknown schema reference');
            this.check(target, value, place);
        }
        if (shape.anyOf) {
            const errors: string[] = [];
            const matched = shape.anyOf.some((option) => {
                try {
                    this.check(option, value, place);
                    return true;
                } catch (error) {
                    errors.push(
                        error instanceof Error ? error.message : 'invalid value'
                    );
                    return false;
                }
            });
            if (!matched)
                this.fail(
                    place,
                    `does not match an allowed value (${errors.join('; ')})`
                );
        }
        if ('const' in shape && value !== shape.const)
            this.fail(place, `expected ${shape.const}`);
        if (shape.enum && !shape.enum.includes(value))
            this.fail(place, `expected ${shape.enum.join(', ')}`);
        const type = shape.type;
        if (type === 'null' && value !== null) this.fail(place, 'expected null');
        if (type === 'boolean' && typeof value !== 'boolean')
            this.fail(place, 'expected boolean');
        if (type === 'string' && typeof value !== 'string')
            this.fail(place, 'expected text');
        if (
            (type === 'number' || type === 'integer') &&
            (typeof value !== 'number' || !Number.isFinite(value))
        )
            this.fail(place, 'expected finite number');
        if (type === 'integer' && !Number.isInteger(value))
            this.fail(place, 'expected integer');
        if (typeof value === 'number') {
            if (shape.minimum !== undefined && value < shape.minimum)
                this.fail(place, `minimum ${shape.minimum}`);
            if (shape.maximum !== undefined && value > shape.maximum)
                this.fail(place, `maximum ${shape.maximum}`);
        }
        if (typeof value === 'string') {
            if (shape.minLength !== undefined && [...value].length < shape.minLength)
                this.fail(place, 'text is too short');
            if (shape.pattern && !new RegExp(shape.pattern, 'u').test(value))
                this.fail(place, 'text does not match the required format');
        }
        if (type === 'array' && !Array.isArray(value))
            this.fail(place, 'expected array');
        if (Array.isArray(value)) {
            if (shape.minItems !== undefined && value.length < shape.minItems)
                this.fail(place, 'array is too short');
            const items = shape.items;
            if (items)
                value.forEach((entry: unknown, index: number) => {
                    this.check(items, entry, `${place}[${index}]`);
                });
        }
        if (type === 'object' && !this.record(value))
            this.fail(place, 'expected object');
        if (this.record(value)) {
            for (const key of shape.required ?? [])
                if (!Object.hasOwn(value, key))
                    this.fail(`${place}.${key}`, 'required field');
            for (const [key, entry] of Object.entries(value)) {
                const property = Object.hasOwn(shape.properties ?? {}, key)
                    ? shape.properties?.[key]
                    : undefined;
                if (property) this.check(property, entry, `${place}.${key}`);
                else if (shape.additionalProperties === false)
                    this.fail(`${place}.${key}`, 'unknown field');
            }
        }
    }

    private record(value: unknown): value is Record<string, unknown> {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }

    private fail(place: string, message: string): never {
        throw new WorkbenchError('EVAL_RESULT_INVALID', `${place}: ${message}`);
    }
}
