import type { Finding, RiskReport, Severity } from './types.js';
import { severityRank, severities } from './types.js';

const ANSI: Record<string, string> = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red: '\x1b[31m', yellow: '\x1b[33m', magenta: '\x1b[35m', cyan: '\x1b[36m', green: '\x1b[32m', gray: '\x1b[90m',
};
const SEVERITY_COLOR: Record<Severity, string> = { CRITICAL: 'magenta', HIGH: 'red', MEDIUM: 'yellow', LOW: 'cyan' };
function paint(text: string, color: keyof typeof ANSI, enabled: boolean): string {
  return enabled ? `${ANSI[color]}${text}${ANSI.reset}` : text;
}
function oneLine(value: string, max = 150): string { return value.replace(/\s+/g, ' ').trim().slice(0, max); }
function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function shouldFail(report: RiskReport, failOn: Severity): boolean {
  return report.summary.findings > 0 && severityRank(report.severity) >= severityRank(failOn);
}
export function supportsColor(stream: NodeJS.WriteStream = process.stdout): boolean {
  return Boolean(stream.isTTY) && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
}

export function formatTerminal(report: RiskReport, failOn: Severity, useColor = supportsColor()): string {
  const lines: string[] = [];
  const fail = shouldFail(report, failOn);
  lines.push(paint(`pg-risk-agent  ${report.severity}  risk ${report.riskScore}/100`, 'bold', useColor));
  lines.push(`${paint('Stats', 'gray', useColor)} ${report.source} · ${report.stats.tables.length} tables · ${report.summary.statements} statements`);
  const counts = severities.map(s => `${s} ${report.summary.bySeverity[s]}`).join(' · ');
  lines.push(`${paint('Findings', 'gray', useColor)} ${report.summary.findings} (${counts})`);
  const llmLabel = report.llm.status === 'completed'
    ? `${report.llm.model} · advisory findings ${report.llm.analysis?.findings.length ?? 0} · ${report.llm.latencyMs ?? 0} ms${report.llm.estimatedCostUsd !== null && report.llm.estimatedCostUsd !== undefined ? ` · est $${report.llm.estimatedCostUsd.toFixed(4)}` : ''}`
    : report.llm.warning ?? report.llm.status;
  lines.push(`${paint('LLM', 'gray', useColor)} ${llmLabel}`);
  lines.push('');
  if (!report.findings.length) lines.push(paint('No deterministic lock or plan risks found.', 'green', useColor));
  const ordered = [...report.findings].sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
  for (const finding of ordered) {
    const badge = paint(`[${finding.severity}]`, SEVERITY_COLOR[finding.severity] as keyof typeof ANSI, useColor);
    lines.push(`${badge} ${paint(finding.statementId, 'bold', useColor)} ${finding.rule} — ${oneLine(finding.issue)}`);
    const table = finding.table ? ` · ${finding.table}` : '';
    const rows = typeof finding.evidence.rowCount === 'number' ? ` · ${finding.evidence.rowCount.toLocaleString('en-US')} rows` : '';
    lines.push(`  ${paint('Lock', 'gray', useColor)} ${finding.lockType}${table}${rows}`);
    lines.push(`  ${paint('Impact', 'gray', useColor)} ${oneLine(finding.impact, 220)}`);
    if (finding.safeRewriteSql) {
      lines.push(`  ${paint('Safe rewrite', 'green', useColor)}`);
      for (const sqlLine of finding.safeRewriteSql.split('\n')) lines.push(`    ${sqlLine}`);
    }
    if (finding.rewriteNotes.length) lines.push(`  ${paint('Notes', 'gray', useColor)} ${finding.rewriteNotes.join(' ')}`);
    lines.push('');
  }
  if (report.llm.status === 'completed' && report.llm.analysis) {
    const analysis = report.llm.analysis;
    lines.push(paint(`LLM advisory (${report.llm.model}) — score ${analysis.riskScore}/100, ${analysis.severity}`, 'bold', useColor));
    if (!analysis.findings.length) lines.push('  No additional model findings.');
    for (const finding of analysis.findings) {
      lines.push(`  ${finding.statement} [${finding.lockType}] ${oneLine(finding.issue, 160)}`);
      lines.push(`    Impact: ${oneLine(finding.impact, 200)}`);
      if (finding.safeRewriteSql) lines.push(`    Rewrite: ${oneLine(finding.safeRewriteSql, 240)}`);
    }
    lines.push('');
  }
  if (report.warnings.length) {
    lines.push(paint('Warnings', 'yellow', useColor));
    for (const warning of report.warnings) lines.push(`  - ${warning}`);
    lines.push('');
  }
  lines.push(paint(fail ? `Result: FAIL (exit 1) — ${report.severity} meets --fail-on ${failOn}` : `Result: PASS — --fail-on ${failOn}`, fail ? SEVERITY_COLOR[report.severity] as keyof typeof ANSI : 'green', useColor));
  return `${lines.join('\n')}\n`;
}

