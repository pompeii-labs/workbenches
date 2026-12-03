import { AuthenticationRequiredError } from '../../auth/error.js';
import { record, string } from './json.js';
import type { OpenCodeServer } from './server.js';

/** Starts the automatic device flow exposed by the runner's own server. */
export class OpenCodeAuthentication {
    constructor(
        private readonly server: Pick<
            OpenCodeServer,
            | 'authenticationMethods'
            | 'authorizeProvider'
            | 'completeProviderAuthorization'
        >
    ) {}

    async start(
        nativeProvider: string
    ): Promise<{ url: string; userCode?: string; done: Promise<void> }> {
        const methods = record(await this.server.authenticationMethods());
        const available = methods?.[nativeProvider];
        const method = Array.isArray(available)
            ? available.findIndex((entry) => {
                  const candidate = record(entry);
                  return (
                      candidate?.type === 'oauth' &&
                      !/browser|token-sharing/i.test(
                          `${candidate.id ?? ''} ${candidate.label ?? ''}`
                      )
                  );
              })
            : -1;
        if (method < 0) throw new AuthenticationRequiredError('Sign-in not completed.');
        const authorization = record(
            await this.server.authorizeProvider(nativeProvider, method)
        );
        const url = string(authorization?.url);
        if (!url || authorization?.method !== 'auto')
            throw new AuthenticationRequiredError('Sign-in not completed.');
        const userCode =
            string(authorization?.userCode) ??
            string(authorization?.user_code) ??
            string(authorization?.instructions)?.match(
                /\bcode:\s*([A-Z0-9-]+)\b/i
            )?.[1];
        const done = this.server.completeProviderAuthorization(nativeProvider, method);
        void done.catch(() => {});
        return { url, ...(userCode ? { userCode } : {}), done };
    }
}

/** Legacy worker selections retain OpenCode 2's stable method IDs. */
export function v2Method(method: string): string {
    if (method === 'ChatGPT Pro/Plus (browser)') return 'chatgpt-token-sharing';
    if (method === 'ChatGPT Pro/Plus (headless)') return 'chatgpt-headless';
    return method;
}
