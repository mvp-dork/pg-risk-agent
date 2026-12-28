#!/usr/bin/env node
import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { analyzeDeterministic, summarizeDeterministic } from './analyzer.js';
import { loadMockStats } from './analyze.js';
import { resolveLlmConfig, runLlmAnalysis } from './llm/client.js';
import type { ExplainResult, LlmFinding, PlanNode, Severity, Statement } from './types.js';

interface GoldenCase {
  id: string; title: string; sql: string; query?: boolean; explainPlan?: PlanNode;
  expectedRules: string[]; expectedSeverity: Severity | null; rewriteIncludes: string[];
  llmKeywords?: string[]; llmBenign?: boolean;
}
type LlmMode = 'auto' | 'off' | 'required';
interface EvalOptions { casesPath: string; statsPath: string; llmMode: LlmMode; model?: string; json: boolean }
interface LlmCaseResult {
  status: 'skipped' | 'passed' | 'failed'; detail: string; matchedKeywords: string[];
  riskScore?: number; latencyMs?: number; costUsd?: number | null; inputTokens?: number; outputTokens?: number;
}
interface CaseResult {
  id: string; title: string; passed: boolean;
  expectedRules: string[]; actualRules: string[];
  expectedSeverity: Severity | null; actualSeverity: Severity | null;
  missingRewrites: string[]; falsePositives: string[]; falseNegatives: string[];
  severityMatch: boolean; rewritesMatch: boolean;
  llm?: LlmCaseResult;
}

const USAGE = `Usage: node dist/eval.js [options]

Evaluates deterministic rules and optional LLM quality against tests/golden-cases.json
using the mock statistics snapshot (no database required).

Options:
  --cases <file>        Golden cases JSON (default: tests/golden-cases.json)
  --stats <file>        Mock stats JSON (default: fixtures/mock-stats.json)
  --llm <mode>          LLM evaluation: auto, off, or required (default: auto)
  --model <model>       Override the provider model name
  --json                Print the full summary as JSON
  -h, --help            Show this help

LLM checks run only when a provider key is configured (DEEPSEEK_API_KEY, GEMINI_API_KEY,
OPENAI_API_KEY, OPENROUTER_API_KEY, or LLM_API_KEY with LLM_BASE_URL).`;