function renderFindingMarkdown(finding: Finding, statement?: { file: string; line: number }): string[] {
  const lines: string[] = [];
  lines.push(`### ${finding.severity} · ${finding.rule} · ${finding.statementId}`, '');
  lines.push(`**Lock:** \`${finding.lockType}\`${finding.table ? ` on \`${finding.table}\`` : ''}`, '');
  if (typeof finding.evidence.rowCount === 'number') lines.push(`**Estimated rows:** ${finding.evidence.rowCount.toLocaleString('en-US')}`, '');
  lines.push(`**Issue:** ${finding.issue}`, '', `**Impact:** ${finding.impact}`, '');
  lines.push('<details><summary>Evidence</summary>', '', '```json', JSON.stringify(finding.evidence, null, 2), '```', '', '</details>', '');
  if (finding.safeRewriteSql) lines.push('**Safe rewrite:**', '', '```sql', finding.safeRewriteSql, '```', '');
  if (finding.rewriteNotes.length) lines.push('**Notes:**', ...finding.rewriteNotes.map(note => `- ${note}`), '');
  lines.push(`<sub>Statement ${finding.statementId}${statement ? ` · ${statement.file}:${statement.line}` : ''}</sub>`, '');
  return lines;
}

export function formatMarkdown(report: RiskReport, failOn: Severity): string {
  const fail = shouldFail(report, failOn);
  const lines: string[] = [];
  lines.push('<!-- pg-risk-agent -->', '# pg-risk-agent report', '');
  lines.push(`**Result:** ${fail ? 'FAIL' : 'PASS'} — deterministic severity **${report.severity}** (risk ${report.riskScore}/100), threshold \`--fail-on ${failOn}\``, '');
  lines.push(`**Snapshot:** ${report.source} · ${report.stats.tables.length} tables · ${report.summary.statements} statements · ${report.summary.findings} findings`, '');
  lines.push('| Severity | Count |', '| --- | ---: |');
  for (const severity of [...severities].reverse()) lines.push(`| ${severity} | ${report.summary.bySeverity[severity]} |`);
  lines.push('');
  if (!report.findings.length) lines.push('No deterministic lock or plan risks found.', '');
  else {
    lines.push('## Deterministic findings', '');
    for (const finding of [...report.findings].sort((a, b) => severityRank(b.severity) - severityRank(a.severity))) {
      lines.push(...renderFindingMarkdown(finding, report.statements.find(statement => statement.id === finding.statementId)));
    }
  }
  lines.push('## LLM advisory reasoning', '');
  if (report.llm.status === 'completed' && report.llm.analysis) {
    const analysis = report.llm.analysis;
    lines.push(`Model: \`${report.llm.model}\` · score ${analysis.riskScore}/100 · severity ${analysis.severity} · ${report.llm.latencyMs ?? 0} ms · ${report.llm.inputTokens ?? 0} input / ${report.llm.outputTokens ?? 0} output tokens · estimated cost ${report.llm.estimatedCostUsd !== null && report.llm.estimatedCostUsd !== undefined ? `$${report.llm.estimatedCostUsd.toFixed(4)}` : 'unpriced'}`, '');
    lines.push('Advisory only: model findings never change the deterministic severity or process exit code, and model-written SQL is never executed.', '');
    if (!analysis.findings.length) lines.push('No additional model findings.', '');
    for (const finding of analysis.findings) {
      lines.push(`- **${finding.statement}** (\`${finding.lockType}\`): ${finding.issue}`, `  - Impact: ${finding.impact}`);
      if (finding.safeRewriteSql) lines.push('', '  ```sql', ...finding.safeRewriteSql.split('\n').map(line => `  ${line}`), '  ```');
    }
  } else {
    lines.push(report.llm.warning ?? `LLM status: ${report.llm.status}`);
  }
  lines.push('');
  if (report.warnings.length) {
    lines.push('## Warnings', '', ...report.warnings.map(warning => `- ${warning}`), '');
  }
  lines.push('## Table statistics', '', '| Table | Estimated rows | Seq scans | Index scans | Size | Indexes |', '| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const table of report.stats.tables) {
    lines.push(`| \`${table.schema}.${table.name}\` | ${table.rowCount.toLocaleString('en-US')} | ${table.seqScan.toLocaleString('en-US')} | ${table.idxScan.toLocaleString('en-US')} | ${formatBytes(table.totalBytes)} | ${table.indexes.length} |`);
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}
