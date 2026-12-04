import { runSuggestionDiscoveryAgent } from "./suggestionAgent";
import { logger } from "./logger";
import { reportSystemError } from "./bugRabbit";

// Once a day is plenty — this is a "trickle a few candidates in for admin
// review" job, not a real-time feed, and matches the daily cadence
// runSuggestionDiscoveryAgent's own category rotation assumes.
const POLL_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Off unless SUGGESTIONS_AGENT_ENABLED=true. Suggestions is hidden in the UI
// (the frontend's lib/featureFlags.ts SUGGESTIONS_ENABLED), yet this kept
// making a daily paid model call with web search to fill a review queue
// nobody can reach. Opt back in with the env var when the feature returns.
export function suggestionAgentEnabled(): boolean {
  return process.env.SUGGESTIONS_AGENT_ENABLED === "true";
}

// Returns whether it started, for tests.
export function startSuggestionAgentScheduler(): boolean {
  if (!suggestionAgentEnabled()) return false;
  setInterval(async () => {
    try {
      await runSuggestionDiscoveryAgent();
    } catch (err) {
      logger.error({ err }, "Suggestion discovery sweep failed");
      reportSystemError(err, "scheduler:suggestionAgentScheduler");
    }
  }, POLL_INTERVAL_MS).unref();
  return true;
}
