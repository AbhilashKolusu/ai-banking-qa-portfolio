#!/usr/bin/env ts-node
/**
 * triage.ts — LLM-powered test failure classification.
 *
 * Reads the Playwright JSON results file (test-results/results.json),
 * finds failed tests, and asks the LLM to classify each failure into:
 *
 * - REAL_BUG:       Application behaviour differs from expected spec
 * - LOCATOR_DRIFT:  Selector no longer matches — HTML/CSS changed
 * - FLAKY:          Timing/network issue — test may pass on re-run
 * - ENV_ISSUE:      Infrastructure problem (app down, wrong URL, auth expired)
 * - TEST_BUG:       Incorrect assertion or test logic problem
 *
 * Output:
 * - Prints a markdown summary to stdout
 * - In CI: writes to $GITHUB_STEP_SUMMARY for the Actions job summary
 * - On pull requests in CI: posts (or updates) one PR comment via the GitHub
 *   API, when GITHUB_TOKEN is set and the run has failures or an earlier
 *   triage comment exists
 *
 * Usage:
 *   npx ts-node scripts/triage.ts
 *   npx ts-node scripts/triage.ts --results path/to/results.json
 */

import * as fs from 'fs';
import * as path from 'path';
import { chat } from '../utils/llm-client';
import { log } from '../utils/logger';
import dotenv from 'dotenv';
dotenv.config();

// Shapes of the Playwright JSON reporter output (only the fields used here).
// A suite holds specs; a spec holds one test per project; a test holds one
// result per attempt (retries included).
interface PlaywrightAttempt {
  status: string;
  duration: number;
  retry: number;
  error?: { message?: string; snippet?: string; stack?: string };
}

interface PlaywrightTest {
  projectName: string;
  status: 'expected' | 'unexpected' | 'flaky' | 'skipped';
  results: PlaywrightAttempt[];
}

interface PlaywrightSpec {
  title: string;
  file: string;
  line: number;
  tests: PlaywrightTest[];
}

interface PlaywrightSuite {
  title: string;
  file?: string;
  specs?: PlaywrightSpec[];
  suites?: PlaywrightSuite[];
}

interface PlaywrightResults {
  stats: {
    expected: number;
    unexpected: number;
    skipped: number;
    flaky: number;
  };
  suites: PlaywrightSuite[];
}

/** One failed test in one project, with its last attempt's error. */
interface Failure {
  title: string;
  project: string;
  file: string;
  line: number;
  retry: number;
  duration: number;
  error?: PlaywrightAttempt['error'];
}

type FailureCategory =
  | 'REAL_BUG'
  | 'LOCATOR_DRIFT'
  | 'FLAKY'
  | 'ENV_ISSUE'
  | 'TEST_BUG'
  | 'UNKNOWN';

interface TriageResult {
  testTitle: string;
  file: string;
  errorMessage: string;
  category: FailureCategory;
  explanation: string;
  suggestedAction: string;
}

const SYSTEM_PROMPT = `You are a senior QA engineer and test automation expert.
Analyse the following failed Playwright test and classify the failure.

Categories:
- REAL_BUG: The application behaviour changed or is wrong — a real defect
- LOCATOR_DRIFT: A CSS/ARIA selector no longer matches — HTML structure changed
- FLAKY: Timing, network, or race condition — test may pass on retry
- ENV_ISSUE: Infrastructure problem — app is down, wrong env, auth expired
- TEST_BUG: Incorrect assertion, wrong test logic, or outdated expected value

Respond in this exact JSON format (no markdown, just JSON):
{
  "category": "REAL_BUG|LOCATOR_DRIFT|FLAKY|ENV_ISSUE|TEST_BUG|UNKNOWN",
  "explanation": "One sentence explaining what went wrong",
  "suggestedAction": "One sentence recommending what to do next"
}`;

/**
 * Walks the report and returns every test whose final status is "unexpected"
 * (failed on every attempt). Flaky tests passed on retry and are not triaged.
 */
function collectFailures(suites: PlaywrightSuite[], titlePath: string[] = []): Failure[] {
  const failures: Failure[] = [];
  for (const suite of suites) {
    // The top-level suite title is the file name; keep only describe titles.
    const path = suite.file && titlePath.length === 0 ? [] : [...titlePath, suite.title];
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests) {
        if (t.status !== 'unexpected') continue;
        const last = t.results[t.results.length - 1];
        failures.push({
          title: [...path, spec.title].filter(Boolean).join(' › '),
          project: t.projectName,
          file: spec.file,
          line: spec.line,
          retry: last?.retry ?? 0,
          duration: last?.duration ?? 0,
          error: last?.error,
        });
      }
    }
    failures.push(...collectFailures(suite.suites ?? [], path));
  }
  return failures;
}

