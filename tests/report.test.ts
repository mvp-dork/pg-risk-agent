import { describe, expect, it } from 'vitest';
import { analyzeInput } from '../src/analyze.js';
import { formatMarkdown, formatTerminal, shouldFail, supportsColor } from '../src/report.js';

const offlineEnv: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: '' };

describe('report output and exit policy', () => {
  it('renders deterministic findings as terminal, JSON, and Markdown', async () => {
    const report = await analyzeInput('fixtures/sample-migration.sql', { mockStats: true, llmMode: 'off', env: offlineEnv });
    expect(report.source).toBe('mock');
    expect(report.findings.length).toBeGreaterThanOrEqual(4);
    expect(report.severity).toBe('CRITICAL');
    expect(report.warnings.join(' ')).toMatch(/EXPLAIN skipped/);
    expect(report.llm.status).toBe('disabled');
    const terminal = formatTerminal(report, 'HIGH', false);
    expect(terminal).toContain('pg-risk-agent  CRITICAL');
    expect(terminal).toContain('[HIGH] S001 add-check-constraint');
    expect(terminal).toContain('Safe rewrite');
    expect(terminal).toContain('Result: FAIL (exit 1)');
    expect(formatTerminal(report, 'HIGH', true)).toContain('\u001b[');
    const markdown = formatMarkdown(report, 'HIGH');
    expect(markdown).toContain('<!-- pg-risk-agent -->');
    expect(markdown).toContain('## Deterministic findings');
    expect(markdown).toContain('### CRITICAL · add-unique-constraint');
    expect(markdown).toContain('```sql');
    expect(markdown).toContain('fixtures/sample-migration.sql:');
    expect(JSON.parse(JSON.stringify(report)).severity).toBe('CRITICAL');
  });

  it('passes safe migrations and only fails when findings exist', async () => {
    const report = await analyzeInput('fixtures/benign-migration.sql', { mockStats: true, llmMode: 'off', env: offlineEnv });
    expect(report.findings).toEqual([]);
    expect(report.severity).toBe('LOW');
    expect(report.riskScore).toBe(0);
    expect(shouldFail(report, 'LOW')).toBe(false);
    expect(formatTerminal(report, 'HIGH', false)).toContain('Result: PASS');
    const risky = await analyzeInput('fixtures/sample-migration.sql', { mockStats: true, llmMode: 'off', env: offlineEnv });
    expect(shouldFail(risky, 'HIGH')).toBe(true);
    expect(shouldFail(risky, 'CRITICAL')).toBe(true);
  });

  it('honors the fail-on threshold for medium-only findings', () => {
    const mediumReport = {
      version: '1' as const, source: 'mock' as const, severity: 'MEDIUM' as const, riskScore: 40,
      summary: { statements: 1, tables: 0, findings: 1, bySeverity: { LOW: 0, MEDIUM: 1, HIGH: 0, CRITICAL: 0 } },
      findings: [], statements: [], stats: { source: 'mock' as const, tables: [] }, explains: [], warnings: [],
      llm: { status: 'disabled' as const, model: 'disabled' },
    };
    expect(shouldFail(mediumReport, 'HIGH')).toBe(false);
    expect(shouldFail(mediumReport, 'MEDIUM')).toBe(true);
  });

  it('detects TTY color support and NO_COLOR', () => {
    const tty = { isTTY: true } as NodeJS.WriteStream;
    const originalNoColor = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    try {
      expect(supportsColor(tty)).toBe(process.env.TERM !== 'dumb');
      process.env.NO_COLOR = '1';
      expect(supportsColor(tty)).toBe(false);
    } finally {
      if (originalNoColor === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = originalNoColor;
    }
  });
});
