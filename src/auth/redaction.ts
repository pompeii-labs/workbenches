/** Keeps invocation credentials out of normalized event payloads. */
export class AuthRedaction {
    readonly #values = new Set<string>();

    protect(value: string | undefined): void {
        if (value) this.#values.add(value);
    }

    redact<T>(value: T): T {
        if (!this.#values.size || typeof value !== 'object' || value === null)
            return value;
        const copy = structuredClone(value);
        this.#scrub(copy, new WeakSet());
        return copy;
    }

    #scrub(value: object, seen: WeakSet<object>): void {
        if (seen.has(value)) return;
        seen.add(value);
        for (const name of Object.keys(value)) {
            const entry: unknown = Reflect.get(value, name);
            if (typeof entry === 'string') {
                let text = entry;
                for (const secret of this.#values)
                    text = text.replaceAll(secret, '[REDACTED]');
                Reflect.set(value, name, text);
            } else if (typeof entry === 'object' && entry !== null)
                this.#scrub(entry, seen);
        }
    }
}
