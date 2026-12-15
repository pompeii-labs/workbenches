/** Workspace link rules shared by host and sandbox hand-offs, without Node imports. */
// biome-ignore lint/complexity/noStaticOnlyClass: stateless rules over link paths
export class WorkspaceLinks {
    /**
     * The same target relative to the link, for an absolute link into the
     * workspace as the agent saw it. Bun writes these for a `file:` package.
     * Any other link gives undefined.
     */
    static relink(path: string, link: string, workspace: string): string | undefined {
        if (!link.startsWith('/') || !workspace.startsWith('/')) return undefined;
        const root = WorkspaceLinks.segments(workspace);
        const target = WorkspaceLinks.segments(link);
        if (root.some((part, index) => target[index] !== part)) return undefined;
        const from = [...root, ...WorkspaceLinks.segments(path).slice(0, -1)];
        let common = 0;
        while (common < from.length && from[common] === target[common]) common++;
        const up = from.slice(common).map(() => '..');
        return [...up, ...target.slice(common)].join('/') || '.';
    }

    /** The outermost `node_modules` a path is in, which a dropped link leaves incomplete. */
    static installation(path: string): string | undefined {
        const parts = path.split('/');
        const index = parts.indexOf('node_modules');
        return index < 0 ? undefined : parts.slice(0, index + 1).join('/');
    }

    private static segments(path: string): string[] {
        const parts: string[] = [];
        for (const part of path.split('/')) {
            if (part === '..') parts.pop();
            else if (part !== '' && part !== '.') parts.push(part);
        }
        return parts;
    }
}
