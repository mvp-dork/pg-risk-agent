export const severities = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export type Severity = typeof severities[number];
export const severityRank = (severity: Severity): number => severities.indexOf(severity);
export const severityScore: Record<Severity, number> = { LOW: 10, MEDIUM: 40, HIGH: 75, CRITICAL: 95 };
export interface Statement { id: string; sql: string; file: string; line: number }
export interface IndexStats { schema: string; table: string; name: string; definition: string }
export interface TableStats {
  schema: string; name: string; rowCount: number; seqScan: number; idxScan: number;
  totalBytes: number; indexes: IndexStats[];
}
export interface StatsSnapshot { source: 'live' | 'mock'; tables: TableStats[] }
export interface PlanNode {
  'Node Type': string; 'Relation Name'?: string; Schema?: string;
  'Plan Rows'?: number; 'Total Cost'?: number; Filter?: string;
  'Index Cond'?: string; 'Join Filter'?: string; Plans?: PlanNode[];
  [key: string]: unknown;
}
export interface ExplainResult { statementId: string; plan?: PlanNode; error?: string; skipped?: string }
export interface Finding {
  id: string; statementId: string; rule: string; severity: Severity; statement: string;
  table?: string; lockType: string; issue: string; impact: string; safeRewriteSql: string | null;
  rewriteNotes: string[]; evidence: Record<string, unknown>;
}
export interface LlmFinding {
  statement: string; lockType: string; issue: string; impact: string; safeRewriteSql: string;
}
export interface LlmAnalysis { riskScore: number; severity: Severity; findings: LlmFinding[] }
export interface LlmResult {
  status: 'completed' | 'disabled' | 'unavailable'; model: string;
  analysis?: LlmAnalysis; warning?: string; latencyMs?: number;
  inputTokens?: number; outputTokens?: number; estimatedCostUsd?: number | null;
}
export interface RiskReport {
  version: '1'; source: 'live' | 'mock'; severity: Severity; riskScore: number;
  summary: { statements: number; tables: number; findings: number; bySeverity: Record<Severity, number> };
  findings: Finding[]; statements: Statement[]; stats: StatsSnapshot; explains: ExplainResult[];
  warnings: string[]; llm: LlmResult;
}
export interface AnalyzeOptions {
  dbUrl?: string; mockStats?: string | boolean; llmMode?: 'auto' | 'off' | 'required';
  largeTableRows?: number; traceFile?: string; model?: string;
}
