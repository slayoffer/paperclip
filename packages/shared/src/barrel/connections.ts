// Barrel part: Apps, connectors, connections, chat channels and MCP setup.
// Re-exports only; the public surface is ./index.ts (SYNA-5827).

export * from "../slack-app-manifest.js";

export {
  composioAppSetupSchema,
  composioAppsRefreshSchema,
  composioAppsSyncSchema,
  composioAppAccountSchema,
  type ComposioAppSetupInput,
  type ComposioAppSetupResult,
  type ComposioAppAccountInput,
  type ComposioAppAccount,
  type ComposioAppSnapshot,
  type ComposioAppSyncState,
  type ComposioAppsResponse,
} from "../composio-app-setup.js";

export {
  CONNECTION_INTENT_AGENT_GUIDANCE,
  CONNECTION_REQUEST_TOOL_DESCRIPTION,
  CONNECTION_RUNTIME_TOOL_NAMES,
  CONNECTIONS_SEARCH_TOOL_DESCRIPTION,
} from "../connection-intent-guidance.js";

export type {
  ConnectionAvailabilityState,
  ConnectionSearchResultItem,
  ConnectionsSearchResult,
  ConnectionRequestResult,
  ConnectionRequiredUserAction,
  ConnectionIntentSetupOptions,
  ConnectionIntentSetupConnection,
  CompleteConnectionIntentInput,
  DeclineConnectionIntentInput,
} from "../types/connection-intent.js";

export {
  connectionsSearchInputSchema,
  connectionRequestInputSchema,
  completeConnectionIntentSchema,
  declineConnectionIntentSchema,
  type ConnectionsSearchInput,
  type ConnectionRequestInput,
  type CompleteConnectionIntent,
  type DeclineConnectionIntent,
} from "../validators/connection-intent.js";

export {
  APP_STORE_DEFINITIONS,
  APP_STORE_HIDDEN_SLUGS,
  CONNECTABLE_APP_DEFINITIONS,
  CONNECTABLE_APP_SLUGS,
  DEFAULT_OWNERSHIP_AVAILABILITY,
  appAcceptsCustomerOAuthClient,
  appSupportsCatalogSetup,
  appSupportsAutomaticOAuth,
  connectionMethodAcceptsCustomerOAuthClient,
  connectionMethodRequiresConfiguration,
  connectionMethodSupportsCatalogSetup,
  connectionMethodSupportsAutomaticOAuth,
  credentialConfigPath,
  connectionCredentialConfigPath,
  getAppDefinitionForUrl,
  getAppStoreDefinition,
  getAvailableConnectionMethod,
  getAvailableConnectionMethods,
  getConnectableAppDefinition,
  getRecommendedConnectionMethod,
  isConnectableAppSlug,
  isAppStoreVisibleSlug,
  listPluginAppDefinitions,
  recommendedDefaultsForApp,
  resolveConnectionMethodServerUrl,
  setPluginAppDefinitions,
} from "../app-definitions.js";

export {
  connectionSourceSlug,
  isPluginAppSlug,
  parsePluginAppSlug,
  pluginAppDefinition,
  pluginAppSlug,
  reviewedToolRisk,
} from "../plugin-apps.js";

export {
  isConnectorFeatureEnabled,
  nativeConnectorRequiresCustomerOAuthApp,
} from "../connector-availability.js";

export { getAppDefinitionForApplicationKey } from "../connector-identity.js";

export {
  connectionSetupStateForApp,
  connectionSetupStateForMethod,
  connectionSetupVerbForApp,
  connectionSetupVerbForMethod,
  type ConnectionSetupState,
} from "../connection-setup-state.js";

export { APP_DEFINITIONS } from "../app-definitions.generated.js";

export * from "../github-connectors.js";

export * from "../asana-connectors.js";

export {
  BLOCKED_MCP_PROVIDERS,
  SELF_SERVE_MCP_CANDIDATES,
  SELF_SERVE_MCP_RESEARCH,
} from "../self-serve-mcp-research.js";

