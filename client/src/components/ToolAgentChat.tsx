/**
 * ToolAgentChat - Chat interface for tool-based agent
 *
 * A smart component that connects to the agent store and displays
 * chat messages, tool calls, and results.
 */

import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from './users/crmControls';
import { Send, Square, Bot, Wrench, Terminal, CheckCircle, AlertCircle, Loader2, Play, ArrowUpCircle, ArrowUp, Eye, X, Paperclip, User, Users, Hand, Search, ChevronDown } from 'lucide-react';
import { ChatMarkdown, type ChatAuthor } from './chat/ChatMarkdown';
import { chatProseComponents } from './chat/chatProse';
import { WorkflowEventLine, WorkflowRunGroup, coalesceStepPairs } from './chat/workflowEventRendering';
import { useScrollPinnedToBottom } from './chat/useScrollPinnedToBottom';
import { OperatorPhaseLine, OperatorThinking, type OperatorPhase as OperatorPhaseId } from './chat/operatorRendering';
import { JsonCodeBlock, normalizeMarkdownCodeSource } from './chat/JsonCodeBlock';
import { normalizeJsonCodeFences } from './chat/markdownCodeFences';
import { QuestionsBatchWizard, AnsweredBatchCard } from './chat/QuestionsBatchWizard';
import { useImageContextMenu, type ImageContextMenuTarget } from './chat/ImageContextMenu';
import { AuthedImage, AuthedAudio } from './chat/AuthedMedia';
import { formatCost } from '../utils/formatCost';
import { useTranslation } from 'react-i18next';
import { stripBillingLink, type OutOfCreditFix } from '../lib/outOfCredit';
import { CreditFixButton } from './billing/CreditFixButton';
import { purchasesInApp } from '@runhq/ui/platform/purchases';
import { useAutoGrowTextarea } from '../hooks/useAutoGrowTextarea';
import { useAgentStore, useAgentThinking, useConversationLoading, type AgentChatMessage, type ExecutingTool, type ExecutionStep } from '@runhq/ui';
import { useConnectionStore } from '@runhq/ui';
import { useAppStore } from '@runhq/ui';
import { ActiveGoalBanner } from './operator/ActiveGoalBanner';
import { PlanCard, type PlanSnapshot } from './operator/PlanCard';
import { QuestionCard, type QuestionSnapshot } from './operator/QuestionCard';
import { SummaryPin, type SummarySnapshot } from './operator/SummaryPin';

// ============================================================================
// Types
// ============================================================================

export interface ToolCallMessage {
  id: string;
  type: 'tool_call';
  toolName: string;
  toolInput: Record<string, unknown>;
  timestamp: number;
}

export interface ToolResultMessage {
  id: string;
  type: 'tool_result';
  toolName: string;
  success: boolean;
  output?: string;
  error?: string;
  timestamp: number;
  // Collaboration-specific fields (for ask_coworker)
  coworkerName?: string;
  coworkerJobTitle?: string;
  coworkerResponse?: string;
  coworkerMessage?: string;
  tookOver?: boolean;
  addedToTodo?: boolean;
}

export interface MessageChoiceRequest {
  question?: string;
  options: string[];
  context?: string;
  allowCustom?: boolean;
}

export interface MessageWorkerProposalRequest {
  context?: string;
  workers: Array<{
    name: string;
    jobTitle: string;
    description: string;
    instructions: string;
  }>;
}

export interface MessageCollaborationResult {
  coworkerName: string;
  coworkerJobTitle: string;
  coworkerMessage: string;
  coworkerResponse: string;
  tookOver?: boolean;
  addedToTodo?: boolean;
}

export interface TextMessage {
  id: string;
  type: 'user' | 'agent' | 'thinking' | 'error' | 'workflow_event' | 'operator_phase' | 'operator_thinking' | 'operator_plan' | 'operator_question' | 'operator_summary';
  // Collaboration result (for ask_coworker)
  collaborationResult?: MessageCollaborationResult;
  content: string;
  timestamp: number;
  /**
   * Workflow-event metadata for type === 'workflow_event' rows. Populated
   * from message.metadata on conversation load + WS push.
   */
  workflowEvent?: {
    runId: string;
    nodeId: string | null;
    type: string;
    seq: number | null;
    occurredAt: number;
  };
  /** Pre-translated i18n key + params for type === 'workflow_event'. */
  i18nKey?: string;
  i18nParams?: Record<string, unknown>;
  /** Operator phase metadata for type === 'operator_phase'. */
  operatorPhase?: {
    turnId: string;
    phase: OperatorPhaseId;
    occurredAt: number;
  };
  /** Operator thinking metadata for type === 'operator_thinking'. */
  operatorThinking?: {
    turnId: string;
    totalTokens: number;
  };
  /**
   * Parsed `operator_plan` snapshot for type === 'operator_plan'. The
   * server stores `metadata.planSnapshot` as a JSON string; we parse it
   * once at the conversation-mapping boundary so PlanCard receives a
   * typed object. `undefined` here means parsing failed and the row
   * should fall back to plain-text rendering.
   */
  operatorPlan?: PlanSnapshot;
  /**
   * Parsed `question_card` snapshot for type === 'operator_question'.
   * Mirrors `operatorPlan`: the server stores
   * `metadata.questionSnapshot` as a JSON string and re-emits the row
   * on every status transition (answer/expire). `undefined` here means
   * parsing failed and the row should fall back to plain-text rendering.
   */
  operatorQuestion?: QuestionSnapshot;
  /**
   * Parsed `operator_summary` snapshot for type === 'operator_summary'.
   * The server stores `metadata.summarySnapshot` as a JSON string and
   * re-emits the row whenever the summary text is overwritten (via
   * `markEditedByUser`) or superseded by a fresh auto-compaction.
   * `undefined` here means parsing failed and the row should fall back to
   * plain-text rendering.
   */
  operatorSummary?: SummarySnapshot;
  // Sender info for Discord-style display
  senderName?: string;
  senderId?: string;
  isCurrentUser?: boolean;
  // Tool name if this message is related to a tool call
  toolName?: string;
  toolProvider?: 'anthropic' | 'runhq';
  toolInput?: Record<string, unknown>;
  toolResult?: {
    success: boolean;
    output?: string;
    error?: string;
    exitCode?: number;
    summary?: string;
    completed?: boolean;
  };
  // Choice request - renders clickable option buttons
  choiceRequest?: MessageChoiceRequest;
  // Multi-question wizard batch — rendered by QuestionsBatchWizard
  questionsBatch?: {
    batchId: string;
    questions: Array<{
      id: string;
      text: string;
      options?: string[];
      multiSelect?: boolean;
    }>;
  };
  // Worker proposal request - renders multi-select interface for worker creation
  workerProposalRequest?: MessageWorkerProposalRequest;
  // Usage limit info - renders with "Upgrade" button
  usageLimitInfo?: {
    code?: 'INSUFFICIENT_CREDITS' | 'PAYMENT_PAST_DUE' | 'NO_SUBSCRIPTION' | 'PLATFORM_CREDITS_EXHAUSTED';
    balanceCents?: number;
    plan?: string;
    hasPaymentMethod?: boolean;
    /** ISO-8601 timestamp when the current billing period ends */
    periodEnd?: string;
    /**
     * ISO-8601: when the credit grace period ends — the workspace itself is
     * suspended after this. Null/absent = no clock running.
     */
    graceEndsAt?: string | null;
    /** What fixes it: the card's button. */
    fix?: 'add_credit' | 'update_card' | 'add_card' | 'raise_limit' | 'wait_for_refill' | null;
    // Legacy/compat
    currentUsage?: number;
    limit?: number;
    upgradeOptions?: string[];
  };
  // Cost of this AI response in cents
  costCents?: number;
  // Token counts for this response
  inputTokens?: number;
  outputTokens?: number;
  // Transient blob URL for optimistic image display
  imageUrl?: string;
}

export type ChatMessage = ToolCallMessage | ToolResultMessage | TextMessage;

export interface ToolAgentChatProps {
  agentId: string;
  filesId?: string; // ID for file operations (defaults to agentId)
  onOpenSettings?: (section?: string) => void;
  /**
   * When provided, overrides the default send behaviour. Called with the
   * trimmed message text. Should throw (or return a rejected promise) to
   * abort the send; the component will not clear the input in that case.
   */
  customSendHandler?: (text: string) => Promise<void>;
}

// IMPORTANT: React 18 + useSyncExternalStore (used by Zustand) requires selector snapshots
// to be referentially stable between reads. Never return a fresh `[]` from a selector.
const EMPTY_EXECUTING_TOOLS: ExecutingTool[] = [];
const EMPTY_CONVERSATION: AgentChatMessage[] = [];

// ============================================================================
// Stable Markdown Components (defined outside render to prevent re-creation)
// ============================================================================

// These components are defined outside the render function to maintain stable references.
// ReactMarkdown will re-render everything if component references change.

// Image lightbox state - module-level so markdown img components can trigger it
let _setLightboxSrc: ((src: string | null) => void) | null = null;

// Image context menu state - module-level so markdown img components can trigger it.
// `src` is the displayable URL (blob for authed media); `originalSrc` is the
// server URL when they differ — used for location/path-based actions (Delete).
let _setImageCtxMenu: ((menu: ImageContextMenuTarget | null) => void) | null = null;

function getSingleMarkdownChild(children: React.ReactNode): React.ReactElement<{ className?: string; children?: React.ReactNode }> | null {
  const childArray = React.Children.toArray(children);
  if (childArray.length !== 1) return null;
  const child = childArray[0];
  return React.isValidElement<{ className?: string; children?: React.ReactNode }>(child) ? child : null;
}

function isJsonCodeElement(element: React.ReactElement<{ className?: string }>): boolean {
  return /\blanguage-json\b/.test(element.props.className ?? '');
}

// This is the compact chat of a side panel, so the body is a step below the
// full-pane `CHAT_PROSE_TYPE` / `CHAT_MESSAGE_TYPE` — but set for paragraphs,
// not the 13px-on-1.375 label setting it used to be, and in the same two
// voices: the model in the serif, people (and errors, which are the app
// talking) in the sans. The shared components scale in `em`, so they follow
// these sizes. The message type is the wrapper's; the prose type is set on
// the model's markdown alone.
const COMPACT_PROSE_TYPE = 'font-reading-serif text-[14px] leading-[1.5]';
const COMPACT_MESSAGE_TYPE = 'font-reading text-[13px] leading-[1.5]';

