import { AuthenticationRequiredError } from '../../connections/error.js';
import { requirementsOf, selectedRuntime } from '../../workbench/runtimes.js';
import type { PreparedRuntime, RuntimePrepareRequest } from '../contracts.js';
import { RuntimeError } from '../error.js';
import { RemoteGrading, type RemoteGradingInput } from '../remote/grading.js';
import { RemoteProvider } from '../remote/provider.js';
import { TransferRules } from '../staging/rules.js';
import type {
    DaytonaClient,
    DaytonaClock,
    DaytonaRuntimeDependencies,
} from './contracts.js';
import { DaytonaRuntime } from './runtime.js';

const defaultMaximumTransferBytes = 512 * 1_024 * 1_024;
const defaultLeaseMilliseconds = 60 * 60 * 1_000;

export class DaytonaRuntimeProvider extends RemoteProvider {
    readonly name = 'daytona';
    private readonly clock: DaytonaClock;

    constructor(private readonly dependencies: DaytonaRuntimeDependencies) {
        super(new TransferRules('Daytona'), dependencies.assets);
        this.clock = dependencies.clock;
    }

    /** Creates a sandbox from the manifest image and stages the request's assets into it. */
    async prepare(request: RuntimePrepareRequest): Promise<PreparedRuntime> {
        return this.create(request);
    }

    /** Prepares a fresh check-only sandbox from an attempt's captured files. */
    async prepareGrading(
        request: RuntimePrepareRequest,
        input: RemoteGradingInput
    ): Promise<PreparedRuntime> {
        const grading = new RemoteGrading(
            request,
            input,
            this.dependencies.maxTransferBytes ?? defaultMaximumTransferBytes
        );
        return this.create(grading.request, undefined, grading);
    }

    /**
     * Reconnects to a sandbox that an earlier `prepare` created, for example
     * after the process that created it restarted. Nothing is uploaded: the
     * runtime verifies the sandbox exists and is running, recovers each
     * workspace's Git baseline from it, and then launches, collects outcomes, and
     * cleans up as a prepared runtime does. `launchService` attaches to a runner
     * server that is still listening in the sandbox rather than starting another.
     *
     * `request` must describe the same assets as the original, and the files
     * they name must be unchanged since then, because the runtime reads them
     * again to know what was staged. Read the sandbox id from `sandboxId` on the
     * original runtime after its `preflight`, and keep it.
     */
    async adopt(
        request: RuntimePrepareRequest,
        sandboxId: string
    ): Promise<PreparedRuntime> {
        if (!sandboxId.trim()) {
            throw new RuntimeError(this.name, 'prepare', 'A sandbox id is required');
        }
        return this.create(request, { sandboxId });
    }

    private async create(
        request: RuntimePrepareRequest,
        existing?: { sandboxId: string },
        grading?: RemoteGrading
    ): Promise<PreparedRuntime> {
        const image = this.image(request);
        const paths = await this.bind(
            request,
            grading?.source(this.dependencies.assets)
        );
        const client = this.open(request);
        return new DaytonaRuntime({
            request,
            client,
            paths,
            rules: this.rules,
            transfer:
                grading?.transfer(this.dependencies.transfer) ??
                this.dependencies.transfer,
            ...(grading ? { grading: grading.input } : {}),
            requirements: this.requirements,
            ...(existing ? { existing } : {}),
            image,
            run: await this.run(request),
            maximumTransferBytes:
                this.dependencies.maxTransferBytes ?? defaultMaximumTransferBytes,
            leaseMilliseconds:
                this.dependencies.leaseMilliseconds ?? defaultLeaseMilliseconds,
            now: () => this.clock.now(),
            clock: this.clock,
        });
    }

    /** Opens the client for this request's key. */
    private open(request: RuntimePrepareRequest): DaytonaClient {
        const key = this.dependencies.keys.key('daytona', request.environment);
        if (!key?.trim()) {
            throw new AuthenticationRequiredError(
                'DAYTONA_API_KEY is required for the Daytona runtime. Run wb connect --runtime daytona once, or set DAYTONA_API_KEY.'
            );
        }
        return this.dependencies.connector.open(
            key,
            request.environment.DAYTONA_API_URL?.trim() || undefined
        );
    }

    /**
     * Validates what this provider supports and returns the image to create the
     * sandbox from: the daytona entry's own image.
     */
    private image(request: RuntimePrepareRequest): string {
        const fail = (message: string): never => {
            throw new RuntimeError(this.name, 'prepare', message);
        };
        const selected = selectedRuntime(request.workbench);
        if (selected.class !== 'linux') {
            fail(`class ${selected.class ?? 'unset'} is not available yet`);
        }
        if (requirementsOf(request.workbench.manifest).gpu) {
            fail('GPU requirements are not supported on the daytona runtime yet');
        }
        const image = selected.image;
        if (image === undefined) {
            return fail(
                'The daytona runtime needs an image. Set runtimes.daytona.image.'
            );
        }
        if (typeof image !== 'string') {
            return fail(
                'The reference engine only prepares Daytona sandboxes from published images, not Workbench-local Dockerfiles. Set runtimes.daytona.image to a published image.'
            );
        }
        return image;
    }
}
