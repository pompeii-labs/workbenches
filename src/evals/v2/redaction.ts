import { homedir, tmpdir } from 'node:os';

const secretName = /key|token|secret|passw|credential|signature|auth/i;
const loginInUrl = /:\/\/[^/\s@]*:[^/\s@]+@/;
/** Shorter values appear in ordinary text. */
const minimumLength = 8;

/**
 * Keeps host locations and credentials out of public result text. Only values
 * that are declared by a package or look like credentials are hidden, so an
 * ordinary setting such as `NODE_ENV=production` cannot blank out a judge's reason.
 */
export class EvalV2Redaction {
    private readonly values: string[];

    constructor(
        private readonly home: string,
        environments: Record<string, string | undefined>[],
        declared: ReadonlySet<string> = new Set()
    ) {
        this.values = [
            ...new Set(
                environments.flatMap((environment) =>
                    Object.entries(environment).flatMap(([name, value]) =>
                        value &&
                        value.length >= minimumLength &&
                        (declared.has(name) ||
                            secretName.test(name) ||
                            loginInUrl.test(value))
                            ? [value]
                            : []
                    )
                )
            ),
        ].sort((left, right) => right.length - left.length);
    }

    text(value: string): string {
        let text = value;
        for (const value of this.values) text = text.split(value).join('[redacted]');
        for (const root of [this.home, homedir(), tmpdir(), '/private/tmp', '/tmp']) {
            const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            text = text.replace(
                new RegExp(`${escaped}(?:/[^\\s"'<>\\x00-\\x1f]*|(?![\\w-]))`, 'g'),
                '[local path]'
            );
        }
        return text;
    }
}
