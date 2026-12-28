import { execFileSync, spawnSync } from 'node:child_process';
import { beforeAll, describe, expect, it } from 'vitest';

beforeAll(() => {
  execFileSync('npm', ['run', 'build'], { stdio: 'ignore' });
});

function runCli(args: string[]) {
  const env = { ...process.env };
  delete env.GITHUB_TOKEN;
  return spawnSync(process.execPath, ['dist/cli.js', ...args], { encoding: 'utf8', env });
}

describe('CLI entry point', () => {
  it('prints help for the built binary', () => {
    const result = runCli(['--help']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Usage: pg-risk-agent');
    expect(result.stdout).toContain('analyze');
  });

  it('emits JSON with exit 0 for a benign migration and dry-runs a PR comment without a token', () => {
    const result = runCli([
      'analyze', 'fixtures/benign-migration.sql', '--mock-stats', '--llm', 'off',
      '--format', 'json', '--repo', 'owner/app', '--github-pr', '42', '--dry-run',
    ]);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.severity).toBe('LOW');
    expect(report.findings).toHaveLength(0);
  });

  it('emits JSON with exit 1 when findings meet the fail-on threshold', () => {
    const result = runCli([
      'analyze', 'fixtures/sample-migration.sql', '--mock-stats', '--llm', 'off', '--format', 'json',
    ]);
    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.severity).toBe('CRITICAL');
    expect(report.findings.length).toBeGreaterThan(0);
  });

  it('returns exit 2 with an actionable error for invalid input', () => {
    const result = runCli([
      'analyze', 'fixtures/benign-migration.sql', '--mock-stats', '--llm', 'off', '--format', 'bogus',
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--format must be terminal, json, or markdown.');
  });
});
