import { join } from '../../../runners/files/paths.js';
import { WorkbenchError } from '../error.js';
import type { EvalFiles } from '../files.js';

/** Owns diagnostics and safe access to author-controlled metadata. */
export class EvalV2Input {
    constructor(
        readonly files: EvalFiles,
        readonly root: string,
        private readonly parseYaml: (text: string) => unknown
    ) {}

    fail(
        file: string,
        key: string,
        message: string,
        code = 'EVAL_CONFIG_INVALID'
    ): never {
        const relative = file.startsWith(`${this.root}/`)
            ? file.slice(this.root.length + 1)
            : file;
        throw new WorkbenchError(code, `${relative}: ${key}: ${message}`);
    }

    mapping(
        value: unknown,
        file: string,
        key: string,
        keys: string[]
    ): Record<string, unknown> {
        if (!this.record(value)) this.fail(file, key, 'use a mapping');
        for (const name of Object.keys(value)) {
            if (keys.includes(name)) continue;
            const closest = keys
                .map((candidate) => ({
                    candidate,
                    distance: this.distance(name, candidate),
                }))
                .sort((a, b) => a.distance - b.distance)[0];
            this.fail(
                file,
                key === '$' ? name : `${key}.${name}`,
                closest && closest.distance <= 2
                    ? `unknown key; use ${closest.candidate}`
                    : `unknown key; use ${keys.join(', ')}`
            );
        }
        return value;
    }

    private record(value: unknown): value is Record<string, unknown> {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }

    text(value: unknown, file: string, key: string): string {
        if (typeof value !== 'string' || !value.trim())
            this.fail(file, key, 'use nonempty text');
        return value;
    }

    name(
        value: unknown,
        file: string,
        key: string,
        code = 'EVAL_CONFIG_INVALID'
    ): string {
        const name = this.text(value, file, key);
        if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name))
            this.fail(file, key, 'use a lowercase name with hyphens', code);
        return name;
    }

    model(value: unknown, file: string, key: string): string {
        const model = this.text(value, file, key);
        if (!/^[^\s/]+\/[^\s]+$/.test(model))
            this.fail(file, key, 'use provider/model');
        return model;
    }

    async stat(path: string) {
        const details = await this.files.stat(path);
        if (details && details.kind !== 'file' && details.kind !== 'directory')
            this.fail(
                path,
                'path',
                'use regular files and folders, not symlinks or special files',
                'EVAL_PATH_INVALID'
            );
        return details;
    }

    async tree(path: string): Promise<void> {
        const details = await this.stat(path);
        if (details?.kind === 'directory')
            for (const name of await this.files.list(path))
                await this.tree(join(path, name));
    }

    async path(
        value: unknown,
        file: string,
        key: string,
        base: string,
        kind?: 'file' | 'directory'
    ): Promise<string> {
        const relative = this.text(value, file, key);
        const path = join(base, relative);
        if (
            relative.startsWith('/') ||
            relative.includes('\\') ||
            (path !== base && !path.startsWith(`${base}/`))
        )
            this.fail(
                file,
                key,
                'use a relative path that stays inside its folder',
                'EVAL_PATH_INVALID'
            );
        const segments = path.slice(base.length + 1).split('/');
        let current = base;
        for (const segment of segments) {
            current = join(current, segment);
            const details = await this.stat(current);
            if (!details)
                this.fail(file, key, `create ${relative}`, 'EVAL_PATH_INVALID');
        }
        const details = await this.stat(path);
        if (kind && details?.kind !== kind)
            this.fail(file, key, `use an existing ${kind}`, 'EVAL_PATH_INVALID');
        await this.tree(path);
        return relative;
    }

    async yaml(file: string): Promise<unknown> {
        if ((await this.stat(file))?.kind !== 'file')
            this.fail(file, 'file', 'create this YAML file', 'EVAL_CONFIG_MISSING');
        try {
            return this.parseYaml(
                new TextDecoder().decode(await this.files.read(file))
            );
        } catch {
            this.fail(file, 'YAML', 'fix invalid YAML', 'EVAL_YAML_INVALID');
        }
    }

    private distance(left: string, right: string): number {
        let row = Array.from({ length: right.length + 1 }, (_, index) => index);
        for (const [index, letter] of [...left].entries()) {
            const next = [index + 1];
            for (let column = 0; column < right.length; column++)
                next.push(
                    Math.min(
                        (next[column] ?? 0) + 1,
                        (row[column + 1] ?? 0) + 1,
                        (row[column] ?? 0) + (letter === right[column] ? 0 : 1)
                    )
                );
            row = next;
        }
        return row[right.length] ?? 0;
    }
}
