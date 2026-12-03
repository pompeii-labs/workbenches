import type { ResolvedRunnerConfiguration } from '../models/routing.js';
import type { PreparedRunner } from '../runners/runner.js';
import type { PreparedRuntime } from '../runtimes/contracts.js';

/** A runner-owned login. Submitted codes belong only to the process's input. */
export interface NativeSignIn {
    readonly url: string;
    readonly needsCode: boolean;
    readonly userCode?: string;
    submit(code: string): void;
    readonly done: Promise<void>;
    cancel(): void;
}

export interface NativeSignInRequest {
    runtime: PreparedRuntime;
    runner: Pick<PreparedRunner, 'native'>;
    nativeProvider: string;
    signal?: AbortSignal;
}

export type RunnerSignInDriver = (
    request: NativeSignInRequest
) => Promise<NativeSignIn>;

export type AuthOption =
    | { kind: 'native'; runner: string }
    | { kind: 'key'; provider: string; variable: string };

export interface AuthSelection {
    provider: string;
    nativeProvider: string;
    authenticationMethod?: string;
    method?: string;
    nativeMethod?: string;
}

export type ResolvedAuth = (
    | { kind: 'key'; provider: string; nativeProvider: string; variable: string }
    | {
          kind: 'native';
          provider: string;
          nativeProvider: string;
          authenticationMethod: string;
      }
) & { configuration: ResolvedRunnerConfiguration };
