import { runCommand } from 'citty';
import { workbenchCommand } from '../../../src/cli.js';
import { EvalHost } from '../../../src/evals/host.js';
import { ModelCatalog } from '../../../src/models/catalog.js';
import { workbenchHome } from '../../../src/storage.js';

const trial = EvalHost.prototype.trial;
let calls = 0;
EvalHost.prototype.trial = async function (
    entry,
    arm,
    number,
    model = 'openai/gpt-5.6-terra'
) {
    calls++;
    if (
        calls === 1 ||
        process.argv.at(-1) === 'unrecovered' ||
        (calls === 2 && process.argv.at(-1) === 'unrecovered-slot')
    )
        return {
            case: entry.name,
            split: entry.split,
            arm,
            model,
            trial: number,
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
            wall_time_ms: 1,
            final_response_length: 0,
            infra_failure: {
                phase: 'runner',
                before_work: true,
                message: 'Startup unavailable',
            },
        };
    const result = await trial.call(this, entry, arm, number, model);
    return process.argv.at(-1) === 'recovered-failed-work'
        ? { ...result, passed: false, score: 0 }
        : result;
};
await new ModelCatalog({ home: workbenchHome() }).loadCached();
await runCommand(workbenchCommand, { rawArgs: process.argv.slice(2, -1) });
