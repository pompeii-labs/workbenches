import { defineCommand } from 'citty';
import { assertNativeRuntime } from '../auth/runtime.js';
import { AuthSignIn } from '../auth/signin.js';
import { RunnerRegistry } from '../runners/registry.js';
import { RuntimeRegistry } from '../runtimes/registry.js';
import { workbenchHome } from '../storage.js';
import { WorkbenchResolver } from '../workbench/resolver.js';
import { CliAuthentication } from './authentication.js';

export const authSignInCommand = defineCommand({
    meta: {
        name: 'signin',
        description: 'Sign in through a runner’s own native login.',
    },
    args: {
        runner: { type: 'positional', required: true, description: 'Runner name' },
        runtime: { type: 'string', default: 'local', description: 'local or docker' },
        workbench: {
            type: 'string',
            description: 'Saved Workbench alias supplying the runtime image',
        },
    },
    async run({ args }) {
        assertNativeRuntime(args.runtime);
        if (args.runtime !== 'local' && args.runtime !== 'docker')
            throw new Error('Sign-in runtime must be local or docker');
        const runners = RunnerRegistry.standard();
        runners.resolve(args.runner);
        const resolved = args.workbench
            ? await new WorkbenchResolver().resolve(args.workbench)
            : undefined;
        try {
            await new AuthSignIn(runners, RuntimeRegistry.standard()).run({
                runner: args.runner,
                runtime: args.runtime,
                ...(resolved ? { workbench: resolved.workbench } : {}),
                directory: resolved?.workspaceDirectory ?? process.cwd(),
                environment: process.env,
                home: workbenchHome(),
                drive: (signIn) => new CliAuthentication().drive(signIn),
            });
        } finally {
            await resolved?.cleanup();
        }
    },
});
