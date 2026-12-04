import { dirname, resolve } from 'node:path';
import { EvalJudge } from '../../../src/evals/core/judge.js';
import { EvalFormat } from '../../../src/evals/format.js';
import { EvalHost } from '../../../src/evals/host.js';
import { EvalPackage } from '../../../src/evals/package.js';
import { ActiveModelCatalog } from '../../../src/models/snapshot.js';
import { RunnerRegistry } from '../../../src/runners/registry.js';
import { RuntimeRegistry } from '../../../src/runtimes/registry.js';
import { Workbench } from '../../../src/workbench/workbench.js';
import { modelCatalogFixture } from '../../model-catalog-fixture.js';

const path = process.argv[2];
const home = process.argv[3];
if (!path || !home) throw new Error('Fixture requires a package and home');
ActiveModelCatalog.activate(modelCatalogFixture);
const runners = RunnerRegistry.standard();
const packages = new EvalPackage(await Workbench.load(path, runners), runners);
try {
    await packages.freeze();
    const definition = await new EvalFormat().load(
        packages.arm('workbench').packageDirectory
    );
    const entry = definition?.cases.find((entry) => entry.name === 'add-greeting');
    const rubric = definition?.cases.find((entry) => entry.rubric)?.rubric;
    if (!entry || !rubric) throw new Error('Missing example cases');
    const judge = new EvalJudge(
        {
            async complete(request) {
                if (
                    !request.input.diffTruncated ||
                    Array.from(request.input.diff).length > 200000 ||
                    !request.input.diff.includes('Diff truncated')
                )
                    throw new Error('Judge diff was not bounded explicitly');
                return {
                    value: { verdicts: [{ id: 'clarity', score: 1, reason: 'Clear' }] },
                    complete: true,
                    cost: 0.01,
                    inputTokens: 1,
                    outputTokens: 1,
                };
            },
        },
        'fixture/model'
    );
    const host = new EvalHost(
        packages,
        {
            home,
            runners,
            runtimes: RuntimeRegistry.standard(),
            environment: {
                HOME: home,
                PATH: `${resolve('test/fixtures/evals/bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
                OPENAI_API_KEY: 'fixture-placeholder-not-a-key',
            },
        },
        judge
    );
    await host.inspect('fixture');
    const result = await host.trial(
        { ...entry, rubric, prompt: 'Write a large file and create the greeting.' },
        'workbench',
        1
    );
    console.log(JSON.stringify(result));
    if (result.infra_failure || !result.judge_diff_truncated) process.exitCode = 1;
} finally {
    await packages.cleanup();
}
