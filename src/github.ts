export interface PublishOptions {
  repo: string; pr: number; token: string; body: string; dryRun?: boolean; apiBase?: string;
}
export interface PublishResult { action: 'created' | 'updated' | 'dry-run'; url?: string }

export async function publishPullRequestComment(options: PublishOptions): Promise<PublishResult> {
  const { repo, pr, token, body, dryRun = false } = options;
  const apiBase = options.apiBase ?? 'https://api.github.com';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`Invalid GitHub repository "${repo}". Use --repo owner/name or set GITHUB_REPOSITORY.`);
  if (!Number.isInteger(pr) || pr <= 0) throw new Error('--github-pr must be a positive pull request number.');
  if (dryRun) return { action: 'dry-run' };
  if (!token) throw new Error('GITHUB_TOKEN is required to publish a PR comment.');
  const headers = {
    Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json', 'User-Agent': 'pg-risk-agent',
  };
  async function request(url: string, init: RequestInit): Promise<unknown> {
    const response = await fetch(`${apiBase}${url}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string> | undefined) } });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300).replaceAll(token, '[redacted]');
      throw new Error(`GitHub API ${init.method ?? 'GET'} ${url} failed with HTTP ${response.status}: ${detail}`);
    }
    return response.status === 204 ? undefined : response.json();
  }
  let existingId: number | undefined;
  for (let page = 1; page <= 10 && !existingId; page++) {
    const comments = await request(`/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`, { method: 'GET' }) as Array<{ id: number; body?: string }>;
    const existing = comments.find(comment => comment.body?.includes('<!-- pg-risk-agent -->'));
    if (existing) existingId = existing.id;
    if (comments.length < 100) break;
  }
  if (existingId) {
    const result = await request(`/repos/${repo}/issues/comments/${existingId}`, { method: 'PATCH', body: JSON.stringify({ body }) }) as { html_url?: string };
    return { action: 'updated', url: result.html_url };
  }
  const result = await request(`/repos/${repo}/issues/${pr}/comments`, { method: 'POST', body: JSON.stringify({ body }) }) as { html_url?: string };
  return { action: 'created', url: result.html_url };
}
