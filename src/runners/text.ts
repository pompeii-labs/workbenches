// Kept storage-free so diagnostic hosts can reuse the event display policy.
const terminalEscapes =
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Matches intentional terminal escape sequences.
    /[\u001B\u009B][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?(?:\u0007|\u001B\u005C|\u009C))|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

/**
 * Model-authored text made safe to display on one line: terminal escapes and
 * control characters are removed and every run of whitespace becomes a single
 * space.
 */
export function displayText(value: string): string {
    return Array.from(value.replace(terminalEscapes, ''))
        .filter((character) => {
            const code = character.charCodeAt(0);
            return (
                code === 9 ||
                code === 10 ||
                code === 13 ||
                (code >= 32 && !(code >= 127 && code <= 159))
            );
        })
        .join('')
        .replace(/\s+/gu, ' ');
}
