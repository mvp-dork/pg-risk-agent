import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { analyzeDeterministic, summarizeDeterministic } from './analyzer.js';
import { explainStatements, fetchLiveStats } from './db.js';
import { collectInput } from './input/collector.js';
import { runLlmAnalysis } from './llm/client.js';
import type { AnalyzeOptions, ExplainResult, RiskReport, StatsSnapshot, Statement } from './types.js';

const tableStatsSchema = z.object({
  schema: z.string().min(1), name: z.string().min(1),
  rowCount: z.coerce.number().nonnegative(), seqScan: z.coerce.number().nonnegative().default(0),
  idxScan: z.coerce.number().nonnegative().default(0), totalBytes: z.coerce.number().nonnegative().default(0),
  indexes: z.array(z.object({ schema: z.string().default('public'), table: z.string().default(''), name: z.string(), definition: z.string().default('') })).default([]),
});
const snapshotSchema = z.object({ tables: z.array(tableStatsSchema) });

export async function loadMockStats(fileOrFlag?: string | boolean): Promise<StatsSnapshot> {
  const file = typeof fileOrFlag === 'string'
    ? fileOrFlag
    : fileURLToPath(new URL('../fixtures/mock-stats.json', import.meta.url));
  let raw: string;
  try { raw = await readFile(file, 'utf8'); } catch (error) {
    throw new Error(`Could not read mock stats file ${file}: ${(error as Error).message}`, { cause: error });
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(`Mock stats file is not valid JSON: ${file}`); }
  const result = snapshotSchema.safeParse(parsed);
  if (!result.success) throw new Error(`Invalid mock stats in ${file}: ${result.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  return {
    source: 'mock',
    tables: result.data.tables.map(table => ({
      ...table, indexes: table.indexes.map(index => ({ ...index, table: index.table || table.name, schema: index.schema || table.schema })),
    })),
  };
}

export async function analyzeStatements(statements: Statement[], options: AnalyzeOptions & { env?: NodeJS.ProcessEnv }): Promise<RiskReport> {
  const env = options.env ?? process.env;
  const dbUrl = options.dbUrl || env.DATABASE_URL;
  const warnings: string[] = [];
  let stats: StatsSnapshot;
  if (options.mockStats) {
    stats = await loadMockStats(options.mockStats);
    if (!dbUrl) warnings.push('EXPLAIN skipped: --mock-stats was used without a database URL; lock rules use mock statistics only.');
  } else {
    if (!dbUrl) throw new Error('No database configured. Set DATABASE_URL, pass --db-url, or use --mock-stats fixtures/mock-stats.json.');
    stats = await fetchLiveStats({ dbUrl });
  }
  let explains: ExplainResult[] = [];
  if (dbUrl) {
    const result = await explainStatements(statements, { dbUrl });
    explains = result.explains;
    for (const explain of explains) {
      if (explain.error) warnings.push(`EXPLAIN failed for ${explain.statementId}: ${explain.error}`);
    }
  }
  const largeTableRows = options.largeTableRows ?? 100_000;
  const findings = analyzeDeterministic(statements, stats, explains, largeTableRows);
  const summaryRisk = summarizeDeterministic(findings);
  const llm = await runLlmAnalysis({
    statements, stats, explains, findings, env, mode: options.llmMode ?? 'auto',
    modelOverride: options.model, traceFile: options.traceFile,
  });
  if (llm.warning && llm.status === 'unavailable') warnings.push(llm.warning);
  return {
    version: '1', source: stats.source, severity: summaryRisk.severity, riskScore: summaryRisk.riskScore,
    summary: {
      statements: statements.length, tables: stats.tables.length, findings: findings.length,
      bySeverity: summaryRisk.bySeverity,
    },
    findings, statements, stats, explains, warnings, llm,
  };
}

export async function analyzeInput(input: string, options: AnalyzeOptions & { env?: NodeJS.ProcessEnv }): Promise<RiskReport> {
  const statements = await collectInput(input);
  return analyzeStatements(statements, options);
}
