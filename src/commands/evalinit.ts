import { defineCommand } from 'citty';
import { EvalInit } from '../evals/init.js';
import { quote } from '../runtimes/staging/shell.js';
import { workbenchHome } from '../storage.js';
import { CliPresenter } from './presenter.js';

export const evalInitCommand = defineCommand({
    meta: {
        name: 'init',
        description: 'Scaffold evals in a local source Workbench package.',
    },
    args: {
        package: {
            type: 'positional',
            default: '.',
            description: 'Local package directory or .#name',
        },
    },
    async run({ args }) {
        const output = new CliPresenter();
        const paths = await new EvalInit(workbenchHome()).create(args.package);
        output.text(
            [
                ...paths.map((path) => `Created ${path}`),
                '',
                `Edit the example: $EDITOR ${paths
                    .filter((path) => path.endsWith('/prompt.md'))
                    .map(quote)
                    .join(' ')}`,
                'Calibrate after saving the source package as <alias>: wb eval <alias> --calibrate --yes',
            ].join('\n')
        );
    },
});
