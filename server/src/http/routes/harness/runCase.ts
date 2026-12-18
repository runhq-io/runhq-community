import type { WorkflowDefinition } from '@runhq/server-protocol';
import type { HarnessCase } from '../tests-harness.js';
import type { OutcomeJudgement } from './evaluateOutcome.js';
import type { RunCasePorts } from './ports.js';

export interface HarnessRunResult {
  caseId: string;
  jobId: string;
  channelId: string;
  finalGraph: WorkflowDefinition;
  topology: string;
  transcript: { role: string; text: string }[];
  answeredQuestions: string[];
  structuralOk: boolean;
  verdict: OutcomeJudgement['verdict'];
  reasoning: string;
}

export async function runHarnessCase(
  c: HarnessCase,
  ports: RunCasePorts,
  opts: { pollMs: number; maxPolls: number },
): Promise<HarnessRunResult> {
  const { jobId, channelId } = ports.startJob(c.prompt);
  const answered: string[] = [];
  let answerIdx = 0;

  let built = false;

  for (let i = 0; i < opts.maxPolls; i++) {
    await ports.sleep(opts.pollMs);
    const transcript = ports.readTranscript(channelId);
    const graph = ports.getJobGraph(jobId);
    if (graph && ports.isBuilt(graph)) {
      built = true;
      break;
    }
    if (ports.pendingQuestion(transcript)) {
      const ans = c.askUserAnswers[answerIdx] ??
        'Proceed now — pick sensible defaults and build the full graph.';
      answerIdx++;
      answered.push(ans);
      ports.postUserMessage(channelId, ans);
    }
  }

  const finalGraph = ports.getJobGraph(jobId);
  if (!built || !finalGraph) {
    return {
      caseId: c.id, jobId, channelId,
      finalGraph: finalGraph ?? ({ nodes: [], edges: [] } as WorkflowDefinition),
      topology: finalGraph ? ports.formatTopology(finalGraph) : '(none)',
      transcript: ports.readTranscript(channelId),
      answeredQuestions: answered,
      structuralOk: false, verdict: 'fail',
      reasoning: 'design loop never built a graph (timed out as an unbuilt seed)',
    };
  }

  const presentTypes: Set<string> = new Set(finalGraph.nodes.map(n => n.type));
  const expectedTypesPresent = c.expectNodeTypes.every(t => presentTypes.has(t));
  const structuralOk = expectedTypesPresent;

  const topology = ports.formatTopology(finalGraph);
  const transcript = ports.readTranscript(channelId);
  const judged = await ports.evaluate({
    expected: c.expectedOutcome,
    topology,
    transcript: transcript.map(m => `${m.role}: ${m.text}`).join('\n'),
  });

  // Verdict policy: structural is the deterministic gate (deterministic,
  // no LLM). When structural passes, defer to the judge. When structural
  // fails, force fail regardless of what the judge said. The judge is sonnet
  // at temp 0 but still occasionally hallucinates "no graph provided"; never
  // let a flaky judge call mask a real structural defect, and never let a
  // judge "pass" override a structural failure.
  const verdict = !structuralOk ? 'fail' : judged.verdict;
  const missingTypes = c.expectNodeTypes.filter(t => !presentTypes.has(t));
  const structuralReason = !expectedTypesPresent
    ? `missing required node types: ${missingTypes.join(', ')}`
    : '';
  return {
    caseId: c.id, jobId, channelId, finalGraph, topology, transcript,
    answeredQuestions: answered,
    structuralOk, verdict,
    reasoning: structuralOk ? judged.reasoning
      : `${structuralReason}; ${judged.reasoning}`,
  };
}
