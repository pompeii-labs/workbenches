import { RepositoryCredentials } from '../../repositories/credentials.js';

/** Applies an author's answer to a case's starting files with Git's strict matcher. */
export class EvalV2Patch {
    constructor(
        private readonly path: string,
        /** What a failure calls the patch. */
        private readonly name: string
    ) {}

    async apply(directory: string): Promise<void> {
        await this.git(directory, ['init', '--quiet', '--template=']);
        await this.git(directory, ['apply', '--check', '--', this.path]);
        await this.git(directory, ['apply', '--', this.path]);
    }

    private async git(cwd: string, args: string[]): Promise<void> {
        const child = Bun.spawn(
            [
                'git',
                '-c',
                'core.hooksPath=/dev/null',
                '-c',
                'core.fsmonitor=false',
                ...args,
            ],
            {
                cwd,
                env: {
                    ...new RepositoryCredentials(process.env).controlEnvironment(),
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    GIT_CONFIG_SYSTEM: '/dev/null',
                    GIT_CONFIG_NOSYSTEM: '1',
                },
                stdin: 'ignore',
                stdout: 'ignore',
                stderr: 'pipe',
            }
        );
        const message = await new Response(child.stderr).text();
        if (await child.exited) throw new Error(`${this.name}: ${message.trim()}`);
    }
}
