import fs from 'node:fs/promises';
import path from 'node:path';
import type { WorkflowNode } from '@runhq/server-protocol';
import type { NodeExecutor, ExecutionContext } from './base.js';
import { resolveString } from '../templating.js';
import { constants as fsConstants } from 'node:fs';
import { resolveSafePath, openVerified } from '../security/pathSandbox.js';

/**
 * Ensure the parent directory of `resolvedPath` exists. Mirrors `mkdir -p`
 * semantics — no-op if the parent already exists, recursively creates
 * missing ancestors otherwise. `resolveSafePath` has already clamped the
 * path inside the sandbox, so this can never `mkdir -p` outside the root.
 *
 * Regression: the design agent emitted a
 * file node with `path = "/app/data/home/blog/{{slug}}.md"` — a path
 * several levels under a directory that didn't exist. `fs.writeFile`
 * threw `ENOENT: no such file or directory`, and the executor agent
 * fumbled through ~6 failed retries (different paths, .gitkeep tricks,
 * adding a terminal `mkdir -p` node into the graph) before finally
 * succeeding at an existing-by-luck location. Every modern file-write API
 * does this auto-creation; making the workflow tool match removes the
 * fumble.
 */
async function ensureParentDir(resolvedPath: string): Promise<void> {
  await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
}
import type { AgentChatPoster } from '../claudeTypes.js';
import type { WorkflowEngine } from '../engine.js';
import type { WorkflowService } from '../service.js';
import type { WorktreeAccessGuard } from '../../services/WorktreeAccessGuard.js';
import {
  assertAgenticLoopCompleted,
  buildAgenticRunArgs,
  buildProvideOutputTool,
  withProvidedOutput,
  resolveAgenticInstructions,
  PROVIDE_OUTPUT_INSTRUCTION,
  type NodeOutputCapture,
} from './agenticBase.js';
import type { AdditionalTool, AgentRunStarter } from '../../agent/types.js';
import type { Tool, ToolResult } from '@runhq/server-runtime';
import type { AgentResolver } from './terminal.js';

type FileNode = Extract<WorkflowNode, { type: 'file' }>;

export type SandboxResolver = (jobId: string) => string;

const MAX_READ_BYTES = 16 * 1024 * 1024;

export interface FileNodeExecutorDeps {
  resolveRoot: SandboxResolver;
  /** Required for agentic mode (non-empty `instructions`). */
  runAgent?: AgentRunStarter;
  /** Required for agentic mode — resolves the AgentLike for the run. */
  resolveAgent?: AgentResolver;
  /**
   * Optional engine reference — when provided, agentic-mode loops register
   * themselves so mid-run chat messages can be injected into the conversation.
   */
  engine?: WorkflowEngine;
  /**
   * Optional workflow service — when provided alongside the engine, agentic
   * loops expose the `modify_workflow` tool.
   */
  workflowService?: WorkflowService;
  /**
   * Optional chat poster — forwarded to AgentRun and to the universal
   * modify_workflow handler.
   */
  chatPoster?: AgentChatPoster;
  /** Typed destructive-op approval store — forwarded to AgentRun for modify_workflow gating. */
  approvalStore?: import('../destructiveOpApproval.js').PendingApprovalStore;
  /**
   * Optional deny-glob guard (Task 12). When wired, every resolved path — in
   * both deterministic mode and the agentic file_* tool handlers — is
   * checked against the owning project's Worktree Access Rules before any
   * fs operation runs. No-op for trusted/native jobs or when rules are
   * disabled; see WorktreeAccessGuard.assertPathAllowed.
   */
  accessGuard?: WorktreeAccessGuard;
}

export class FileNodeExecutor implements NodeExecutor<FileNode> {
  readonly type = 'file' as const;

  constructor(private deps: FileNodeExecutorDeps | SandboxResolver) {}

  /** Normalize legacy single-arg construction (resolveRoot only) vs full deps object. */
  private getResolveRoot(): SandboxResolver {
    if (typeof this.deps === 'function') return this.deps;
    return this.deps.resolveRoot;
  }

  private getRunAgent(): AgentRunStarter | undefined {
    if (typeof this.deps === 'function') return undefined;
    return this.deps.runAgent;
  }

  private getResolveAgent(): AgentResolver | undefined {
    if (typeof this.deps === 'function') return undefined;
    return this.deps.resolveAgent;
  }

