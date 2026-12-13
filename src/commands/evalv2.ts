import { confirm, isCancel } from '@clack/prompts';
import { EvalV2Invocation } from '../evals/v2/invocation.js';
import type { ResolvedWorkbenchReference } from '../workbench/resolver.js';
import type { EvalCommandArguments } from './eval.js';
import { CliPresenter } from './presenter.js';

/** Adapts terminal consent and presentation to one spec 2 invocation. */
export class EvalV2Command {
    async run(
        args: EvalCommandArguments,
        raw: string[],
        home: string,
        resolved: ResolvedWorkbenchReference
    ): Promise<void> {
        await new EvalV2Invocation(
            new CliPresenter(args.json ? { color: false } : {}),
            async () => {
                const accepted = await confirm({
                    message: 'Confirm this evaluation plan?',
                });
                return !isCancel(accepted) && accepted;
            }
        ).run(args, raw, home, resolved);
    }
}