function parseArgs(argv: string[]): EvalOptions {
  const options: EvalOptions = {
    casesPath: fileURLToPath(new URL('../tests/golden-cases.json', import.meta.url)),
    statsPath: fileURLToPath(new URL('../fixtures/mock-stats.json', import.meta.url)),
    llmMode: 'auto', json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      return value;
    };
    if (arg === '--cases') options.casesPath = next();
    else if (arg === '--stats') options.statsPath = next();
    else if (arg === '--llm') {
      const value = next();
      if (!['auto', 'off', 'required'].includes(value)) throw new Error('--llm must be auto, off, or required.');
      options.llmMode = value as LlmMode;
    } else if (arg === '--model') options.model = next();
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') { console.log(USAGE); process.exit(0); }
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function evaluateLlmExpectation(testCase: GoldenCase, findings: LlmFinding[]): { expects: boolean; passed: boolean; detail: string; matchedKeywords: string[] } {
  const relevant = findings.filter(finding => finding.statement === 'S001');
  if (testCase.llmBenign) {
    return {
      expects: true, passed: relevant.length === 0, matchedKeywords: [],
      detail: relevant.length === 0 ? 'benign: no model findings' : `benign: ${relevant.length} false-positive model finding(s)`,
    };
  }
  if (testCase.llmKeywords?.length) {
    const text = relevant.map(finding => `${finding.issue} ${finding.impact} ${finding.safeRewriteSql ?? ''}`).join(' ').toLowerCase();
    const matchedKeywords = testCase.llmKeywords.filter(keyword => text.includes(keyword.toLowerCase()));
    return {
      expects: true, passed: matchedKeywords.length > 0, matchedKeywords,
      detail: matchedKeywords.length > 0 ? `keywords matched: ${matchedKeywords.join(', ')}` : `no keyword matched (${testCase.llmKeywords.join(', ')})`,
    };
  }
  return { expects: false, passed: true, detail: 'no LLM expectation', matchedKeywords: [] };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const rawCases = await readFile(options.casesPath, 'utf8');
  const cases = (JSON.parse(rawCases) as { cases?: GoldenCase[] }).cases;
  if (!Array.isArray(cases) || !cases.length) throw new Error(`No golden cases found in ${options.casesPath}`);
  const stats = await loadMockStats(options.statsPath);

  const llmConfigured = Boolean(resolveLlmConfig(process.env, options.model));
  if (options.llmMode === 'required' && !llmConfigured) {
    throw new Error('--llm required but no LLM provider is configured. Set DEEPSEEK_API_KEY, GEMINI_API_KEY, GOOGLE_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY, or LLM_API_KEY with LLM_BASE_URL.');
  }
  const runLlm = options.llmMode !== 'off' && llmConfigured;

  const results: CaseResult[] = [];
  let truePositives = 0, falsePositives = 0, falseNegatives = 0;
  let llmChecks = 0, llmPassed = 0, llmCostUsd = 0, llmLatencyMs = 0, llmInputTokens = 0, llmOutputTokens = 0;
  let llmUnavailableReason: string | undefined;

  for (const testCase of cases) {
    const statements: Statement[] = [{ id: 'S001', sql: testCase.sql, file: `${testCase.id}.sql`, line: 1 }];
    const explains: ExplainResult[] = testCase.explainPlan ? [{ statementId: 'S001', plan: testCase.explainPlan }] : [];
    const findings = analyzeDeterministic(statements, stats, explains, 100_000);
    const summary = summarizeDeterministic(findings);
    const expectedRules = [...new Set(testCase.expectedRules)].sort();
    const actualRules = [...new Set(findings.map(finding => finding.rule))].sort();
    const fp = actualRules.filter(rule => !expectedRules.includes(rule));
    const fn = expectedRules.filter(rule => !actualRules.includes(rule));
    truePositives += actualRules.filter(rule => expectedRules.includes(rule)).length;
    falsePositives += fp.length;
    falseNegatives += fn.length;
    const rewrites = findings.map(finding => finding.safeRewriteSql ?? '').join('\n');
    const missingRewrites = testCase.rewriteIncludes.filter(fragment => !rewrites.includes(fragment));
    const actualSeverity = findings.length ? summary.severity : null;
    const severityMatch = testCase.expectedSeverity === null
      ? findings.length === 0 && summary.riskScore === 0
      : summary.severity === testCase.expectedSeverity && summary.riskScore > 0;
    const rewritesMatch = missingRewrites.length === 0;
    const passed = fp.length === 0 && fn.length === 0 && severityMatch && rewritesMatch;
    const result: CaseResult = {
      id: testCase.id, title: testCase.title, passed,
      expectedRules, actualRules, expectedSeverity: testCase.expectedSeverity, actualSeverity,
      missingRewrites, falsePositives: fp, falseNegatives: fn, severityMatch, rewritesMatch,
    };

    if (runLlm) {
      const llm = await runLlmAnalysis({
        statements, stats, explains, findings, mode: options.llmMode, modelOverride: options.model,
      });
      if (llm.status !== 'completed' || !llm.analysis) {
        const check = evaluateLlmExpectation(testCase, []);
        if (check.expects) { llmChecks++; }
        llmUnavailableReason = llm.warning ?? `LLM status ${llm.status}`;
        result.llm = { status: check.expects ? 'failed' : 'skipped', detail: llmUnavailableReason, matchedKeywords: [] };
      } else {
        const check = evaluateLlmExpectation(testCase, llm.analysis.findings);
        if (check.expects) {
          llmChecks++;
          if (check.passed) llmPassed++;
        }
        llmCostUsd += llm.estimatedCostUsd ?? 0;
        llmLatencyMs += llm.latencyMs ?? 0;
        llmInputTokens += llm.inputTokens ?? 0;
        llmOutputTokens += llm.outputTokens ?? 0;
        result.llm = {
          status: check.expects ? (check.passed ? 'passed' : 'failed') : 'skipped',
          detail: check.detail, matchedKeywords: check.matchedKeywords,
          riskScore: llm.analysis.riskScore, latencyMs: llm.latencyMs,
          costUsd: llm.estimatedCostUsd, inputTokens: llm.inputTokens, outputTokens: llm.outputTokens,
        };
      }
    } else if (options.llmMode !== 'off') {
      result.llm = { status: 'skipped', detail: 'no LLM provider configured', matchedKeywords: [] };
    }
    results.push(result);
  }

  const deterministicPassed = results.filter(result => result.passed).length;
  const precision = truePositives + falsePositives === 0 ? 1 : truePositives / (truePositives + falsePositives);
  const recall = truePositives + falseNegatives === 0 ? 1 : truePositives / (truePositives + falseNegatives);
  const deterministicFailed = deterministicPassed !== results.length;
  const llmFailed = runLlm && (llmPassed !== llmChecks || Boolean(llmUnavailableReason));

  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      deterministic: {
        passed: deterministicPassed, total: results.length,
        rulePrecision: precision, ruleRecall: recall,
        ruleTruePositives: truePositives, ruleFalsePositives: falsePositives, ruleFalseNegatives: falseNegatives,
      },
      llm: runLlm
        ? {
            ran: true, model: options.model ?? 'configured', checks: llmChecks, passed: llmPassed,
            inputTokens: llmInputTokens, outputTokens: llmOutputTokens,
            estimatedCostUsd: Number(llmCostUsd.toFixed(6)), latencyMs: llmLatencyMs,
            unavailable: llmUnavailableReason,
          }
        : { ran: false, reason: options.llmMode === 'off' ? 'LLM evaluation disabled' : 'no LLM provider configured' },
      cases: results,
    }, null, 2)}\n`);
  } else {
    for (const result of results) {
      const details: string[] = [];
      if (result.falseNegatives.length) details.push(`missing rules: ${result.falseNegatives.join(', ')}`);
      if (result.falsePositives.length) details.push(`unexpected rules: ${result.falsePositives.join(', ')}`);
      if (!result.severityMatch) details.push(`severity ${result.actualSeverity ?? 'none'} (expected ${result.expectedSeverity ?? 'none'})`);
      if (!result.rewritesMatch) details.push(`missing rewrite fragments: ${result.missingRewrites.join(' | ')}`);
      console.log(`${result.passed ? 'PASS' : 'FAIL'} deterministic ${result.id}${details.length ? ` — ${details.join('; ')}` : ''}`);
      if (result.llm && result.llm.status !== 'skipped') {
        console.log(`  ${result.llm.status === 'passed' ? 'PASS' : 'FAIL'} llm ${result.id} — ${result.llm.detail}`);
      }
    }
    console.log('');
    console.log(`Deterministic: ${deterministicPassed}/${results.length} golden cases passed · rule precision ${precision.toFixed(3)} · rule recall ${recall.toFixed(3)} (TP ${truePositives}, FP ${falsePositives}, FN ${falseNegatives})`);
    if (runLlm) {
      console.log(`LLM: ${llmPassed}/${llmChecks} expectation checks passed · ${llmInputTokens} input / ${llmOutputTokens} output tokens · est $${llmCostUsd.toFixed(4)} · ${llmLatencyMs} ms${llmUnavailableReason ? ` · unavailable: ${llmUnavailableReason}` : ''}`);
    } else {
      console.log(`LLM: skipped (${options.llmMode === 'off' ? 'disabled by --llm off' : 'no provider configured; set DEEPSEEK_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY, or LLM_API_KEY + LLM_BASE_URL'})`);
    }
  }

  if (deterministicFailed || llmFailed) process.exitCode = 1;
}

main().catch(error => {
  console.error(`Error: ${(error as Error).message}`);
  process.exitCode = 2;
});