  private getEngine(): WorkflowEngine | undefined {
    if (typeof this.deps === 'function') return undefined;
    return this.deps.engine;
  }

  private getWorkflowService(): WorkflowService | undefined {
    if (typeof this.deps === 'function') return undefined;
    return this.deps.workflowService;
  }

  private getChatPoster(): AgentChatPoster | undefined {
    if (typeof this.deps === 'function') return undefined;
    return this.deps.chatPoster;
  }

  private getApprovalStore(): import('../destructiveOpApproval.js').PendingApprovalStore | undefined {
    if (typeof this.deps === 'function') return undefined;
    return this.deps.approvalStore;
  }

  private getAccessGuard(): WorktreeAccessGuard | undefined {
    if (typeof this.deps === 'function') return undefined;
    return this.deps.accessGuard;
  }

  async execute(node: FileNode, exec: ExecutionContext): Promise<unknown> {
    const instructions = resolveAgenticInstructions(((node.data as any).instructions ?? '').trim(), exec);
    const runAgent = this.getRunAgent();
    if (instructions && runAgent) {
      return this.executeAgentic(node, exec, instructions, runAgent);
    }
    return this.executeDeterministic(node, exec);
  }

  // ---------------------------------------------------------------------------
  // Deterministic mode: execute the configured file operation directly.
  // ---------------------------------------------------------------------------

  private async executeDeterministic(node: FileNode, exec: ExecutionContext): Promise<unknown> {
    // Option A (fail closed): the File node does host-process fs ops
    // (unsandboxed → TOCTOU-racy in pure Node), denied for a confined agent —
    // file I/O must go through the race-safe bwrap PTY. No-op for trusted jobs.
    this.getAccessGuard()?.assertFileToolsPermitted(exec.jobId);
    const root = this.getResolveRoot()(exec.jobId);
    const rawPath = resolveString(node.data.path, exec.ctx);
    const resolvedPath = resolveSafePath(root, rawPath);
    this.getAccessGuard()?.assertPathAllowed(exec.jobId, resolvedPath);
    // TOCTOU-safe re-check on the opened inode (a swapped symlink can't redirect
    // the op post-open); no-op for trusted jobs.
    const verify = (real: string): void => this.getAccessGuard()?.assertPathAllowed(exec.jobId, real);

    switch (node.data.op) {
      case 'read': {
        const fh = await openVerified(resolvedPath, 'r', root, verify);
        try {
          const stat = await fh.stat();
          if (stat.size > MAX_READ_BYTES) {
            throw new Error(`file: read size ${stat.size} exceeds ${MAX_READ_BYTES}`);
          }
          return { content: await fh.readFile('utf8') };
        } finally {
          await fh.close();
        }
      }
      case 'write': {
        if (node.data.content === undefined || node.data.content === null) {
          throw new Error('file: write requires content');
        }
        const content = resolveString(node.data.content, exec.ctx);
        await ensureParentDir(resolvedPath);
        const fh = await openVerified(resolvedPath, fsConstants.O_WRONLY | fsConstants.O_CREAT, root, verify);
        try {
          await fh.truncate(0);
          await fh.writeFile(content);
          return { bytes: Buffer.byteLength(content) };
        } finally {
          await fh.close();
        }
      }
      case 'append': {
        if (node.data.content === undefined || node.data.content === null) {
          throw new Error('file: append requires content');
        }
        const content = resolveString(node.data.content, exec.ctx);
        await ensureParentDir(resolvedPath);
        const fh = await openVerified(resolvedPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND, root, verify);
        try {
          await fh.appendFile(content);
          return { bytes: Buffer.byteLength(content) };
        } finally {
          await fh.close();
        }
      }
      case 'delete': {
        await fs.rm(resolvedPath, { force: true, recursive: false });
        return { ok: true };
      }
      case 'list': {
        const entries = await fs.readdir(resolvedPath, { withFileTypes: true });
        // Fix pass (Finding 2): the assertPathAllowed above only checked the
        // LISTED directory itself — without a per-child filter, a
        // deny-globbed `.env` (or a symlink alias resolving to one) still
        // shows up in the listing for an untrusted job. Drop denied
        // children the same way search/find results are filtered.
        const accessGuard = this.getAccessGuard();
        const visible = accessGuard
          ? entries.filter(e => !accessGuard.isDenied(exec.jobId, path.join(resolvedPath, e.name)))
          : entries;
        return { entries: visible.map(e => ({ name: e.name, isDir: e.isDirectory() })) };
      }
      default:
        throw new Error(`file: unknown op "${(node.data as any).op}"`);
    }
  }

