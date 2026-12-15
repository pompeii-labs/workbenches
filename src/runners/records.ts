import { WorkerOutcomeRedaction } from '../workers/redaction.js';
import { redactCredentials } from './redaction.js';
import type { RunnerSessionHost, RunnerToolRecord } from './session.js';

interface ToolRecordCompletion {
    id: string;
    name: string;
    input?: unknown;
    output?: unknown;
    failed: boolean;
    exit_code?: number;
    duration_ms?: number;
    native_session_id?: string;
    finished_at?: string;
    runner_truncated?: boolean;
}

/** Opt-in content retention, redaction, bounds, and isolated host delivery. */
export class ToolRecords {
    private redaction: WorkerOutcomeRedaction;
    private readonly secrets: string[];
    private readonly inputs = new Map<string, unknown>();
    private readonly discarded = new Set<string>();
    private readonly completed = new Set<string>();
    private enabled = true;
    private static readonly limit = 256 * 1024;
    private static readonly secretName =
        /KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|COOKIE|PRIVATE|CERT|SIGNATURE|DSN/iu;
    /** An address holding a login or a query, or one long value that looks generated. */
    private static readonly secretValue =
        /^[a-z][a-z0-9+.-]*:\/\/\S*[@?]|^(?!\/)(?=.*\d)(?=.*[a-z])[\w+/=.~-]{20,}$/iu;

    private constructor(
        private readonly host: Pick<RunnerSessionHost, 'recordTool'>,
        secrets: Iterable<string | undefined>
    ) {
        this.secrets = [...secrets].filter(
            (value): value is string => typeof value === 'string'
        );
        this.redaction = new WorkerOutcomeRedaction(this.secrets);
    }

    static create(
        host: Pick<RunnerSessionHost, 'recordTool'>,
        secrets: Iterable<string | undefined> = []
    ): ToolRecords | undefined {
        return host.recordTool ? new ToolRecords(host, secrets) : undefined;
    }

    /**
     * Adds the environment's secrets: every variable the Workbench declares, and
     * any other whose name or value looks like a credential. Ordinary settings,
     * such as the workspace path, stay readable in the records.
     */
    addEnvironment(
        environment: Record<string, string | undefined>,
        declared: Record<string, unknown> = {}
    ): void {
        this.addSecrets(
            Object.entries(environment)
                .filter(
                    ([name, value]) =>
                        value !== undefined &&
                        (Object.hasOwn(declared, name) ||
                            ToolRecords.secretName.test(name) ||
                            ToolRecords.secretValue.test(value))
                )
                .map(([, value]) => value)
        );
    }

    addSecrets(value: unknown): void {
        if (typeof value === 'string') this.secrets.push(value);
        else if (value !== null && typeof value === 'object') {
            for (const entry of Object.values(value)) this.addSecrets(entry);
        }
        this.redaction = new WorkerOutcomeRedaction(this.secrets);
    }

    async loadSecrets(read: () => Promise<string | undefined>): Promise<void> {
        try {
            const source = await read();
            if (source?.trim()) {
                const value: unknown = JSON.parse(source);
                this.addSecrets(value);
            }
        } catch {
            // Diagnostics must neither fail the session nor expose a value
            // whose exact redaction set could not be loaded.
            this.enabled = false;
            this.clear();
        }
    }

    start(id: string, input: unknown): void {
        if (this.enabled) {
            this.discarded.delete(id);
            this.inputs.set(id, input);
        }
    }

    clear(): void {
        for (const id of this.inputs.keys()) this.discarded.add(id);
        this.inputs.clear();
    }

    complete(call: ToolRecordCompletion): void {
        if (!this.enabled || this.discarded.has(call.id) || this.completed.has(call.id))
            return;
        this.completed.add(call.id);
        const input = call.input ?? this.inputs.get(call.id);
        this.inputs.delete(call.id);
        const incoming = this.text(input);
        const outgoing = this.text(call.output);
        const record: RunnerToolRecord = {
            id: call.id,
            name: call.name,
            failed: call.failed,
            ...(call.finished_at ? { finished_at: call.finished_at } : {}),
            ...(incoming ? { input: incoming.text } : {}),
            ...(outgoing ? { output: outgoing.text } : {}),
            ...(incoming?.original !== undefined
                ? { input_original_bytes: incoming.original }
                : {}),
            ...(outgoing?.original !== undefined
                ? { output_original_bytes: outgoing.original }
                : {}),
            ...(call.exit_code !== undefined ? { exit_code: call.exit_code } : {}),
            ...(call.duration_ms !== undefined
                ? { duration_ms: call.duration_ms }
                : {}),
            ...(call.native_session_id
                ? { native_session_id: call.native_session_id }
                : {}),
            ...(call.runner_truncated !== undefined
                ? { runner_truncated: call.runner_truncated }
                : {}),
        };
        void Promise.resolve()
            .then(() => this.host.recordTool?.(record))
            .catch(() => {});
    }

