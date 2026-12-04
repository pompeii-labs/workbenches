export interface EvalFileDetails {
    kind: 'file' | 'directory' | 'symlink' | 'other';
    mode: number;
}

/** Paths use POSIX separators. Missing entries return undefined; IO errors reject. */
export interface EvalFiles {
    stat(path: string): Promise<EvalFileDetails | undefined>;
    list(directory: string): Promise<string[]>;
    read(path: string): Promise<Uint8Array>;
}

export interface EvalFile {
    bytes: Uint8Array;
    mode: number;
    directory?: true;
}

export type EvalBundle = ReadonlyMap<string, EvalFile>;
