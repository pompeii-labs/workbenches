import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { inferMediaType } from '../outcomes/media.js';
import type { WorkerOutcomeData, WorkerOutcomeFile } from './outcome.js';

/** Adapts finished files to the ordinary outcome uploader without retaining a session library. */
export class WorkerPartOutcome {
    constructor(private readonly directory: string) {}

    async files(): Promise<WorkerOutcomeData> {
        const files: WorkerOutcomeFile[] = [];
        const walk = async (prefix: string): Promise<void> => {
            for (const name of await readdir(join(this.directory, prefix))) {
                const path = prefix ? `${prefix}/${name}` : name;
                const source = join(this.directory, path);
                const details = await lstat(source);
                if (details.isDirectory()) await walk(path);
                else if (details.isFile()) {
                    const hash = createHash('sha256');
                    for await (const chunk of createReadStream(source))
                        hash.update(chunk);
                    files.push({
                        path,
                        source: async () => source,
                        content: {
                            digest: `sha256:${hash.digest('hex')}`,
                            size_bytes: details.size,
                            media_type: path.endsWith('.json')
                                ? 'application/json'
                                : path.endsWith('.ndjson')
                                  ? 'application/x-ndjson'
                                  : path.endsWith('.gz')
                                    ? 'application/gzip'
                                    : inferMediaType(path),
                        },
                    });
                } else
                    throw new Error(
                        'Returned evidence must contain regular files only'
                    );
            }
        };
        await walk('');
        return {
            files,
            manifest: {
                summary: null,
                changesets: [],
                links: [],
                warnings: [],
                artifacts: files.map((file) => ({
                    name: file.path,
                    path: file.path,
                    description: null,
                    media_type: file.content.media_type,
                    size_bytes: file.content.size_bytes,
                })),
            },
        };
    }
}