    private redact(text: string): string {
        return redactCredentials(this.redaction.text(text));
    }

    private text(value: unknown): { text: string; original?: number } | undefined {
        if (value === undefined) return undefined;
        const source = this.content(value, false);
        const original = typeof source === 'string' ? source : JSON.stringify(source);
        const safe = this.content(value, true);
        const text = this.redact(
            typeof safe === 'string' ? safe : JSON.stringify(safe)
        );
        const bytes = Buffer.from(text);
        const length = Buffer.byteLength(original);
        if (bytes.length <= ToolRecords.limit)
            return {
                text,
                ...(length > ToolRecords.limit ? { original: length } : {}),
            };
        const marker = '\n[... shortened ...]\n';
        const half = Math.floor((ToolRecords.limit - Buffer.byteLength(marker)) / 2);
        // Decoding partial UTF-8 as replacement characters can expand it. Trim
        // to complete code points at both boundaries instead.
        let head = half;
        let tail = bytes.length - half;
        while (head > 0 && (bytes[head] ?? 0) >> 6 === 2) head--;
        while (tail < bytes.length && (bytes[tail] ?? 0) >> 6 === 2) tail++;
        return {
            text:
                bytes.subarray(0, head).toString() +
                marker +
                bytes.subarray(tail).toString(),
            original: length,
        };
    }

    private content(value: unknown, redact: boolean): unknown {
        if (typeof value === 'string') {
            if (value.startsWith('data:')) {
                const comma = value.indexOf(',');
                if (comma >= 0) {
                    const header = value.slice(5, comma);
                    const data = value.slice(comma + 1);
                    return this.binary(
                        header.split(';')[0] ?? 'application/octet-stream',
                        header.endsWith(';base64')
                            ? Buffer.byteLength(data, 'base64')
                            : Buffer.byteLength(data)
                    );
                }
            }
            return redact ? this.redact(value) : value;
        }
        if (value instanceof Uint8Array)
            return this.binary('application/octet-stream', value.byteLength);
        if (Array.isArray(value))
            return value.map((entry: unknown) => this.content(entry, redact));
        if (value !== null && typeof value === 'object') {
            const entries = Object.fromEntries(Object.entries(value));
            const source = entries.source;
            if (
                source !== null &&
                typeof source === 'object' &&
                !Array.isArray(source)
            ) {
                const fields = Object.fromEntries(Object.entries(source));
                if (fields.type === 'base64' && typeof fields.data === 'string')
                    return this.binary(
                        typeof fields.media_type === 'string'
                            ? fields.media_type
                            : 'application/octet-stream',
                        Buffer.byteLength(fields.data, 'base64')
                    );
            }
            if (
                typeof entries.data === 'string' &&
                ['image', 'audio', 'resource'].includes(String(entries.type))
            )
                return this.binary(
                    String(entries.mimeType ?? entries.mime ?? entries.type),
                    Buffer.byteLength(entries.data, 'base64')
                );
            if (typeof entries.blob === 'string')
                return this.binary(
                    String(entries.mimeType ?? 'application/octet-stream'),
                    Buffer.byteLength(entries.blob, 'base64')
                );
            return Object.fromEntries(
                Object.entries(entries).map(([key, entry]) => [
                    redact ? this.redact(key) : key,
                    entries.isImage === true &&
                    key === 'stdout' &&
                    typeof entry === 'string'
                        ? entry.startsWith('data:')
                            ? this.content(entry, redact)
                            : this.binary('image', Buffer.byteLength(entry, 'base64'))
                        : this.content(entry, redact),
                ])
            );
        }
        return value;
    }

    private binary(type: string, bytes: number): { type: string; bytes: number } {
        return { type: this.redact(type), bytes };
    }
}
