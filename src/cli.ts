#!/usr/bin/env bun

import {
    type ArgsDef,
    type CommandDef,
    defineCommand,
    renderUsage,
    runCommand as runCitty,
    runMain,
} from 'citty';
import pc from 'picocolors';
import packageMetadata from '../package.json' with { type: 'json' };
import { AuthenticationRequiredError } from './auth/error.js';
import { CloudClient } from './cloud/client.js';
import { answerCommand } from './commands/answer.js';
import { attachCommand } from './commands/attach.js';
import { authCommand } from './commands/auth.js';
import { buildCommand } from './commands/build.js';
import { cleanCommand } from './commands/clean.js';
import { deleteCommand } from './commands/delete.js';
import { evalCommand } from './commands/eval.js';
import { imageCommand } from './commands/image.js';
import { initCommand } from './commands/init.js';
import { killCommand } from './commands/kill.js';
import { listCommand } from './commands/list.js';
import { loginCommand } from './commands/login.js';
import { logoutCommand } from './commands/logout.js';
import { orgCommand } from './commands/org.js';
import { rejectPublisherFlag } from './commands/org-option.js';
import { outcomeCommand } from './commands/outcome.js';
import { exitOnBrokenPipe } from './commands/pipe.js';
import {
    projectCommand,
    projectCreateCommand,
    projectListCommand,
} from './commands/project.js';
import { psCommand } from './commands/ps.js';
import { publishCommand } from './commands/publish.js';
import { pushCommand } from './commands/push.js';
import { resumeCommand } from './commands/resume.js';
import { runCommand } from './commands/run.js';
import { saveCommand } from './commands/save.js';
import { sendCommand } from './commands/send.js';
import { smokeCommand } from './commands/smoke.js';
import { statusCommand } from './commands/status.js';
import { unpublishCommand } from './commands/unpublish.js';
import { unsaveCommand } from './commands/unsave.js';
import { updateCommand } from './commands/update.js';
import { upgradeCommand } from './commands/upgrade.js';
import { validateCommand } from './commands/validate.js';
import { viewCommand } from './commands/view.js';
import { waitCommand } from './commands/wait.js';
import { whoamiCommand } from './commands/whoami.js';
import { withdrawCommand } from './commands/withdraw.js';
import { workerCommand } from './commands/worker.js';
import { Connection } from './database/connection.js';
import { ModelCatalog } from './models/catalog.js';
import { RegistryClient } from './registry/index.js';
import { RegistryKeyring } from './registry/keyring.js';
import { workbenchHome } from './storage.js';
import { Services } from './workbench/services.js';
import { WorkerPartProcess } from './workers/partprocess.js';
import { WorkerProcess } from './workers/process.js';

let bareInvocation = import.meta.main && process.argv.length === 2;

export const workbenchCommand = defineCommand({
    meta: {
        name: 'workbench',
        version: packageMetadata.version,
        description: 'Discover, save, verify, and run open Workbenches.',
    },
    subCommands: {
        init: initCommand,
        image: imageCommand,
        list: cloudCommand(listCommand),
        view: viewCommand,
        validate: validateCommand,
        eval: cloudCommand(evalCommand, true),
        smoke: smokeCommand,
        update: updateCommand,
        upgrade: upgradeCommand,
        login: loginCommand,
        logout: logoutCommand,
        org: orgCommand,
        outcome: cloudCommand(outcomeCommand),
        whoami: whoamiCommand,
        push: pushCommand,
        publish: publishCommand,
        unpublish: unpublishCommand,
        withdraw: withdrawCommand,
        delete: deleteCommand,
        ps: cloudCommand(psCommand),
        status: cloudCommand(statusCommand),
        project: {
            ...projectCommand,
            subCommands: {
                list: cloudCommand(projectListCommand, true),
                create: cloudCommand(projectCreateCommand, true),
            },
        },
        build: buildCommand,
        clean: cleanCommand,
        auth: authCommand,
        save: cloudCommand(saveCommand),
        unsave: cloudCommand(unsaveCommand),
        resume: cloudCommand(resumeCommand),
        run: cloudCommand(runCommand),
        attach: cloudCommand(attachCommand),
        kill: cloudCommand(killCommand),
        send: cloudCommand(sendCommand),
        wait: cloudCommand(waitCommand),
        answer: cloudCommand(answerCommand),
        worker: workerCommand,
    },
});

