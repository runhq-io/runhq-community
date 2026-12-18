import { randomBytes } from 'crypto';

// Re-export verb-animal name generator
export { generateVerbAnimalName, getVerbAnimalWordlists } from './verbAnimalName.js';
export type { VerbAnimalWordlists, VerbAnimalNameOptions } from './verbAnimalName.js';

/**
 * Generate a prefixed ID.
 *
 * Uses an alphanumeric alphabet (no _ or -) to avoid ambiguous IDs.
 * base64url includes _ and -, which when placed after the prefix separator _
 * creates IDs like ch__xxx or ch_-xxx that can be mangled by URL normalization
 * or transport layers.
 */
const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export function generateId(prefix: string): string {
  const bytes = randomBytes(16);
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  }
  return `${prefix}_${id}`;
}

/**
 * Generate IDs for different entity types
 */
export const ids = {
  server: () => generateId('srv'),
  agent: () => generateId('agent'),
  group: () => generateId('group'),
  category: () => generateId('cat'),
  conv: () => generateId('conv'),
  msg: () => generateId('msg'),
  serverSettings: () => generateId('pset'),
  chatChannel: () => generateId('ch'),
  chatMsg: () => generateId('cmsg'),
  role: () => generateId('role'),
  userRole: () => generateId('ur'),
  channelOverride: () => generateId('cro'),
  categoryOverride: () => generateId('cato'),
  agentOverride: () => generateId('ago'),
  inviteLink: () => generateId('inv'),
  channelAgent: () => generateId('ca'),
  tankOverride: () => generateId('tro'),
  // Redesign entities
  tank: () => generateId('tank'),
  agentEntity: () => generateId('ae'),
  todo: () => generateId('todo'),
  todoComment: () => generateId('tc'),
  activity: () => generateId('act'),
  job: () => generateId('job'),
  jobConv: () => generateId('jconv'),
  jobMsg: () => generateId('jmsg'),
  serviceCredential: () => generateId('sc'),
  workflow: () => generateId('wf'),
  jobWorkflow: () => generateId('jwf'),
  workflowRun: () => generateId('wrun'),
  workflowRunStep: () => generateId('wstep'),
  workflowRunEvent: () => generateId('wre'),
  operatorAgent: () => generateId('op'),
  operatorTurn: () => generateId('ot'),
  activeGoal: () => generateId('ag'),
  workflowAuditLog: () => generateId('wal'),
  prAudit: () => generateId('pra'),
  deployEnv: () => generateId('denv'),
  deployRun: () => generateId('drun'),
  deployAudit: () => generateId('daud'),
  deployEnvChange: () => generateId('dchg'),
  operatorApproval: () => generateId('oap'),
  workflowNode: () => generateId('wnode'),
  workflowEdge: () => generateId('wedge'),
  // M8 cooperation primitives
  operatorUserQuestion: () => generateId('qu'),
  operatorPlan: () => generateId('pl'),
  operatorSummary: () => generateId('sm'),
  planStep: () => generateId('st'),
};

/**
 * Sleep for a given number of milliseconds
 */
export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Retry a function with exponential backoff
 */
export async function retry<T>(
  fn: () => Promise<T>,
  options: {
    retries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    onRetry?: (error: Error, attempt: number) => void;
  } = {}
): Promise<T> {
  const { retries = 3, baseDelayMs = 100, maxDelayMs = 5000, onRetry } = options;

  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      if (attempt < retries) {
        const delay = Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
        onRetry?.(lastError, attempt + 1);
        await sleep(delay);
      }
    }
  }

  throw lastError;
}

/**
 * Parse JSON safely, returning undefined on failure
 */
export function safeJsonParse<T>(json: string): T | undefined {
  try {
    return JSON.parse(json) as T;
  } catch {
    return undefined;
  }
}

/**
 * Get current timestamp in ISO format
 */
export function now(): Date {
  return new Date();
}

/**
 * Check if a value is defined (not null or undefined)
 */
export function isDefined<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

/**
 * Pick defined values from an object
 */
export function pickDefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const result: Partial<T> = {};
  for (const key in obj) {
    if (isDefined(obj[key])) {
      result[key] = obj[key];
    }
  }
  return result;
}
