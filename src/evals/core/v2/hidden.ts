import type { EvalBundle, EvalFile, EvalFiles } from '../files.js';
import type { EvalV2Case } from './contracts.js';

/** Selects only this case's check assets, excluding all answer material. */
export class EvalV2Hidden {
    constructor(
        private readonly source: EvalFiles,
        private readonly shared: string
    ) {}

    async bundle(entry: EvalV2Case): Promise<EvalBundle> {
        const result = new Map<string, EvalFile>();
        const omitted = new Set(['case.yml']);
        if (!('steps' in entry))
            for (const key of ['solution', 'mistake'] as const) {
                const answer = entry[key];
                if (answer && 'patch' in answer) omitted.add(answer.patch);
            }
        const walk = async (
            directory: string,
            prefix: string,
            exclude: Set<string>,
            relative = ''
        ) => {
            for (const name of await this.source.list(directory)) {
                const path = `${directory}/${name}`;
                const child = relative ? `${relative}/${name}` : name;
                if (exclude.has(child)) continue;
                const details = await this.source.stat(path);
                if (details?.kind === 'directory') {
                    result.set(`${prefix}/${child}`, {
                        bytes: new Uint8Array(),
                        mode: 0o755,
                        directory: true,
                    });
                    await walk(path, prefix, exclude, child);
                } else if (details?.kind === 'file') {
                    result.set(`${prefix}/${child}`, {
                        bytes: await this.source.read(path),
                        mode: details.mode,
                    });
                } else throw new Error(`Unsafe hidden check file: ${path}`);
            }
        };
        for (const prefix of ['case', 'shared', 'output'])
            result.set(prefix, {
                bytes: new Uint8Array(),
                mode: 0o755,
                directory: true,
            });
        result.set('reply', { bytes: new Uint8Array(), mode: 0o644 });
        await walk(entry.directory, 'case', omitted);
        if (await this.source.stat(this.shared))
            await walk(this.shared, 'shared', new Set());
        return result;
    }
}