export {
  appDefinitionSchema,
  appDefinitionsSchema,
  connectionMethodDefSchema,
  reviewedToolsSchema,
  pluginMethodToolsSchema,
  PLUGIN_CONNECTOR_TOOL_NAME,
} from "../validators/app-definition.js";

export {
  PLUGIN_CONNECTOR_TOOL_DEFAULT_TIMEOUT_MS,
  PLUGIN_CONNECTOR_TOOL_TIMEOUT_MAX_MS,
  PLUGIN_CONNECTOR_TOOL_TIMEOUT_MIN_MS,
} from "../types/app-definition.js";

export * from "../types/chat-channels.js";

export * from "../types/chat-github.js";

export * from "../validators/chat-github.js";

export * from "../validators/chat-channels.js";

export {
  humanizeConnectionDisplayName,
  connectionDisplaySecondaryHint,
  type HumanizableConnection,
} from "../humanize-connection.js";

export { MCP_CONFIG_HELP_INSTRUCTIONS, MCP_CONFIG_HELP_PROMPT } from "../mcp-config-help-prompt.js";

export {
  MCP_REMOTE_HEADER_LIMITS,
  checkMcpRemoteHeaderName,
  checkMcpRemoteHeaderValue,
  isSafeMcpRemoteHeaderName,
  isSafeMcpRemoteHeaderValue,
  mcpRemoteHeaderNameFromConfigPath,
  mcpRemoteHeaderRejectionMessage,
  type McpRemoteHeaderCheck,
  type McpRemoteHeaderRejection,
} from "../mcp-remote-headers.js";

export {
  checkOAuthEndpointUrl,
  isSafeOAuthEndpointUrl,
  oauthEndpointDisplayHost,
  oauthEndpointUrlRejectionMessage,
  type OAuthEndpointKind,
  type OAuthEndpointUrlCheck,
  type OAuthEndpointUrlOptions,
  type OAuthEndpointUrlRejection,
} from "../oauth-endpoint-url.js";

export * from "../ai-connections.js";

export * from "../ai-connection-router.js";

export * from "../ai-connection-usage.js";

export * from "../types/email.js";

export * from "../validators/email.js";

export {
  configureRailwaySshSchema,
  type ConfigureRailwaySsh,
  type RailwaySshSetup,
} from "../railway-connection.js";

export {
  REMOTE_MCP_CONNECTOR_METHODS,
  isRemoteMcpConnectorId,
  isRemoteMcpConnectorMethod,
  type RemoteMcpConnectorId,
} from "../remote-mcp-connectors.js";

export { isRetiredComposioConnection, RETIRED_COMPOSIO_MESSAGE } from "../retired-composio.js";

export * from "../slack-tools.js";

export { MEMORY_CONNECTOR_IDS, isMemoryConnectorId, type MemoryConnectorId } from "../memory-connectors.js";

export * from "../connection-routing.js";

export * from "../connection-search.js";

export * from "../browser-use.js";

export * from "../public-mcp.js";

export * from "../mcp-setup.js";

export {
  aiConnectionRouterSlug,
  aiConnectionRouterAppDefinition,
  aiConnectionRouterPluginKey,
} from "../ai-connection-router.js";

export {
  isAppAggregator,
  aggregatorManagementUrl,
  aggregatorAppsSyncSchema,
  aggregatorAppsRefreshSchema,
  arcadeDiscoverySetupSchema,
  type AggregatorAppSnapshot,
  type AggregatorAppsResponse,
  type ArcadeDiscoverySetupInput,
} from "../aggregator-apps.js";

export type {
  GitHubAppOwner,
  GitHubAppRegistrationInput,
  GitHubAppCloudState,
  GitHubAppWizardState,
} from "../types/github-app-setup.js";

export type { DotBinding, DotInvitation, DotConnection, DotPairing } from "../dot-invitations.js";

export * from "../muse-protocol.js";

export * from "../muse-invitations.js";

export * from "../mcp-apps.js";
