import { WorkbenchError } from '../evals/core/error.js';

export function repeated(raw: string[], name: string): string[] {
    const values: string[] = [];
    for (let index = 0; index < raw.length; index++) {
        const value = raw[index];
        if (value === `--${name}`) {
            const next = raw[++index];
            if (!next || next.startsWith('--'))
                throw new WorkbenchError(
                    'EVAL_OPTIONS_INVALID',
                    `--${name} requires a value`
                );
            values.push(next);
        } else if (value?.startsWith(`--${name}=`))
            values.push(value.slice(name.length + 3));
    }
    return values;
}

export function rejectUnknownOptions(raw: string[]): void {
    const known = new Set([
        '--case',
        '--cloud',
        '--no-cloud',
        '--setup',
        '--env-file',
        '--env',
        '--runtime',
        '--worker',
        '--split',
        '--vs',
        '--no-compare',
        '--trials',
        '--parallel',
        '--max-cost',
        '--calibrate',
        '--json',
        '--yes',
        '--dry-run',
        '--no-calibrate',
        '--no-json',
        '--no-yes',
        '--help',
        '-h',
    ]);
    for (const argument of raw) {
        if (!argument.startsWith('-')) continue;
        const option = argument.split('=')[0] ?? argument;
        if (/^-\d/.test(argument)) continue;
        if (!known.has(option))
            throw new WorkbenchError(
                'EVAL_OPTIONS_INVALID',
                `Unknown eval option: ${option}`
            );
    }
}
