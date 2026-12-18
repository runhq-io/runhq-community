/**
 * Operator tool catalog.
 *
 * - {@link READ_ONLY_TOOLS} (M5): graph + run inspection — `graph_inspect`,
 *   `graph_validate`, `run_history`, `run_inspect`, `run_inspect_node`.
 * - {@link GRAPH_MUTATION_TOOLS} (M6): patch + revert — `propose_graph_patch`,
 *   `apply_graph_patch_safe`, `graph_revert`. Wired only when the M6 service
 *   surfaces (`patchService`, `approvalService`, `auditLogService`,
 *   `requestApprovalCard`) are available on `OperatorServices`.
 * - {@link COOPERATION_TOOLS} (M8): cross-turn cooperation primitives —
 *   `set_active_goal`, `clear_active_goal`, `set_plan`, `update_plan_step`,
 *   `ask_user`. Wired only when the M8 surfaces (`activeGoals`,
 *   `emitActiveGoalChanged`, `plans`, `turns`, `questions`) are available on
 *   `OperatorServices`.
 *
 * Run-control tools (M7) and ad-hoc tools (M9) land in subsequent milestones.
 */
import type { OperatorTool } from './ToolDefinition.js';
import { graphInspect } from './graphInspect.js';
import { graphValidate } from './graphValidate.js';
import { runHistory } from './runHistory.js';
import { runInspect } from './runInspect.js';
import { runInspectNode } from './runInspectNode.js';
import { proposeGraphPatchTool } from './proposeGraphPatch.js';
import { applyGraphPatchSafeTool } from './applyGraphPatchSafe.js';
import { graphRevertTool } from './graphRevert.js';
import { setActiveGoalTool } from './setActiveGoal.js';
import { clearActiveGoalTool } from './clearActiveGoal.js';
import { setPlanTool } from './setPlan.js';
import { updatePlanStepTool } from './updatePlanStep.js';
import { askUserTool } from './askUser.js';

export const READ_ONLY_TOOLS: OperatorTool[] = [
  graphInspect,
  graphValidate,
  runHistory,
  runInspect,
  runInspectNode,
];

export const GRAPH_MUTATION_TOOLS: OperatorTool[] = [
  proposeGraphPatchTool,
  applyGraphPatchSafeTool,
  graphRevertTool,
];

export const COOPERATION_TOOLS: OperatorTool[] = [
  setActiveGoalTool,
  clearActiveGoalTool,
  setPlanTool,
  updatePlanStepTool,
  askUserTool,
];

export {
  graphInspect,
  graphValidate,
  runHistory,
  runInspect,
  runInspectNode,
  proposeGraphPatchTool,
  applyGraphPatchSafeTool,
  graphRevertTool,
  setActiveGoalTool,
  clearActiveGoalTool,
  setPlanTool,
  updatePlanStepTool,
  askUserTool,
};
export type { OperatorTool, OperatorToolContext, OperatorServices, ToolDefinition, ToolResult } from './ToolDefinition.js';
