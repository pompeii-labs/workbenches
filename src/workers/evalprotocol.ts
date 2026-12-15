export type WorkerEvalStart =
    | { kind: 'empty' }
    | { kind: 'archive'; url: string }
    | { kind: 'repository'; url: string; ref: string; credential: string | null };

export interface WorkerEvalCheck {
    run: string;
    id?: string;
    optional?: boolean;
    /** Minutes, defaulting to run.start.max_minutes. */
    timeout?: number;
}

/** An agent's finished work, or a case's own files that show its checks tell right from wrong. */
export type WorkerEvalGraded =
    | { work: string }
    | {
          start: WorkerEvalStart;
          /** An archive whose workspace holds only `answer.patch`. */
          patch?: string;
      };

export type WorkerEval =
    | { kind: 'agent'; start: WorkerEvalStart }
    | ({
          kind: 'scripts';
          hidden: string;
          checks: WorkerEvalCheck[];
      } & WorkerEvalGraded)
    | { kind: 'judge'; start: WorkerEvalStart; work: string; hidden: string };

/** Strict, credential-free diagnostics for the separately assigned execution boundary. */
export class WorkerEvalProtocol {
    parse(value: unknown): WorkerEval {
        const part = this.record(value, 'eval');
        if (part.kind === 'agent') {
            this.keys(part, ['kind', 'start'], 'eval');
            return { kind: 'agent', start: this.start(part.start) };
        }
        if (part.kind === 'judge') {
            this.keys(part, ['kind', 'start', 'work', 'hidden'], 'eval');
            return {
                kind: 'judge',
                start: this.start(part.start),
                work: this.url(part.work, 'eval.work'),
                hidden: this.url(part.hidden, 'eval.hidden'),
            };
        }
        if (part.kind === 'scripts') {
            const graded = this.graded(part);
            if (!Array.isArray(part.checks)) throw this.bad('eval.checks');
            const ids = new Set<string>();
            const checks = part.checks.map((value: unknown) => {
                const check = this.record(value, 'eval.checks[]');
                this.keys(check, ['run', 'id', 'optional', 'timeout'], 'eval.checks[]');
                const run = this.text(check.run, 'eval.checks[].run');
                const id =
                    check.id === undefined
                        ? undefined
                        : this.text(check.id, 'eval.checks[].id');
                if (id && (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || ids.has(id)))
                    throw this.bad('eval.checks[].id');
                if (id) ids.add(id);
                if (check.optional !== undefined && typeof check.optional !== 'boolean')
                    throw this.bad('eval.checks[].optional');
                if (
                    check.timeout !== undefined &&
                    (typeof check.timeout !== 'number' ||
                        !Number.isFinite(check.timeout) ||
                        check.timeout <= 0)
                )
                    throw this.bad('eval.checks[].timeout');
                return {
                    run,
                    ...(id === undefined ? {} : { id }),
                    ...(typeof check.optional === 'boolean'
                        ? { optional: check.optional }
                        : {}),
                    ...(typeof check.timeout === 'number'
                        ? { timeout: check.timeout }
                        : {}),
                };
            });
            return {
                kind: 'scripts',
                ...graded,
                hidden: this.url(part.hidden, 'eval.hidden'),
                checks,
            };
        }
        throw this.bad('eval.kind');
    }

    private graded(part: Record<string, unknown>): WorkerEvalGraded {
        if (part.start === undefined) {
            this.keys(part, ['kind', 'work', 'hidden', 'checks'], 'eval');
            return { work: this.url(part.work, 'eval.work') };
        }
        this.keys(part, ['kind', 'start', 'patch', 'hidden', 'checks'], 'eval');
        return {
            start: this.start(part.start),
            ...(part.patch === undefined
                ? {}
                : { patch: this.url(part.patch, 'eval.patch') }),
        };
    }

    private start(value: unknown): WorkerEvalStart {
        const start = this.record(value, 'eval.start');
        if (start.kind === 'empty') {
            this.keys(start, ['kind'], 'eval.start');
            return { kind: 'empty' };
        }
        if (start.kind === 'archive') {
            this.keys(start, ['kind', 'url'], 'eval.start');
            return { kind: 'archive', url: this.url(start.url, 'eval.start.url') };
        }
        if (start.kind === 'repository') {
            this.keys(start, ['kind', 'url', 'ref', 'credential'], 'eval.start');
            const ref = this.text(start.ref, 'eval.start.ref');
            if (ref.startsWith('-')) throw this.bad('eval.start.ref');
            if (start.credential !== null && typeof start.credential !== 'string')
                throw this.bad('eval.start.credential');
            return {
                kind: 'repository',
                url: this.url(start.url, 'eval.start.url'),
                ref,
                credential: start.credential,
            };
        }
        throw this.bad('eval.start.kind');
    }

    private url(value: unknown, field: string): string {
        const text = this.text(value, field);
        try {
            const url = new URL(text);
            if (
                url.username ||
                url.password ||
                url.hash ||
                (url.protocol !== 'https:' && url.protocol !== 'http:')
            )
                throw this.bad(field);
        } catch {
            throw this.bad(field);
        }
        return text;
    }

    private record(value: unknown, field: string): Record<string, unknown> {
        if (!value || typeof value !== 'object' || Array.isArray(value))
            throw this.bad(field);
        return Object.fromEntries(Object.entries(value));
    }

    private text(value: unknown, field: string): string {
        if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
            throw this.bad(field);
        return value;
    }

    private keys(
        value: Record<string, unknown>,
        allowed: string[],
        field: string
    ): void {
        if (Object.keys(value).some((key) => !allowed.includes(key)))
            throw this.bad(`${field}.keys`);
    }

    private bad(field: string): Error {
        return new Error(`Worker server sent a malformed message: run.start.${field}`);
    }
}
