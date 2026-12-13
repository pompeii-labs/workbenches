import { RepositoryCredentials } from '../../repositories/credentials.js';

/** Host-only GitHub access, including the person's configured HTTPS Git helper. */
export class EvalV2GitAccess {
    private credential: Promise<string | undefined> | undefined;

    constructor(private readonly environment: Record<string, string | undefined>) {}

    token(): Promise<string | undefined> {
        this.credential ??= this.resolve();
        return this.credential;
    }

    private async resolve(): Promise<string | undefined> {
        const credentials = new RepositoryCredentials(this.environment);
        const token = await credentials.token();
        if (token || this.environment.GH_TOKEN === '') return token;
        const child = Bun.spawn(
            ['git', '-c', 'credential.interactive=false', 'credential', 'fill'],
            {
                env: {
                    ...credentials.controlEnvironment(),
                    GIT_TERMINAL_PROMPT: '0',
                    GIT_ASKPASS: '/bin/false',
                    SSH_ASKPASS: '/bin/false',
                },
                stdin: 'pipe',
                stdout: 'pipe',
                stderr: 'ignore',
            }
        );
        child.stdin.write('protocol=https\nhost=github.com\n\n');
        child.stdin.end();
        const timer = setTimeout(() => child.kill(), 10000);
        try {
            const output = await new Response(child.stdout).text();
            if ((await child.exited) !== 0) return undefined;
            const password = output
                .split('\n')
                .find((line) => line.startsWith('password='))
                ?.slice('password='.length);
            if (!password || /[\r\n\0]/.test(password)) return undefined;
            return password;
        } finally {
            clearTimeout(timer);
        }
    }
}
