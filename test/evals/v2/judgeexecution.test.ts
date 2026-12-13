import { expect, test } from 'bun:test';
import { dirname, resolve } from 'node:path';

import { CliFixture } from '../../../src/evals/cli.fixture.js';
import { EvalV2JudgeExecution } from '../../../src/evals/v2/judgeexecution.js';
import { RunnerRegistry } from '../../../src/runners/registry.js';
import type { WorkbenchEventDraft } from '../../../src/runs/events.js';
import { LocalRuntimeProvider } from '../../../src/runtimes/local.js';
import { NodeHost } from '../../../src/workbench/host.js';
import { Workbench } from '../../../src/workbench/workbench.js';

/** Runs one judge session that emits the events, then fails. */
async function costOfFailure(events: WorkbenchEventDraft[], signal?: AbortSignal) {
    const cli = await CliFixture.create();
    const runners = RunnerRegistry.standard();
    const workbench = await Workbench.load(cli.packageDirectory, runners);
    const harness = runners.resolve(workbench.manifest.runner);
    const prepare = harness.prepare.bind(harness);
    harness.prepare = async (...args) => {
        const prepared = await prepare(...args);
        prepared.startSession = async (_runtime, options) => ({
            id: 'session',
            async prompt() {
                for (const event of events) await options.host?.emit(event);
                if (signal) return new Promise<never>(() => {});
                throw new Error('Model not found');
            },
            async close() {},
            async cancelTurn() {},
        });
        return prepared;
    };
    const provider = new LocalRuntimeProvider({ host: new NodeHost() });
    const execution = new EvalV2JudgeExecution(
        workbench,
        cli.root,
        {
            home: cli.home,
            runners,
            environment: {
                HOME: cli.root,
                WORKBENCH_HOME: cli.home,
                PATH: `${resolve('test/fixtures/evals/bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
                OPENAI_API_KEY: 'fixture-placeholder-not-a-key',
            },
            runtimes: { resolve: () => provider },
        },
        {
            route: {
                provider: 'openai',
                nativeProvider: 'openai',
                nativeModel: 'gpt-5.6-terra',
                authenticationMethod: 'api',
            },
        }
    );
    try {
        const result = await execution.run('Judge this.', signal);
        expect(result.problem).toBeString();
        return result.cost;
    } finally {
        await execution.cleanup();
    }
}

test('a session that failed before reaching the model costs nothing', async () => {
    expect(await costOfFailure([])).toBe(0);
});

test('a session that failed after doing something has an unknown cost', async () => {
    expect(
        await costOfFailure([{ type: 'output.text', data: { text: 'Looking' } }])
    ).toBeNull();
    expect(
        await costOfFailure([
            { type: 'usage.updated', data: { input_tokens: 5, output_tokens: 0 } },
        ])
    ).toBeNull();
});

test('a session we stopped has an unknown cost, since a request may be unpriced', async () => {
    expect(await costOfFailure([], AbortSignal.timeout(500))).toBeNull();
});
