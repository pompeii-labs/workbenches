import { confirm, isCancel } from '@clack/prompts';
import type { CloudClient } from '../cloud/client.js';
import { CloudEvalAttempts } from '../cloud/evalattempts.js';
import { CloudEvalFiles } from '../cloud/evalfiles.js';
import { CloudEvalPlanning } from '../cloud/evalplan.js';
import { CloudEvalRequest } from '../cloud/evalrequest.js';
import { type CloudEval, CloudEvals } from '../cloud/evals.js';
import { EvalV2Report, type EvalV2ReportAttempt } from '../evals/v2/report.js';
import type { EvalCommandArguments } from './eval.js';
import { rejectUnknownOptions } from './evaloptions.js';
import { CliPresenter } from './presenter.js';

/** Adapts consent, interruption and output to the service-owned eval lifecycle. */
export class EvalCloudCommand {
    private readonly evals: CloudEvals;
    private readonly output = new CliPresenter({ color: false });

    constructor(private readonly client: CloudClient) {
        this.evals = new CloudEvals(client);
    }

    async run(args: EvalCommandArguments, raw: string[]): Promise<void> {
        const body = new CloudEvalRequest().parse(args.workbench, raw);
        rejectUnknownOptions(raw);
        const plan = await this.evals.plan(body);
        this.output.message(
            args['dry-run'] && args.json
                ? JSON.stringify(plan)
                : new CloudEvalPlanning(plan).text(),
            'info',
            args['dry-run'] ? 'stdout' : 'stderr'
        );
        if (args['dry-run']) return;
        if (!args.yes) {
            if (args.json || !process.stdin.isTTY || !process.stderr.isTTY)
                throw new Error('Non-interactive eval requires --yes');
            const accepted = await confirm({
                message: 'Confirm this evaluation plan?',
            });
            if (isCancel(accepted) || !accepted)
                throw new Error('Evaluation cancelled');
        }
        const evaluation = await this.evals.start(body);
        const controller = new AbortController();
        const interrupt = () => controller.abort();
        process.once('SIGINT', interrupt);
        try {
            let current = evaluation;
            let progress = '';
            for await (const value of this.evals.follow(
                evaluation,
                controller.signal
            )) {
                current = value;
                const next = this.evals.progress(value);
                if (next !== progress) this.output.message(next, 'info', 'stderr');
                progress = next;
            }
            if (controller.signal.aborted) {
                this.output.message(
                    `Stopped watching. Evaluation ${evaluation.id} is still running.\nwb eval show ${evaluation.id}\nwb eval cancel ${evaluation.id}`,
                    'info',
                    'stderr'
                );
                process.exitCode = 130;
                return;
            }
            await this.print(current, args);
            this.output.message(current.id, 'info', args.json ? 'stderr' : 'stdout');
            if (current.status === 'cancelled') process.exitCode = 130;
            else if (
                current.status === 'failed' ||
                current.result?.status === 'failed' ||
                current.result?.attempts.some((row) => row.status === 'broken')
            )
                process.exitCode = 1;
        } catch (error) {
            this.output.message(
                `Stopped watching. Evaluation ${evaluation.id} was not cancelled.\nCome back with wb eval show ${evaluation.id}`,
                'info',
                'stderr'
            );
            throw error;
        } finally {
            process.off('SIGINT', interrupt);
        }
    }

    /** The newest evals, for someone who no longer has an ID. */
    async list(json: boolean): Promise<void> {
        const evaluations = await this.evals.list();
        if (json) {
            this.output.text(JSON.stringify(evaluations));
            return;
        }
        this.output.text(
            evaluations
                .map((row) =>
                    CloudEvalPlanning.clean(
                        `${row.id}  ${row.created_at.slice(0, 16).replace('T', ' ')} UTC  ${row.status.padEnd(9)}  ${row.workbench}${row.version ? `@${row.version}` : ''}`
                    )
                )
                .join('\n') || 'No evaluations on workbenches.dev'
        );
    }

