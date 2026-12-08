import { stripVTControlCharacters } from 'node:util';
import { ClaudeCodeSignIn } from '../../auth/claudecode.js';
import type { NativeSignInRequest } from '../../auth/contracts.js';
import { claudeCodeConnection } from './connection.js';

/** Claude Code owns both the sign-in process and the proof that its login landed. */
export function startClaudeCodeSignIn({
    runtime,
    runner,
    signal,
}: NativeSignInRequest) {
    return new ClaudeCodeSignIn({
        launch: () =>
            runtime.launchSession(
                runner.native(runtime, ['claude', 'auth', 'login', '--claudeai']),
                { stdin: 'pipe' }
            ),
        probe: async () => {
            const result = await runtime.execute(
                runner.native(runtime, claudeCodeConnection.probe.command),
                { network: 'none', readOnly: true }
            );
            return (
                result.code === 0 &&
                claudeCodeConnection.probe.authenticated(
                    stripVTControlCharacters(`${result.stdout}\n${result.stderr}`),
                    [
                        {
                            provider: 'anthropic',
                            nativeProvider: 'anthropic',
                            nativeModel: '',
                            authenticationMethod: 'oauth',
                        },
                    ]
                ).length > 0
            );
        },
        cancel: (child) => runtime.cancel(child),
    }).start(signal);
}
