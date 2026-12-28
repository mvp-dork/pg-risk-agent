import { describe, expect, it } from 'vitest';
import { publishPullRequestComment } from '../src/github.js';
import { analyzeDeterministic } from '../src/analyzer.js';
import { loadStats } from '../tests/helpers.js';
import type { Statement } from '../src/types.js';

const stmt = (sql: string): Statement => ({ id: 'S001', file: 'mig.sql', line: 1, sql });

describe('acceptance', () => {
  it('dry-run works without GITHUB_TOKEN', async () => {
    const result = await publishPullRequestComment({
      repo: 'owner/repo', pr: 1, token: '', body: 'test', dryRun: true,
    });
    expect(result).toEqual({ action: 'dry-run' });
  });

  it('blocking CHECK after a NOT VALID CHECK is flagged, the NOT VALID one is not', () => {
    const findings = analyzeDeterministic(
      [stmt('ALTER TABLE users ADD CONSTRAINT c1 CHECK (age >= 0) NOT VALID, ADD CONSTRAINT c2 CHECK (email <> \'\')')],
      loadStats(), [], 100_000,
    );
    const checkFindings = findings.filter(f => f.rule === 'add-check-constraint');
    expect(checkFindings).toHaveLength(1);
    expect(checkFindings[0]!.issue).toContain('c2');
    expect(checkFindings[0]!.issue).not.toContain('c1');
  });

  it('blocking CHECK before a NOT VALID CHECK is flagged, the NOT VALID one is not', () => {
    const findings = analyzeDeterministic(
      [stmt('ALTER TABLE users ADD CONSTRAINT c1 CHECK (email <> \'\'), ADD CONSTRAINT c2 CHECK (age >= 0) NOT VALID')],
      loadStats(), [], 100_000,
    );
    const checkFindings = findings.filter(f => f.rule === 'add-check-constraint');
    expect(checkFindings).toHaveLength(1);
    expect(checkFindings[0]!.issue).toContain('c1');
    expect(checkFindings[0]!.issue).not.toContain('c2');
  });
});
