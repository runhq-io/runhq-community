/**
 * `runhq audit <verb>` — the part of the job-terminal CLI (runhqCli.ts) a
 * deploy audit's JOB answers with (DeployAuditJobs). Spliced into the same
 * self-contained script, so it obeys the same rules: it runs as CommonJS or ESM
 * (modules come from `await import("node:…")`, never `require`), nothing about the process
 * that wrote it, and every rule checked by the server (routes/jobAudit.ts →
 * DeployService.receiveAuditJobReport), never here. The script reads the file,
 * sends it, and prints the answer.
 */
import { DEPLOY_AUDIT_RESULT_SCHEMA } from '@runhq/server-protocol';
import type { RunhqCliCommand } from './runhqCli.js';

/** What `runhq audit help` prints: the commands and the exact answer shape. */
export const AUDIT_CLI_HELP = `runhq audit — answer a deploy audit, from the audit's job

RunHQ runs a whole-project deploy audit as a job. The job reviews the project and sends its
answer with \`runhq audit report\`; RunHQ decides from it whether the audit passed, blocked the
deploy (findings at or above the audit's block level), or is incomplete (coverage.complete is
false: what was read is clean, the rest has no verdict).

Commands
  runhq audit report <file.json>
      Send the answer. RunHQ checks it and says what to correct when it refuses it; correct it and
      send it again. Accepted once. It marks the job done.
  runhq audit help

The answer (JSON Schema):
${JSON.stringify(DEPLOY_AUDIT_RESULT_SCHEMA, null, 2)}

Example:
{
  "summary": "Full audit of the whole project (standard profile): 41 coverage units, all covered. One confirmed finding.",
  "findings": [
    { "severity": "high", "title": "Any member can read another company's invoices", "file": "api/invoices.php", "line": 88,
      "detail": "show() loads the invoice by id without checking company_id ...", "fix": "Scope the query to the caller's company_id." }
  ],
  "coverage": { "complete": true, "notReviewed": null }
}
`;

/** Constants the audit functions read; they go at the TOP of the script (see runhqCliEvolve.ts). */
export const RUNHQ_AUDIT_CLI_PRELUDE: readonly string[] = [
  `const AUDIT_HELP = ${JSON.stringify(AUDIT_CLI_HELP)};`,
];

/** The functions. Declarations are hoisted, so the dispatcher in runhqCli.ts can call them from above. */
export const RUNHQ_AUDIT_CLI_LINES: readonly string[] = [
  'function auditHelp() { process.stdout.write(AUDIT_HELP); }',
  'function auditFail(message, code) {',
  '  console.error(message);',
  '  process.exit(code === undefined ? 1 : code);',
  '}',
  'async function auditMain(args) {',
  '  const verb = args[0];',
  '  if (verb !== "report") auditFail("Usage: runhq audit report <file.json>\\nRun `runhq audit help` for the answer\'s shape.", 2);',
  '  const file = args[1];',
  '  if (!file || args.length !== 2) auditFail("Usage: runhq audit report <file.json>", 2);',
  '  let text;',
  '  const fs = await import("node:fs");',
  '  try { text = fs.readFileSync(file, "utf8"); } catch (err) { auditFail(`Cannot read ${file}: ${err && err.message ? err.message : String(err)}`); }',
  '  try { JSON.parse(text); } catch (err) { auditFail(`${file} is not valid JSON: ${err && err.message ? err.message : String(err)}`); }',
  '  const url = `http://127.0.0.1:${port}/api/jobs/${encodeURIComponent(jobId)}/audit/report`;',
  '  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-RunHQ-Job-Token": token }, body: text });',
  '  const raw = await res.text();',
  '  let parsed = null;',
  '  try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }',
  '  if (!res.ok || !parsed || parsed.ok !== true) auditFail((parsed && parsed.error) || raw || ("HTTP " + res.status));',
  '  const d = parsed.data;',
  '  const where = d.runs.map((r) => r.environmentName + (r.deployRunning ? "" : " (that deploy had already ended; the result is recorded with it)")).join(", ");',
  '  console.log(`Audit reported: ${d.outcome}. Recorded on the deploy to ${where}. This job is done.`);',
  '}',
];

/** `runhq audit` (routes/jobAudit.ts). */
export const RUNHQ_AUDIT_CLI_COMMAND: RunhqCliCommand = {
  name: 'audit',
  fn: 'audit',
  help: 'no-argument-or-help',
  prelude: RUNHQ_AUDIT_CLI_PRELUDE,
  lines: RUNHQ_AUDIT_CLI_LINES,
  jobTokenRoutes: [
    'audit/report',
  ],
};
