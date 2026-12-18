import type { WorkflowDefinition } from '@runhq/server-protocol';
import type { OutcomeJudgement } from './evaluateOutcome.js';
export interface RunCasePorts {
  startJob(prompt: string): { jobId: string; channelId: string };
  readTranscript(channelId: string): { role: string; text: string }[];
  postUserMessage(channelId: string, text: string): void;
  getJobGraph(jobId: string): WorkflowDefinition | null;
  saveJobGraph(jobId: string, def: WorkflowDefinition): void;
  isBuilt(def: WorkflowDefinition): boolean;
  pendingQuestion(transcript: { role: string; text: string }[]): boolean;
  formatTopology(def: WorkflowDefinition): string;
  evaluate(a: { expected: string; topology: string; transcript: string }): Promise<OutcomeJudgement>;
  sleep(ms: number): Promise<void>;
}