// The shared chat typography (see `chat/chatProse`), plus what only this
// panel does with a message: JSON blocks get their viewer, and pictures go
// through the authenticated loader and this panel's lightbox.
const markdownComponents = {
  ...chatProseComponents,
  pre: ({ children }: { children?: React.ReactNode }) => {
    const child = getSingleMarkdownChild(children);
    if (child && isJsonCodeElement(child)) {
      return <JsonCodeBlock source={normalizeMarkdownCodeSource(child.props.children)} />;
    }
    const ProsePre = chatProseComponents.pre;
    return <ProsePre>{children}</ProsePre>;
  },
  // AuthedImage fetches `/api/agents/:id/files/raw` sources through the
  // authenticated API client — a bare <img> can't send the Bearer header the
  // endpoint requires, so chat images 401'd and silently hid themselves.
  img: (props: { [key: string]: unknown; children?: React.ReactNode }) => {
    const src = props.src as string | undefined;
    if (!src) return null;
    return (
      <AuthedImage
        src={src}
        alt={(props.alt as string) || 'Attached image'}
        className="max-w-xs max-h-48 rounded-lg my-2 cursor-pointer hover:opacity-90 transition-opacity"
        onOpen={(displaySrc) => _setLightboxSrc?.(displaySrc)}
        onContextMenu={(e, displaySrc) => {
          e.preventDefault();
          _setImageCtxMenu?.({
            x: e.clientX,
            y: e.clientY,
            src: displaySrc,
            originalSrc: displaySrc === src ? undefined : src,
          });
        }}
      />
    );
  },
};

// ============================================================================
// Tool Icon Helper
// ============================================================================

function getToolIcon(toolName: string) {
  if (toolName.startsWith('terminal_')) return <Terminal className="w-4 h-4" />;
  if (toolName === 'ask_user') return <User className="w-4 h-4" />;
  if (toolName === 'ask_coworker') return <Users className="w-4 h-4" />;
  if (toolName === 'task_complete') return <CheckCircle className="w-4 h-4" />;
  if (toolName === 'web_search') return <Search className="w-4 h-4" />;
  return <Wrench className="w-4 h-4" />;
}

function formatToolInput(input: Record<string, unknown>): string {
  const entries = Object.entries(input);
  if (entries.length === 0) return '';
  if (entries.length === 1) {
    const [, value] = entries[0];
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  return entries.map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ');
}

/** One-line summary of what a tool did, given its name + input + result */
function summarizeToolActivity(
  toolName: string,
  input?: Record<string, unknown>,
  result?: TextMessage['toolResult'],
): string | null {
  const parts: string[] = [];

  // Input summary
  if (input) {
    if (toolName.startsWith('terminal_')) {
      if (input.command) parts.push(`$ ${String(input.command).length > 60 ? String(input.command).slice(0, 60) + '…' : input.command}`);
      if (input.data) parts.push(`> ${String(input.data).length > 60 ? String(input.data).slice(0, 60) + '…' : input.data}`);
    } else if (toolName === 'web_search') {
      if (input.query) parts.push(`"${input.query}"`);
    } else if (toolName === 'task_complete') {
      if (input.summary) parts.push(String(input.summary).slice(0, 80));
    }
  }

  // Result summary
  if (result) {
    if (result.exitCode !== undefined) parts.push(`exit ${result.exitCode}`);
    if (result.output) {
      const trimmed = result.output.trim();
      if (trimmed.length > 0 && trimmed.length <= 80) parts.push(trimmed);
      else if (trimmed.length > 80) parts.push(trimmed.slice(0, 80) + '…');
    }
    if (result.error) parts.push(`err: ${result.error.slice(0, 60)}`);
    if (!result.success && !result.error) parts.push('failed');
  }

  return parts.length > 0 ? parts.join(' | ') : null;
}

// ============================================================================
// Memoized Input Component (prevents re-render when conversation updates)
// ============================================================================

interface ChatInputProps {
  value: string;
  onChange: (value: string) => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
  onSend: () => void;
  onStop?: () => void;
  onResume?: () => void;
  placeholder: string;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  pastedImage: string | null;
  onImagePaste: (imageBase64: string) => void;
  onImageRemove: () => void;
  canSend: boolean;
  isRunning: boolean;
  isWaiting: boolean;
}

const ChatInput = React.memo<ChatInputProps>(({
  value, onChange, onKeyDown, onSend, onStop, onResume, placeholder, textareaRef,
  pastedImage, onImagePaste, onImageRemove, canSend, isRunning, isWaiting
}) => {
  useAutoGrowTextarea(textareaRef, value);

  // Handle paste event to capture images
  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;

    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        const file = item.getAsFile();
        if (file) {
          const reader = new FileReader();
          reader.onload = (event) => {
            const base64 = event.target?.result as string;
            const base64Data = base64.split(',')[1];
            onImagePaste(base64Data);
          };
          reader.readAsDataURL(file);
        }
        break;
      }
    }
  }, [onImagePaste]);

  const fileInputId = useMemo(() => `image-upload-${Math.random().toString(36).slice(2)}`, []);

  const handleFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (event) => {
        const base64 = event.target?.result as string;
        const base64Data = base64.split(',')[1];
        onImagePaste(base64Data);
      };
      reader.readAsDataURL(file);
    }
    e.target.value = '';
  }, [onImagePaste]);

  // Handle click on container to focus textarea (unless clicking on interactive elements)
  const handleContainerClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    // Don't focus if clicking on a button or input
    const target = e.target as HTMLElement;
    if (target.tagName === 'BUTTON' || target.tagName === 'INPUT' || target.closest('button') || target.closest('input')) {
      return;
    }
    textareaRef.current?.focus();
  }, [textareaRef]);

  return (
    <div
      className="cursor-text rounded-xl border border-slate-600 bg-slate-800 transition-colors focus-within:border-blue-300"
      onClick={handleContainerClick}
    >
      {/* Image preview - shown above textarea when image attached */}
      {pastedImage && (
        <div className="p-3 pb-0">
          <div className="relative inline-block">
            <img
              src={`data:image/png;base64,${pastedImage}`}
              alt="Attached image"
              className="max-h-24 rounded-lg border border-slate-600"
            />
            <button
              onClick={onImageRemove}
              className="absolute -top-1 -right-1 p-0.5 bg-red-300 hover:bg-red-200 text-slate-950 rounded-full transition-colors"
              title="Remove image"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        </div>
      )}

      {/* Textarea */}
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={handlePaste}
        onFocus={() => setTimeout(() => textareaRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }), 300)}
        placeholder={pastedImage ? 'Add a message about this image...' : placeholder}
        className="max-h-[150px] w-full resize-none border-none bg-transparent px-3.5 py-3 text-sm text-slate-100 placeholder-slate-500 outline-none focus:outline-none focus:ring-0"
        style={{ outline: 'none', boxShadow: 'none' }}
        rows={1}
      />

      {/* Toolbar row */}
      <div className="flex items-center justify-between px-2 pb-2">
        {/* Left side - attachment */}
        <div className="flex items-center gap-1">
          <input
            type="file"
            accept="image/*"
            className="hidden"
            id={fileInputId}
            onChange={handleFileSelect}
          />
          <button
            onClick={() => document.getElementById(fileInputId)?.click()}
            className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-700 rounded-lg transition-colors"
            title="Attach image"
          >
            <Paperclip className="w-4 h-4" />
          </button>
        </div>

        {/* Right side - action buttons */}
        <div className="flex items-center gap-1">
          {isRunning && onStop && (
            <button
              onClick={onStop}
              className="rounded-lg p-1.5 text-rose-300 transition-colors hover:bg-slate-700/60 hover:text-rose-200"
              title="Stop agent"
            >
              <Square className="w-4 h-4" />
            </button>
          )}
          {isWaiting && onResume && (
            <button
              onClick={onResume}
              className="rounded-lg p-1.5 text-emerald-300 transition-colors hover:bg-slate-700/60 hover:text-emerald-200"
              title="Resume agent"
            >
              <Play className="w-4 h-4" />
            </button>
          )}
          <button
            onClick={onSend}
            disabled={!canSend}
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-300 text-slate-950 transition-colors hover:bg-blue-200 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400"
            title={isRunning ? "Queue message" : isWaiting ? "Send and resume" : "Send message"}
          >
            <ArrowUp className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
});

ChatInput.displayName = 'ChatInput';

// ============================================================================
// Message Components
// ============================================================================

const ToolCallBubble = React.memo<{ message: ToolCallMessage }>(({ message }) => (
  <div className="flex items-start gap-2.5 rounded-lg border border-slate-700 bg-slate-800/60 p-2.5">
    <div className="flex-shrink-0 rounded-md bg-slate-700/60 p-1.5 text-slate-300">
      {getToolIcon(message.toolName)}
    </div>
    <div className="min-w-0 flex-1">
      <div className="text-sm font-medium text-slate-100">
        {message.toolName.replace(/_/g, ' ')}
      </div>
      <div className="truncate text-xs text-slate-400">
        {formatToolInput(message.toolInput)}
      </div>
    </div>
  </div>
));
ToolCallBubble.displayName = 'ToolCallBubble';

const ToolResultBubble = React.memo<{ message: ToolResultMessage }>(({ message }) => (
  <div className={`flex items-start gap-2.5 rounded-lg border p-2.5 ${
    message.success ? 'border-slate-700 bg-slate-800/60' : 'border-rose-400/30 bg-rose-400/10'
  }`}>
    <div className="flex-shrink-0 p-1">
      {message.success
        ? <CheckCircle className="h-4 w-4 text-emerald-300" />
        : <AlertCircle className="h-4 w-4 text-rose-300" />}
    </div>
    <div className="min-w-0 flex-1">
      <div className={`text-sm font-medium ${message.success ? 'text-slate-100' : 'text-rose-200'}`}>
        {message.success ? 'Success' : 'Failed'}
      </div>
      {message.output && (
        <div className="truncate text-xs text-slate-400">
          {message.output}
        </div>
      )}
      {message.error && (
        <div className="text-xs text-rose-300">
          {message.error}
        </div>
      )}
    </div>
  </div>
));
ToolResultBubble.displayName = 'ToolResultBubble';

// Collaboration result bubble - shown when ask_coworker returns
interface CollaborationResultBubbleProps {
  coworkerName: string;
  coworkerJobTitle: string;
  message: string;
  response: string;
  tookOver?: boolean;
  addedToTodo?: boolean;
}

const CollaborationResultBubble = React.memo<CollaborationResultBubbleProps>(({
  coworkerName,
  coworkerJobTitle,
  message,
  response,
  tookOver,
}) => (
  <div className="border border-slate-600 rounded-lg overflow-hidden my-2">
    <div className="px-3 py-2 bg-slate-700/50 border-b border-slate-600 flex items-center gap-2">
      <Users className="h-4 w-4 text-blue-300" />
      <span className="text-sm font-medium text-slate-200">
        {coworkerJobTitle}
      </span>
      <span className="text-xs text-slate-400">({coworkerName})</span>
      {tookOver && (
        <span className="ml-auto rounded-full bg-emerald-400/15 px-2 py-0.5 text-xs text-emerald-300">
          Taking over task
        </span>
      )}
    </div>
    <div className="px-3 py-2 text-sm">
      <div className="text-slate-400 text-xs mb-1">Asked:</div>
      <div className="text-slate-300 mb-3 whitespace-pre-wrap">{message}</div>
      <div className="text-slate-400 text-xs mb-1">Response:</div>
      <div className="text-slate-200 whitespace-pre-wrap">{response}</div>
    </div>
  </div>
));
CollaborationResultBubble.displayName = 'CollaborationResultBubble';