if (import.meta.main) {
    exitOnBrokenPipe(process.stdout);
    exitOnBrokenPipe(process.stderr);
    if (process.argv[2] === '__worker-part') {
        const home = process.argv[3];
        const api = process.argv[4];
        if (!home || !api) process.exit(2);
        process.exit(
            await new WorkerPartProcess(home, api).run(await Bun.stdin.text())
        );
    }
    if (process.argv[2] === '__worker') {
        const home = process.argv[3];
        const id = process.argv[4];
        if (!home || !id) process.exit(2);
        RegistryClient.configureApiUrl(extractApiUrl(process.argv.slice(5)).apiUrl);
        await new ModelCatalog({ home }).loadCached();
        const connection = Connection.open(home);
        let code: number;
        try {
            code = await new Services(home, connection).worker.executeDispatched(id);
        } finally {
            connection.close();
        }
        process.exit(code);
    }
    if (process.argv[2] === '__worker-daemon') {
        const home = process.argv[3];
        if (!home) process.exit(2);
        RegistryClient.configureApiUrl(extractApiUrl(process.argv.slice(4)).apiUrl);
        process.exit(await new WorkerProcess(home).run());
    }
    const defaultConsoleError = console.error;
    const colors = pc.createColors(
        Boolean(process.stderr.isTTY) &&
            process.env.NO_COLOR === undefined &&
            process.env.TERM !== 'dumb'
    );
    const formatError = (message: string) =>
        colors.isColorSupported
            ? `${colors.red('✗')} ${colors.red(message)}`
            : `error: ${message}`;
    console.error = (value?: unknown, ...optional: unknown[]) => {
        const message =
            value instanceof Error
                ? value.message
                : typeof value === 'string' && optional.length === 0
                  ? value.startsWith('error: ')
                      ? value.slice(7)
                      : value
                  : undefined;
        if (message !== undefined) {
            process.stderr.write(`${formatError(message)}\n`);
            return;
        }
        defaultConsoleError(value, ...optional);
    };
    try {
        const invocation = extractApiUrl(process.argv.slice(2));
        bareInvocation = invocation.args.length === 0;
        RegistryClient.configureApiUrl(invocation.apiUrl);
        const explicitHelp = invocation.args.some(
            (argument) => argument === '--help' || argument === '-h'
        );
        // eval reports its own option errors, with its own error code.
        if (invocation.args[0] !== 'eval')
            await validateOptions(workbenchCommand, invocation.args);
        if (!explicitHelp && usesModelCatalog(invocation.args)) {
            await new ModelCatalog({ home: workbenchHome() }).refresh();
        }
        const showUsage = async <T extends ArgsDef>(
            command: CommandDef<T>,
            parent?: CommandDef<T>
        ) => {
            process.stdout.write(
                `${commandUsage(await renderUsage(command, parent))}\n\n`
            );
        };
        if (bareInvocation) {
            await showUsage(workbenchCommand);
        } else if (
            explicitHelp ||
            (invocation.args.length === 1 &&
                (invocation.args[0] === '--version' || invocation.args[0] === '-v'))
        ) {
            await runMain(workbenchCommand, { rawArgs: invocation.args, showUsage });
        } else {
            // citty's runMain exits 1 for every failure, so commands run here and
            // this is the one place an error becomes an exit code.
            try {
                await runCitty(workbenchCommand, { rawArgs: invocation.args });
            } catch (error) {
                if (error instanceof AuthenticationRequiredError) {
                    console.error(error);
                    process.exit(error.exitCode);
                }
                if (error instanceof Error && error.name === 'CLIError') {
                    await showUsage(...usageTarget(workbenchCommand, invocation.args));
                    console.error(error.message);
                } else {
                    console.error(error, '\n');
                }
                process.exit(1);
            }
        }
    } catch (error) {
        console.error(
            error instanceof Error
                ? error
                : new Error('Workbench command failed unexpectedly')
        );
        process.exitCode = 1;
    } finally {
        console.error = defaultConsoleError;
    }
}

/** The command whose usage describes `args`, with its parent, as citty resolves it. */
function usageTarget(
    command: CommandDef,
    args: string[],
    parent?: CommandDef
): [CommandDef, CommandDef | undefined] {
    const subCommands = command.subCommands as Record<string, CommandDef> | undefined;
    const name = args.find((argument) => !argument.startsWith('-'));
    const subCommand = name ? subCommands?.[name] : undefined;
    return subCommand
        ? usageTarget(subCommand, args.slice(args.indexOf(name as string) + 1), command)
        : [command, parent];
}