async function triageFailure(failure: Failure): Promise<TriageResult> {
  const errorText = stripAnsi(failure.error?.message ?? 'No error message');
  const snippet = stripAnsi(failure.error?.snippet ?? '');
  const testTitle = failure.project ? `[${failure.project}] ${failure.title}` : failure.title;
  const file = `${failure.file}:${failure.line}`;

  const prompt = `Test: ${testTitle}
File: ${file}
Retries: ${failure.retry}
Duration: ${failure.duration}ms

Error:
${errorText}

${snippet ? `Code snippet:\n${snippet}` : ''}`;

  const response = await chat(prompt, SYSTEM_PROMPT);

  if (!response) {
    return {
      testTitle,
      file,
      errorMessage: errorText.slice(0, 300),
      category: 'UNKNOWN',
      explanation: 'LLM unavailable — set ANTHROPIC_API_KEY for AI triage',
      suggestedAction: 'Review error message manually',
    };
  }

  try {
    const parsed = JSON.parse(response.content) as {
      category: FailureCategory;
      explanation: string;
      suggestedAction: string;
    };
    return {
      testTitle,
      file,
      errorMessage: errorText.slice(0, 300),
      category: parsed.category in CATEGORY_EMOJI ? parsed.category : 'UNKNOWN',
      explanation: parsed.explanation,
      suggestedAction: parsed.suggestedAction,
    };
  } catch {
    return {
      testTitle,
      file,
      errorMessage: errorText.slice(0, 300),
      category: 'UNKNOWN',
      explanation: response.content.slice(0, 200),
      suggestedAction: 'Review error manually',
    };
  }
}

/** Playwright error messages carry terminal colour codes. */
function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

const CATEGORY_EMOJI: Record<FailureCategory, string> = {
  REAL_BUG: '🐛',
  LOCATOR_DRIFT: '🎯',
  FLAKY: '🌊',
  ENV_ISSUE: '🔧',
  TEST_BUG: '📝',
  UNKNOWN: '❓',
};

function buildMarkdownSummary(results: TriageResult[], stats: PlaywrightResults['stats']): string {
  const lines: string[] = [
    '# 🤖 AI Failure Triage Report',
    '',
    `> Generated by LLM-powered triage | ${new Date().toISOString()}`,
    '',
    '## Test Run Summary',
    '',
    `| Metric | Count |`,
    `|--------|-------|`,
    `| ✅ Passed | ${stats.expected} |`,
    `| ❌ Failed | ${stats.unexpected} |`,
    `| ⏭️ Skipped | ${stats.skipped} |`,
    `| 🌊 Flaky | ${stats.flaky} |`,
    '',
  ];

  if (results.length === 0) {
    lines.push('✅ **No failures to triage.**');
    return lines.join('\n');
  }

  lines.push('## Failure Analysis', '');

  for (const r of results) {
    const emoji = CATEGORY_EMOJI[r.category];
    lines.push(
      `### ${emoji} \`${r.testTitle}\``,
      '',
      `**Category:** \`${r.category}\`  `,
      `**File:** \`${r.file}\`  `,
      '',
      `**What happened:** ${r.explanation}`,
      '',
      `**Suggested action:** ${r.suggestedAction}`,
      '',
      `<details><summary>Error message</summary>`,
      '',
      '```',
      r.errorMessage,
      '```',
      '',
      '</details>',
      '',
      '---',
      '',
    );
  }

  // Category breakdown
  const counts = results.reduce<Record<string, number>>((acc, r) => {
    acc[r.category] = (acc[r.category] ?? 0) + 1;
    return acc;
  }, {});

  lines.push('## Category Breakdown', '');
  for (const [cat, count] of Object.entries(counts)) {
    lines.push(`- ${CATEGORY_EMOJI[cat as FailureCategory]} **${cat}**: ${count}`);
  }

  return lines.join('\n');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const resultsIndex = args.indexOf('--results');
  const resultsPath = resultsIndex !== -1
    ? args[resultsIndex + 1]
    : path.resolve(process.cwd(), 'test-results/results.json');

  if (!fs.existsSync(resultsPath)) {
    log.warn(`[triage] Results file not found: ${resultsPath}`);
    log.warn('[triage] Run playwright test first to generate results.json');
    process.exit(0); // Non-fatal — CI should still pass setup
  }

  const rawResults: PlaywrightResults = JSON.parse(
    fs.readFileSync(resultsPath, 'utf-8'),
  );

  const failures = collectFailures(rawResults.suites);

  if (failures.length === 0) {
    log.info('[triage] No failures found — all tests passed!');
    const summary = buildMarkdownSummary([], rawResults.stats);
    writeSummary(summary);
    // Only update an existing comment: a green run needs no new PR noise.
    await postPrComment(summary, { createIfMissing: false });
    return;
  }

  log.info(`[triage] Triaging ${failures.length} failure(s)...`);

  const triageResults = await Promise.all(failures.map(triageFailure));

  const summary = buildMarkdownSummary(triageResults, rawResults.stats);
  console.log(summary);
  writeSummary(summary);
  await postPrComment(summary, { createIfMissing: true });

  // Save as JSON for programmatic use
  const jsonOutput = path.resolve(process.cwd(), 'test-results/triage.json');
  fs.mkdirSync(path.dirname(jsonOutput), { recursive: true });
  fs.writeFileSync(jsonOutput, JSON.stringify(triageResults, null, 2));
  log.info(`[triage] Results saved to ${jsonOutput}`);
}

