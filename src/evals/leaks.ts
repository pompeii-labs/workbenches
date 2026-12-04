import { EvalLeakLint as CoreLeakLint } from './core/leaks.js';
import { DiskEvalFiles } from './files.js';

export class EvalLeakLint extends CoreLeakLint {
    constructor(directory: string) {
        super(new DiskEvalFiles(), directory);
    }
}
