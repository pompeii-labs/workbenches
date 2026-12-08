import { randomUUID } from 'node:crypto';
import {
    chmodSync,
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

/** Invocation credentials, separate from packages, run records and runner state. */
export class AuthKeys {
    /** A name staging protection recognizes, so the store never enters a sandbox. */
    static readonly filename = 'auth.secrets.json';

    readonly #home: string;

    constructor(home: string) {
        this.#home = home;
    }

    key(
        variable: string,
        environment: Record<string, string | undefined>
    ): string | undefined {
        return environment[variable]?.trim() || this.#read()[variable];
    }

    names(): string[] {
        return Object.keys(this.#read()).sort();
    }

    save(variable: string, key: string): void {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable))
            throw new Error('Invalid key variable name');
        if (!key || /\s|\0/.test(key) || key.startsWith(`${variable}=`))
            throw new Error(
                'The key must be a non-empty single value without whitespace or a NAME= prefix'
            );
        this.#write({ ...this.#read(), [variable]: key });
    }

    remove(variable: string): void {
        const keys = this.#read();
        delete keys[variable];
        this.#write(keys);
    }

    #read(): Record<string, string> {
        let descriptor: number;
        try {
            const home = lstatSync(this.#home);
            if (!home.isDirectory() || home.isSymbolicLink())
                throw new Error('Invalid key store directory');
            descriptor = openSync(
                join(this.#home, AuthKeys.filename),
                constants.O_RDONLY | constants.O_NOFOLLOW
            );
        } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
                return {};
            throw new Error('Cannot read the Workbench key store');
        }
        try {
            const details = fstatSync(descriptor);
            if (
                !details.isFile() ||
                details.size > 65536 ||
                (details.mode & 0o077) !== 0
            )
                throw new Error(
                    'The Workbench key store must be a private file (mode 0600)'
                );
            const value: unknown = JSON.parse(readFileSync(descriptor, 'utf8'));
            if (!isRecord(value) || value.version !== 1 || !isRecord(value.keys))
                throw new Error('Invalid key store');
            const keys: Record<string, string> = {};
            for (const [name, key] of Object.entries(value.keys)) {
                if (
                    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
                    typeof key !== 'string' ||
                    !key ||
                    /\s|\0/.test(key)
                )
                    throw new Error('Invalid key store');
                keys[name] = key;
            }
            return keys;
        } catch {
            throw new Error(
                'The Workbench key store is invalid or not private (expected mode 0600)'
            );
        } finally {
            closeSync(descriptor);
        }
    }

    #write(keys: Record<string, string>): void {
        const contents = `${JSON.stringify({ version: 1, keys })}\n`;
        if (Buffer.byteLength(contents) > 65536)
            throw new Error('The Workbench key store exceeds its size limit');
        mkdirSync(this.#home, { recursive: true, mode: 0o700 });
        const entry = lstatSync(this.#home);
        if (!entry.isDirectory() || entry.isSymbolicLink())
            throw new Error('The Workbench key store needs a real private directory');
        chmodSync(this.#home, 0o700);
        const temporary = join(this.#home, `${AuthKeys.filename}.${randomUUID()}.tmp`);
        try {
            writeFileSync(temporary, contents, {
                mode: 0o600,
                flag: 'wx',
            });
            chmodSync(temporary, 0o600);
            renameSync(temporary, join(this.#home, AuthKeys.filename));
        } finally {
            rmSync(temporary, { force: true });
        }
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
