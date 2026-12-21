import fs from "fs";
import path from "path";
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
} from "@future-agi/omega-core";
import type { WorkflowCheckpointState } from "./checkpoint.js";
import type { Logger } from "./logger.js";

type Stage = (state: WorkflowCheckpointState) => Promise<void>;

/** The stage methods of FixerAgent. Each one must be safe to repeat after an interruption. */
export interface IssueStages {
  prepareWorktree: Stage;
  tirionFix: Stage;
  acceptanceGate: Stage;
  openPullRequest: Stage;
  qualityGate: Stage;
  mergeDecision: Stage;
}

const STEPS: ReadonlyArray<readonly [string, keyof IssueStages]> = [
  ["prepare_worktree", "prepareWorktree"],
  ["tirion_fix", "tirionFix"],
  ["acceptance_gate", "acceptanceGate"],
  ["open_pull_request", "openPullRequest"],
  ["quality_gate", "qualityGate"],
  ["merge_decision", "mergeDecision"],
];

function workflowFiles(stateDir: string, key: string) {
  const base = path.join(stateDir, "omega", key.replace(/[^A-Za-z0-9._-]/g, "_"));
  return { checkpoint: `${base}.checkpoint.json`, journal: `${base}.tool-journal.json` };
}

/** Delete the saved Omega checkpoint and tool journal of a workflow (for an issue, `key` is the issue key). */
export function discardIssueWorkflow(stateDir: string | undefined, key: string): void {
  if (!stateDir) return;
  const { checkpoint, journal } = workflowFiles(stateDir, key);
  for (const file of [checkpoint, `${checkpoint}.tmp`, journal, `${journal}.lock`]) {
    fs.rmSync(file, { recursive: true, force: true });
  }
}

function saveCheckpoint(file: string, checkpoint: AgentWorkflowCheckpoint): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(checkpoint), "utf8");
  fs.renameSync(`${file}.tmp`, file);
}

/** The saved checkpoint, or null when there is none that can be resumed. */
function loadCheckpoint(file: string): AgentWorkflowCheckpoint | null {
  if (!fs.existsSync(file)) return null;
  try {
    const checkpoint = JSON.parse(fs.readFileSync(file, "utf8")) as AgentWorkflowCheckpoint;
    return checkpoint.phase === "finished" ? null : checkpoint;
  } catch {
    return null;
  }
}

/** Run, or resume, the Omega workflow of one issue. See {@link runDurableWorkflow}. */
export async function runIssueWorkflow(options: {
  stages: IssueStages;
  state: WorkflowCheckpointState;
  issueKey: string;
  stateDir: string | undefined;
  logger: Logger;
}): Promise<void> {
  const { stages, state, issueKey, stateDir, logger } = options;
  await runDurableWorkflow({
    id: "sonar-issue-fix",
    name: "SonarQube issue fix",
    steps: STEPS.map(([step, method]) => [
      step,
      async () => {
        await stages[method](state);
        return { stage: state.currentStage ?? null };
      },
    ]),
    key: issueKey,
    runId: `sonar-issue-${issueKey}`,
    input: { issueKey },
    subject: `issue ${issueKey}`,
    stateDir,
    logger,
  });
}

/**
 * Run, or resume, an Omega workflow. A step that already finished is not executed again; a step that
 * was in flight or failed is. When a step throws, its own error is rethrown and the checkpoint and
 * journal stay on disk; success deletes them. Without a stateDir nothing is persisted.
 */
export async function runDurableWorkflow(options: {
  id: string;
  name: string;
  /** Each step must be safe to repeat after an interruption. */
  steps: ReadonlyArray<readonly [string, () => Promise<Record<string, string | null>>]>;
  /** Names the files on disk. */
  key: string;
  runId: string;
  input: Record<string, string>;
  /** How log lines name the thing being worked on. */
  subject: string;
  stateDir: string | undefined;
  logger: Logger;
}): Promise<void> {
  const { id, name, steps, key, runId, subject, stateDir, logger } = options;
  const files = stateDir ? workflowFiles(stateDir, key) : null;
  // Omega masks a thrown tool error into a failed run output, so the original is kept for the caller.
  let thrown: { error: unknown } | undefined;

  const keys = Object.keys(options.input);
  const tools = new ToolRegistry();
  for (const [step, run] of steps) {
    tools.register(
      tool({
        name: step,
        description: `The ${step} stage of the ${name}`,
        inputSchema: { type: "object", properties: Object.fromEntries(keys.map((k) => [k, { type: "string" }])) },
        // Lets Omega run a step again when the process died while it was in flight.
        annotations: { idempotent: true },
        execute: async () => {
          logger.infoLegacy(`omega_step: ${step} ${subject}`);
          try {
            return await run();
          } catch (error) {
            thrown = { error };
            throw error;
          }
        },
      })
    );
  }

  const args = Object.fromEntries(keys.map((k) => [k, `{{input.${k}}}`]));
  const { workflow } = defineWorkflow({
    id,
    name,
    steps: [inputStep(), ...steps.map(([step]) => toolStep(step, step, { arguments: args }))],
  });

  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools, providers: new ProviderRegistry() }),
    journal: files ? { store: new FileOmegaDurableTaskJournalStore(files.journal), runId } : false,
    // Each resume gets a fresh step budget, however many times a run was interrupted.
    superstepBudget: "per-invocation",
    // The runner awaits this, so a checkpoint is on disk before the next step starts.
    onEvent: (event) => {
      if (files && event.kind === "workflow.checkpointed" && event.checkpoint) {
        saveCheckpoint(files.checkpoint, event.checkpoint);
      }
    },
  });

  const input = { input: options.input };
  const checkpoint = files ? loadCheckpoint(files.checkpoint) : null;
  let output;
  if (checkpoint) {
    const completed = checkpoint.completedNodeIds;
    // A failed checkpoint has no next nodes: the failed step is the scheduled one that did not complete.
    const next =
      checkpoint.phase === "failed"
        ? checkpoint.scheduledNodeIds.filter((id) => !completed.includes(id))
        : checkpoint.nextNodeIds;
    logger.infoLegacy(
      `omega_workflow_resume: ${subject} completed=[${completed.join(", ")}] next=[${next.join(", ")}]`
    );
    output = await runner.resume(workflow, input, { checkpoint });
  } else {
    logger.infoLegacy(`omega_workflow_start: ${subject}`);
    output = await runner.run(workflow, input);
  }

  if (output.status !== "succeeded") {
    if (thrown) throw thrown.error;
    const reason = output.steps.find((step) => step.status === "failed")?.error ?? "no step error";
    throw new Error(`Omega workflow ${output.status} for ${subject}: ${reason}`);
  }
  discardIssueWorkflow(stateDir, key);
}
