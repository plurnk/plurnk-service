// {§text-region} — the package root: validators, Problems and generated types. The schemas
// themselves are published at `./schema/*.json`, never re-exported here as values.
export {
    default as Validator,
    InvalidOperationResultError,
    InvalidProblemDetailsError,
} from "./Validator.ts";
export { default as Problems } from "./Problems.ts";
export { errnoCode, isRecord, isSafeInteger } from "./guards.ts";
export {
    extractMessageId,
    type MessageResource,
    type MessageResourceReceipt,
    type MessageEvidence,
    type ApplicationMessage,
    type ApplicationInboxMessage,
} from "./MessageResource.ts";
export {
    extractW3cTraceContext,
    parseW3cTraceparent,
    sanitizeW3cTracestate,
    type ParsedTraceparent,
    type TraceContextCarrier,
} from "./TraceContext.ts";
export type { ApplicationStream, ApplicationStreamChannel } from "./ApplicationStream.ts";
export {
    isActiveLoopLifecycle,
    lifecycleOfLoopStatus,
    selectSessionLoop,
    type LoopLifecycle,
} from "./LoopLifecycle.ts";
export { excerptOf } from "./Excerpt.ts";
export type { ProblemOptions, ProblemProjectionContext } from "./Problems.ts";
export type {
    OutputSchemaDefinitionValidation,
    SchemaValidationIssue,
    ValidationResult,
} from "./Validator.ts";
export { default as PlurnkParseError } from "./PlurnkParseError.ts";
export { default as PathSyntax } from "./PathSyntax.ts";
export { default as TurnDisposition } from "./TurnDisposition.ts";
export { renderJsonResult } from "./JsonResult.ts";
export { formatJsonDocument } from "./JsonDocument.ts";
export type { JsonReplacer } from "./JsonResult.ts";
export {
    admitBearerRequest,
    admitBrowserOrigin,
    buildCorsHeaders,
    createInsufficientScopeRefusal,
    isLoopbackHost,
    parseScopedRoute,
    requestOrigin,
    resolvePublicOrigin,
} from "./HttpOrigin.ts";
export type {
    BearerAdmission,
    BearerAdmissionOptions,
    BrowserOriginAdmission,
    BrowserOriginOptions,
    CorsHeaderOptions,
    InsufficientScopeOptions,
    InsufficientScopeRefusal,
    RequestHeaders,
    ScopedRouteOptions,
    ScopedRouteParseResult,
} from "./HttpOrigin.ts";
export {
    HOST_EXEC_RUNTIMES,
    NEUTRAL_IDENTITY_SCOPES,
    configuredCapabilityScopes,
    deriveWorkspaceSessionCapabilityScope,
    effectiveWorkspaceFileAccess,
    evaluatePrincipalCapabilities,
    globalFilesAccessCeiling,
    hasAnySessionAccess,
    hasAnyWorkspaceFileGrant,
    hasConfiguredCapabilityScopes,
    hasWorkspaceSessionAccess,
    intersectSessionCapabilityScopes,
    isAllowedFilesOnlyAcpAction,
    isCapabilityNamespaceScope,
    isMalformedCapabilityScope,
    isSessionCapabilitySubset,
    isWorkspaceFullAuthority,
    listGrantedWorkspaceFileCapabilities,
    normalizeSessionCapabilityScope,
    parseCapabilityScope,
    parseStoredSessionCapabilityScope,
    requiredWorkspaceCapabilityForFileAction,
    satisfiesAnyCapabilityScope,
    satisfiesCapabilityScope,
    serializeSessionCapabilityScope,
    sessionAllowsAnyMcpToolOnServer,
    sessionAllowsFiles,
    sessionAllowsHostExec,
    sessionAllowsMcpServer,
    sessionAllowsMcpTool,
    sessionAllowsNet,
    sessionFileAccess,
    sessionNetAccess,
    type CapabilityEvaluationResult,
    type FileAccessLevel,
    type GrantedFileCapability,
    type HostExecRuntime,
    type NetAccessLevel,
    type ParsedCapabilityScope,
    type PrincipalCapabilities,
    type SessionCapabilityNormalizationResult,
    type SessionCapabilityScope,
    type WorkspaceFileAccessLevel,
} from "./Capabilities.ts";
export {
    actorsMatch,
    extractActor,
    extractExteriorActorId,
    formatExteriorActorInput,
    isDefaultExteriorActor,
    normalizeExteriorActorProfiles,
    parseExteriorActor,
    sanitizeActorDisplayName,
    sanitizeActorHandle,
    type ExteriorActor,
    type ExteriorActorInput,
    type ExteriorActorObject,
    type ExteriorActorProfile,
    type ExteriorActorScheme,
} from "./ActorIdentity.ts";
export {
    LOG_ENTRY_KINDS,
    addressOf,
    isLogEntryKind,
    toolKindOf,
    type LogAddressColumns,
    type LogEntryKind,
    type ProposalToolKind,
} from "./LogRow.ts";
export {
    APPLICATION_RUNTIME_STREAM_EVENTS,
    DAEMON_NOTIFICATION_CONTROL_EVENTS,
    DAEMON_NOTIFICATION_EVENTS,
    DAEMON_NOTIFICATION_STREAM_EVENTS,
    isApplicationRuntimeStreamEvent,
    isDaemonNotificationEvent,
    isDaemonNotificationStreamEvent,
    isRuntimeTelemetryNotice,
    matchesNotificationFilter,
    toDaemonControlEnvelope,
    toDaemonNotification,
    type ApplicationRuntimeStreamEvent,
    type ApplicationRuntimeStreamHandler,
    type ApplicationRuntimeStreamPayloadMap,
    type ConfigChangedNotification,
    type DaemonNotification,
    type DaemonNotificationControlEnvelope,
    type DaemonNotificationControlEvent,
    type DaemonNotificationControlPayloadMap,
    type DaemonNotificationEvent,
    type DaemonNotificationPayloadMap,
    type DaemonNotificationStreamEnvelope,
    type DaemonNotificationStreamEvent,
    type FunctionalityChangedNotification,
    type LogEntryNotification,
    type LoopGateSettledNotification,
    type LoopInteractionNotification,
    type LoopPacketNotification,
    type LoopParkedNotification,
    type LoopStartedNotification,
    type NoticeEventNotification,
    type NotificationFilter,
    type NotificationReplayResult,
    type NotificationsResyncPayload,
    type NotificationsSnapshotPayload,
    type ProposalNotification,
    type ReasoningEventNotification,
    type SessionArchivedNotification,
    type SessionCreatedNotification,
    type SessionDeletedNotification,
    type SessionPolicyNotification,
    type SessionRepliedNotification,
    type SessionTitledNotification,
    type ServiceHibernatingNotification,
    type StorageChangedNotification,
    type StreamConcludedNotification,
    type StreamEventNotification,
    type TerminatedNotification,
    type WorkspaceArchivedNotification,
    type WorkspaceCreatedNotification,
    type WorkspaceDeletedNotification,
    type WorkspaceFileChangeEvent,
    type WorkspaceFileChangeSource,
    type WorkspaceFileChangedNotification,
    type WorkspacePreparationNotification,
    type WorkspaceRenamedNotification,
} from "./ApplicationNotifications.ts";
export {
    createWatchState,
    hydrateWatchState,
    projectWatchOverview,
    reduceWatchNotification,
    watchSessionKey,
    type WatchInteraction,
    type WatchProposal,
    type WatchReduceOutcome,
    type WatchSession,
    type WatchState,
    type WatchWorkspace,
} from "./WatchStore.ts";
// {§whitespace-contract} The application port is Node-bound and is its own entry, `@plurnk/plurnk-contracts/port`.
export {
    MCP_WORKSPACE_TRANSPORTS,
    PROJECT_ROOT_CONFINEMENTS,
    SKILL_WORKSPACE_SOURCES,
    expandLearnCommand,
    formatFamilyResult,
    formatFamilyRows,
    formatServiceUpdateReport,
    parseFamilyCommand,
} from "./Application.ts";
export {
    SCHEDULE_ADD_FLAGS,
    SCHEDULE_USAGE,
    extractScheduleProblem,
    formatScheduleInspect,
    formatScheduleStepReceipts,
    tokenizeSlashArgs,
    type ScheduleRunResult,
    type ScheduleStatus,
    type ScheduledStepReceipt,
    type ScheduledToolCall,
} from "./ScheduleCommand.ts";
export {
    FAMILY_SUBCOMMANDS_BY_FAMILY,
    INTERACTIVE_COMMANDS,
    buildPromptBlocks,
    classifyComposerInput,
    completeInteractiveCommand,
    longestCommonPrefix,
} from "./InteractiveCommands.ts";
export {
    BrowserOAuthClient,
    OIDC_BROADCAST_CHANNEL,
    OIDC_GRANT_STORAGE_KEY,
    OIDC_PKCE_STORAGE_KEY,
    OIDC_REFRESH_LOCK_PREFIX,
    SingleFlightRefresh,
    buildAuthorizationServerMetadataUrls,
    discoverAuthorizationServerMetadata,
    discoverProtectedResourceMetadata,
    generatePkcePair,
    isAllowedOAuthUrl,
    normalizeOAuthReturnTo,
    parseJwtExpiresAt,
    parseWwwAuthenticateResourceMetadata,
    resolveTokenExpiresAt,
    selectOAuthBearerToken,
    withOAuthAccessTokenQuery,
    type AuthorizationServerMetadata,
    type BrowserOAuthClientOptions,
    type OAuthCallbackCompletionResult,
    type OAuthLockCoordinator,
    type OAuthPkceTransaction,
    type OAuthStorageLike,
    type OAuthStoredGrant,
    type OAuthUnauthorizedRecoveryResult,
    type PkcePair,
    type ProtectedResourceMetadata,
} from "./OAuthClient.ts";
export {
    flattenConfigSelectOptions,
    formatProblemSummary,
    parseSessionConfigOptions,
    projectSessionStatus,
    rankModelChoices,
    summarizeOperation,
    type FlatConfigSelectOption,
    type ModelChoiceCandidate,
    type OperationSummary,
    type ParsedConfigOption,
    type ParsedSessionConfigOptions,
    type ProjectedSessionStatus,
    type SessionPhase,
    type SessionStatusInput,
} from "./SessionProjection.ts";
export type * from "./InteractiveCommands.ts";
export type * from "./Application.ts";
export type * from "./Functionality.ts";

