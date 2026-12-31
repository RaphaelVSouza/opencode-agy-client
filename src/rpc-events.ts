/** RPC identity, event names, and payload limits shared by the server plugin and every UI client. */
export const AGY_RPC_ID = "agy-client" as const;

/** Minimum length accepted for a user-supplied Quota Bridge token. */
export const QUOTA_BRIDGE_TOKEN_MIN_LENGTH = 32;

/** Environment variable overrides for the Quota Bridge port and token. */
export const QUOTA_BRIDGE_PORT_ENV = "OPENCODE_AGY_QUOTA_BRIDGE_PORT";
export const QUOTA_BRIDGE_TOKEN_ENV = "OPENCODE_AGY_QUOTA_BRIDGE_TOKEN";

export const AUTH_METHODS = ["", "oauth-personal", "gemini-api-key", "agent-platform"] as const;
export const SETTINGS_ERROR_CODES = ["token_env_locked", "invalid_token", "port_env_locked", "invalid_port", "invalid_auth_method", "invalid_input", "storage_failed"] as const;
export const MCP_TYPES = ["local", "remote", "unknown"] as const;
export const MCP_STATUSES = ["connected", "pending", "disabled", "failed", "needs_auth", "unknown"] as const;
export const BLOCK_KINDS = ["cooldown", "tos_disabled", "none"] as const;
export const SETTINGS_SECTIONS = ["tui", "gui", "updates", "codeMode", "skills", "worktrees", "quotaBridge", "authMethod", "mcpForward"] as const;

export const AGY_RPC_EVENT_TYPES = {
  quotaUpdated: `rpc.${AGY_RPC_ID}.quota_updated`,
  stateChanged: `rpc.${AGY_RPC_ID}.state_changed`,
  sessionReset: `rpc.${AGY_RPC_ID}.session_reset`,
  settingsChanged: `rpc.${AGY_RPC_ID}.settings_changed`,
} as const;
