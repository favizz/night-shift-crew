import { loadConfig } from "./config.js";
import { Logger } from "./logger.js";
import { CheckpointManager } from "./checkpoint.js";
import { OmegaSonarWorkflow } from "./workflow.js";

async function main() {
  const args = process.argv.slice(2);
  const config = loadConfig();
  const logger = new Logger(config);

  logger.infoLegacy("Starting Omega SonarQube Night Shift Crew...");
  logger.infoLegacy(`Target repository: ${config.targetRepoPath}`);
  logger.infoLegacy(`SonarQube project: ${config.sonarProjectKey}`);
  logger.infoLegacy(`GitHub repository: ${config.repoFullName}`);

  const checkpointManager = new CheckpointManager(config.targetRepoPath, logger);

  if (args.includes("--reset")) {
    logger.infoLegacy("Resetting checkpoint file as requested...");
    const state = checkpointManager.createInitialState();
    checkpointManager.save(state);
    logger.infoLegacy("Checkpoint reset to initial state.");
    return;
  }

  const maxIssuesIdx = args.indexOf("--max-issues");
  let maxIssues: number | undefined;
  if (maxIssuesIdx !== -1 && args[maxIssuesIdx + 1]) {
    maxIssues = Number.parseInt(args[maxIssuesIdx + 1], 10);
    logger.infoLegacy(`Max issues to fix limited to ${maxIssues}`);
  }

  const workflow = new OmegaSonarWorkflow({
    config,
    logger,
  });

  if (args.includes("--omega-runner")) {
    logger.infoLegacy("Running via Omega AgentWorkflowRunner...");
    const { runner, workflow: omegaWf } = workflow.createOmegaDurableWorkflow();
    const result = await runner.run(omegaWf, {
      input: { runId: `omega-run-${Date.now()}`, maxIssues: maxIssues ?? 10 },
    });
    logger.infoLegacy("Omega durable workflow completed: " + JSON.stringify(result));
    return;
  }

  // Direct workflow execution with checkpointing and resume support
  const finalState = await workflow.runOrResume({ maxIssues });
  logger.infoLegacy(
    `Workflow finished with phase '${finalState.phase}'. Total fixed: ${finalState.completedIssueKeys.length}, Failed: ${finalState.failedIssueKeys.length}, Remaining: ${finalState.queue.length}`
  );
}

if (process.env.NODE_ENV !== "test") {
  main().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Fatal error: ${msg}`);
    process.exit(1);
  });
}
