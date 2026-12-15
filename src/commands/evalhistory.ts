import { confirm, isCancel } from '@clack/prompts';
import { defineCommand } from 'citty';
import { CloudClient } from '../cloud/client.js';
import { WorkbenchError } from '../evals/core/error.js';
import { EvalV2History } from '../evals/v2/history.js';
import { workbenchHome } from '../storage.js';
import { EvalCloudCommand } from './evalcloud.js';
import { CliPresenter } from './presenter.js';

export const evalHistoryCommand = defineCommand({
    meta: {
        name: 'eval history',
        description:
            'Show, open or remove local results and wbe_ IDs on workbenches.dev, and cancel wbe_ IDs',
    },
    args: {
        operation: { type: 'positional', required: true },
        id: { type: 'positional', required: false },
        cloud: { type: 'boolean', default: false },
        case: { type: 'string' },
        setup: { type: 'string' },
        trial: { type: 'string' },
        to: { type: 'string' },
        'older-than': { type: 'string' },
        yes: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        failures: {
            type: 'boolean',
            default: false,
            description:
                'Only attempts that did not pass, with reasons and open commands',
        },
    },
    async run({ args, data }) {
        if (args.id?.startsWith('wbe_')) {
            await new EvalCloudCommand(CloudClient.from(data)).history(
                args.operation,
                args.id,
                args
            );
            return;
        }
        if (args.cloud) {
            if (args.operation !== 'show' || args.id)
                throw new WorkbenchError(
                    'EVAL_OPTIONS_INVALID',
                    'wb eval show --cloud lists the newest evals on workbenches.dev; every other command takes a cloud eval ID (wbe_...)'
                );
            await new EvalCloudCommand(CloudClient.from(data)).list(args.json);
            return;
        }
        if (args.operation === 'cancel')
            throw new Error(
                'wb eval cancel requires a cloud eval ID (wbe_...); local evaluations run in the foreground and stop with Ctrl-C'
            );
        const history = new EvalV2History(workbenchHome());
        const output = new CliPresenter({ color: false });
        const filters = {
            ...(args.case ? { case: args.case } : {}),
            ...(args.setup ? { setup: args.setup } : {}),
        };
        if (args.operation === 'show') {
            const document = await history.read(args.id);
            output.text(
                args.json
                    ? JSON.stringify(document)
                    : history.report(document, { ...filters, failures: args.failures })
            );
        } else if (args.operation === 'open') {
            if (!args.id)
                throw new WorkbenchError(
                    'EVAL_OPTIONS_INVALID',
                    'open requires an eval id'
                );
            const trial = args.trial === undefined ? undefined : Number(args.trial);
            if (trial !== undefined && (!Number.isSafeInteger(trial) || trial < 1))
                throw new WorkbenchError(
                    'EVAL_OPTIONS_INVALID',
                    '--trial must be a positive integer'
                );
            const result = await history.open(args.id, {
                ...filters,
                ...(trial ? { trial } : {}),
                ...(args.to ? { to: args.to } : {}),
            });
            output.text(
                `${result.path}\nLeft out: ${result.omitted.join(', ') || 'nothing'}`
            );
        } else if (args.operation === 'rm') {
            if (Boolean(args.id) === Boolean(args['older-than']))
                throw new WorkbenchError(
                    'EVAL_OPTIONS_INVALID',
                    'Choose one eval id or --older-than'
                );
            const age = args['older-than'];
            if (age && !/^[1-9]\d*d$/.test(age))
                throw new WorkbenchError(
                    'EVAL_OPTIONS_INVALID',
                    '--older-than must be days, such as 30d'
                );
            const rows = (await history.list()).filter((row) =>
                args.id
                    ? row.id === args.id
                    : Date.now() - row.modified > Number(age?.slice(0, -1)) * 86400000
            );
            if (args.id && !rows.length)
                throw new WorkbenchError(
                    'EVAL_NOT_FOUND',
                    `Evaluation ${args.id} not found`
                );
            output.message(
                rows.map((row) => `${row.id}: ${row.bytes} bytes`).join('\n') ||
                    'No matching evaluations',
                'info',
                'stderr'
            );
            if (!rows.length) return;
            if (!args.yes) {
                if (!process.stdin.isTTY || !process.stderr.isTTY)
                    throw new WorkbenchError(
                        'EVAL_CONFIRMATION_REQUIRED',
                        'Non-interactive removal requires --yes'
                    );
                const accepted = await confirm({
                    message: 'Delete these evaluations and their saved work?',
                });
                if (isCancel(accepted) || !accepted) return;
            }
            for (const row of rows) await history.remove(row.id);
            output.text(`Removed ${rows.length} evaluation(s)`);
        }
    },
});
