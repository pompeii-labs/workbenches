import { password } from '@clack/prompts';
import { defineCommand } from 'citty';
import { AuthKeys } from '../auth/keys.js';
import { providerKeyVariable } from '../auth/provider.js';
import { ActiveModelCatalog } from '../models/index.js';
import { type RuntimeKeyProvider, RuntimeSecretStore } from '../runtimes/secrets.js';
import { workbenchHome } from '../storage.js';

function isSandboxProvider(provider: string): provider is RuntimeKeyProvider {
    return Object.hasOwn(RuntimeSecretStore.providers, provider);
}

export const authKeyCommand = defineCommand({
    meta: { name: 'key', description: 'Save or remove a provider API key.' },
    args: {
        provider: {
            type: 'positional',
            required: true,
            description: 'Model catalog provider name, or e2b or daytona',
        },
        stdin: {
            type: 'boolean',
            default: false,
            description: 'Read the key from standard input',
        },
        remove: {
            type: 'boolean',
            default: false,
            description: 'Remove the stored key',
        },
    },
    async run({ args }) {
        if (args.stdin && args.remove)
            throw new Error('--stdin and --remove cannot be used together');
        // E2B and Daytona keys provision sandboxes from this host and never reach a run.
        const sandbox = isSandboxProvider(args.provider) ? args.provider : undefined;
        const variable = sandbox
            ? RuntimeSecretStore.providers[sandbox].variable
            : providerKeyVariable(ActiveModelCatalog.current(), args.provider);
        const keys = new AuthKeys(workbenchHome());
        if (args.remove) {
            for (const name of sandbox
                ? [variable]
                : (ActiveModelCatalog.current().providers[args.provider]?.env ?? []))
                keys.remove(name);
            console.log(`Removed ${variable}`);
            return;
        }
        if (!args.stdin && (!process.stdin.isTTY || !process.stderr.isTTY))
            throw new Error(
                'Use --stdin to read a key outside an interactive terminal'
            );
        const input = args.stdin
            ? (await Bun.stdin.text()).replace(/\r?\n$/, '')
            : await password({ message: `${args.provider} API key (input hidden)` });
        if (typeof input !== 'string') throw new Error('Key entry cancelled');
        keys.save(variable, input);
        console.log(`Saved ${variable}`);
    },
});
