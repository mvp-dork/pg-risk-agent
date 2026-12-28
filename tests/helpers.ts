import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeDeterministic, summarizeDeterministic } from '../src/analyzer.js';
import type { ExplainResult, Finding, PlanNode, Severity, StatsSnapshot, Statement } from '../src/types.js';

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export interface GoldenCase {
  id: string; title: string; sql: string; query?: boolean; explainPlan?: PlanNode;
  expectedRules: string[]; expectedSeverity: Severity | null; rewriteIncludes: string[];
  llmKeywords?: string[]; llmBenign?: boolean;
}
export function loadStats(): StatsSnapshot {
  return JSON.parse(readFileSync(path.join(projectRoot, 'fixtures/mock-stats.json'), 'utf8')) as StatsSnapshot;
}
export function loadGoldenCases(): GoldenCase[] {
  return (JSON.parse(readFileSync(path.join(projectRoot, 'tests/golden-cases.json'), 'utf8')) as { cases: GoldenCase[] }).cases;
}
export function runCase(testCase: GoldenCase, statementId = 'S001'): { findings: Finding[]; summary: ReturnType<typeof summarizeDeterministic>; rewrites: string } {
  const statements: Statement[] = [{ id: statementId, sql: testCase.sql, file: 'golden.sql', line: 1 }];
  const explains: ExplainResult[] = testCase.explainPlan ? [{ statementId, plan: testCase.explainPlan }] : [];
  const findings = analyzeDeterministic(statements, loadStats(), explains, 100_000);
  return {
    findings,
    summary: summarizeDeterministic(findings),
    rewrites: findings.map(finding => finding.safeRewriteSql ?? '').join('\n'),
  };
}