  // ---------------------------------------------------------------------------
  // Agentic mode: AgentRun with node-scoped file_* tools sandboxed to the
  // project root. All paths go through resolveSafePath — agent cannot escape.
  // ---------------------------------------------------------------------------

  private async executeAgentic(
    node: FileNode,
    exec: ExecutionContext,
    instructions: string,
    runAgent: AgentRunStarter,
  ): Promise<unknown> {
    const root = this.getResolveRoot()(exec.jobId);

    const resolveAgent = this.getResolveAgent();
    if (!resolveAgent) throw new Error('file: resolveAgent not wired');
    const agent = resolveAgent(exec.jobId, exec.agentId);
    if (!agent) {
      throw new Error(`file: agent ${exec.agentId ?? '(null)'} not found for job ${exec.jobId}`);
    }

    const outputCapture: NodeOutputCapture = { value: null };
    // Deny-glob check (Task 12): every file_* tool resolves its path through
    // resolveSafePath (root-escape guard) and then this closure (deny-glob
    // guard) before touching fs. No-op when no guard is wired or the job
    // isn't an untrusted job with rules enabled.
    const accessGuard = this.getAccessGuard();
    // Option A: every file_* tool op fails closed for a confined agent (use the
    // PTY), then runs the per-path deny-glob check for trusted jobs.
    const check = (abs: string): void => {
      accessGuard?.assertFileToolsPermitted(exec.jobId);
      accessGuard?.assertPathAllowed(exec.jobId, abs);
    };
    // Fix pass (Finding 2): `check` above only guards the LISTED directory
    // itself; `isDeniedChild` filters denied entries (or symlink aliases
    // resolving to one) out of `file_list`'s results the same way the
    // deterministic 'list' op does.
    const isDeniedChild = (abs: string): boolean => accessGuard?.isDenied(exec.jobId, abs) ?? false;
    const additionalTools: AdditionalTool[] = [
      buildFileReadTool(root, check),
      buildFileWriteTool(root, check),
      buildFileAppendTool(root, check),
      buildFileDeleteTool(root, check),
      buildFileListTool(root, check, isDeniedChild),
      buildProvideOutputTool(outputCapture),
    ];

    const workflowService = this.getWorkflowService();
    const engine = this.getEngine();
    const chatPoster = this.getChatPoster();
    const approvalStore = this.getApprovalStore();

    const handle = await runAgent(buildAgenticRunArgs({
      agent, node, exec,
      baseToolPolicyInclude: ['file_read', 'file_write', 'file_append', 'file_delete', 'file_list'],
      nodeScopedTools: additionalTools,
      instructions: instructions + PROVIDE_OUTPUT_INSTRUCTION,
      userMessage: 'Begin. Use the file_* tools to achieve the node\'s purpose, then call `route` when a path condition matches.',
      ...(workflowService !== undefined ? { workflowService } : {}),
      ...(engine !== undefined ? { engine } : {}),
      ...(approvalStore !== undefined ? { approvalStore } : {}),
      ...(chatPoster !== undefined ? { chatPoster } : {}),
    }));

    const result = await handle.result;
    assertAgenticLoopCompleted(result, 'file');

    return withProvidedOutput(
      {
        takenEdgeId: result.takenEdgeId,
        routeReason: result.routeReason ?? null,
        turns: 0,
        tokensConsumed: result.tokensConsumed,
        ...(result.fallback ? { fallback: result.fallback } : {}),
        ...(result.terminalFailure ? { terminalFailure: result.terminalFailure } : {}),
      },
      outputCapture.value,
    );
  }
}

// ---------------------------------------------------------------------------
// Sandbox-scoped file tools. Each handler resolves a path through
// resolveSafePath to ensure the agent can't escape the project root.
// ---------------------------------------------------------------------------

