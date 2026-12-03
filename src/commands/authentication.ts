import { isCancel, password, select, text } from '@clack/prompts';
import type { NativeSignIn } from '../auth/contracts.js';

/** Terminal presentation for both ahead-of-time and in-run native sign-in. */
export class CliAuthentication {
    async drive(signIn: NativeSignIn): Promise<void> {
        process.stdout.write(`${signIn.url}\n`);
        if (signIn.userCode) process.stdout.write(`Code: ${signIn.userCode}\n`);
        if (signIn.needsCode) signIn.submit(await this.code());
        await signIn.done;
    }

    async requested(
        value: unknown,
        answer: (id: string, response: string) => Promise<unknown>
    ): Promise<void> {
        if (
            !value ||
            typeof value !== 'object' ||
            !('request_id' in value) ||
            typeof value.request_id !== 'string'
        )
            return;
        const id = value.request_id;
        const signIn = 'sign_in' in value ? value.sign_in : undefined;
        if (
            signIn &&
            typeof signIn === 'object' &&
            'url' in signIn &&
            typeof signIn.url === 'string'
        ) {
            process.stdout.write(`${signIn.url}\n`);
            if ('user_code' in signIn && typeof signIn.user_code === 'string')
                process.stdout.write(`Code: ${signIn.user_code}\n`);
            if ('needs_code' in signIn && signIn.needs_code === true)
                await answer(id, await this.code());
            return;
        }
        const offered =
            'options' in value && Array.isArray(value.options) ? value.options : [];
        const options: Array<{ value: string; label: string }> = [];
        for (const option of offered) {
            if (option.kind === 'native')
                options.push({ value: 'native', label: `Sign in to ${option.runner}` });
            if (
                option.kind === 'key' &&
                !options.some((entry) => entry.value === option.provider)
            )
                options.push({
                    value: String(option.provider),
                    label: `Use a ${option.provider} key`,
                });
        }
        if (!options.length)
            throw new Error('No command-line sign-in or key route is available');
        const choice = await select({ message: 'Authentication required', options });
        if (isCancel(choice)) throw new Error('Sign-in not completed.');
        if (choice === 'native') {
            await answer(id, choice);
            return;
        }
        const retry = await text({
            message: `Run wb auth key ${choice} in another terminal, then press Enter.`,
            placeholder: 'Enter to retry',
        });
        if (isCancel(retry)) throw new Error('Sign-in not completed.');
        await answer(id, 'retry');
    }

    private async code(): Promise<string> {
        const code = await password({ message: 'Paste sign-in code (input hidden)' });
        if (isCancel(code)) throw new Error('Sign-in not completed.');
        return code;
    }
}
