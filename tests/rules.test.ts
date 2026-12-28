import { describe, expect, it } from 'vitest';
import { analyzeDeterministic } from '../src/analyzer.js';
import { loadGoldenCases, runCase } from './helpers.js';

const cases = loadGoldenCases();
describe('golden deterministic risk cases', () => {
  it('contains at least 20 golden cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(20);
  });
  for (const testCase of cases) {
    it(`${testCase.id}: ${testCase.title}`, () => {
      const result = runCase(testCase);
      const actualRules = [...new Set(result.findings.map(finding => finding.rule))].sort();
      expect(actualRules).toEqual([...testCase.expectedRules].sort());
      if (testCase.expectedSeverity === null) {
        expect(result.findings).toHaveLength(0);
        expect(result.summary.riskScore).toBe(0);
      } else {
        expect(result.summary.severity).toBe(testCase.expectedSeverity);
        expect(result.summary.riskScore).toBeGreaterThan(0);
      }
      for (const expectedFragment of testCase.rewriteIncludes) {
        expect(result.rewrites).toContain(expectedFragment);
      }
    });
  }
});

describe('deterministic rule details', () => {
  it('grounds findings in table row counts and existing indexes', () => {
    const result = runCase(cases.find(testCase => testCase.id === 'create_index_blocking')!);
    expect(result.findings[0]!.evidence.rowCount).toBe(1_500_000);
    expect(result.findings[0]!.lockType).toBe('SHARE');
    expect(result.findings[0]!.evidence.existingIndexes).toContain('CREATE INDEX orders_customer_id_idx ON public.orders USING btree (customer_id)');
  });

  it('does not flag a seq scan on a 420-row table', () => {
    const result = runCase(cases.find(testCase => testCase.id === 'select_tiny_unfiltered')!);
    expect(result.findings).toEqual([]);
  });

  it('does not flag a filtered seq scan on a 420-row table', () => {
    const testCase = cases.find(item => item.id === 'select_tiny_unfiltered')!;
    const statements = [{ id: 'S001', sql: "SELECT id FROM public.feature_flags WHERE name = 'x';", file: 'tiny.sql', line: 1 }];
    const stats = {
      source: 'mock' as const,
      tables: [{ schema: 'public', name: 'feature_flags', rowCount: 420, seqScan: 10, idxScan: 0, totalBytes: 98304, indexes: [] }],
    };
    const plan = { ...testCase.explainPlan!, Filter: "(name = 'x'::text)" };
    const findings = analyzeDeterministic(statements, stats, [{ statementId: 'S001', plan }], 100_000);
    expect(findings).toEqual([]);
  });

  it('emits stable statement-bound finding IDs and duplicate-free results', () => {
    const result = runCase(cases.find(testCase => testCase.id === 'add_unique_constraint')!);
    expect(result.findings[0]!.id).toBe('S001-add-unique-constraint');
    expect(new Set(result.findings.map(finding => finding.id)).size).toBe(result.findings.length);
  });

  it('flags a blocking CHECK clause even when another clause in the same ALTER TABLE uses NOT VALID', () => {
    const result = runCase({
      id: 'multi_check_not_valid_first',
      title: 'NOT VALID on an earlier CHECK does not mask a later blocking CHECK',
      sql: 'ALTER TABLE public.orders ADD CONSTRAINT orders_ok_check CHECK (total_cents >= 0) NOT VALID, ADD CONSTRAINT orders_bad_check CHECK (total_cents < 100000000);',
      expectedRules: ['add-check-constraint'], expectedSeverity: 'HIGH', rewriteIncludes: [],
    });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.issue).toContain('orders_bad_check');
    expect(result.findings[0]!.issue).not.toContain('orders_ok_check');
    expect(result.findings[0]!.safeRewriteSql).toContain('orders_bad_check CHECK (total_cents < 100000000) NOT VALID');
    expect(result.findings[0]!.safeRewriteSql).toContain('VALIDATE CONSTRAINT orders_bad_check');
    expect(result.findings[0]!.safeRewriteSql).not.toMatch(/orders_ok_check CHECK \(total_cents >= 0\) NOT VALID NOT VALID/);
  });

  it('flags a blocking CHECK clause that precedes a NOT VALID CHECK in the same ALTER TABLE', () => {
    const result = runCase({
      id: 'multi_check_not_valid_last',
      title: 'NOT VALID on a later clause does not exempt an earlier CHECK',
      sql: 'ALTER TABLE public.orders ADD CONSTRAINT orders_bad_check CHECK (total_cents > 0), ADD CONSTRAINT orders_ok_check CHECK (total_cents >= 0) NOT VALID;',
      expectedRules: ['add-check-constraint'], expectedSeverity: 'HIGH', rewriteIncludes: [],
    });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.issue).toContain('orders_bad_check');
    expect(result.findings[0]!.safeRewriteSql).toContain('orders_bad_check CHECK (total_cents > 0) NOT VALID');
    expect(result.findings[0]!.safeRewriteSql).toContain('VALIDATE CONSTRAINT orders_bad_check');
    expect(result.findings[0]!.safeRewriteSql).toContain('orders_ok_check CHECK (total_cents >= 0) NOT VALID');
  });
});