    private async remove(id: string, yes: boolean): Promise<void> {
        const { workbench } = await this.evals.read(id);
        if (!yes) {
            if (!process.stdin.isTTY || !process.stderr.isTTY)
                throw new Error('Non-interactive removal requires --yes');
            const accepted = await confirm({
                message: `Delete ${CloudEvalPlanning.clean(`${id} of ${workbench}`)}, with its result and files, for everyone in the organization?`,
            });
            if (isCancel(accepted) || !accepted) return;
        }
        await this.evals.remove(id);
        this.output.text(`Removed ${id}`);
    }

    async history(
        operation: string,
        id: string,
        args: {
            json: boolean;
            yes: boolean;
            failures?: boolean;
            case?: string | undefined;
            setup?: string | undefined;
            trial?: string | undefined;
            to?: string | undefined;
        }
    ): Promise<void> {
        if (operation === 'rm') await this.remove(id, args.yes);
        else if (operation === 'open') {
            const trial = args.trial === undefined ? undefined : Number(args.trial);
            if (trial !== undefined && (!Number.isSafeInteger(trial) || trial < 1))
                throw new Error('--trial must be a positive integer');
            const restored = await new CloudEvalFiles(this.client, this.evals).open(
                id,
                {
                    ...(args.case ? { case: args.case } : {}),
                    ...(args.setup ? { setup: args.setup } : {}),
                    ...(trial === undefined ? {} : { trial }),
                    ...(args.to ? { to: args.to } : {}),
                }
            );
            this.output.text(
                `${CloudEvalPlanning.clean(restored.path)}\nLeft out: ${restored.omitted.map((path) => CloudEvalPlanning.clean(path)).join(', ') || 'nothing'}`
            );
        } else if (operation === 'show' || operation === 'cancel') {
            const evaluation =
                operation === 'cancel'
                    ? await this.evals.cancel(id)
                    : await this.evals.read(id);
            await this.print(evaluation, args);
        } else throw new Error(`Unknown eval operation: ${operation}`);
    }

    private async print(
        evaluation: CloudEval,
        args: {
            json: boolean;
            failures?: boolean;
            case?: string | undefined;
            setup?: string | undefined;
        }
    ): Promise<void> {
        if (args.json) {
            this.output.text(JSON.stringify(evaluation));
            return;
        }
        const running =
            evaluation.status === 'queued' || evaluation.status === 'running';
        if (running) this.output.text(this.evals.progress(evaluation));
        if (!evaluation.result) {
            this.output.text(
                CloudEvalPlanning.clean(
                    `Evaluation ${evaluation.id}: ${evaluation.status} (incomplete)${EvalV2Report.ending(evaluation)}`
                )
            );
            if (running) {
                const rows = await new CloudEvalAttempts(this.client, this.evals).list(
                    evaluation.id
                );
                const attempts = rows
                    .filter(({ status }) =>
                        ['graded', 'ungraded', 'broken', 'not_run'].includes(status)
                    )
                    .map(
                        (row): EvalV2ReportAttempt => ({
                            case: row.case,
                            setup: row.setup,
                            number: row.trial,
                            status: row.status,
                            reason: row.reason,
                            steps: row.steps.map((step, index) =>
                                index === row.steps.length - 1
                                    ? { ...step, files: row.files }
                                    : step
                            ),
                        })
                    );
                const selection = {
                    ...(args.case ? { case: args.case } : {}),
                    ...(args.setup ? { setup: args.setup } : {}),
                };
                this.output.text(
                    args.failures
                        ? EvalV2Report.failures(
                              { id: evaluation.id, attempts },
                              selection
                          )
                        : EvalV2Report.details({ attempts }, selection)
                );
            }
            return;
        }
        const report = new EvalV2Report(evaluation.result, {
            ...evaluation,
            incomplete: this.evals.incomplete(evaluation),
        });
        const selection = {
            ...(args.case ? { case: args.case } : {}),
            ...(args.setup ? { setup: args.setup } : {}),
        };
        this.output.text(
            args.failures
                ? report.failures(selection)
                : args.case || args.setup
                  ? report.details(selection)
                  : [report.text(), this.evals.unreported(evaluation)]
                        .filter(Boolean)
                        .join('\n')
        );
    }
}