function writeSummary(content: string): void {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) {
    try {
      fs.appendFileSync(summaryFile, content + '\n');
      log.info('[triage] Written to GitHub Actions job summary');
    } catch (err) {
      log.warn(`[triage] Could not write to GITHUB_STEP_SUMMARY: ${String(err)}`);
    }
  }
}

/** Hidden marker that identifies the triage comment so reruns update it. */
const COMMENT_MARKER = '<!-- ai-failure-triage -->';

/** The pull request number of this Actions run, if it was triggered by one. */
function pullRequestNumber(): number | undefined {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath || !fs.existsSync(eventPath)) return undefined;
  try {
    const event = JSON.parse(fs.readFileSync(eventPath, 'utf-8')) as {
      pull_request?: { number?: number };
    };
    return event.pull_request?.number;
  } catch {
    return undefined;
  }
}

/**
 * Posts the summary as a PR comment, or edits the earlier triage comment so a
 * PR carries one up-to-date report instead of one per push. Never throws:
 * triage is advisory and must not fail CI (fork PRs, for example, get a
 * read-only token and are skipped with a warning).
 */
async function postPrComment(
  summary: string,
  { createIfMissing }: { createIfMissing: boolean },
): Promise<void> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const pr = pullRequestNumber();
  if (!token || !repo || !pr) return; // Local run, push build, or no token

  const api = process.env.GITHUB_API_URL ?? 'https://api.github.com';
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
  const body = JSON.stringify({ body: `${COMMENT_MARKER}\n${summary}` });

  try {
    const existing = await findTriageComment(api, repo, pr, headers);
    let res: Response;
    if (existing) {
      res = await fetch(`${api}/repos/${repo}/issues/comments/${existing}`, {
        method: 'PATCH',
        headers,
        body,
      });
    } else if (createIfMissing) {
      res = await fetch(`${api}/repos/${repo}/issues/${pr}/comments`, {
        method: 'POST',
        headers,
        body,
      });
    } else {
      return;
    }
    if (!res.ok) {
      log.warn(`[triage] Could not post PR comment: HTTP ${res.status} ${await res.text()}`);
      return;
    }
    log.info(`[triage] ${existing ? 'Updated' : 'Posted'} triage comment on PR #${pr}`);
  } catch (err) {
    log.warn(`[triage] Could not post PR comment: ${String(err)}`);
  }
}

async function findTriageComment(
  api: string,
  repo: string,
  pr: number,
  headers: Record<string, string>,
): Promise<number | undefined> {
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(
      `${api}/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`,
      { headers },
    );
    if (!res.ok) return undefined;
    const comments = (await res.json()) as { id: number; body?: string }[];
    const match = comments.find((c) => c.body?.startsWith(COMMENT_MARKER));
    if (match) return match.id;
    if (comments.length < 100) return undefined;
  }
  return undefined;
}

main().catch((err) => {
  log.error(`[triage] Fatal: ${String(err)}`);
  process.exit(1);
});
