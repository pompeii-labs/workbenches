import { expect, test } from 'bun:test';
import { EvalV2Order } from '../../../src/evals/core/v2/order.js';
import { definition } from './fixture.js';

test('spreads attempts across setups in case order and counts step sessions', () => {
    const first = definition().cases[0];
    if (!first) throw new Error('Missing case');
    const cases = [
        first,
        {
            name: 'second',
            directory: 'evals/cases/second',
            timeoutMinutes: 30,
            steps: [1, 2, 3].map(() => ({
                prompt: 'Task',
                checks: [],
                timeoutMinutes: 30,
            })),
        },
    ];
    const order = new EvalV2Order(cases, ['next', 'last', 'plain'], 2);
    expect(order.attempts).toBe(12);
    expect(order.sessions).toBe(24);
    expect(
        Array.from({ length: order.attempts }, (_, index) => {
            const job = order.at(index);
            return `${job.entry.name}/${job.setup}/${job.trial}`;
        })
    ).toEqual([
        'example/next/1',
        'example/last/1',
        'example/plain/1',
        'example/next/2',
        'example/last/2',
        'example/plain/2',
        'second/next/1',
        'second/last/1',
        'second/plain/1',
        'second/next/2',
        'second/last/2',
        'second/plain/2',
    ]);
    expect(() => order.at(12)).toThrow('index');
    expect(() => new EvalV2Order(cases, ['next'], Number.MAX_SAFE_INTEGER)).toThrow(
        'too large'
    );
});
