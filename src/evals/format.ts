import { YAML } from 'bun';
import { EvalFormat as CoreEvalFormat } from './core/format.js';
import { DiskEvalFiles } from './files.js';

export class EvalFormat extends CoreEvalFormat {
    constructor() {
        super(new DiskEvalFiles(), YAML.parse);
    }
}
