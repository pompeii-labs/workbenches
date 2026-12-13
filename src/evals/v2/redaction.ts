import { tmpdir } from 'node:os';

/** Public result text cannot carry host locations or inherited environment bindings. */
export class EvalV2Redaction {
    private readonly values: string[];

    constructor(home: string, environments: Record<string, string | undefined>[]) {
        this.values = [
            ...new Set([
                home,
                ...environments.flatMap((environment) =>
                    Object.values(environment).filter((value): value is string =>
                        Boolean(value && value.length >= 8)
                    )
                ),
            ]),
        ].sort((left, right) => right.length - left.length);
    }

    text(value: string): string {
        let text = value;
        for (const value of this.values) text = text.split(value).join('[redacted]');
        for (const root of [tmpdir(), '/tmp', '/private/tmp', '/home', '/Users']) {
            const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            text = text.replace(
                new RegExp(`${escaped}/[^\\s"'<>\\x00-\\x1f]*`, 'g'),
                '[local path]'
            );
        }
        return text;
    }
}
