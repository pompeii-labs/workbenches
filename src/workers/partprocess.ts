import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { EvalFolder } from '../evals/folder.js';
import { ModelCatalog } from '../models/catalog.js';
import type { ResolvedRunnerConfiguration } from '../models/routing.js';
import { RunnerRegistry } from '../runners/registry.js';
import { RunEvents } from '../runs/events.js';
import { RuntimeRegistry } from '../runtimes/registry.js';
import { WorkbenchResolver, withRuntime } from '../workbench/index.js';
import { WorkerApi } from './api.js';
import { WorkerPartExecution } from './partexecution.js';
import { WorkerPartFiles } from './partfiles.js';
import { WorkerPartOutcome } from './partoutcome.js';
import { WorkerPartState } from './partstate.js';
import { parseServerMessage } from './protocol.js';
import { WorkerPartRedaction } from './redaction.js';
import { WorkerOutcomeUpload } from './upload.js';

/** A detached operation owns its upload token in memory even when its daemon restarts. */
export class WorkerPartProcess {
    constructor(
        private readonly home: string,
        private readonly api: string
    ) {}

    async run(input: string): Promise<number> {
        const payload: unknown = JSON.parse(input);
        if (
            !payload ||
            typeof payload !== 'object' ||
            !('start' in payload) ||
            !('reference' in payload) ||
            typeof payload.reference !== 'string' ||
            !('connection' in payload) ||
            (payload.connection !== null && typeof payload.connection !== 'string')
        )
            throw new Error('Invalid execution request');
        const start = parseServerMessage(JSON.stringify(payload.start));
        if (start?.type !== 'run.start' || !start.eval)
            throw new Error('Missing execution assignment');
        const state = new WorkerPartState(this.home, start.run_id);
        const root = join(state.directory, 'files');
        const output = join(state.directory, 'output');
        const controller = new AbortController();
        const cancel = () => controller.abort(new Error('Run cancelled'));
        process.on('SIGTERM', cancel);
        process.on('SIGINT', cancel);
        const watcher = setInterval(() => {
            void state.cancelled().then((cancelled) => {
                if (cancelled) cancel();
            });
        }, 100);
        let runner = 'unknown';
        const credentials = [
            ...Object.values(start.env),
            start.run_token,
            start.image_pull?.password ?? '',
            ...('start' in start.eval && start.eval.start.kind === 'repository'
                ? [start.eval.start.credential ?? '']
                : []),
        ];
        const redactor = new WorkerPartRedaction(credentials);
        let events = new RunEvents({
            runId: state.eventId,
            runner,
            onEvent: (event) =>
                state.append({ ...event, data: redactor.value(event.data) }),
        });
        let broken: string | null = null;
        let cleaned = false;
        let code = 0;
        let container = false;
        try {
            await mkdir(root, { recursive: true, mode: 0o700 });
            process.env.TMPDIR = root;
            await state.save({
                pid: process.pid,
                runner,
                runtime: start.runtime,
                terminal: false,
            });
            await new ModelCatalog({ home: this.home }).loadCached();
            const resolved = await new WorkbenchResolver().resolve(payload.reference, {
                home: this.home,
                savedOnly: true,
            });
            try {
                const workbench = withRuntime(resolved.workbench, start.runtime);
                runner = workbench.manifest.runner;
                events = new RunEvents({
                    runId: state.eventId,
                    runner,
                    onEvent: (event) =>
                        state.append({ ...event, data: redactor.value(event.data) }),
                });
                const ledger = events;
                const started = async (configuration?: ResolvedRunnerConfiguration) => {
                    await ledger.emit('run.started', {
                        workbench: workbench.manifest.name,
                        workbench_version: workbench.manifest.version,
                        runtime: start.runtime,
                        ...(configuration
                            ? {
                                  model: configuration.model,
                                  model_route: {
                                      canonical: configuration.canonicalModel,
                                      provider: configuration.provider,
                                      ...(configuration.authenticationMethod
                                          ? {
                                                method: configuration.authenticationMethod,
                                            }
                                          : {}),
                                  },
                              }
                            : {}),
                    });
                };
                if (start.eval.kind === 'scripts') await started();
                await state.save({
                    pid: process.pid,
                    runner,
                    runtime: start.runtime,
                    terminal: false,
                });
                const result = await new WorkerPartExecution(
                    workbench,
                    {
                        home: this.home,
                        environment: process.env,
                        runners: RunnerRegistry.standard(),
                        runtimes: {
                            resolve: (name) => {
                                const provider =
                                    RuntimeRegistry.standard().resolve(name);
                                return {
                                    name: provider.name,
                                    placement: provider.placement,
                                    prepare: (request) =>
                                        provider.prepare({
                                            ...request,
                                            run: {
                                                id: state.session,
                                                scope: this.home,
                                            },
                                        }),
                                };
                            },
                        },
                        ...(payload.connection
                            ? { connection: payload.connection }
                            : {}),
                        onPrepared: started,
                        onEvent: async (event) => {
                            if (
                                start.runtime === 'docker' &&
                                !container &&
                                [
                                    'turn.started',
                                    'tool.started',
                                    'output.text',
                                    'usage.updated',
                                    'file.changed',
                                ].includes(event.type)
                            ) {
                                container = true;
                                await state.save({
                                    pid: process.pid,
                                    runner,
                                    runtime: start.runtime,
                                    terminal: false,
                                    container: true,
                                });
                            }
                            await events.emit(event.type, event.data);
                        },
                        onCommandProcess: (pid) => state.commandProcess(pid),
                    },
                    new WorkerPartFiles(this.api, root),
                    root,
                    output,
                    credentials
                ).run(start.eval, start.task, start.max_minutes, controller.signal);
                broken = result.broken;
            } finally {
                await resolved.cleanup();
            }
        } catch (error) {
            broken = redactor.text(
                error instanceof Error ? error.message : String(error)
            );
        } finally {
            await state
                .save({
                    pid: process.pid,
                    runner,
                    runtime: start.runtime,
                    terminal: false,
                    container: false,
                })
                .catch((error: unknown) => {
                    broken ??= redactor.text(String(error));
                });
            try {
                await new EvalFolder(root).remove();
                cleaned = true;
            } catch (error) {
                broken ??= redactor.text(String(error));
            }
        }
        try {
            if (!cleaned)
                throw new Error(
                    'Working files could not be removed; outcome upload refused'
                );
            await new WorkerOutcomeUpload(
                new WorkerApi(this.api).request.bind(new WorkerApi(this.api)),
                (milliseconds) => Bun.sleep(milliseconds)
            ).uploadOutcome(
                start.run_id,
                start.run_token,
                await new WorkerPartOutcome(output).files(),
                credentials,
                () => {}
            );
        } catch (error) {
            broken ??= redactor.text(
                error instanceof Error ? error.message : String(error)
            );
        } finally {
            try {
                await new EvalFolder(output).remove();
            } finally {
                clearInterval(watcher);
                process.off('SIGTERM', cancel);
                process.off('SIGINT', cancel);
            }
        }
        code = controller.signal.aborted ? 130 : broken ? 1 : 0;
        await events.emit(
            code === 130 ? 'run.cancelled' : code ? 'run.failed' : 'run.completed',
            broken ? { message: broken } : {}
        );
        await state.save({
            pid: process.pid,
            runner,
            runtime: start.runtime,
            terminal: true,
        });
        return code;
    }
}