export interface TextBubbleProps {
  message: TextMessage;
  showHeader: boolean; // Discord-style: show avatar+name only for first message in group
  agentId?: string; // For opening links in in-app browser
  filesId?: string; // ID for file operations (defaults to agentId)
  serverUrl?: string | null; // For constructing media URLs
  onChoiceSelect?: (choice: string) => void;
  /**
   * Called when the user submits a multi-question wizard batch.
   * Receives the batchId and the key/value answers map.
   */
  onQuestionsBatchSubmit?: (batchId: string, answers: Record<string, string | string[]>) => void;
  onWorkerProposalSubmit?: (selectedWorkers: Array<{ name: string; jobTitle: string; description: string; instructions: string }>) => void;
  onUpgradeClick?: () => void;
}

/**
 * Process citation tags from Claude's web search responses
 * Extracts URLs from Sources section and converts citations to markdown links
 * Format: <cite index="1-2,3-4">content</cite> → [content](url)
 */
function processCitations(content: string): string {
  if (!content) return content;

  // First, extract source URLs from the Sources/References section
  // Look for patterns like "- [Title](url)" or "1. [Title](url)" or just URLs
  const sourceUrls: Map<string, string> = new Map();

  // Match markdown links in Sources section: [Title](url)
  const sourceSectionMatch = content.match(/(?:Sources|References):?\s*([\s\S]*?)(?=\n\n[A-Z]|\n##|\z)/i);
  if (sourceSectionMatch) {
    const sourcesText = sourceSectionMatch[1];
    // Extract [text](url) patterns
    const linkMatches = sourcesText.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g);
    let index = 1;
    for (const match of linkMatches) {
      sourceUrls.set(String(index), match[2]);
      index++;
    }
    // Also try to match plain URLs with numbers: "1. https://..."
    const numberedUrls = sourcesText.matchAll(/(\d+)[\.\)]\s*(https?:\/\/\S+)/g);
    for (const match of numberedUrls) {
      sourceUrls.set(match[1], match[2]);
    }
  }

  // Now replace cite tags with markdown links or just clean text
  return content.replace(
    /<cite\s+index="([^"]*)">([\s\S]*?)<\/cite>/gi,
    (_, indexStr, text) => {
      // Extract first source index (format: "1-2,3-4" → "1")
      const firstIndex = indexStr.split(/[-,]/)[0];
      const url = sourceUrls.get(firstIndex);

      if (url) {
        // Convert to markdown link
        return `[${text}](${url})`;
      }
      // No URL found, just return the text with a subtle marker
      return `${text}`;
    }
  );
}

/**
 * Process media attachment markers in message content.
 * Converts [attached-media:path] and legacy [User attached an image: path] markers
 * into markdown image syntax or audio placeholders.
 */
function processMediaAttachments(content: string, serverUrl: string | null, agentId: string): string {
  if (!content) return content;
  if (!serverUrl) {
    // Strip markers to avoid showing raw [attached-media:...] text while serverUrl loads
    return content.replace(/\[attached-media:[^\]]+\]/g, '').replace(/\[User attached an image:[^\]]+\]/g, '').trim();
  }

  const imageExts = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'];
  const audioExts = ['.mp3', '.wav', '.ogg', '.m4a', '.webm'];

  // Match new format: [attached-media:relative/path]
  content = content.replace(
    /\[attached-media:([^\]]+)\]/g,
    (_, relativePath: string) => {
      const url = `${serverUrl}/api/agents/${agentId}/files/raw?path=${encodeURIComponent(relativePath)}`;
      const ext = relativePath.substring(relativePath.lastIndexOf('.')).toLowerCase();
      if (audioExts.includes(ext)) {
        return `<audio-attachment:${url}>`;
      }
      return `![Attached image](${url})`;
    }
  );

  // Match legacy format: [User attached an image: /absolute/path/.../agents/{agentId}/relative/path]
  content = content.replace(
    /\[User attached an image:\s*([^\]]+)\]/g,
    (_, absolutePath: string) => {
      // Extract relative portion after /agents/{agentId}/
      const agentPrefix = `/agents/${agentId}/`;
      const idx = absolutePath.indexOf(agentPrefix);
      const relativePath = idx !== -1 ? absolutePath.substring(idx + agentPrefix.length) : absolutePath;
      const url = `${serverUrl}/api/agents/${agentId}/files/raw?path=${encodeURIComponent(relativePath)}`;
      return `![Attached image](${url})`;
    }
  );

  // Render task-attachment images the server injects into the kickoff prompt
  // (TaskExecutionContextService.renderAttachmentLines), which arrive as a
  // vertical bullet list of bare absolute paths under "## Attachments":
  //   - <dataDir>/todo/uploads/img-1700000000000-abc.png
  // Each is materialized into the workspace server's {dataDir}/todo/uploads/ and
  // served (same endpoint TodoView uses) at /api/todos/uploads/:filename.
  //
  // Collapse each run of consecutive attachment lines into a single
  // <image-gallery:url1|url2|…> token so the renderer can lay them out as a
  // compact, horizontally-wrapping thumbnail row instead of a tall stack — and
  // so the user no longer has to open the originating task to view them.
  content = content.replace(
    /(?:^[ \t]*(?:[-*][ \t]+)?\/\S*\/todo\/uploads\/[A-Za-z0-9._-]+\.(?:png|jpe?g|gif|webp)[ \t]*\r?\n?)+/gim,
    (block: string) => {
      const urls: string[] = [];
      for (const line of block.split('\n')) {
        const m = line.match(/\/todo\/uploads\/([A-Za-z0-9._-]+\.(?:png|jpe?g|gif|webp))/i);
        if (m) urls.push(`${serverUrl}/api/todos/uploads/${m[1]}`);
      }
      return urls.length ? `\n<image-gallery:${urls.join('|')}>\n` : block;
    },
  );
  // Any remaining inline mention in prose (not on its own line) → single image.
  content = content.replace(
    /(^|[\s(])(\/\S*\/todo\/uploads\/([A-Za-z0-9._-]+\.(?:png|jpe?g|gif|webp)))\b/gi,
    (_full, lead: string, _path: string, filename: string) =>
      `${lead}![Attached image](${serverUrl}/api/todos/uploads/${filename})`,
  );

  return content;
}

