import { stripVTControlCharacters } from 'node:util';
import type { NativeSignIn, NativeSignInRequest } from '../../auth/contracts.js';
import { AuthenticationRequiredError } from '../../auth/error.js';
import { startClaudeCodeSignIn } from '../claude-code/signin.js';
import { OpenCodeAuthentication } from './authentication.js';
import { CLAUDE_AGENT_PROVIDER } from './claudeagent.js';
import { openCodeConnection } from './connection.js';
import { type OpenCodeFetch, OpenCodeServer } from './server.js';

/** A device authorization in the runner's own persistent database. */
export class OpenCodeSignIn {
    constructor(
        private readonly fetch: OpenCodeFetch,
        private readonly password: () => string = () => crypto.randomUUID()
    ) {}

    async start(request: NativeSignInRequest): Promise<NativeSignIn> {
        if (request.nativeProvider === CLAUDE_AGENT_PROVIDER)
            return startClaudeCodeSignIn(request);
        const { runtime, runner } = request;
        const nativeProvider = request.nativeProvider || 'openai';
        const server = new OpenCodeServer({
            workspaceDirectory: runtime.workspaceDirectory,
            fetch: this.fetch,
            password: this.password,
            startupTimeoutMs: 10_000,
            launch: (build) => {
                const service = runtime.launchService(build);
                return {
                    ...service,
                    process: {
                        ...service.process,
                        kill: () => runtime.cancel(service.process),
                    },
                };
            },
        });
        const failed = Promise.withResolvers<never>();
        void failed.promise.catch(() => {});
        const failure = () => new AuthenticationRequiredError('Sign-in not completed.');
        const cancel = () => {
            failed.reject(failure());
            void server.close();
        };
        request.signal?.throwIfAborted();
        request.signal?.addEventListener('abort', cancel, { once: true });
        try {
            await server.start(
                (password, binding) => {
                    const invocation = runner.native(runtime, [
                        'opencode',
                        'serve',
                        '--hostname',
                        binding.hostname,
                        '--port',
                        String(binding.port),
                    ]);
                    return {
                        ...invocation,
                        env: { ...invocation.env, OPENCODE_SERVER_PASSWORD: password },
                    };
                },
                () => failed.reject(failure())
            );
            const authorization = await Promise.race([
                new OpenCodeAuthentication(server).start(nativeProvider),
                failed.promise,
            ]);
            const done = Promise.race([
                authorization.done.then(async () => {
                    const result = await runtime.execute(
                        runner.native(runtime, openCodeConnection.probe.command),
                        { network: 'none', readOnly: true }
                    );
                    if (
                        result.code !== 0 ||
                        !openCodeConnection.probe.authenticated(
                            stripVTControlCharacters(
                                `${result.stdout}\n${result.stderr}`
                            ),
                            [
                                {
                                    provider: nativeProvider,
                                    nativeProvider,
                                    nativeModel: '',
                                },
                            ]
                        ).length
                    )
                        throw failure();
                }),
                failed.promise,
            ])
                .catch(() => {
                    throw failure();
                })
                .finally(async () => {
                    request.signal?.removeEventListener('abort', cancel);
                    await server.close();
                });
            void done.catch(() => {});
            return {
                url: authorization.url,
                needsCode: false,
                ...(authorization.userCode ? { userCode: authorization.userCode } : {}),
                submit: () => {
                    throw new Error('This sign-in does not accept a code');
                },
                done,
                cancel,
            };
        } catch {
            request.signal?.removeEventListener('abort', cancel);
            await server.close();
            throw failure();
        }
    }
}
