# @plurnk/plurnk-client-kit

DOM-safe, runtime-neutral interactive client toolkit shared across Plurnk's terminal client (`@plurnk/plurnk`), web workbench (`@plurnk/plurnk-web`), and ACPv2 bridge (`@plurnk/plurnk-acp`).

## Surface

- **Interactive commands & composer sigils** — `INTERACTIVE_COMMANDS`, `FAMILY_SUBCOMMANDS_BY_FAMILY`, `completeInteractiveCommand`, `longestCommonPrefix`, `classifyComposerInput`, `buildPromptBlocks`, `expandLearnCommand`.
- **Slash family & schedule translation** — `tokenizeSlashArgs`, `parseFamilyCommand`, `formatFamilyRows`, `formatFamilyResult`, `SCHEDULE_USAGE`, `SCHEDULE_ADD_FLAGS`, `formatScheduleInspect`, `formatScheduleStepReceipts`, `extractScheduleProblem`, `formatServiceUpdateReport`.
- **WatchStore & SSE client** — `createWatchState`, `hydrateWatchState`, `reduceWatchNotification`, `projectWatchOverview`, `watchSessionKey`, `NotificationsClient`, `buildNotificationsUrl`, `parseSseByteStream`.
- **OAuth 2.1 PKCE client (`@plurnk/plurnk-client-kit/oauth`)** — `BrowserOAuthClient`, `SingleFlightRefresh`, `discoverProtectedResourceMetadata`, `discoverAuthorizationServerMetadata`, `generatePkcePair`, `selectOAuthBearerToken`, `normalizeOAuthReturnTo`, `withOAuthAccessTokenQuery`.
- **Session status, config options, elicitation & storage** — `projectSessionStatus`, `summarizeOperation`, `formatProblemSummary`, `flattenConfigSelectOptions`, `parseSessionConfigOptions`, `rankModelChoices`, `parseElicitationSchema`, `parseClientConfigAllowlist`, `formatBytes`, `parseStorageSummary`, `formatStorageStatusReport`, `formatStorageReclaimReport`.

See [SPEC.md](./SPEC.md) for the normative contract.