function buildFileReadTool(root: string, check: (abs: string) => void): AdditionalTool {
  const definition: Tool = {
    name: 'file_read',
    description: 'Read the contents of a file within the project sandbox.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Relative path from the project root.' } },
      required: ['path'],
    },
  };
  const handle = async (input: Record<string, unknown>): Promise<ToolResult> => {
    try {
      const rawPath = String(input.path ?? '.');
      const resolved = resolveSafePath(root, rawPath);
      check(resolved);
      const fh = await openVerified(resolved, 'r', root, check);
      try {
        const stat = await fh.stat();
        if (stat.size > MAX_READ_BYTES) {
          return { success: false, error: `read size ${stat.size} exceeds ${MAX_READ_BYTES}` };
        }
        const content = await fh.readFile('utf8');
        const truncated = content.length > 4000 ? content.slice(0, 4000) + '\n...(truncated)' : content;
        return { success: true, output: truncated };
      } finally {
        await fh.close();
      }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  return { definition, handle };
}

function buildFileWriteTool(root: string, check: (abs: string) => void): AdditionalTool {
  const definition: Tool = {
    name: 'file_write',
    description: 'Write content to a file within the project sandbox (creates or overwrites).',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path from the project root.' },
        content: { type: 'string', description: 'Content to write.' },
      },
      required: ['path', 'content'],
    },
  };
  const handle = async (input: Record<string, unknown>): Promise<ToolResult> => {
    try {
      const rawPath = String(input.path ?? '.');
      const resolved = resolveSafePath(root, rawPath);
      check(resolved);
      const content = String(input.content ?? '');
      await ensureParentDir(resolved);
      const fh = await openVerified(resolved, fsConstants.O_WRONLY | fsConstants.O_CREAT, root, check);
      try {
        await fh.truncate(0);
        await fh.writeFile(content);
      } finally {
        await fh.close();
      }
      const bytes = Buffer.byteLength(content);
      return { success: true, output: `wrote ${bytes} bytes to ${rawPath}` };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  return { definition, handle };
}

function buildFileAppendTool(root: string, check: (abs: string) => void): AdditionalTool {
  const definition: Tool = {
    name: 'file_append',
    description: 'Append content to the end of a file within the project sandbox.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path from the project root.' },
        content: { type: 'string', description: 'Content to append.' },
      },
      required: ['path', 'content'],
    },
  };
  const handle = async (input: Record<string, unknown>): Promise<ToolResult> => {
    try {
      const rawPath = String(input.path ?? '.');
      const resolved = resolveSafePath(root, rawPath);
      check(resolved);
      const content = String(input.content ?? '');
      await ensureParentDir(resolved);
      const fh = await openVerified(resolved, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND, root, check);
      try {
        await fh.appendFile(content);
      } finally {
        await fh.close();
      }
      const bytes = Buffer.byteLength(content);
      return { success: true, output: `appended ${bytes} bytes to ${rawPath}` };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  return { definition, handle };
}

function buildFileDeleteTool(root: string, check: (abs: string) => void): AdditionalTool {
  const definition: Tool = {
    name: 'file_delete',
    description: 'Delete a file within the project sandbox.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Relative path from the project root.' } },
      required: ['path'],
    },
  };
  const handle = async (input: Record<string, unknown>): Promise<ToolResult> => {
    try {
      const rawPath = String(input.path ?? '.');
      const resolved = resolveSafePath(root, rawPath);
      check(resolved);
      await fs.rm(resolved, { force: true, recursive: false });
      return { success: true, output: `deleted ${rawPath}` };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  return { definition, handle };
}

function buildFileListTool(
  root: string,
  check: (abs: string) => void,
  isDeniedChild?: (abs: string) => boolean,
): AdditionalTool {
  const definition: Tool = {
    name: 'file_list',
    description: 'List files and directories at a path within the project sandbox.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path from the project root. Use "." for the root.' },
      },
      required: ['path'],
    },
  };
  const handle = async (input: Record<string, unknown>): Promise<ToolResult> => {
    try {
      const rawPath = String(input.path ?? '.');
      const resolved = resolveSafePath(root, rawPath);
      check(resolved);
      const entries = await fs.readdir(resolved, { withFileTypes: true });
      // Fix pass (Finding 2): drop deny-globbed children (or symlink
      // aliases resolving to one) — `check` above only guards `resolved`
      // itself, not its listed children.
      const visible = isDeniedChild
        ? entries.filter(e => !isDeniedChild(path.join(resolved, e.name)))
        : entries;
      const summary = visible.map(e => `${e.isDirectory() ? 'd' : 'f'} ${e.name}`).join('\n');
      return { success: true, output: summary || '(empty directory)' };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  return { definition, handle };
}
