import { dirname, resolve } from 'node:path';
import { EvalJudge } from '../../../src/evals/core/judge.js';
import { EvalSuite } from '../../../src/evals/core/suite.js';
import { EvalFormat } from '../../../src/evals/format.js';
import { EvalHost } from '../../../src/evals/host.js';
import { EvalPackage } from '../../../src/evals/package.js';
import { RunnerRegistry } from '../../../src/runners/registry.js';
import { RuntimeRegistry } from '../../../src/runtimes/registry.js';
import { Workbench } from '../../../src/workbench/workbench.js';

const path = process.argv[2];
const home = process.argv[3];
if (!path || !home) throw new Error('Fixture requires a package and test home');
const runners = RunnerRegistry.standard();
const packages = new EvalPackage(await Workbench.load(path, runners));
let calls = 0;
try {
    await packages.freeze();
    const definition = await new EvalFormat().load(
        packages.arm('workbench').packageDirectory
    );
    if (!definition?.judge) throw new Error('Fixture requires judge criteria');
    const judge = new EvalJudge(
        {
            async complete() {
                calls++;
                return {
                    value: {
                        verdicts: [
                            { id: 'clarity', score: 0.9, reason: 'Clear explanation' },
                        ],
                    },
                    complete: true,
                    cost: 0.02,
                    inputTokens: 20,
                    outputTokens: 10,
                };
            },
        },
        definition.judge.model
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
            },
        },
        judge
    );
    await host.inspect('fixture', true);
    const calibration = await new EvalSuite(definition, host).calibrate({});
    console.log(JSON.stringify({ calibration, judge_calls: calls }));
    if (calibration.some((entry) => !entry.passed)) process.exitCode = 1;
} finally {
    await packages.cleanup();
}
