import { YAML } from 'bun';
import { defineCommand, runCommand } from 'citty';
import { CloudClient } from '../cloud/client.js';
import { WorkbenchError } from '../evals/core/error.js';
import { EvalReader } from '../evals/core/reader.js';
import { DiskEvalFiles } from '../evals/files.js';
import { RunnerRegistry } from '../runners/registry.js';
import { workbenchHome } from '../storage.js';
import { WorkbenchResolver } from '../workbench/resolver.js';
import { EvalCloudCommand } from './evalcloud.js';
import { evalHistoryCommand } from './evalhistory.js';
import { evalInitCommand } from './evalinit.js';
import { rejectUnknownOptions, repeated } from './evaloptions.js';
import { EvalV1Command } from './evalv1.js';
import { EvalV2Command } from './evalv2.js';

export interface EvalCommandArguments {
    workbench: string;
    json: boolean;
    yes: boolean;
    calibrate: boolean;
    'dry-run'?: boolean;
    trials?: string | undefined;
    parallel?: string | undefined;
    'max-cost'?: string | undefined;
    runtime?: string | undefined;
    split?: string | undefined;
    'env-file'?: string | undefined;
}

export const evalCommand = defineCommand({
    meta: {
        name: 'eval',
        description: 'Measure a Workbench using packaged eval cases and setups.',
    },
    args: {
        workbench: {
            type: 'positional',
            required: true,
            description:
                'Saved alias, org/name[@version] with --cloud, or init/show/open/rm/cancel',
        },
        cloud: {
            type: 'boolean',
            default: false,
            description: 'Plan and run on workbenches.dev using wb login',
        },
        failures: {
            type: 'boolean',
            description: 'With show: only attempts that did not pass, with reasons',
        },
        trial: {
            type: 'string',
            description: 'With open: trial number (default first matching trial)',
        },
        to: {
            type: 'string',
            description: 'With open: new or empty destination folder',
        },
        case: { type: 'string', description: 'Case name (repeatable)' },
        setup: {
            type: 'string',
            description: 'Spec 2 setup name (repeatable, baseline always included)',
        },
        'env-file': {
            type: 'string',
            valueHint: 'path',
            description:
                'Load declared and provider environment bindings from a dotenv file',
        },
        env: {
            type: 'string',
            valueHint: 'NAME=value',
            description: 'Set a declared or provider environment binding (repeatable)',
        },
        runtime: {
            type: 'string',
            description:
                'Declared runtime to use: local or docker (default first supported)',
        },
        split: { type: 'string', description: 'train, holdout, or all' },
        vs: {
            type: 'string',
            description:
                'Comparison provider/model (repeatable, replaces configured models)',
        },
        compare: {
            type: 'boolean',
            description: 'Disable comparison with --no-compare',
        },
        trials: { type: 'string', description: 'Trials per case and arm (default 3)' },
        parallel: {
            type: 'string',
            description: 'Maximum simultaneous trials (default 1)',
        },
        'max-cost': {
            type: 'string',
            description: 'Stop starting trials once this USD total is reached',
        },
        calibrate: {
            type: 'boolean',
            default: false,
            description:
                'Check reference and starting workspaces without agent calls; rubrics still call the judge',
        },
        json: {
            type: 'boolean',
            default: false,
            description: 'Print one final JSON result document',
        },
        yes: {
            type: 'boolean',
            default: false,
            description: 'Confirm the printed plan without prompting',
        },
        'dry-run': {
            type: 'boolean',
            default: false,
            description: 'Print the plan without proving cases or starting sessions',
        },
    },
    async run({ args, rawArgs, data }) {
        if (args.workbench === 'init') {
            await runCommand(evalInitCommand, { rawArgs: rawArgs.slice(1) });
            return;
        }
        if (
            ['show', 'open', 'rm', 'cancel'].includes(args.workbench) &&
            !rawArgs.some((value) =>
                [
                    '--dry-run',
                    '--calibrate',
                    '--trials',
                    '--parallel',
                    '--max-cost',
                ].some((flag) => value === flag || value.startsWith(`${flag}=`))
            ) &&
            !(
                args.yes &&
                !rawArgs.some(
                    (value) =>
                        value.startsWith('eval_') ||
                        value.startsWith('wbe_') ||
                        value.startsWith('--older-than')
                )
            )
        ) {
            await runCommand(evalHistoryCommand, { rawArgs, data });
            return;
        }
        if (args.cloud) {
            await new EvalCloudCommand(CloudClient.from(data)).run(args, rawArgs);
            return;
        }
        rejectUnknownOptions(rawArgs);
        const home = workbenchHome();
        if (
            !args.yes &&
            !args['dry-run'] &&
            (args.json || !process.stdin.isTTY || !process.stderr.isTTY)
        )
            throw new WorkbenchError(
                'EVAL_CONFIRMATION_REQUIRED',
                'Non-interactive eval requires --yes'
            );
        const resolved = await new WorkbenchResolver().resolve(args.workbench, {
            home,
            savedOnly: true,
        });
        const definition = await new EvalReader(
            new DiskEvalFiles(),
            YAML.parse,
            RunnerRegistry.standard()
        ).load(resolved.workbench.packageDirectory);
        if (!definition)
            throw new WorkbenchError(
                'EVAL_CONFIG_MISSING',
                'This package has no evals/'
            );
        if (definition.spec === 2)
            await new EvalV2Command().run(args, rawArgs, home, resolved);
        else {
            if (repeated(rawArgs, 'setup').length)
                throw new WorkbenchError(
                    'EVAL_OPTIONS_INVALID',
                    '--setup requires spec 2; use --vs or --no-compare for spec 1'
                );
            await new EvalV1Command().run(args, rawArgs, home, resolved, definition);
        }
    },
});
