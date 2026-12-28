import { describe, expect, it } from 'vitest';
import { publishPullRequestComment } from '../src/github.js';

describe('GitHub PR comment publishing', () => {
  it('returns a dry-run result without a token and never calls GitHub', async () => {
    const result = await publishPullRequestComment({
      repo: 'owner/app', pr: 42, token: '', body: '<!-- pg-risk-agent -->', dryRun: true,
      apiBase: 'http://127.0.0.1:1',
    });
    expect(result).toEqual({ action: 'dry-run' });
  });

  it('still validates repo and PR number on dry runs', async () => {
    await expect(publishPullRequestComment({
      repo: 'invalid', pr: 42, token: '', body: 'body', dryRun: true,
    })).rejects.toThrow(/Invalid GitHub repository/);
    await expect(publishPullRequestComment({
      repo: 'owner/app', pr: 0, token: '', body: 'body', dryRun: true,
    })).rejects.toThrow(/positive pull request number/);
  });

  it('requires a token when not in dry-run mode', async () => {
    await expect(publishPullRequestComment({
      repo: 'owner/app', pr: 42, token: '', body: 'body',
    })).rejects.toThrow(/GITHUB_TOKEN is required/);
  });
});
