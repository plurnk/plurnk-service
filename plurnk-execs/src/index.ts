import Discover from "./discover.ts";

// Framework surface
export { default as BaseExecutor } from "./BaseExecutor.ts";
export { default as SubprocessExecutor, ErrorDetail, ERROR_DETAIL_LIMIT, PIPE_DRAIN_MS } from "./SubprocessExecutor.ts";
export { default as SpawnAccounts, SPAWN_USER } from "./SpawnAccount.ts";
export { default as SpawnLauncher, SPAWN_LAUNCHER } from "./SpawnLauncher.ts";
export type { WrappedSpawn } from "./SpawnLauncher.ts";
export { default as Shell } from "./Shell.ts";
export type { ShellChoice } from "./Shell.ts";
export type { SpawnAccount } from "./SpawnAccount.ts";
export { CommandSyntaxError, tokenizeArgv } from "./tokenizeArgv.ts";
export { default as RuntimeTag } from "./RuntimeTag.ts";
export { default as RuntimeInvocation, RuntimeSummary } from "./RuntimeInvocation.ts";
export { default as RuntimeDeclaration } from "./RuntimeDeclaration.ts";
export { default as ToolInputSchema, inlineCode } from "./ToolInputSchema.ts";
export { default as DocFile } from "./DocFile.ts";

// Discovery ({§executor-discovery}). The behavior lives on `Discover`; the
// documented `discover()` entry is its `scan` static, re-exported here so the
// public contract and the consumer's import stay unchanged.
export const discover = Discover.scan;

// Subtractive runtime policy ({§executor-policy}). `discover()` applies it as the
// daemon boot layer; the consumer reuses the same parser for the per-workspace
// client layer — Policy.enabledAcross(tag, [serviceEnv, clientLayer]) — so the
// cascade is byte-identical at both tiers.
export { default as Policy } from "./policy.ts";

// Universal operation-result helpers. Executors return the same result shape as
// schemes; the consuming daemon validates it at the extension boundary.
export { Results } from "@plurnk/plurnk-schemes";
export type { ProblemDetails, SchemeResult } from "@plurnk/plurnk-schemes";
export { renderJsonResult } from "@plurnk/plurnk-contracts";

// Contract types
export type {
    ChannelState,
    ChannelDecl,
    ExecutorMetadata,
    ExecArgs,
    ExecInput,
    ExecPreparation,
    ExecResult,
    Effect,
    RuntimeAvailability,
    RuntimeBodyDecl,
    RuntimeTargetKind,
    RuntimeTargetDecl,
    RuntimeInvocationExample,
    RuntimeInvocation as RuntimeInvocationDecl,
    RuntimeRegisteredTool,
    RuntimeToolRegistry,
    RuntimeSummaryDecl,
    RuntimeDecl,
    RuntimesFunction,
    ExecInfo,
    ExecRegistry,
    Discovery,
    DiscoverOptions,
    SpawnArgs,
    Executor,
    RuntimeRegistration,
    RuntimeRegistrationSeam,
    Notice,
    NoticeLevel,
    ContentOffset,
    LogCoordinate,
} from "./types.ts";

export type {
    ExtensionAttributionContext,
    ExtensionAttributionDeclaration,
    ExtensionAttributionSource,
} from "@plurnk/plurnk-meta";
