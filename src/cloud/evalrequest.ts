import { RegistryClient } from '../registry/client.js';

/** Accepts only the inputs the service can carry, before any request is sent. */
export class CloudEvalRequest {
    parse(reference: string, raw: string[]): Record<string, unknown> {
        for (const name of [
            'runtime',
            'env',
            'env-file',
            'calibrate',
            'no-calibrate',
            'split',
            'vs',
            'compare',
            'no-compare',
        ]) {
            if (
                raw.some(
                    (value) => value === `--${name}` || value.startsWith(`--${name}=`)
                )
            )
                throw new Error(
                    `--${name} cannot be used with --cloud: workbenches.dev uses the pushed eval configuration and connections`
                );
        }
        const pinned = RegistryClient.parseVersionReference(reference);
        const parsed = pinned ?? RegistryClient.parseReference(reference);
        if (!parsed)
            throw new Error(
                `Cloud evals require org/name[@version]; push this version first: wb push ${JSON.stringify(reference)}`
            );
        const body: Record<string, unknown> = {
            workbench: `${parsed.publisher}/${parsed.workbench}`,
            ...(pinned ? { version: pinned.version } : {}),
        };
        for (const [flag, field] of [
            ['case', 'cases'],
            ['setup', 'setups'],
        ] as const) {
            const values = this.values(raw, flag);
            if (values.length) body[field] = values;
        }
        const worker = this.values(raw, 'worker').at(-1);
        if (worker !== undefined) body.worker = worker;
        for (const [flag, field] of [
            ['trials', 'trials'],
            ['parallel', 'parallel'],
            ['max-cost', 'max_cost_usd'],
        ] as const) {
            const values = this.values(raw, flag);
            const text = values.at(-1);
            if (text === undefined) continue;
            const value = Number(text);
            if (
                !text.trim() ||
                !Number.isFinite(value) ||
                (flag === 'max-cost'
                    ? value < 0
                    : !Number.isSafeInteger(value) || value < 1)
            )
                throw new Error(
                    `--${flag} must be ${flag === 'max-cost' ? 'a finite nonnegative USD amount' : 'a positive integer'}`
                );
            body[field] = value;
        }
        return body;
    }

    private values(raw: string[], name: string): string[] {
        const values: string[] = [];
        for (let index = 0; index < raw.length; index++) {
            const argument = raw[index];
            if (argument === `--${name}`) {
                const next = raw[++index];
                if (!next || next.startsWith('--'))
                    throw new Error(`--${name} requires a value`);
                values.push(next);
            } else if (argument?.startsWith(`--${name}=`))
                values.push(argument.slice(name.length + 3));
        }
        return values;
    }
}