export { PLURNK_OPS, PROPOSAL_POLICIES, RUNTIME_TAG, INTERNAL_ROW_OPS, isExecution, isExecutionOp, isPlurnkOp, writtenOp, EFFORTS, SESSION_NAME, SKILL_NAME, UNKNOWN_POSITION, MAX_TIMER_MS } from "./types.ts";
export {
    WorkspaceNameError,
    assertWorkspaceName,
    isValidWorkspaceName,
    validateWorkspaceName,
    type WorkspaceNameFailureReason,
    type WorkspaceNameValidation,
} from "./WorkspaceName.ts";
export {
    extractMultiChoices,
    extractPrimaryType,
    extractSingleChoices,
    extractTitledConstChoices,
    parseElicitationSchema,
    resolveLocalSchemaRef,
    type ElicitationFieldKind,
    type ParsedElicitationField,
    type ParsedElicitationSchema,
    type SchemaChoiceOption,
} from "./ElicitationSchema.ts";
export {
    isClientConfigAllowlistWritable,
    isValidClientConfigSelector,
    matchesClientConfigAllowlist,
    parseClientConfigAllowlist,
} from "./ClientConfigAllowlist.ts";
export {
    NotificationsClient,
    buildNotificationsUrl,
    parseSseByteStream,
    type NotificationsClientOptions,
    type NotificationsConnectionState,
    type NotificationsUrlOptions,
    type SseFrame,
} from "./NotificationsClient.ts";
export { MCP_WIRE_TOOL, type McpWireToolDefinition } from "./McpWireTool.ts";
export {
    formatBytes,
    formatStorageBreakdownLine,
    formatStorageReclaimReport,
    formatStorageStatusReport,
    formatStorageUsageLine,
    isStorageQuotaState,
    parseStorageSummary,
    type FormatStorageStatusOptions,
    type StorageSummary,
} from "./StorageFormat.ts";
export { buildMcpResourceUri, resourcePath } from "./McpResourceUri.ts";
export {
    classifyMimetype,
    classifyWithHandler,
    extensionForMimetype,
    isBinaryMimetype,
    mimetypeForExtension,
    stripMimetypeParameters,
    type MimeClassification,
} from "./MimetypeTaxonomy.ts";
export type * from "./types.ts";
export type { ErrorSource, Severity } from "./PlurnkParseError.ts";
