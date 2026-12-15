import { expect, test } from 'bun:test';
import { EvalReply } from './reply.js';

test('an unread charge poisons the attempt cost across turns, not subscription billing', () => {
    for (const partial of [undefined, 0.12]) {
        const reply = new EvalReply();
        reply.consume({
            type: 'usage.updated',
            data: { kind: 'delta', cost_usd: 0.2 },
        });
        reply.consume({ type: 'turn.started', data: {} });
        reply.consume({
            type: 'usage.updated',
            data: {
                kind: 'delta',
                ...(partial === undefined ? {} : { cost_usd: partial }),
                cost_unknown: true,
            },
        });
        expect(reply.usage).toMatchObject({ cost: null, cost_unknown: true });
        reply.subscription = true;
        expect(reply.usage.cost).toBeNull();
        expect(reply.usage).not.toHaveProperty('cost_unknown');
    }
});

test('keeps the recovered final turn and counts usage and late charges across turns', () => {
    const reply = new EvalReply();
    reply.consume({
        type: 'run.started',
        data: {
            model_route: {
                canonical: 'fixture/model',
                provider: 'fixture',
                method: 'oauth',
            },
        },
    });
    reply.consume({ type: 'turn.started', data: { index: 1 } });
    reply.consume({
        type: 'output.text',
        data: { id: 'cut-off', text: '{"verdicts":[' },
    });
    reply.consume({
        type: 'usage.updated',
        data: { kind: 'total', input_tokens: 10, output_tokens: 5, cost_usd: 0.1 },
    });
    reply.consume({
        type: 'usage.updated',
        data: { kind: 'total', input_tokens: 10, output_tokens: 5, cost_usd: 0.1 },
    });
    reply.consume({ type: 'turn.started', data: { index: 2, recovery: 'length' } });
    reply.consume({
        type: 'output.text',
        data: { id: 'recovered', text: '{"verdicts":[]}' },
    });
    reply.consume({
        type: 'usage.updated',
        data: { kind: 'delta', input_tokens: 20, output_tokens: 10, cost_usd: 0.2 },
    });
    reply.consume({ type: 'usage.updated', data: { kind: 'delta', cost_usd: 0.05 } });
    expect(reply.finalResponse).toBe('{"verdicts":[]}');
    expect(reply.usage.input).toBe(30);
    expect(reply.usage.output).toBe(15);
    // A subscription's runner estimate is not what the run cost.
    expect(reply.usage.cost).toBeNull();
    expect(reply.subscription).toBe(true);
    reply.consume({ type: 'run.failed', data: { code: 'output_truncated' } });
    expect(reply.failed).toBe(true);
});

test('counts cached prompt tokens as input and keeps the cache and reasoning parts', () => {
    const reply = new EvalReply();
    for (const step of [
        {
            input_tokens: 3,
            cache_write_tokens: 7511,
            output_tokens: 27,
            reasoning_tokens: 11,
        },
        {
            input_tokens: 3,
            cache_read_tokens: 7511,
            cache_write_tokens: 53,
            output_tokens: 27,
        },
    ])
        reply.consume({
            type: 'usage.updated',
            data: { kind: 'delta', ...step, cost_usd: 0.01 },
        });
    expect(reply.usage).toEqual({
        cost: 0.02,
        input: 15081,
        cache_read: 7511,
        cache_write: 7564,
        output: 54,
        reasoning: 11,
    });
});

test('usage without a reported cost has an unknown cost, not a free one', () => {
    const unreported = new EvalReply();
    unreported.consume({
        type: 'usage.updated',
        data: { kind: 'delta', input_tokens: 10, output_tokens: 5 },
    });
    expect(unreported.usage.cost).toBeNull();
    const free = new EvalReply();
    free.consume({
        type: 'usage.updated',
        data: { kind: 'delta', input_tokens: 10, output_tokens: 5, cost_usd: 0 },
    });
    expect(free.usage.cost).toBe(0);
    expect(new EvalReply().usage.cost).toBe(0);
});