/** Citty renders the command summary in dim gray, which is hard to read in some terminals. */
function commandUsage(usage: string): string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Matches intentional ANSI escape sequences.
    return usage.replace(/^\x1b\[90m(.+?)\x1b\[39m/, '$1');
}

function usesModelCatalog(args: string[]): boolean {
    if (args[0] === 'eval' && args[1] === 'init') return false;
    if (args[0] === 'eval' && args.some((argument) => argument.startsWith('wbe_')))
        return false;
    if (args.includes('--cloud') || args.includes('--cloud=true')) return false;
    return new Set([
        'auth',
        'build',
        'eval',
        'init',
        'resume',
        'run',
        'send',
        'smoke',
        'view',
    ]).has(args[0] ?? '');
}

/** Reject unknown options before loading metadata or touching invocation state. */
async function validateOptions(command: CommandDef, rawArgs: string[]): Promise<void> {
    const subCommands = await (typeof command.subCommands === 'function'
        ? command.subCommands()
        : command.subCommands);
    const name = rawArgs[0];
    const child = name ? subCommands?.[name] : undefined;
    if (child) {
        const resolved = await (typeof child === 'function' ? child() : child);
        return validateOptions(resolved, rawArgs.slice(1));
    }
    if (subCommands && name && !name.startsWith('-'))
        throw new Error(`Unknown command: ${name}`);
    const args = await (typeof command.args === 'function'
        ? command.args()
        : command.args);
    const allowed = new Set(['--help', '-h', '--version', '-v']);
    const values = new Set<string>();
    for (const [key, definition] of Object.entries(args ?? {})) {
        if (definition.type === 'positional') continue;
        const names = [
            `--${key}`,
            ...[('alias' in definition ? definition.alias : undefined) ?? []]
                .flat()
                .map((alias) => `${alias.length === 1 ? '-' : '--'}${alias}`),
        ];
        for (const name of names) {
            allowed.add(name);
            if (definition.type !== 'boolean') values.add(name);
        }
        if (definition.type === 'boolean') allowed.add(`--no-${key}`);
    }
    for (let index = 0; index < rawArgs.length; index += 1) {
        const argument = rawArgs[index];
        if (argument === '--') return;
        if (!argument?.startsWith('-') || argument === '-') continue;
        const name = argument.split('=')[0] ?? argument;
        if (name === '--auth') {
            const value = argument.includes('=')
                ? argument.slice(argument.indexOf('=') + 1)
                : rawArgs[index + 1];
            if (!value || value.startsWith('-'))
                throw new Error('--auth requires native or a provider');
        }
        if (!allowed.has(name)) {
            rejectPublisherFlag({ [name.replace(/^--/, '')]: true });
            const meta = await (typeof command.meta === 'function'
                ? command.meta()
                : command.meta);
            throw new Error(
                `Unknown${meta?.name === 'run' ? ' run' : ''} option: ${name}`
            );
        }
        if (values.has(name) && !argument.includes('=')) index += 1;
    }
}

function cloud(): CloudClient {
    const registry = new RegistryClient();
    return new CloudClient(
        registry,
        new RegistryKeyring(workbenchHome(), registry.apiUrl),
        60_000
    );
}

function cloudCommand<T extends ArgsDef>(
    command: CommandDef<T>,
    always = false
): CommandDef<T> {
    return {
        ...command,
        setup(context) {
            if (always || context.args.cloud === true) context.data = cloud();
        },
    };
}

export function extractApiUrl(args: string[]): {
    args: string[];
    apiUrl?: string;
} {
    const remaining: string[] = [];
    let apiUrl: string | undefined;
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === '--api-url') {
            const value = args[index + 1];
            if (!value || value.startsWith('-')) {
                throw new Error('--api-url requires a value');
            }
            apiUrl = value;
            index += 1;
            continue;
        }
        if (argument?.startsWith('--api-url=')) {
            const value = argument.slice('--api-url='.length);
            if (!value) throw new Error('--api-url requires a value');
            apiUrl = value;
            continue;
        }
        if (argument) remaining.push(argument);
    }
    return apiUrl ? { args: remaining, apiUrl } : { args: remaining };
}
