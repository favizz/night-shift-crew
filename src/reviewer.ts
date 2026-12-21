/**
 * The second agent: a separate Tirion session that tries to refute the fix, using Omega's
 * adversarial verification protocol.
 */
import {
  buildAdversarialVerifyPrompt,
  parseAdversarialVerifyResult,
  type AdversarialVerdict,
} from "@future-agi/omega-core";
import type { Logger } from "./logger.js";
import { oneLine } from "./proof.js";

export const REVIEW_INSTRUCTION =
  "Look for any change in runtime behaviour, timing, error handling or public types. A lint fix must not change behaviour.";

export interface ReviewRequest {
  task: string;
  claimedSolution: string;
  diff: string;
}

export interface Review {
  verdict: AdversarialVerdict;
  refutation?: string;
  /** The reviewing session did not run, so there is no opinion on the change. */
  couldNotRun?: boolean;
}

export function buildReviewPrompt(request: ReviewRequest): string {
  const prompt = buildAdversarialVerifyPrompt({
    task: request.task,
    claimedSolution: request.claimedSolution,
    turnEvidence: { workspaceDiff: request.diff },
  });
  return `${prompt}\n${REVIEW_INSTRUCTION}`;
}

/**
 * `ask` returns the reply of the reviewing session, or null when it could not run. Any failure or
 * unclear reply is "uncertain", which never merges.
 */
export async function reviewChange(options: {
  prNumber: number;
  request: ReviewRequest;
  ask: (prompt: string) => Promise<string | null>;
  logger: Logger;
}): Promise<Review> {
  const { prNumber, request, ask, logger } = options;
  let review: Review = { verdict: "uncertain" };
  try {
    const reply = await ask(buildReviewPrompt(request));
    if (reply === null) {
      review.couldNotRun = true;
    } else if (reply.trim()) {
      const { verdict, refutation } = parseAdversarialVerifyResult(reply);
      review = { verdict, ...(refutation ? { refutation: oneLine(refutation) } : {}) };
    }
  } catch (err: unknown) {
    review.couldNotRun = true;
    logger.warnLegacy(`review_failed: PR #${prNumber} ${oneLine(err instanceof Error ? err.message : String(err))}`);
  }
  logger.infoLegacy(`review_verdict: PR #${prNumber} ${review.verdict} ${review.refutation ?? "-"}`);
  return review;
}
