/** Validates link chains before a portable tree is written or retained. */
export class EvalV2Links {
    check(links: ReadonlyMap<string, string>): void {
        for (const [path, link] of links) {
            if (
                !link ||
                link.startsWith('/') ||
                link.includes('\\') ||
                link.includes('\0') ||
                /^[a-z]:/i.test(link)
            )
                throw new Error(`Unsafe link: ${path}`);
            const pending = path.split('/');
            const resolved: string[] = [];
            let followed = 0;
            while (pending.length) {
                const part = pending.shift();
                if (!part || part === '.') continue;
                if (part === '..') {
                    if (!resolved.length) throw new Error(`Link leaves tree: ${path}`);
                    resolved.pop();
                    continue;
                }
                resolved.push(part);
                const target = links.get(resolved.join('/'));
                if (target === undefined) continue;
                if (++followed > 40) break;
                resolved.pop();
                pending.unshift(...target.split('/'));
            }
        }
    }
}
