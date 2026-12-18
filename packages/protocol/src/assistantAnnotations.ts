/**
 * MCP-shaped hints. Codex refuses a tool that declares neither `readOnlyHint`
 * nor `destructiveHint: false`, so every definition carries them — honestly:
 * a read is `READ_TOOL`, anything that changes state is `ACTION_TOOL`.
 */
export interface AssistantToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
}

export const READ_TOOL: AssistantToolAnnotations = { readOnlyHint: true };
export const ACTION_TOOL: AssistantToolAnnotations = { readOnlyHint: false, destructiveHint: false };
