import { createHash } from 'node:crypto';
import { AGENT_TOOLS, agentTools, LOOP_NOTICE, LOOP_STOP, MAX_ACTIONS_PER_TURN, SCREEN_IS_DATA, systemPrompt } from './agent.ts';
import { BRIEFS, briefWords, END_EXPLORATION_TOOL, EXPLORE_BUDGET, exploreSystemPrompt, REPORT_ISSUE_TOOL } from './explore.ts';
import { CRAWL_PROMPT } from './crawl.ts';

/**
 * WHAT THE EXPLORER IS TOLD, AS ONE HASH (AI Explore E5.3, Arc P2-3 #312): the system prompts, every
 * brief's words, the tools and their schemas, and the limits that shape a run. Change any of it and
 * the hash changes. Which model answers it is the farm's configuration, kept beside the hash, not in it.
 *
 * The benchmark's score is only true of the prompt it was measured on. `bench/baseline.json` records
 * that prompt's hash with the score, and a test (`bench-gate.test.ts`) fails when the code's hash is
 * not the recorded one, so a prompt change cannot pass CI as if nothing had changed. The farm says
 * which prompt it runs (`GET /v1/ai/bench` → `promptFingerprint`), and `deploy/bench-gate.mjs`
 * records a new score only if it is no worse than the last one.
 *
 * After a deliberate prompt change: `npm run -s bench:fingerprint -w apps/api` writes the new hash
 * into the baseline and marks its score stale, so the next measurement is compared with the score of
 * the prompt before it.
 */

/** A persona with nothing in it but placeholders: the prompt's own words are what is hashed. */
const PLACEHOLDER = { persona: { name: '<name>', about: '<about>', goal: '<goal>' }, focus: '<focus>' };

export function explorerPromptParts(): Record<string, unknown> {
  return {
    task: systemPrompt('android', 'flash'),
    taskGuarded: systemPrompt('android', 'flash', ['<SECRET>'], true, true),
    explore: Object.fromEntries(BRIEFS.map((brief) => [brief, exploreSystemPrompt('android', { ...PLACEHOLDER, brief })])),
    exploreColour: exploreSystemPrompt('android', { ...PLACEHOLDER, brief: 'explore', colourFilter: 'deuteranopia', unreached: ['<path>'] }),
    briefs: Object.fromEntries(BRIEFS.map((brief) => [brief, briefWords(brief, '<focus>')])),
    tools: { agent: AGENT_TOOLS, explore: agentTools(true, false, true, false), reproduce: agentTools(true, false, true, true), report: REPORT_ISSUE_TOOL, end: END_EXPLORATION_TOOL },
    crawl: CRAWL_PROMPT,
    screenIsData: SCREEN_IS_DATA,
    limits: { LOOP_NOTICE, LOOP_STOP, MAX_ACTIONS_PER_TURN, EXPLORE_BUDGET },
  };
}

/**
 * The first 16 hex characters of the parts' SHA-256: enough to tell prompts apart, short enough to
 * read. The prompts are code, so one process has one: computed once, then every run reads it (P0-6).
 */
let fingerprint: string | null = null;
export function explorerFingerprint(): string {
  fingerprint ??= createHash('sha256').update(JSON.stringify(explorerPromptParts())).digest('hex').slice(0, 16);
  return fingerprint;
}