// Format timestamp for Discord-style display
function formatMessageTime(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const isToday = date.toDateString() === now.toDateString();

  if (isToday) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  // For older messages, show date too
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' +
    date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatUsd(cents: number): string {
  const dollars = cents / 100;
  return dollars.toLocaleString(undefined, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** A grace-period deadline, with the time — a 24-hour clock is meaningless to the day. */
function formatGraceDeadline(d: Date): string {
  return d.toLocaleString(undefined, { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

interface UsageLimitDetailsProps {
  info: NonNullable<TextMessage['usageLimitInfo']>;
  /** The refusal's own sentence — the card's body when the BE named a fix. */
  message?: string;
  onUpgradeClick?: () => void;
}

/**
 * The fix an out-of-credit refusal names, when
 * it is one: the card then says the BE's sentence and offers that one button.
 * Past-due, no-plan and platform refusals keep their own cards.
 */
function outOfCreditFixOf(info: TextMessage['usageLimitInfo']): OutOfCreditFix | null {
  if (!info?.fix) return null;
  if (info.code === 'PAYMENT_PAST_DUE' || info.code === 'NO_SUBSCRIPTION' || info.code === 'PLATFORM_CREDITS_EXHAUSTED') return null;
  return info.fix;
}

const UsageLimitDetails = React.memo<UsageLimitDetailsProps>(({ info, message, onUpgradeClick }) => {
  const { t } = useTranslation('settings');
  const code = info.code;
  const creditFix = outOfCreditFixOf(info);
  // The Mac App Store build sells nothing: the card states what happened, with
  // no price, no way to buy and no button (its CreditFixButton renders nothing).
  const sells = purchasesInApp();
  if (creditFix) {
    // The backend's sentence names the fix ("add credit in Settings › Billing"): not in that build.
    const sentence = message && sells ? stripBillingLink(message) : '';
    return (
      <div className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-sm">
        <div className="font-medium text-amber-200">{t('creditOutTitle')}</div>
        {sentence && <div className="mt-0.5 text-amber-100/80">{sentence}</div>}
        <div className="mt-2.5 text-amber-200">
          <CreditFixButton fix={creditFix} className={PRIMARY_BUTTON} onOpenBilling={onUpgradeClick} />
        </div>
      </div>
    );
  }
  // The platform's upstream AI account ran dry — not this workspace's
  // balance. Billing figures and an upgrade button would send the owner to
  // fix a balance that is fine, so the card explains and offers no action.
  if (code === 'PLATFORM_CREDITS_EXHAUSTED') {
    return (
      <div className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-sm">
        <div className="font-medium text-amber-200">AI service temporarily unavailable</div>
        <div className="mt-0.5 text-amber-100/80">
          The platform is out of AI credits — this is not your workspace balance. Please contact support.
        </div>
      </div>
    );
  }
  const hasBalance = typeof info.balanceCents === 'number';
  const plan = info.plan;
  const isFreePlan = plan === 'free';
  // The grace clock, when one is running (balance hit zero). Past its end the
  // BE has suspended the workspace — say so, rather than "paused".
  const graceEndsAt = info.graceEndsAt ? new Date(info.graceEndsAt) : null;
  const graceEnd = graceEndsAt && !Number.isNaN(graceEndsAt.getTime()) ? graceEndsAt : null;
  // A PAID plan's allowance is reset by its next paid invoice, at the end of
  // the current period. The free plan's credit is one-time — never say
  // "renews" there.
  const periodEndsAt = info.periodEnd ? new Date(info.periodEnd) : null;
  const renewsAt =
    !isFreePlan && plan && periodEndsAt && !Number.isNaN(periodEndsAt.getTime()) && periodEndsAt.getTime() > Date.now()
      ? periodEndsAt
      : null;

  // Headline / subtitle tailored to the reason the request was blocked.
  let headline: string;
  let subtitle: string | null = null;
  if (!sells) {
    headline = code === 'PAYMENT_PAST_DUE' ? 'Payment past due'
      : isFreePlan ? "RunHQ AI isn't on Free"
      : code === 'NO_SUBSCRIPTION' ? 'No plan'
        : hasBalance && info.balanceCents! <= 0 ? 'Out of credits' : 'Credit limit reached';
    if (graceEnd && graceEnd.getTime() > Date.now()) {
      subtitle = `Your agent is paused. This workspace stays available until ${formatGraceDeadline(graceEnd)}, then it is suspended.`;
    } else if (graceEnd) {
      subtitle = 'Your agent is paused and this workspace has been suspended.';
    } else {
      subtitle = 'Your agent is paused.';
    }
  } else if (code === 'PAYMENT_PAST_DUE') {
    headline = 'Payment past due';
    subtitle = info.hasPaymentMethod
      ? 'Your last charge failed. Update your payment method to resume.'
      : 'Your subscription is past due. Update billing to resume.';
  } else if (code === 'NO_SUBSCRIPTION') {
    // RunHQ Free has no RunHQ AI (no `hostedAi` entitlement): its coders run on the member's own sign-in.
    headline = isFreePlan ? "RunHQ AI isn't on Free" : 'No active subscription';
    subtitle = 'Choose a plan to start using agents.';
  } else {
    headline = hasBalance && info.balanceCents! <= 0 ? 'Out of credits' : 'Credit limit reached';
    // No refill is ever promised here: the free plan's $5 is one-time, and no
    // plan tops the balance up on a schedule. What IS true is the grace clock.
    if (graceEnd && graceEnd.getTime() > Date.now()) {
      subtitle =
        `Your agent is paused. This workspace stays available until ${formatGraceDeadline(graceEnd)}; ` +
        'after that it will be suspended until you subscribe or add credits.';
    } else if (graceEnd) {
      subtitle = 'Your agent is paused and this workspace has been suspended. Subscribe or add credits to restore it.';
    } else if (isFreePlan) {
      subtitle = "RunHQ AI isn't on Free. Choose a plan in Settings › Billing.";
    } else {
      subtitle = 'Add credits or upgrade to continue.';
    }
    if (renewsAt) {
      subtitle += ` Your plan allowance renews with your next payment on ${formatGraceDeadline(renewsAt)}.`;
    }
  }

  const buttonLabel =
    code === 'PAYMENT_PAST_DUE' ? 'Update Billing' :
    code === 'NO_SUBSCRIPTION' ? 'Choose a Plan' :
    'Add Credits';

  return (
    <div className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-sm">
      <div className="font-medium text-amber-200">{headline}</div>
      {subtitle && <div className="mt-0.5 text-amber-100/80">{subtitle}</div>}
      {(hasBalance || plan) && (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs text-amber-100/90">
          {hasBalance && (
            <>
              <dt className="text-amber-200/70">Balance</dt>
              <dd className="font-mono">{formatUsd(info.balanceCents!)}</dd>
            </>
          )}
          {plan && (
            <>
              <dt className="text-amber-200/70">Plan</dt>
              <dd className="capitalize">{plan}</dd>
            </>
          )}
        </dl>
      )}
      {onUpgradeClick && sells && (
        <button
          onClick={onUpgradeClick}
          className={`mt-2.5 ${PRIMARY_BUTTON}`}
        >
          <ArrowUpCircle className="h-4 w-4" />
          {buttonLabel}
        </button>
      )}
    </div>
  );
});
UsageLimitDetails.displayName = 'UsageLimitDetails';

export const TextBubble = React.memo<TextBubbleProps>(({ message, showHeader, agentId, filesId, serverUrl, onChoiceSelect, onQuestionsBatchSubmit, onWorkerProposalSubmit, onUpgradeClick }) => {
  const isUser = message.type === 'user';
  // Newline handling differs by author: a person means a newline as a new
  // line, a model emits real CommonMark. See `ChatMarkdown`.
  const authored: ChatAuthor = isUser ? 'human' : 'model';
  const isThinking = message.type === 'thinking';
  const isError = message.type === 'error';
  // The model's words in the serif; a person's, and an error (the app
  // talking), stay in the wrapper's sans. Only the markdown takes the serif,
  // so the cards a message carries (questions, proposals) stay app chrome.
  const markdownType = authored === 'model' && !isError ? `${COMPACT_PROSE_TYPE} text-slate-200` : undefined;
  const hasChoiceRequest = !!message.choiceRequest;
  const hasQuestionsBatch = !!message.questionsBatch;
  const hasWorkerProposalRequest = !!message.workerProposalRequest;
  // Track whether this wizard batch has been submitted (collapses to static card).
  const [wizardSubmitted, setWizardSubmitted] = useState<Record<string, string | string[]> | null>(null);
  // Track whether this wizard batch has been abandoned via "Discuss in chat instead".
  const [wizardAbandoned, setWizardAbandoned] = useState(false);
  const hasCost = message.costCents !== undefined && message.costCents > 0;
  const senderName = message.senderName || (isUser ? 'You' : 'Agent');
  // Identifies the local user purely for the name-color accent — alignment no
  // longer depends on it (every message is left-aligned, full width).
  const isCurrentUser = 'isCurrentUser' in message ? !!message.isCurrentUser : false;

  // Compact-chat framing. Three treatments, quietest first:
  //   • tool-activity lines (an agent message that only carries a `toolName`
  //     badge — e.g. the empty-content "tool started" indicators) stay
  //     unboxed and minimal, like the reference's subtle tool steps;
  //   • reasoning ('thinking') renders as a left-ruled grey block;
  //   • every other message (prose responses, user text, errors) is a
  //     full-width box tinted by author (agent = subtle brand blue, humans =
  //     neutral grey, errors = faint red).
  const isToolLine = !!message.toolName;
  const groupGap = showHeader ? 'mt-2' : 'mt-0.5';
  // Quiet tints: a person's box neutral grey, the agent's a faint wash of the
  // accent, an error a faint clay — told apart at a glance, never loud.
  const boxFill = isError
    ? 'bg-rose-400/10 border-rose-400/30'
    : isUser
      ? 'bg-slate-700/40 border-slate-600/60'
      : 'bg-blue-300/[0.07] border-blue-300/20';
  const wrapperClass = isThinking
    ? `${groupGap} border-l-2 border-slate-700 pl-3 pr-1 py-0.5`
    : isToolLine
      ? `${groupGap} px-0.5 py-0.5`
      : `${groupGap} rounded-lg border px-3 py-2 ${boxFill}`;
  const nameLabel = isThinking ? `${senderName} · reasoning` : senderName;
  const nameColor = isThinking
    ? 'text-slate-500'
    : isError
      ? 'text-rose-300'
      : isUser
        ? (isCurrentUser ? 'text-slate-200' : 'text-amber-300')
        : 'text-blue-300';

  // State for worker proposal selection
  const [selectedWorkerIndices, setSelectedWorkerIndices] = useState<Set<number>>(
    () => new Set(message.workerProposalRequest?.workers.map((_, i) => i) || [])
  );

  // Format cost in dollars (e.g., 0.5 cents = $0.005)
  // Format token count (e.g., 1234 → "1.2k", 500 → "500")
  const formatTokens = (tokens: number) => {
    if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
    if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
    return `${tokens}`;
  };

  // A prose-type message with no body at all (e.g. an empty final response)
  // would render as a hollow box of pure padding — skip it entirely. Tool
  // lines and reasoning have their own non-box payloads and are exempt.
  const isHollow = !isThinking && !isToolLine && !message.content && !message.imageUrl
    && !hasChoiceRequest && !hasQuestionsBatch && !hasWorkerProposalRequest
    && !hasCost;
  if (isHollow) return null;

  return (
    <div className={`min-w-0 ${wrapperClass}`}>
      {/* Content column (no avatar gutter — name lives inside the box) */}
      <div className="min-w-0">
        {/* Header: name + timestamp tucked inside the box (first of a group only) */}
        {showHeader && (
          <div className="flex items-baseline gap-2 mb-0.5">
            <span className={`text-xs font-semibold ${nameColor}`}>
              {nameLabel}
            </span>
            <span className="text-[11px] tabular-nums text-slate-500">
              {formatMessageTime(message.timestamp)}
            </span>
          </div>
        )}

        {/* Tool badge */}
        {message.toolName && (() => {
          const parts = message.toolName.split('_');
          const toolCategory = parts[0] || message.toolName;
          const actionName = parts.slice(1).join(' ') || '';
          const provider = message.toolProvider || 'runhq';
          const isSimpleUsing = message.content?.startsWith('Using ') && message.content?.endsWith('...');
          const activitySummary = summarizeToolActivity(message.toolName, message.toolInput, message.toolResult);

          // Anthropic logo SVG (simplified spark/burst shape)
          const AnthropicIcon = () => (
            <svg className="w-3 h-3" viewBox="0 0 24 24" fill="currentColor">
              <path d="M17.304 3.541l-5.357 16.918H8.053L2.696 3.541h3.75l3.685 12.239L13.823 3.54h3.481zm4 0l-5.357 16.918h-3.894l1.306-4.127h4.089l1.107 4.127H24l-2.696-16.918z" />
            </svg>
          );

          return (
            <div className={`flex flex-col gap-0.5 ${isSimpleUsing ? '' : 'mb-1'}`}>
              <div className="inline-flex items-center bg-slate-700/50 rounded text-xs overflow-hidden w-fit">
                <span className={`flex items-center justify-center w-6 py-0.5 ${provider === 'anthropic' ? 'bg-orange-400/15 text-orange-300' : 'bg-blue-300/15 text-blue-300'}`} title={provider}>
                  {provider === 'anthropic' ? <AnthropicIcon /> : <Hand className="w-3 h-3" />}
                </span>
                <span className="w-px h-4 bg-slate-600" />
                <span className="flex items-center gap-1 px-1.5 py-0.5 text-slate-300">
                  <Wrench className="w-3 h-3" />
                  {toolCategory}
                </span>
                {actionName && (
                  <>
                    <span className="w-px h-4 bg-slate-600" />
                    <span className="px-1.5 py-0.5 text-slate-400">{actionName}</span>
                  </>
                )}
                {message.toolResult && (
                  <>
                    <span className="w-px h-4 bg-slate-600" />
                    <span className={`px-1.5 py-0.5 ${message.toolResult.success ? 'text-emerald-300' : 'text-rose-300'}`}>
                      {message.toolResult.success ? '✓' : '✗'}
                    </span>
                  </>
                )}
              </div>
              {activitySummary && (
                <div className="text-xs text-slate-500 pl-1 truncate max-w-md" title={activitySummary}>
                  {activitySummary}
                </div>
              )}
            </div>
          );
        })()}

        {/* Message content (skip if it's just "Using..." since we rendered it inline) */}
        <div className={`max-w-full break-words ${COMPACT_MESSAGE_TYPE} ${
          isError
            ? 'text-rose-300'
            : isThinking
              ? 'text-slate-400'
              : 'text-slate-100'
        }`}>
          {/* Render attached image directly (blob URL for optimistic, or server URL for persisted) */}
          {message.imageUrl && (
            <img
              src={message.imageUrl}
              alt="Attached image"
              className="max-w-xs max-h-48 rounded-lg my-2 cursor-pointer hover:opacity-90 transition-opacity"
              onClick={() => message.imageUrl && _setLightboxSrc?.(message.imageUrl)}
              onContextMenu={(e) => {
                if (message.imageUrl) {
                  e.preventDefault();
                  _setImageCtxMenu?.({ x: e.clientX, y: e.clientY, src: message.imageUrl });
                }
              }}
              onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
            />
          )}
          {/* Only render message content if it exists and isn't a "Using..." tool indicator */}
          {/* An out-of-credit refusal's sentence is said by its card, beside its button. In the Mac App Store build
              every billing refusal is said by its card alone: the backend's sentence names prices and where to pay. */}
          {message.content && !(message.toolName && message.content?.startsWith('Using')) && !outOfCreditFixOf(message.usageLimitInfo) && !(message.usageLimitInfo && !purchasesInApp()) && (() => {
            const processed = normalizeJsonCodeFences(
              processMediaAttachments(processCitations(message.content), serverUrl || null, filesId || agentId || ''),
            );
            // Split out media placeholders (audio players + task-attachment
            // galleries) so they render as real elements rather than markdown.
            const mediaPattern = /(<(?:audio-attachment|image-gallery):[^>]+>)/g;
            const parts = processed.split(mediaPattern);

            if (parts.length === 1) {
              // No media placeholders - render normally
              return (
                <ChatMarkdown authored={authored} components={markdownComponents} className={markdownType}>
                  {processed}
                </ChatMarkdown>
              );
            }

            // Alternating: text, mediaToken, text, mediaToken, ...
            return parts.map((part, i) => {
              const audioMatch = part.match(/^<audio-attachment:([^>]+)>$/);
              if (audioMatch) {
                // Audio URL — resolved through the authenticated API client
                // (bare <audio> can't send the Bearer header files/raw requires)
                return <AuthedAudio key={i} src={audioMatch[1]} className="my-2 max-w-md" />;
              }
              const galleryMatch = part.match(/^<image-gallery:([^>]+)>$/);
              if (galleryMatch) {
                const urls = galleryMatch[1].split('|').filter(Boolean);
                return (
                  <div key={i} className="flex flex-wrap gap-2 my-2">
                    {urls.map((url, j) => (
                      <AuthedImage
                        key={j}
                        src={url}
                        alt="Attached image"
                        className="w-24 h-24 object-cover rounded-lg cursor-pointer hover:opacity-90 transition-opacity"
                        onOpen={(displaySrc) => _setLightboxSrc?.(displaySrc)}
                        onContextMenu={(e, displaySrc) => {
                          e.preventDefault();
                          _setImageCtxMenu?.({ x: e.clientX, y: e.clientY, src: displaySrc });
                        }}
                      />
                    ))}
                  </div>
                );
              }
              if (!part.trim()) return null;
              return (
                <ChatMarkdown key={i} authored={authored} components={markdownComponents} className={markdownType}>
                  {part}
                </ChatMarkdown>
              );
            });
          })()}
          {/* Cost display for AI responses */}
          {hasCost && !isUser && (
            <span className="text-xs text-slate-500" title={message.inputTokens ? `Input: ${message.inputTokens.toLocaleString()} tokens, Output: ${message.outputTokens?.toLocaleString() || '?'} tokens` : undefined}>
              ({formatCost(message.costCents!)}{message.inputTokens ? ` · ${formatTokens(message.inputTokens)}in/${formatTokens(message.outputTokens || 0)}out` : ''})
            </span>
          )}
          {/* Multi-question wizard for ask_user with questions[] */}
          {hasQuestionsBatch && message.questionsBatch && onQuestionsBatchSubmit && (
            wizardSubmitted ? (
              <AnsweredBatchCard
                questions={message.questionsBatch.questions}
                answers={wizardSubmitted}
              />
            ) : wizardAbandoned ? (
              <div className="my-2 flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-800/40 p-3 text-xs text-slate-400">
                <span>💬</span><span>Discussing in chat — type below to continue.</span>
              </div>
            ) : (
              <QuestionsBatchWizard
                batchId={message.questionsBatch.batchId}
                questions={message.questionsBatch.questions}
                onSubmit={(answers) => {
                  setWizardSubmitted(answers);
                  onQuestionsBatchSubmit(message.questionsBatch!.batchId, answers);
                }}
                onAbandon={() => setWizardAbandoned(true)}
              />
            )
          )}
          {/* Choice buttons for ask_choice tool */}
          {hasChoiceRequest && message.choiceRequest && onChoiceSelect && (
            <div className={`${message.content ? 'mt-3' : ''} space-y-2`}>
              {/* Context if provided */}
              {message.choiceRequest.context && (
                <div className="text-xs text-slate-400 bg-slate-700/50 p-2 rounded border border-slate-600">
                  {message.choiceRequest.context}
                </div>
              )}
              {/* Question */}
              {message.choiceRequest.question && (
                <p className="text-sm font-medium text-slate-200">{message.choiceRequest.question}</p>
              )}
              {/* Option buttons */}
              <div className="flex flex-wrap gap-1.5">
                {message.choiceRequest.options.map((option, idx) => (
                  <button
                    key={idx}
                    onClick={() => onChoiceSelect(option)}
                    className={SECONDARY_BUTTON}
                  >
                    {option}
                  </button>
                ))}
                {message.choiceRequest.allowCustom && (
                  <button
                    onClick={() => onChoiceSelect('Something else')}
                    className={SECONDARY_BUTTON}
                  >
                    Something else
                  </button>
                )}
              </div>
              {/* Custom input hint */}
              {message.choiceRequest.allowCustom && (
                <p className="text-xs text-slate-500">Or type a custom response below</p>
              )}
            </div>
          )}
          {/* Worker proposal multi-select for propose_workers tool */}
          {hasWorkerProposalRequest && message.workerProposalRequest && onWorkerProposalSubmit && (
            <div className={`${message.content ? 'mt-3' : ''} space-y-3`}>
              {/* Context if provided */}
              {message.workerProposalRequest.context && (
                <div className="text-xs text-slate-400 bg-slate-700/50 p-2 rounded border border-slate-600">
                  {message.workerProposalRequest.context}
                </div>
              )}
              {/* Header with select all/none buttons */}
              <div className="flex items-center justify-between">
                <p className="text-sm text-slate-200 font-medium">Select agents to create:</p>
                <div className="flex gap-2">
                  <button
                    onClick={() => setSelectedWorkerIndices(new Set(message.workerProposalRequest!.workers.map((_, i) => i)))}
                    className="rounded px-2 py-0.5 text-xs text-blue-300 transition-colors hover:bg-blue-300/10 hover:text-blue-200"
                  >
                    Select All
                  </button>
                  <button
                    onClick={() => setSelectedWorkerIndices(new Set())}
                    className="px-2 py-0.5 text-xs text-slate-400 hover:text-slate-300 hover:bg-slate-700/50 rounded transition-colors"
                  >
                    Select None
                  </button>
                </div>
              </div>
              {/* Worker checkboxes */}
              <div className="space-y-2">
                {message.workerProposalRequest.workers.map((worker, idx) => (
                  <label
                    key={idx}
                    className={`flex items-start gap-3 p-2 rounded-lg border cursor-pointer transition-colors ${
                      selectedWorkerIndices.has(idx)
                        ? 'bg-blue-300/10 border-blue-300/50'
                        : 'bg-slate-800/50 border-slate-600 hover:border-slate-500'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={selectedWorkerIndices.has(idx)}
                      onChange={(e) => {
                        const newSet = new Set(selectedWorkerIndices);
                        if (e.target.checked) {
                          newSet.add(idx);
                        } else {
                          newSet.delete(idx);
                        }
                        setSelectedWorkerIndices(newSet);
                      }}
                      className="mt-1 h-4 w-4 rounded border-slate-500 bg-slate-700 accent-blue-300"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-baseline gap-2">
                        <span className="font-medium text-slate-200">{worker.name}</span>
                        <span className="text-xs text-slate-400">{worker.jobTitle}</span>
                      </div>
                      <p className="text-xs text-slate-400 mt-0.5">{worker.description}</p>
                    </div>
                  </label>
                ))}
              </div>
              {/* Create button */}
              <button
                onClick={() => {
                  const selectedWorkers = message.workerProposalRequest!.workers.filter((_, i) => selectedWorkerIndices.has(i));
                  onWorkerProposalSubmit(selectedWorkers);
                }}
                disabled={selectedWorkerIndices.size === 0}
                className={`w-full py-2 px-4 rounded-lg font-medium transition-colors ${
                  selectedWorkerIndices.size > 0
                    ? 'bg-blue-300 hover:bg-blue-200 text-slate-950'
                    : 'bg-slate-700 text-slate-400 cursor-not-allowed'
                }`}
              >
                Create {selectedWorkerIndices.size} Agent{selectedWorkerIndices.size !== 1 ? 's' : ''}
              </button>
            </div>
          )}
          {/* Credit / usage-limit details + action button */}
          {message.usageLimitInfo && (
            <UsageLimitDetails
              info={message.usageLimitInfo}
              message={message.content}
              onUpgradeClick={onUpgradeClick}
            />
          )}
        </div>
      </div>
    </div>
  );
});

TextBubble.displayName = 'TextBubble';

// ============================================================================
// Main Component
// ============================================================================

export const ToolAgentChat: React.FC<ToolAgentChatProps> = ({ agentId, filesId: filesIdProp, onOpenSettings, customSendHandler }) => {
  const filesId = filesIdProp || agentId;
  const [input, setInput] = useState('');
  const [pastedImage, setPastedImage] = useState<string | null>(null);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const imageMenu = useImageContextMenu({
    onDelete: async (src) => {
      // Extract file path from the server URL (e.g., /api/agents/{id}/files/raw?path=...).
      // `src` here is the menu's originalSrc when the displayed image was
      // an authed blob URL, so path extraction still works.
      try {
        const url = new URL(src, window.location.origin);
        const filePath = url.searchParams.get('path');
        if (filePath) {
          await window.server?.files?.deleteFile(filePath);
        }
      } catch {
        // blob: or data: URLs — nothing to delete on server
      }
    },
  });
  const showImageMenu = imageMenu.show;

  // Register lightbox/context-menu setters so markdown components (defined outside render) can trigger them
  useEffect(() => {
    _setLightboxSrc = setLightboxSrc;
    _setImageCtxMenu = showImageMenu;
    return () => { _setLightboxSrc = null; _setImageCtxMenu = null; };
  }, [showImageMenu]);
  const inputRef = useRef(input); // Ref for stable callback access
  inputRef.current = input; // Keep ref in sync
  const imageRef = useRef(pastedImage);
  imageRef.current = pastedImage;
  const [cloudUser, setCloudUser] = useState<{ id: string; name: string; email: string } | null>(null);
  const [monitoringConfig, setMonitoringConfig] = useState<{ intervalMs: number | null } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Keep the conversation pinned to the bottom across async layout growth.
  const { scrollRef, contentRef, showScrollToBottom, scrollToBottom } =
    useScrollPinnedToBottom(agentId);

  // Get connection info for media URLs
  const serverUrl = useConnectionStore((state) => state.serverUrl);

  // Get agent data from store
  const agent = useAgentStore((state) => state.agents.get(agentId));
  const conversation = useAgentStore((state) => state.conversations.get(agentId) || EMPTY_CONVERSATION);
  const hasConversationData = useAgentStore((state) => state.conversations.has(agentId));
  const executingTools = useAgentStore((state) => state.executingTools.get(agentId) || EMPTY_EXECUTING_TOOLS);
  const executionHistory = useAgentStore((state) => state.executionHistory[agentId] ?? []);
  const thinkingContent = useAgentThinking(agentId);
  const isConversationLoading = useConversationLoading(agentId);

  // Track if we've initiated loading - show loading state until data arrives
  const hasInitiatedLoad = useRef(false);
  if (hasConversationData) {
    hasInitiatedLoad.current = true;
  }

  // Show loading if actively loading OR we haven't loaded data for this agent yet
  const showConversationLoading = isConversationLoading || !hasInitiatedLoad.current;

  // Determine status from activity-based status model
  const status = agent?.status === 'working' ? 'running'
    : agent?.status === 'needs_help' ? 'waiting'
    : agent?.status === 'completed' ? 'complete'
    : 'idle';

  // Show as running if status says working OR if tools are actively executing
  // (executingTools updates immediately, status takes ~15s via ActivityMonitor)
  const isRunning = status === 'running' || executingTools.length > 0;
  const isWaiting = status === 'waiting';
  // Allow sending messages even while running - they'll be queued as triggers
  // Can send if there's text OR an image
  const canSend = input.trim().length > 0 || pastedImage !== null;

  // The "Agent is thinking..." spinner must reappear whenever the agent is
  // between emissions: at turn start (just sent user msg, no agent output
  // yet) AND after each tool result (claude is being called again for the
  // next thought, but no text/thinking chunk has arrived yet). We can't gate
  // on "any output since last user msg" — that hides the spinner forever
  // after the very first chunk. Instead, gate on whether the LATEST assistant
  // message produced its newest content/tool within the recent past; if not,
  // and the agent is still running, claude is being awaited and the spinner
  // belongs.
  const STREAM_QUIESCE_MS = 600;
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!isRunning) return;
    const i = window.setInterval(() => setTick(t => (t + 1) % 1_000_000), 250);
    return () => window.clearInterval(i);
  }, [isRunning]);
  const isAgentActivelyEmitting = useMemo(() => {
    // Find the most recent assistant message (skip system events / workflow / operator)
    for (let i = conversation.length - 1; i >= 0; i--) {
      const msg = conversation[i];
      if (msg.role === 'user') return false; // since last user there is no assistant msg yet
      if (msg.role !== 'assistant') continue;
      // Treat the last assistant msg as "actively emitting" if it was created very recently.
      // createdAt is set fresh on every new message push, so it reflects when the last
      // emission (thinking chunk, tool:start, or text) was appended to the conversation.
      const ts = msg.createdAt;
      if (!ts) return false;
      const ageMs = Date.now() - new Date(ts).getTime();
      return ageMs < STREAM_QUIESCE_MS;
    }
    return false;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation, isRunning]);

  // Determine agent name for messages
  const agentName = agent?.name || 'Agent';

  // Convert to messages - use sender info from message for multiplayer support
  const messages: ChatMessage[] = useMemo(() => {
    const currentUserId = cloudUser?.id;
    const base = conversation.map((msg, idx) => {
      // For user messages: show username if it's the current user, otherwise show sender name
      let senderName: string;
      let senderId: string;
      let content = msg.content;
      let isCurrentUser = false;

      const isWorkflowEvent =
        msg.role === 'system' &&
        !!(msg.metadata && (msg.metadata as { workflowEvent?: unknown }).workflowEvent);
      const operatorPhaseMd =
        msg.role === 'system'
          ? (msg.metadata as { operatorPhase?: { turnId: string; phase: OperatorPhaseId; occurredAt: number } } | undefined)?.operatorPhase
          : undefined;
      const operatorThinkingMd =
        msg.role === 'system'
          ? (msg.metadata as { operatorThinking?: { turnId: string; totalTokens: number } } | undefined)?.operatorThinking
          : undefined;
      const isOperatorPhase = !!operatorPhaseMd;
      const isOperatorThinking = !!operatorThinkingMd;
      // Operator tool-activity line (running → result). Carries the legacy
      // toolName/toolInput/toolResult shape so the tool badge renders, plus
      // the `operatorTool` marker we use here only to attribute the chip to
      // "Operator" (keeping it grouped with the turn's phase/thinking lines
      // rather than splitting into a separate agent-authored block).
      const isOperatorTool = !!(msg.metadata as { operatorTool?: unknown } | undefined)?.operatorTool;

      // Operator plan card (M8 D17). Server stores `planSnapshot` as a JSON
      // string. We parse defensively — a malformed snapshot drops the row
      // back to the default agent/system rendering rather than crashing
      // the entire conversation render.
      let operatorPlanMd: PlanSnapshot | undefined;
      if (
        msg.role === 'system' &&
        msg.metadata &&
        (msg.metadata as { cardKind?: unknown }).cardKind === 'operator_plan'
      ) {
        const raw = (msg.metadata as { planSnapshot?: unknown }).planSnapshot;
        try {
          const parsed: unknown =
            typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (
            parsed &&
            typeof parsed === 'object' &&
            typeof (parsed as PlanSnapshot).goal === 'string' &&
            Array.isArray((parsed as PlanSnapshot).steps)
          ) {
            operatorPlanMd = parsed as PlanSnapshot;
          }
        } catch (err) {
          console.warn('[ToolAgentChat] failed to parse planSnapshot:', err);
        }
      }
      const isOperatorPlan = !!operatorPlanMd;

      // Operator question card (M8 D15). Server stores `questionSnapshot` as
      // a JSON string. Mirrors the plan-card parse: a malformed snapshot
      // drops the row back to default agent/system rendering rather than
      // crashing the entire conversation render.
      let operatorQuestionMd: QuestionSnapshot | undefined;
      if (
        msg.role === 'system' &&
        msg.metadata &&
        (msg.metadata as { cardKind?: unknown }).cardKind === 'question_card'
      ) {
        const raw = (msg.metadata as { questionSnapshot?: unknown }).questionSnapshot;
        try {
          const parsed: unknown =
            typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (
            parsed &&
            typeof parsed === 'object' &&
            typeof (parsed as QuestionSnapshot).id === 'string' &&
            typeof (parsed as QuestionSnapshot).question === 'string' &&
            typeof (parsed as QuestionSnapshot).multiselect === 'boolean' &&
            ['pending', 'answered', 'expired'].includes(
              (parsed as QuestionSnapshot).status,
            )
          ) {
            operatorQuestionMd = parsed as QuestionSnapshot;
          }
        } catch (err) {
          console.warn('[ToolAgentChat] failed to parse questionSnapshot:', err);
        }
      }
      const isOperatorQuestion = !!operatorQuestionMd;

      // Operator summary card (M8 D14). Server stores `summarySnapshot` as
      // a JSON string. Mirrors the plan/question parse: a malformed
      // snapshot drops the row back to default agent/system rendering
      // rather than crashing the entire conversation render.
      let operatorSummaryMd: SummarySnapshot | undefined;
      if (
        msg.role === 'system' &&
        msg.metadata &&
        (msg.metadata as { cardKind?: unknown }).cardKind === 'operator_summary'
      ) {
        const raw = (msg.metadata as { summarySnapshot?: unknown }).summarySnapshot;
        try {
          const parsed: unknown =
            typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (
            parsed &&
            typeof parsed === 'object' &&
            typeof (parsed as SummarySnapshot).id === 'string' &&
            typeof (parsed as SummarySnapshot).summaryText === 'string' &&
            typeof (parsed as SummarySnapshot).coversUntilSeq === 'number' &&
            typeof (parsed as SummarySnapshot).editedByUser === 'boolean'
          ) {
            operatorSummaryMd = parsed as SummarySnapshot;
          }
        } catch (err) {
          console.warn('[ToolAgentChat] failed to parse summarySnapshot:', err);
        }
      }
      const isOperatorSummary = !!operatorSummaryMd;

      if (msg.role === 'user') {
        // Suppress the duplicate text bubble emitted when the user submits a
        // questions-batch wizard. The AnsweredBatchCard rendered inside the
        // original agent wizard message already shows all answers in a clean
        // structured form; the raw bulleted user message would be visual noise.
        // The agent transcript is unaffected — only the visual render is hidden.
        if ((msg.metadata as { questionsBatchAnswer?: unknown } | undefined)?.questionsBatchAnswer) {
          return null;
        }

        // Determine if this is the current user's message using senderId only.
        isCurrentUser = msg.senderId === 'local' ||
          (!!currentUserId && msg.senderId === currentUserId);

        senderName = isCurrentUser
          ? (cloudUser?.name || 'You')
          : (msg.senderName || 'User');
        senderId = msg.senderId || 'user';
      } else if (isWorkflowEvent) {
        // System workflow-event messages — sender info comes from the broadcaster.
        senderName = msg.senderName || 'Workflow';
        senderId = msg.senderId || 'system:workflow';
      } else if (isOperatorPhase || isOperatorThinking || isOperatorPlan || isOperatorQuestion || isOperatorSummary || isOperatorTool) {
        // Operator system + tool-activity messages — surface as Operator-authored.
        senderName = msg.senderName || 'Operator';
        senderId = msg.senderId || 'system:operator';
      } else {
        // Agent messages
        senderName = agentName;
        senderId = agentId;
      }

      return {
        id: `msg-${idx}`,
        type: msg.role === 'user' ? 'user'
             : isOperatorPlan ? 'operator_plan'
             : isOperatorQuestion ? 'operator_question'
             : isOperatorSummary ? 'operator_summary'
             : isOperatorPhase ? 'operator_phase'
             : isOperatorThinking ? 'operator_thinking'
             : isWorkflowEvent ? 'workflow_event'
             : (msg.isThinking ? 'thinking' : 'agent'),
        content,
        timestamp: msg.createdAt ? new Date(msg.createdAt).getTime() : Date.now() - (conversation.length - idx) * 1000,
        senderName,
        senderId,
        isCurrentUser,
        toolName: msg.toolName,
        toolProvider: msg.toolProvider,
        toolInput: msg.toolInput,
        toolResult: msg.toolResult,
        choiceRequest: msg.choiceRequest,
        questionsBatch: msg.questionsBatch,
        workerProposalRequest: msg.workerProposalRequest,
        usageLimitInfo: msg.usageLimitInfo,
        costCents: msg.costCents,
        inputTokens: msg.inputTokens,
        outputTokens: msg.outputTokens,
        collaborationResult: msg.collaborationResult,
        imageUrl: msg.imageUrl,
        workflowEvent: msg.metadata?.workflowEvent as TextMessage['workflowEvent'] | undefined,
        i18nKey: msg.metadata?.i18nKey as string | undefined,
        i18nParams: msg.metadata?.i18nParams as Record<string, unknown> | undefined,
        operatorPhase: operatorPhaseMd,
        operatorThinking: operatorThinkingMd,
        operatorPlan: operatorPlanMd,
        operatorQuestion: operatorQuestionMd,
        operatorSummary: operatorSummaryMd,
      } as TextMessage;
    }).filter((msg): msg is TextMessage => msg !== null); // Filter out hidden messages

    // Coalesce consecutive (step.started, step.finished) pairs for the same
    // node when durationMs < COALESCE_THRESHOLD_MS. Server emits both
    // events normally; only the visual shrinks. See workflowEventRendering.
    return coalesceStepPairs(base);
  }, [conversation, cloudUser?.id, agentName, agentId]);


  // Focus textarea when waiting for input
  useEffect(() => {
    if (isWaiting && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [isWaiting]);

  // Focus textarea when agent channel is selected AND chat is pinned
  // When chat is not pinned, the terminal's own focus logic handles it
  // Reset component state when agentId changes (since we no longer use key prop for remounting)
  useEffect(() => {
    // Reset input state
    setInput('');
    setPastedImage(null);
    // (Bottom-pinning is re-armed by useScrollPinnedToBottom keyed on agentId.)
    hasInitiatedLoad.current = false;
    setMonitoringConfig(null);
  }, [agentId]);

  // Load agent conversation when agentId changes
  useEffect(() => {
    if (agentId) {
      useAgentStore.getState().loadConversation(agentId);
    }
  }, [agentId]);

  // Fetch cloud user info for sender identification in multiplayer
  useEffect(() => {
    window.server?.cloud?.getAuthState?.().then((state) => {
      console.log('[ToolAgentChat] Got auth state:', state);
      if (state?.user) {
        console.log('[ToolAgentChat] Setting cloudUser:', state.user);
        setCloudUser({ id: state.user.id, name: state.user.name, email: state.user.email });
      }
    }).catch((err: unknown) => {
      console.error('[ToolAgentChat] Failed to fetch cloud user:', err);
    });
  }, []);

  // Listen for monitoring config changes
  useEffect(() => {
    if (!agentId) {
      setMonitoringConfig(null);
      return;
    }

    // Fetch initial monitoring config
    window.server?.agents?.getMonitoringConfig?.(agentId).then((config: typeof monitoringConfig) => {
      setMonitoringConfig(config);
    });

    // Listen for changes
    const unsubscribe = window.server?.agents?.onMonitoringConfigChanged?.((data: { agentId: string; intervalMs: number | null }) => {
      if (data.agentId === agentId) {
        setMonitoringConfig({ intervalMs: data.intervalMs });
      }
    });

    return () => unsubscribe?.();
  }, [agentId]);

  const customSendHandlerRef = useRef(customSendHandler);
  customSendHandlerRef.current = customSendHandler;

  const handleSend = useCallback(async () => {
    // Use refs to avoid recreating this callback on every keystroke
    const message = inputRef.current.trim();
    const image = imageRef.current;

    // Must have either message or image
    if (!message && !image) return;

    // When a custom send handler is provided (e.g. AgentEditorChatPanel), delegate
    // all sending logic to it. On success, clear the input; on throw, leave it.
    if (customSendHandlerRef.current && message) {
      try {
        await customSendHandlerRef.current(message);
        setInput('');
        setPastedImage(null);
      } catch {
        // Handler rejected — leave input intact so user can retry
      }
      return;
    }

    let apiMessage = message || 'Please analyze this image.';

    // Clear input immediately for responsiveness
    setInput('');
    setPastedImage(null);

    // Create a blob URL for the image so it renders immediately in the optimistic message
    let imageBlobUrl: string | undefined;
    if (image) {
      try {
        const byteChars = atob(image);
        const byteArray = new Uint8Array(byteChars.length);
        for (let i = 0; i < byteChars.length; i++) {
          byteArray[i] = byteChars.charCodeAt(i);
        }
        const blob = new Blob([byteArray], { type: 'image/png' });
        imageBlobUrl = URL.createObjectURL(blob);
      } catch (err) {
        console.error('[ToolAgentChat] Failed to create blob URL for image:', err);
      }

      // Upload the image to the agent's server via existing file write endpoint
      const filename = `pasted-image-${Date.now()}.png`;
      const relativePath = `uploads/${filename}`;
      try {
        const result = await window.server?.files?.writeAgentFile(filesId, relativePath, image, 'base64');
        if (result?.success) {
          apiMessage += `\n\n[attached-media:${relativePath}]`;
        } else {
          console.error('[ToolAgentChat] Failed to upload image:', result?.error);
        }
      } catch (err) {
        console.error('[ToolAgentChat] Failed to upload image:', err);
      }
    }

    // Add message to UI immediately (optimistic update)
    useAgentStore.getState().addOptimisticUserMessage(agentId, apiMessage, imageBlobUrl,
      cloudUser ? { senderId: cloudUser.id, senderName: cloudUser.name || cloudUser.email } : undefined
    );

    try {
      if (isRunning) {
        // Agent is working - queue the message as a trigger
        // Image is already uploaded and marker appended to apiMessage above
        const result = await window.server?.agents?.queueMessage?.(agentId, apiMessage);
        if (!result) {
          console.error('[ToolAgentChat] queueMessage returned undefined - boxConnection may not be initialized');
          throw new Error('Not connected to server');
        }
        if (!result.success) {
          console.error('[ToolAgentChat] Failed to queue message:', result.error);
          throw new Error(result.error || 'Failed to queue message');
        }
        console.log('[ToolAgentChat] Queued user message while agent is running:', apiMessage);
      } else if (isWaiting) {
        // Agent is paused/waiting for input - resume with user's message
        await window.server?.agents?.resume?.(agentId, apiMessage);
      } else {
        // Start the agent with the message
        await window.server?.agents?.start?.(agentId, apiMessage);
      }
    } catch (error) {
      console.error('[ToolAgentChat] Failed to send message:', error);
      const errorMessage = error instanceof Error ? error.message : String(error);

      // Provide helpful error message based on error type
      let displayError = errorMessage;
      if (errorMessage.includes('Agent not found')) {
        displayError = 'Agent not found on server. The agent may have been deleted or the server was restarted. Try refreshing the page or recreating the agent.';
        // Try to refresh agents list
        useAgentStore.getState().fetchAgents();
      }

      // Add error message to conversation (from agent/system)
      useAgentStore.getState().addMessage(agentId, 'assistant', `Error: ${displayError}`, { senderId: agentId, senderName: agentName });
    }
  }, [agentId, isRunning, isWaiting]);

  /**
   * Send a synthetic text-only chat message into the channel. Used by
   * surfaces like `ActiveGoalBanner` whose `[Clear]` button dispatches a
   * templated message ("clear the active goal") that the Operator turn
   * picks up and routes to `clear_active_goal`. Mirrors the running-state
   * fan-out in {@link handleSend} but skips the input/image plumbing.
   */
  const handleSendText = useCallback(async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    useAgentStore.getState().addOptimisticUserMessage(
      agentId,
      trimmed,
      undefined,
      cloudUser ? { senderId: cloudUser.id, senderName: cloudUser.name || cloudUser.email } : undefined,
    );
    try {
      if (isRunning) {
        await window.server?.agents?.queueMessage?.(agentId, trimmed);
      } else if (isWaiting) {
        await window.server?.agents?.resume?.(agentId, trimmed);
      } else {
        await window.server?.agents?.start?.(agentId, trimmed);
      }
    } catch (error) {
      console.error('[ToolAgentChat] Failed to send templated message:', error);
      throw error;
    }
  }, [agentId, isRunning, isWaiting, cloudUser]);

  const handleStop = useCallback(async () => {
    // Use store's stopAgent to ensure local state is updated immediately
    await useAgentStore.getState().stopAgent(agentId);
  }, [agentId]);

  const handleResume = useCallback(async () => {
    if (!isWaiting) return;
    await window.server?.agents?.resume?.(agentId);
  }, [agentId, isWaiting]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  }, [handleSend]);

  // Handle upgrade button click - navigate to billing settings
  const handleUpgradeClick = useCallback(() => {
    if (onOpenSettings) {
      onOpenSettings('billing');
    } else {
      useAppStore.getState().setSettingsTab('billing');
      useAppStore.getState().setCurrentPage('settings');
    }
  }, [onOpenSettings]);

  // Handle choice button click - sends the selected option as user input
  const handleChoiceSelect = useCallback(async (choice: string) => {
    if (!agentId) return;

    // Add as user message (optimistic update)
    useAgentStore.getState().addOptimisticUserMessage(agentId, choice);

    // Resume the agent with the selected choice
    if (isWaiting) {
      await window.server?.agents?.resume?.(agentId, choice);
    } else if (isRunning) {
      // Queue the message if agent is already running
      await window.server?.agents?.queueMessage?.(agentId, choice);
    }
  }, [agentId, isWaiting, isRunning]);

  // Handle multi-question wizard batch submit — posts a bulleted answer summary
  // as a single user message so the agent receives structured text answers.
  const handleQuestionsBatchSubmit = useCallback(async (
    _batchId: string,
    answers: Record<string, string | string[]>,
    questions: Array<{ id: string; text: string }>,
  ) => {
    if (!agentId) return;

    // Build a human-readable bulleted summary: **Question text:** answer
    const lines = questions.map(q => {
      const val = answers[q.id];
      const display = Array.isArray(val) ? val.join(', ') : (val ?? '');
      return `**${q.text}** ${display}`;
    });
    const responseText = lines.join('\n');

    // Add as user message (optimistic update), then tag it with
    // `metadata.questionsBatchAnswer` so the render loop can suppress the
    // duplicate text bubble — the AnsweredBatchCard inside the original agent
    // wizard message already surfaces the answers in a clean structured form.
    useAgentStore.getState().addOptimisticUserMessage(agentId, responseText,
      undefined,
      cloudUser ? { senderId: cloudUser.id, senderName: cloudUser.name || cloudUser.email } : undefined,
    );
    // Tag the optimistic message we just appended. We identify it as the last
    // entry in the conversation that is both optimistic and user-role.
    useAgentStore.setState((state) => {
      const conv = state.conversations.get(agentId);
      if (!conv || conv.length === 0) return state;
      const lastIdx = conv.length - 1;
      const last = conv[lastIdx];
      if (last.role !== 'user' || !last.optimistic) return state;
      const conversations = new Map(state.conversations);
      conversations.set(agentId, [
        ...conv.slice(0, lastIdx),
        { ...last, metadata: { ...last.metadata, questionsBatchAnswer: answers } },
      ]);
      return { conversations };
    });

    // Resume or queue depending on agent state
    if (isWaiting) {
      await window.server?.agents?.resume?.(agentId, responseText);
    } else if (isRunning) {
      await window.server?.agents?.queueMessage?.(agentId, responseText);
    }
  }, [agentId, isWaiting, isRunning, cloudUser]);

  // Handle worker proposal submission - sends the selected workers as a JSON response
  const handleWorkerProposalSubmit = useCallback(async (selectedWorkers: Array<{ name: string; jobTitle: string; description: string; instructions: string }>) => {
    if (!agentId) return;

    // Format the response - tell the agent which workers to create
    const workerNames = selectedWorkers.map(w => w.name).join(', ');
    const responseMessage = selectedWorkers.length > 0
      ? `Create these agents: ${workerNames}`
      : 'Do not create any agents.';

    // Add as user message (optimistic update)
    useAgentStore.getState().addOptimisticUserMessage(agentId, responseMessage);

    // Resume the agent with the selected workers as JSON
    const response = JSON.stringify({ selectedWorkers });
    if (isWaiting) {
      await window.server?.agents?.resume?.(agentId, response);
    } else if (isRunning) {
      await window.server?.agents?.queueMessage?.(agentId, response);
    }
  }, [agentId, isWaiting, isRunning]);

  return (
    <div className="flex flex-col h-full bg-slate-900 min-w-0 overflow-hidden">
      {/* Operator Active Goal banner (M8 D20). Mounts directly under the
          channel header. Renders nothing when the channel has no active
          goal — it self-hides via the store slot. */}
      <ActiveGoalBanner channelId={agentId} onSendChatMessage={handleSendText} />

      {/* Monitoring Badge - shows when monitoring is active and agent is idle */}
      {monitoringConfig?.intervalMs && status === 'idle' && (
        <div className="sticky top-0 z-10 border-b border-slate-700/70 bg-slate-800 px-3 py-1.5 lg:px-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 rounded-full bg-emerald-400/15 px-2 py-0.5 text-xs font-medium text-emerald-300">
              <Eye className="w-3 h-3 animate-pulse" />
              <span>terminal</span>
              <span className="text-emerald-300/70">every</span>
              <span>
                {monitoringConfig.intervalMs >= 60000
                  ? `${Math.round(monitoringConfig.intervalMs / 60000)}m`
                  : `${Math.round(monitoringConfig.intervalMs / 1000)}s`}
              </span>
            </div>
            <button
              onClick={() => onOpenSettings?.('monitoring')}
              className="text-xs text-slate-500 hover:text-slate-300 transition-colors"
              title="Edit monitoring settings"
            >
              edit
            </button>
          </div>
        </div>
      )}

      {/* Messages */}
      <div className="relative flex-1 min-h-0">
      <div ref={scrollRef} className="absolute inset-0 overflow-y-auto p-3 lg:p-4 selectable-content">
        <div ref={contentRef} className="flex flex-col min-h-full">
        {showConversationLoading ? (
          <div className="flex flex-1 flex-col items-center justify-center text-slate-400">
            <Loader2 className="mb-3 h-6 w-6 animate-spin" />
            <p className="text-sm">Loading…</p>
          </div>
        ) : messages.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
            <Bot className="mb-3 h-8 w-8 text-slate-500" />
            <p className="text-sm text-slate-400">Describe what you want changed.</p>
          </div>
        ) : (
          messages.map((message, idx) => {
            if (message.type === 'tool_call') {
              return <ToolCallBubble key={message.id} message={message as ToolCallMessage} />;
            }
            if (message.type === 'tool_result') {
              return <ToolResultBubble key={message.id} message={message as ToolResultMessage} />;
            }
            if (message.type === 'workflow_event') {
              const focusNode = (nodeId: string, runId: string) => {
                // M2 wires the canvas listener — until then this is a benign
                // global event that no one subscribes to.
                window.dispatchEvent(new CustomEvent('workflow:focus-node', { detail: { nodeId, runId } }));
              };
              const runId = message.workflowEvent?.runId;
              // Collapse a whole run's event timeline into ONE collapsible row
              // (legibility — see WorkflowRunGroup). Render the group once, at
              // its first event; skip the rest of the run's contiguous events.
              if (runId) {
                const prev = messages[idx - 1];
                if (prev?.type === 'workflow_event' && prev.workflowEvent?.runId === runId) return null;
                const runEvents: TextMessage[] = [];
                for (let j = idx; j < messages.length; j++) {
                  const mj = messages[j];
                  if (mj.type === 'workflow_event' && mj.workflowEvent?.runId === runId) runEvents.push(mj as TextMessage);
                  else break;
                }
                return <WorkflowRunGroup key={message.id} events={runEvents} onFocusNode={focusNode} />;
              }
              return <WorkflowEventLine key={message.id} message={message as TextMessage} onFocusNode={focusNode} />;
            }
            if (message.type === 'operator_phase') {
              const tm = message as TextMessage;
              if (!tm.operatorPhase) return null;
              const errorMsg = tm.operatorPhase.phase === 'failed'
                ? tm.content.replace(/^▸ Turn failed:\s*/, '').trim() || undefined
                : undefined;
              return (
                <OperatorPhaseLine
                  key={message.id}
                  phase={tm.operatorPhase.phase}
                  error={errorMsg}
                />
              );
            }
            if (message.type === 'operator_thinking') {
              const tm = message as TextMessage;
              if (!tm.operatorThinking) return null;
              return (
                <OperatorThinking
                  key={message.id}
                  content={tm.content}
                  totalTokens={tm.operatorThinking.totalTokens}
                />
              );
            }
            if (message.type === 'operator_plan') {
              const tm = message as TextMessage;
              if (!tm.operatorPlan) return null;
              return <PlanCard key={message.id} plan={tm.operatorPlan} />;
            }
            if (message.type === 'operator_question') {
              const tm = message as TextMessage;
              if (!tm.operatorQuestion) return null;
              return <QuestionCard key={message.id} question={tm.operatorQuestion} />;
            }
            if (message.type === 'operator_summary') {
              const tm = message as TextMessage;
              if (!tm.operatorSummary) return null;
              return <SummaryPin key={message.id} summary={tm.operatorSummary} />;
            }

            // Discord-style grouping: show header only for first message in a group
            // A new group starts when: first message, sender changes, or gap > 5 minutes
            const textMsg = message as TextMessage;

            // Check for collaboration result in text messages
            if (textMsg.collaborationResult) {
              return (
                <CollaborationResultBubble
                  key={message.id}
                  coworkerName={textMsg.collaborationResult.coworkerName}
                  coworkerJobTitle={textMsg.collaborationResult.coworkerJobTitle}
                  message={textMsg.collaborationResult.coworkerMessage}
                  response={textMsg.collaborationResult.coworkerResponse}
                  tookOver={textMsg.collaborationResult.tookOver}
                  addedToTodo={textMsg.collaborationResult.addedToTodo}
                />
              );
            }
            const prevMsg = idx > 0 ? messages[idx - 1] : null;
            const prevTextMsg = prevMsg && (prevMsg.type === 'user' || prevMsg.type === 'agent' || prevMsg.type === 'thinking' || prevMsg.type === 'error')
              ? prevMsg as TextMessage
              : null;

            const isSameSender = prevTextMsg && prevTextMsg.senderId === textMsg.senderId;
            const timeDiff = prevMsg ? textMsg.timestamp - prevMsg.timestamp : Infinity;
            const isNewGroup = !isSameSender || timeDiff > 5 * 60 * 1000; // 5 minutes

            // Bind the questions array from this specific message so
            // handleQuestionsBatchSubmit can build the summary text.
            const handleThisBatchSubmit = textMsg.questionsBatch
              ? (batchId: string, answers: Record<string, string | string[]>) =>
                  handleQuestionsBatchSubmit(batchId, answers, textMsg.questionsBatch!.questions)
              : undefined;

            return (
              <TextBubble
                key={message.id}
                message={textMsg}
                showHeader={isNewGroup}
                agentId={agentId}
                filesId={filesId}
                serverUrl={serverUrl}
                onChoiceSelect={handleChoiceSelect}
                onQuestionsBatchSubmit={handleThisBatchSubmit}
                onWorkerProposalSubmit={handleWorkerProposalSubmit}
                onUpgradeClick={handleUpgradeClick}
              />
            );
          })
        )}

        {/* Thinking indicator - shown whenever the agent is running but not actively emitting */}
        {isRunning && executingTools.length === 0 && !isAgentActivelyEmitting && (
          <div className="mt-2 flex items-center gap-2 text-sm text-slate-400">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>Thinking…</span>
          </div>
        )}

        {/* Executing tools indicator - shows parallel tool execution */}
        {isRunning && executingTools.length > 0 && (
          <div className="flex flex-col gap-1.5 mt-3 px-2">
            {executingTools.map((tool) => (
              <div key={tool.toolId} className="flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-800/60 px-3 py-1.5">
                <div className="flex-shrink-0 text-slate-400">
                  {getToolIcon(tool.toolName)}
                </div>
                <span className="text-sm font-medium text-slate-200">
                  {tool.toolName.replace(/_/g, ' ')}
                </span>
                <Loader2 className="ml-auto h-3.5 w-3.5 animate-spin text-slate-400" />
              </div>
            ))}
          </div>
        )}
        </div>
      </div>

        {/* Scroll-to-bottom button — appears when scrolled away from the latest message */}
        {showScrollToBottom && messages.length > 0 && (
          <button
            type="button"
            onClick={scrollToBottom}
            aria-label="Scroll to bottom"
            title="Scroll to bottom"
            className="absolute bottom-4 right-4 z-10 flex h-9 w-9 items-center justify-center rounded-full border border-slate-600 bg-slate-800 text-slate-200 shadow-lg transition-colors hover:bg-slate-700"
          >
            <ChevronDown className="w-5 h-5" />
          </button>
        )}
      </div>

      {/* Input */}
      <div className="safe-bottom border-t border-slate-700/70 p-3">
        <ChatInput
          value={input}
          onChange={setInput}
          onKeyDown={handleKeyDown}
          onSend={handleSend}
          onStop={handleStop}
          onResume={handleResume}
          placeholder={isRunning ? 'Message (queued until it finishes)…' : isWaiting ? 'Reply…' : 'Message…'}
          textareaRef={textareaRef}
          pastedImage={pastedImage}
          onImagePaste={setPastedImage}
          onImageRemove={() => setPastedImage(null)}
          canSend={canSend}
          isRunning={isRunning}
          isWaiting={isWaiting}
        />
      </div>

      {/* Image context menu + its copy/save feedback — shared between message thumbnails and the lightbox */}
      {imageMenu.element}

      {/* Image lightbox modal */}
      {lightboxSrc && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 cursor-pointer"
          onClick={() => setLightboxSrc(null)}
        >
          <img
            src={lightboxSrc}
            alt="Full size"
            className="max-w-[90vw] max-h-[90vh] object-contain rounded-lg"
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => imageMenu.open(e, { src: lightboxSrc })}
          />
          <button
            aria-label="Close"
            className="absolute right-4 top-4 flex h-10 w-10 items-center justify-center rounded-full bg-slate-800 text-slate-200 shadow-lg transition-colors hover:bg-slate-700"
            onClick={() => setLightboxSrc(null)}
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      )}
    </div>
  );
};

export default ToolAgentChat;
