import { WorkbenchError } from './error.js';

/** Owns the platform-only image policy for plain setups. */
// biome-ignore lint/complexity/noStaticOnlyClass: a stateless policy shared by setup reading and plain packages
export class EvalPlainImage {
    static validate(value: unknown, runner?: string): string {
        const match =
            typeof value === 'string'
                ? /^images\.workbenches\.dev\/base\/([a-z0-9]+(?:-[a-z0-9]+)*)(?::v?\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.-]+)?|@sha256:[a-f0-9]{64})$/.exec(
                      value
                  )
                : null;
        if (
            !match ||
            (runner && match[1] !== runner && !match[1]?.startsWith(`${runner}-`))
        )
            throw new WorkbenchError(
                'EVAL_PLAIN_IMAGE_UNSUPPORTED',
                'Custom plain images are not supported yet; use a versioned platform base image matching the Workbench runner.'
            );
        return String(value);
    }
}
