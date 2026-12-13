/** Reads bounded Git batch headers and exact blob bodies from a byte stream. */
export class EvalV2BlobInput {
    private buffer: Uint8Array = new Uint8Array(0);
    private done = false;

    constructor(private readonly source: AsyncIterator<Uint8Array>) {}

    async line(): Promise<string | undefined> {
        const parts: number[] = [];
        while (true) {
            if (!this.buffer.length && !(await this.fill())) {
                if (!parts.length) return undefined;
                throw new Error('Truncated Git batch header');
            }
            const byte = this.buffer[0];
            this.buffer = this.buffer.subarray(1);
            if (byte === 10)
                return new TextDecoder('utf-8', { fatal: true }).decode(
                    new Uint8Array(parts)
                );
            if (byte === undefined) throw new Error('Truncated Git batch header');
            parts.push(byte);
            if (parts.length > 65536)
                throw new Error('Git batch header exceeds 64 KiB');
        }
    }

    async *body(size: number): AsyncGenerator<Uint8Array> {
        while (size > 0) {
            if (!this.buffer.length && !(await this.fill()))
                throw new Error('Truncated Git blob');
            const chunk = this.buffer.subarray(0, Math.min(size, this.buffer.length));
            this.buffer = this.buffer.subarray(chunk.length);
            size -= chunk.length;
            yield chunk;
        }
    }

    private async fill(): Promise<boolean> {
        if (this.done) return false;
        const next = await this.source.next();
        this.done = next.done === true;
        if (next.done) return false;
        this.buffer = next.value;
        return true;
    }
}
