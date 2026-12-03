import { defineCommand } from 'citty';
import { AuthenticationRequiredError } from '../auth/error.js';
import { CloudClient } from '../cloud/client.js';
import { cloudRunRequest } from '../cloud/request.js';
import { Connection } from '../database/connection.js';
import { createEventRenderer } from '../rendering/index.js';
import { parseRepository } from '../repositories/index.js';
import { WorkbenchRun } from '../runs/index.js';
import { RuntimeRegistry } from '../runtimes/index.js';
import { workbenchHome } from '../storage.js';
import {
    selectedRuntime,
    WorkbenchEnvironment,
    WorkbenchResolver,
    WorkbenchWorkspaces,
    withRuntime,
} from '../workbench/index.js';
import { Services } from '../workbench/services.js';
import { CliAuthentication } from './authentication.js';
import { CloudAttachment } from './cloudattachment.js';
import { CliInput } from './input.js';
import { CliPresenter } from './presenter.js';
import { CliRunClient } from './run-client.js';

export const runCommand = defineCommand({
    meta: {
        name: 'run',
        description: 'Run a Workbench.',
    },
    args: {
        cloud: {
            type: 'boolean',
            description: 'Run on the optional workbenches.dev hosted service',
            default: false,
        },
        worker: { type: 'string', description: 'Cloud worker slug' },
        project: {
            type: 'string',
            description: 'Existing cloud project name or slug',
        },
        'max-minutes': {
            type: 'string',
            description: 'Cloud run time limit, from 1 to 1440 minutes',
        },
        workbench: {
            type: 'positional',
            description: 'Saved Workbench alias',
            required: true,
        },
        prompt: {
            type: 'positional',
            description: 'Optional one-shot task',
            required: false,
        },
        task: {
            type: 'string',
            alias: 't',
            description: 'One-shot task (equivalent to the positional task)',
        },
        'task-file': {
            type: 'string',
            description: 'Read the one-shot task from a UTF-8 file',
        },
        stdin: {
            type: 'boolean',
            description: 'Read the one-shot task from stdin',
            default: false,
        },
        json: {
            type: 'boolean',
            description: 'Emit normalized Workbench NDJSON events',
            default: false,
        },
        final: {
            type: 'boolean',
            description: 'Print only the final assistant response',
            default: false,
        },
        color: {
            type: 'boolean',
            description: 'Force color in human-readable output',
            negativeDescription: 'Disable color in human-readable output',
        },
        detach: {
            type: 'boolean',
            alias: 'd',
            description: 'Continue in the background and print the session ID',
            default: false,
        },
        'dry-run': {
            type: 'boolean',
            description: 'Resolve and translate the run without launching it',
            default: false,
        },
        dir: {
            type: 'string',
            description: 'Workspace directory (defaults to the current directory)',
        },
        repo: {
            type: 'string',
            description:
                'Run in an isolated GitHub checkout using GH_TOKEN, GITHUB_TOKEN, or gh auth login',
        },
        ref: {
            type: 'string',
            description:
                'Repository branch, tag, or commit (defaults to its default branch)',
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
        workspace: {
            type: 'string',
            valueHint: 'NAME=path',
            description: 'Bind a declared named workspace (repeatable)',
        },
        'allow-host-docker': {
            type: 'boolean',
            description: 'Allow this Workbench to access the host Docker daemon',
            default: false,
        },
        auth: {
            type: 'string',
            description: 'Use native sign-in or a provider key for this run',
        },
        runtime: {
            type: 'string',
            valueHint: 'name',
            description:
                'Declared runtime to run on (defaults to the first declared runtime)',
        },
        'allow-unchecked-gpu': {
            type: 'boolean',
            description:
                'Run a Workbench that needs a GPU locally when GPU discovery finds none',
            default: false,
        },
    },
    async run({ args, rawArgs, data }) {
        rejectUnknownRunOptions(rawArgs);
        if (args.cloud) {
            const request = cloudRunRequest(args, rawArgs);
            const task = await new CliInput().read({
                text: args.task ?? args.prompt,
                file: args['task-file'],
                stdin: args.stdin,
            });
            const client = CloudClient.from(data);
            const run = await client.start({ ...request, task });
            if (args.detach) {
                // Cloud commands take the run id, so the human line prints it.
                console.log(
                    args.json
                        ? JSON.stringify({
                              session_id: run.session_id,
                              run_id: run.id,
                              input_id: `input_${run.id}`,
                              after_sequence: 0,
                          })
                        : run.id
                );
                return;
            }
            await new CloudAttachment(client).execute(run.id, args);
            return;
        }
        if (args.worker || args.project || args['max-minutes'])
            throw new Error('--worker, --project, and --max-minutes require --cloud');
        if (args.ref && !args.repo) throw new Error('--ref requires --repo');
        if (args.repo && args.dir)
            throw new Error('--repo and --dir cannot be combined');
        if (args.repo && args['dry-run'])
            throw new Error('Repository runs do not support --dry-run yet');
        if (args.repo) parseRepository(args.repo);
        const repository = args.repo
            ? {
                  repository: args.repo,
                  ...(args.ref ? { ref: args.ref } : {}),
              }
            : undefined;
        if (args.json && args.final) {
            throw new Error('--json and --final cannot be used together');
        }
        const workbenchEnvironment = new WorkbenchEnvironment();
        const workbenchWorkspaces = new WorkbenchWorkspaces();
        const overrides = await workbenchEnvironment.load({
            ...(args['env-file'] ? { envFile: args['env-file'] } : {}),
            rawArgs,
        });
        const home = workbenchHome();
        const connection = Connection.open(home);
        try {
            const services = new Services(home, connection);
            services.legacy.show();
            const runtimes = RuntimeRegistry.standard();
            const dispatcher = services.dispatcher;
            const taskSources = [
                args.prompt !== undefined,
                args.task !== undefined,
                args['task-file'] !== undefined,
                args.stdin,
            ].filter(Boolean).length;
            const task =
                taskSources === 0
                    ? ''
                    : await new CliInput().read({
                          text: args.task ?? args.prompt,
                          file: args['task-file'],
                          stdin: args.stdin,
                      });
            if (!task) {
                throw new Error(
                    'wb run requires a task. Pass --task, --task-file, or --stdin.'
                );
            }
            if (args.detach && (args.final || args['dry-run'])) {
                throw new Error(
                    '--detach cannot be combined with --final or --dry-run'
                );
            }
            if (args.detach) {
                const stored = await services.launcher.start({
                    workbench: args.workbench,
                    task,
                    ...(args.dir ? { directory: args.dir } : {}),
                    ...(repository ? { repository } : {}),
                    ...(args.runtime ? { runtime: args.runtime } : {}),
                    rawArgs,
                    environmentOverrides: overrides,
                    allowHostDocker: args['allow-host-docker'],
                    allowUncheckedGpu: args['allow-unchecked-gpu'],
                    ...(args.auth ? { auth: args.auth } : {}),
                });
                console.log(
                    args.json
                        ? JSON.stringify({
                              session_id: stored.session_id ?? stored.id,
                              run_id: stored.id,
                              input_id: `input_${stored.id}`,
                              after_sequence: 0,
                          })
                        : (stored.session_id ?? stored.id)
                );
                return;
            }

            const resolved = await new WorkbenchResolver().resolve(args.workbench, {
                savedOnly: true,
                ...(args.dir ? { workspaceDirectory: args.dir } : {}),
            });
            if (repository) resolved.repository = repository;
            try {
                await selectRuntime(resolved, args, runtimes);
                const workspaces = await workbenchWorkspaces.bind({
                    workbench: resolved.workbench,
                    rawArgs,
                });
                validateHostDockerAuthorization(
                    selectedRuntime(resolved.workbench).docker?.engine !== undefined,
                    args['allow-host-docker']
                );
                const environment = {
                    ...process.env,
                    ...workbenchEnvironment.bind(resolved.workbench, overrides),
                };
                if (args['dry-run']) {
                    const output = new CliPresenter();
                    let translation = '';
                    let failure: string | undefined;
                    let authentication: AuthenticationRequiredError | undefined;
                    const code = await WorkbenchRun.execute(
                        {
                            workbenchPath: resolved.workbench.packageDirectory,
                            workspaceDirectory: resolved.workspaceDirectory,
                            task,
                            dryRun: true,
                            runtime: selectedRuntime(resolved.workbench).name,
                            workspaces,
                            allowHostDocker: args['allow-host-docker'],
                            ...(args['allow-unchecked-gpu']
                                ? { allowUncheckedGpu: true }
                                : {}),
                            reference: args.workbench,
                            home,
                            ...(args.auth ? { auth: args.auth } : {}),
                            onEvent: (event) => {
                                if (event.type !== 'run.failed') return;
                                failure = string(object(event.data)?.message);
                                authentication =
                                    AuthenticationRequiredError.fromFailure(event.data);
                            },
                        },
                        {
                            env: environment,
                            write: (value) => {
                                translation += value;
                            },
                        }
                    );
                    if (code !== 0) {
                        if (authentication) throw authentication;
                        throw new Error(failure ?? 'Workbench dry run failed');
                    }
                    if (!translation.trim()) {
                        throw new Error('Workbench dry run returned no translation');
                    }
                    if (args.json || !output.interactive) {
                        process.stdout.write(translation);
                    } else {
                        renderDryRun(output, translation, resolved);
                    }
                    return;
                }

                const stored = await dispatcher.prepare({
                    resolved,
                    task,
                    mode: 'foreground',
                    reference: args.workbench,
                    workspaces,
                    allowHostDocker: args['allow-host-docker'],
                    ...(args['allow-unchecked-gpu'] ? { allowUncheckedGpu: true } : {}),
                    ...(args.auth ? { auth: args.auth } : {}),
                });
                const renderer = createEventRenderer({
                    mode: args.json ? 'json' : args.final ? 'final' : 'human',
                    ...(args.color === undefined ? {} : { color: args.color }),
                });
                const handle = dispatcher.handle(stored.id);
                try {
                    await dispatcher.dispatch({
                        id: stored.id,
                        cwd: resolved.workspaceDirectory,
                        environment,
                        waitForInitialTurn: true,
                    });
                    const client = new CliRunClient();
                    const followed = await client.follow(handle, async (event) => {
                        renderer.render(event);
                        if (
                            event.type === 'authentication.requested' &&
                            process.stdin.isTTY &&
                            !args.json
                        )
                            await new CliAuthentication().requested(
                                event.data,
                                (id, response) =>
                                    services.control.answer(stored.id, id, response)
                            );
                    });
                    if (followed.interrupted) {
                        process.exitCode = 130;
                        return;
                    }
                    if (followed.terminalStatus === 'failed') {
                        process.exitCode = followed.failureExitCode ?? 1;
                    }
                    if (followed.terminalStatus === 'cancelled') process.exitCode = 130;
                    if ((await services.receipts.read(stored.id))?.state === 'failed')
                        process.exitCode = 1;
                } finally {
                    renderer.finish();
                }
            } finally {
                await resolved.cleanup();
            }
        } finally {
            connection.close();
        }
    },
});

const runOptions = new Set([
    '--cloud',
    '--worker',
    '--project',
    '--max-minutes',
    '--repo',
    '--ref',
    '--task',
    '-t',
    '--task-file',
    '--stdin',
    '--json',
    '--final',
    '--color',
    '--no-color',
    '--detach',
    '-d',
    '--dry-run',
    '--dir',
    '--env-file',
    '--env',
    '--workspace',
    '--allow-host-docker',
    '--auth',
    '--runtime',
    '--allow-unchecked-gpu',
]);

function rejectUnknownRunOptions(rawArgs: string[]): void {
    for (const argument of rawArgs) {
        if (argument === '--') return;
        if (!argument.startsWith('-') || argument === '-') continue;
        const name = argument.includes('=') ? argument.split('=', 1)[0] : argument;
        if (!name || !runOptions.has(name)) {
            throw new Error(`Unknown run option: ${name ?? argument}`);
        }
    }
}

/** Binds the requested runtime and refuses requirements it cannot satisfy. */
async function selectRuntime(
    resolved: Awaited<ReturnType<WorkbenchResolver['resolve']>>,
    args: { runtime?: string | undefined; 'allow-unchecked-gpu': boolean },
    runtimes: RuntimeRegistry
): Promise<void> {
    resolved.workbench = withRuntime(resolved.workbench, args.runtime);
    await runtimes.requirements.verify(resolved.workbench, {
        ...(args['allow-unchecked-gpu'] ? { allowUncheckedGpu: true } : {}),
    });
}

function validateHostDockerAuthorization(declared: boolean, authorized: boolean): void {
    if (authorized && !declared) {
        throw new Error(
            '--allow-host-docker requires a Workbench that declares docker.engine'
        );
    }
}

function renderDryRun(
    output: CliPresenter,
    source: string,
    resolved: Awaited<ReturnType<WorkbenchResolver['resolve']>>
): void {
    const value = JSON.parse(source) as Record<string, unknown>;
    const command = Array.isArray(value.command)
        ? value.command.filter((part): part is string => typeof part === 'string')
        : [];
    const route = object(value.model_route);
    output.record({
        machine: [],
        title: `Dry run ready for ${resolved.workbench.manifest.name}`,
        details: [
            resolved.workbench.manifest.runner,
            selectedRuntime(resolved.workbench).name,
        ],
        tone: 'info',
    });
    output.detail('Model', string(route?.canonical) ?? 'unknown');
    output.detail('Provider', string(route?.provider) ?? 'unknown');
    output.detail('Workspace', string(value.cwd) ?? resolved.workspaceDirectory);
    output.detail('Command', command.join(' ') || 'unavailable');
    output.detail(
        'Skills',
        Array.isArray(value.skills) ? String(value.skills.length) : 'unknown'
    );
    output.detail(
        'Workspaces',
        Array.isArray(value.workspaces) ? String(value.workspaces.length) : 'unknown'
    );
}

function object(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function string(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
}
