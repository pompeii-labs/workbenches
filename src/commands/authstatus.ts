import { defineCommand } from 'citty';
import { AuthStatus, MachineAuth, type MachineAuthStatus } from '../auth/status.js';
import { workbenchHome } from '../storage.js';
import { WorkbenchResolver } from '../workbench/resolver.js';
import { withRuntime } from '../workbench/runtimes.js';

export const authStatusCommand = defineCommand({
    meta: {
        name: 'status',
        description:
            'Report sign-ins and keys on this machine without credential values.',
    },
    args: {
        workbench: {
            type: 'positional',
            required: false,
            description: 'Workbench reference or saved alias',
        },
        runtime: { type: 'string', description: 'Declared runtime to inspect' },
        json: {
            type: 'boolean',
            default: false,
            description: 'Report names and readiness as JSON',
        },
    },
    async run({ args }) {
        const home = workbenchHome();
        if (!args.workbench) {
            if (args.runtime) throw new Error('--runtime requires a Workbench');
            const status = await new MachineAuth().status(process.env, home);
            console.log(args.json ? JSON.stringify(status) : machineStatusText(status));
            return;
        }
        const resolved = await new WorkbenchResolver().resolve(args.workbench);
        try {
            const status = await new AuthStatus().inspect(
                withRuntime(resolved.workbench, args.runtime),
                process.env,
                home
            );
            console.log(
                args.json
                    ? JSON.stringify(status)
                    : status.ready
                      ? `Ready: ${status.configuration?.provider} (${status.kind}). ${status.reason}.`
                      : `Authentication required. ${status.advice}.`
            );
        } finally {
            await resolved.cleanup();
        }
    },
});

/** One line per runner login place, then one per key, aligned. */
export function machineStatusText(status: MachineAuthStatus): string {
    const rows = [
        ...status.sign_ins.map((line) => [
            line.name,
            line.places.join(', '),
            line.state === 'signed_in'
                ? `signed in · ${line.with}`
                : line.state === 'signed_out'
                  ? 'not signed in'
                  : line.state === 'not_installed'
                    ? 'not installed'
                    : 'could not check',
        ]),
        ...status.keys.map((key) => [
            key.provider,
            '',
            `key ${key.source === 'saved' ? 'saved' : 'from environment'}${key.sandbox ? ' (sandbox key)' : ''}`,
        ]),
    ];
    const widths = [0, 1].map((column) =>
        Math.max(...rows.map((row) => (row[column] ?? '').length))
    );
    return rows
        .map(([name = '', places = '', state = '']) =>
            `${name.padEnd((widths[0] ?? 0) + 3)}${places.padEnd((widths[1] ?? 0) + 3)}${state}`.trimEnd()
        )
        .join('\n');
}
