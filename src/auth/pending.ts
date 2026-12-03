import type { RunEvents } from '../runs/events.js';
import type { NativeSignIn, ResolvedAuth } from './contracts.js';
import { AuthenticationRequiredError } from './error.js';
import type { RunAuth } from './run.js';

/** One authentication request, including its deadline and any live login process. */
export class PendingAuthentication {
    readonly id = `auth_${crypto.randomUUID()}`;
    readonly expiresAt: Date;
    private readonly result = Promise.withResolvers<ResolvedAuth>();
    private signIn: NativeSignIn | undefined;
    private starting = false;
    private settled = false;
    private readonly abort = new AbortController();
    private timer: ReturnType<typeof setTimeout> | undefined;

    constructor(
        private readonly resolver: Pick<RunAuth, 'resolve' | 'options' | 'signIn'>,
        private readonly events: Pick<RunEvents, 'emit'>,
        private readonly auth?: string,
        private readonly now: () => Date = () => new Date()
    ) {
        this.expiresAt = new Date(now().getTime() + 30 * 60_000);
        void this.result.promise.catch(() => {});
    }

    async wait(): Promise<ResolvedAuth> {
        this.timer = setTimeout(
            () => this.fail(),
            Math.max(0, this.expiresAt.getTime() - this.now().getTime())
        );
        try {
            await this.announce();
            return await this.result.promise;
        } finally {
            if (this.timer) clearTimeout(this.timer);
            this.signIn?.cancel();
        }
    }

    async answer(response: string): Promise<void> {
        if (this.now() >= this.expiresAt) this.fail();
        if (this.settled)
            throw new Error('Authentication request is no longer pending');
        if (response === 'native') {
            if (
                !this.resolver
                    .options(this.auth)
                    .some((option) => option.kind === 'native')
            )
                throw new Error('Native sign-in is not offered');
            if (this.starting || this.signIn)
                throw new Error('Sign-in already started');
            this.starting = true;
            try {
                const signIn = await this.resolver.signIn(this.abort.signal);
                if (this.settled) {
                    signIn.cancel();
                    return;
                }
                this.signIn = signIn;
                await this.announce();
                void signIn.done
                    .then(async () => {
                        if (!this.settled)
                            await this.complete(await this.resolver.resolve('native'));
                    })
                    .catch(() => this.fail());
            } catch {
                this.fail();
            }
            return;
        }
        if (this.signIn?.needsCode) {
            this.signIn.submit(response);
            return;
        }
        if (response !== 'retry' || this.starting || this.signIn)
            throw new Error('Answer native or retry');
        try {
            await this.complete(
                await this.resolver.resolve(
                    this.auth,
                    this.auth === 'native' ? undefined : 'key'
                )
            );
        } catch (error) {
            if (!(error instanceof AuthenticationRequiredError)) throw error;
            await this.announce();
        }
    }

    cancel(error?: Error): void {
        this.fail(error);
    }

    private fail(
        error: Error = new AuthenticationRequiredError('Sign-in not completed.')
    ): void {
        if (this.settled) return;
        this.settled = true;
        this.abort.abort();
        this.signIn?.cancel();
        this.result.reject(error);
    }

    private async complete(auth: ResolvedAuth): Promise<void> {
        if (this.settled) return;
        if (this.now() >= this.expiresAt) {
            this.fail();
            return;
        }
        await this.events.emit('authentication.completed', { request_id: this.id });
        this.settled = true;
        this.result.resolve(auth);
    }

    private announce(): Promise<void> {
        return this.events
            .emit('authentication.requested', {
                request_id: this.id,
                options: this.resolver.options(this.auth),
                expires_at: this.expiresAt.toISOString(),
                ...(this.signIn
                    ? {
                          sign_in: {
                              url: this.signIn.url,
                              needs_code: this.signIn.needsCode,
                              ...(this.signIn.userCode
                                  ? { user_code: this.signIn.userCode }
                                  : {}),
                          },
                      }
                    : {}),
            })
            .then(() => {});
    }
}
