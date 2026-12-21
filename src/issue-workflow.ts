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

function issueFiles(stateDir: string, issueKey: string) {
  const base = path.join(stateDir, "omega", issueKey.replace(/[^A-Za-z0-9._-]/g, "_"));
  return { checkpoint: `${base}.checkpoint.json`, journal: `${base}.tool-journal.json` };
}

/** Delete the saved Omega checkpoint and tool journal of an issue. */
export function discardIssueWorkflow(stateDir: string | undefined, issueKey: string): void {
  if (!stateDir) return;
  const { checkpoint, journal } = issueFiles(stateDir, issueKey);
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

/**
 * Run, or resume, the Omega workflow of one issue. A step that already finished is not executed again;
 * a step that was in flight or failed is. When a stage throws, its own error is rethrown and the
 * checkpoint and journal stay on disk. Without a stateDir nothing is persisted.
 */
export async function runIssueWorkflow(options: {
  stages: IssueStages;
  state: WorkflowCheckpointState;
  issueKey: string;
  stateDir: string | undefined;
  logger: Logger;
}): Promise<void> {
  const { stages, state, issueKey, stateDir, logger } = options;
  const files = stateDir ? issueFiles(stateDir, issueKey) : null;
  // Omega masks a thrown tool error into a failed run output, so the original is kept for the caller.
  let thrown: { error: unknown } | undefined;

  const tools = new ToolRegistry();
  for (const [step, method] of STEPS) {
    tools.register(
      tool({
        name: step,
        description: `The ${step} stage of a SonarQube issue fix`,
        inputSchema: { type: "object", properties: { issueKey: { type: "string" } } },
        // Lets Omega run a step again when the process died while it was in flight.
        annotations: { idempotent: true },
        execute: async () => {
          logger.infoLegacy(`omega_step: ${step} issue ${issueKey}`);
          try {
            await stages[method](state);
          } catch (error) {
            thrown = { error };
            throw error;
          }
          return { stage: state.currentStage ?? null };
        },
      })
    );
  }

  const { workflow } = defineWorkflow({
    id: "sonar-issue-fix",
    name: "SonarQube issue fix",
    steps: [
      inputStep(),
      ...STEPS.map(([step]) => toolStep(step, step, { arguments: { issueKey: "{{input.issueKey}}" } })),
    ],
  });

  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools, providers: new ProviderRegistry() }),
    journal: files
      ? { store: new FileOmegaDurableTaskJournalStore(files.journal), runId: `sonar-issue-${issueKey}` }
      : false,
    // Each resume gets a fresh step budget, however many times an issue was interrupted.
    superstepBudget: "per-invocation",
    // The runner awaits this, so a checkpoint is on disk before the next step starts.
    onEvent: (event) => {
      if (files && event.kind === "workflow.checkpointed" && event.checkpoint) {
        saveCheckpoint(files.checkpoint, event.checkpoint);
      }
    },
  });

  const input = { input: { issueKey } };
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
      `omega_workflow_resume: issue ${issueKey} completed=[${completed.join(", ")}] next=[${next.join(", ")}]`
    );
    output = await runner.resume(workflow, input, { checkpoint });
  } else {
    logger.infoLegacy(`omega_workflow_start: issue ${issueKey}`);
    output = await runner.run(workflow, input);
  }

  if (output.status !== "succeeded") {
    if (thrown) throw thrown.error;
    const reason = output.steps.find((step) => step.status === "failed")?.error ?? "no step error";
    throw new Error(`Omega workflow ${output.status} for issue ${issueKey}: ${reason}`);
  }
  discardIssueWorkflow(stateDir, issueKey);
}
