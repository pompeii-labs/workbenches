/** POSIX joining for file sources, independent of the host operating system. */
export function join(...paths: string[]): string {
    const path = paths.filter(Boolean).join('/');
    const parts: string[] = [];
    for (const part of path.split('/')) {
        if (!part || part === '.') continue;
        if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
        else if (part === '..' && !path.startsWith('/')) parts.push(part);
        else if (part !== '..') parts.push(part);
    }
    return `${path.startsWith('/') ? '/' : ''}${parts.join('/')}` || '.';
}

export function basename(path: string): string {
    return path.replace(/\/+$/, '').split('/').at(-1) ?? '';
}

export function dirname(path: string): string {
    const value = path.replace(/\/+$/, '');
    const index = value.lastIndexOf('/');
    return index < 0 ? '.' : value.slice(0, index) || '/';
}
