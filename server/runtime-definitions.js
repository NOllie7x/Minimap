// Single vocabulary shared by the reviewed runtime catalog and profile policy
// validation. Capabilities describe a runtime; requirements describe what a
// profile asks that runtime to provide.
export const capabilityNames = Object.freeze([
  'native_subagents', 'subagent_model_override', 'context_isolation', 'shared_filesystem',
  'supports_mcp', 'supports_function_tools', 'event_stream', 'subagent_event_stream',
  'supports_interrupt', 'supports_resume', 'usage_reporting', 'cost_reporting',
  'streaming', 'permission_config', 'rate_limit', 'mcp_config'
]);

export const PROFILE_CONFIG_VERSION = 2;

export const strictToolNames = Object.freeze([
  'read_file', 'list_files', 'search_files', 'write_file', 'edit_file',
  'run_tests', 'run_command', 'network_request', 'mcp_tool', 'create_artifact'
]);

export const strictOperations = Object.freeze([
  'read_file', 'write_file', 'delete_file', 'execute_command', 'create_artifact',
  'network_request', 'mcp_tool', 'publish', 'deploy', 'push_protected_branch'
]);

export const highRiskOperations = Object.freeze([
  'delete_file', 'publish', 'deploy', 'push_protected_branch'
]);

export const externalSideEffects = Object.freeze([
  'publish', 'deploy', 'push_protected_branch'
]);
