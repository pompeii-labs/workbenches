import { expect, test } from 'bun:test';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CliFixture } from '../evals/cli.fixture.js';
import type { EvalTrial } from '../evals/core/result.js';
import { EvalTranscripts } from './evaltranscripts.js';

test('no captured events creates neither a transcript field nor a transcript directory', async () => {
    const value = await CliFixture.create();
    const directory = join(value.root, 'empty-result');
    const trial: EvalTrial = {
        case: 'example',
        split: 'train',
        arm: 'workbench',
        model: 'example/model',
        trial: 1,
        passed: null,
        score: null,
        verdicts: [],
        agent_cost: 0,
        judge_cost: 0,
        tokens: {
            input: 0,
            cache_read: 0,
            cache_write: 0,
            output: 0,
            reasoning: 0,
            judge_input: 0,
            judge_output: 0,
        },
        wall_time_ms: 0,
        final_response_length: 0,
    };
    await new EvalTranscripts(directory).write(trial, []);
    expect(trial).not.toHaveProperty('transcript');
    expect(await stat(directory).catch(() => undefined)).toBeUndefined();
});
