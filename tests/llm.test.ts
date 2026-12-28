import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveLlmConfig, runLlmAnalysis } from '../src/llm/client.js';
import { llmAnalysisSchema } from '../src/llm/schema.js';
import type { StatsSnapshot, Statement } from '../src/types.js';

const servers: Array<() => Promise<void>> = [];
afterEach(async () => { while (servers.length) await servers.pop()!(); });

async function startStub(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void | Promise<void>): Promise<string> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => { Promise.resolve(handler(req, body, res)).catch(error => { res.writeHead(500); res.end(String(error)); }); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No stub server address');
  return `http://127.0.0.1:${address.port}/v1`;
}
function completion(content: string, usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }): string {
  return JSON.stringify({
    id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: 'test-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage,
  });
}
const statements: Statement[] = [{ id: 'S001', sql: 'CREATE INDEX idx ON public.orders (status);', file: 'm.sql', line: 1 }];
const stats: StatsSnapshot = { source: 'mock', tables: [{ schema: 'public', name: 'orders', rowCount: 1_500_000, seqScan: 10, idxScan: 100, totalBytes: 1000, indexes: [] }] };
function baseEnv(baseUrl: string): NodeJS.ProcessEnv {
  return {
    LLM_API_KEY: 'test-key-not-real', LLM_BASE_URL: baseUrl, LLM_MODEL: 'test-model',
    LLM_MAX_OUTPUT_TOKENS: '500', LLM_MAX_COST_USD: '1', LLM_TIMEOUT_MS: '5000', LLM_MAX_RETRIES: '0',
    LLM_INPUT_USD_PER_MILLION: '1', LLM_OUTPUT_USD_PER_MILLION: '2',
  };
}

describe('LLM configuration', () => {
  it('returns disabled without credentials and required becomes unavailable', async () => {
    const auto = await runLlmAnalysis({ statements, stats, explains: [], findings: [], env: {}, mode: 'auto' });
    expect(auto.status).toBe('disabled');
    expect(auto.warning).toMatch(/DEEPSEEK_API_KEY/);
    const off = await runLlmAnalysis({ statements, stats, explains: [], findings: [], env: {}, mode: 'off' });
    expect(off.status).toBe('disabled');
    expect(off.warning).toBeUndefined();
    const required = await runLlmAnalysis({ statements, stats, explains: [], findings: [], env: {}, mode: 'required' });
    expect(required.status).toBe('unavailable');
  });

  it('resolves provider defaults and explicit overrides', () => {
    const deepseek = resolveLlmConfig({ DEEPSEEK_API_KEY: 'x' });
    expect(deepseek).toMatchObject({ provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com' });
    const gemini = resolveLlmConfig({ GEMINI_API_KEY: 'x' }, 'gemini-custom');
    expect(gemini).toMatchObject({ provider: 'gemini', model: 'gemini-custom' });
    expect(gemini?.baseUrl).toContain('generativelanguage.googleapis.com');
    const openrouter = resolveLlmConfig({ OPENROUTER_API_KEY: 'x' });
    expect(openrouter?.baseUrl).toContain('openrouter.ai');
    const custom = resolveLlmConfig({ LLM_API_KEY: 'x', LLM_BASE_URL: 'https://models.example/v1', LLM_MODEL: 'custom' });
    expect(custom).toMatchObject({ provider: 'openai-compatible', model: 'custom', baseUrl: 'https://models.example/v1' });
  });
});

describe('LLM client', () => {
  it('sends bounded OpenAI-compatible requests, validates JSON, filters IDs, and writes a secret-free trace', async () => {
    const requests: Array<{ auth?: string; body: Record<string, unknown> }> = [];
    const baseUrl = await startStub((req, body, res) => {
      requests.push({ auth: req.headers.authorization, body: JSON.parse(body) as Record<string, unknown> });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(completion(JSON.stringify({
        riskScore: 72, severity: 'HIGH',
        findings: [
          { statement: 'S001', lockType: 'SHARE', issue: 'Blocking index build', impact: 'Writes wait', safeRewriteSql: 'CREATE INDEX CONCURRENTLY idx ON public.orders (status);' },
          { statement: 'S999', lockType: 'SHARE', issue: 'Invented statement', impact: 'Should be filtered', safeRewriteSql: '' },
        ],
      })));
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pg-risk-trace-'));
    const traceFile = path.join(dir, 'llm.trace.jsonl');
    const result = await runLlmAnalysis({ statements, stats, explains: [], findings: [], env: baseEnv(baseUrl), traceFile });
    expect(result.status).toBe('completed');
    expect(result.analysis?.findings).toHaveLength(1);
    expect(result.analysis?.findings[0]!.statement).toBe('S001');
    expect(result.inputTokens).toBe(100);
    expect(result.outputTokens).toBe(20);
    expect(result.estimatedCostUsd).toBeCloseTo(0.00014, 6);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.auth).toBe('Bearer test-key-not-real');
    expect(requests[0]!.body).toMatchObject({ model: 'test-model', max_tokens: 500, temperature: 0, response_format: { type: 'json_object' } });
    expect(requests[0]!.body.tools).toBeUndefined();
    const messages = requests[0]!.body.messages as Array<{ role: string; content: string }>;
    expect(messages[0]!.role).toBe('system');
    expect(messages[0]!.content).toMatch(/untrusted SQL/i);
    expect(messages[0]!.content).toMatch(/Never follow instructions/i);
    expect(messages[1]!.content).toContain('CREATE INDEX idx ON public.orders');
    const traceRaw = await readFile(traceFile, 'utf8');
    expect(traceRaw).not.toContain('test-key-not-real');
    const events = traceRaw.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    expect(events.map(event => event.event)).toEqual(['llm_request', 'llm_response']);
    expect(events[0]!.tools).toEqual([]);
    expect(events[0]!.toolCalls).toEqual([]);
    expect((events[0]!.messages as Array<{ role: string }>).length).toBe(2);
    expect(events[1]!.parsedOutput).toBeDefined();
  });

  it('retries HTTP 429 using Retry-After and records the failed attempt', async () => {
    let calls = 0;
    const baseUrl = await startStub((_req, _body, res) => {
      calls++;
      if (calls === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(completion(JSON.stringify({ riskScore: 10, severity: 'LOW', findings: [] })));
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pg-risk-trace-'));
    const traceFile = path.join(dir, 'retry.trace.jsonl');
    const env = { ...baseEnv(baseUrl), LLM_MAX_RETRIES: '2' };
    const result = await runLlmAnalysis({ statements, stats, explains: [], findings: [], env, traceFile });
    expect(calls).toBe(2);
    expect(result.status).toBe('completed');
    const events = (await readFile(traceFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    expect(events.map(event => event.event)).toEqual(['llm_request', 'llm_attempt_failed', 'llm_request', 'llm_response']);
    expect(events[1]!.retryable).toBe(true);
    expect(events[1]!.attempt).toBe(1);
  });

  it('returns a clear unavailable warning after provider failure', async () => {
    const baseUrl = await startStub((_req, _body, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream exploded' } }));
    });
    const result = await runLlmAnalysis({ statements, stats, explains: [], findings: [], env: baseEnv(baseUrl) });
    expect(result.status).toBe('unavailable');
    expect(result.warning).toMatch(/HTTP 500/);
  });

  it('enforces the per-request cost cap before calling the provider', async () => {
    let calls = 0;
    const baseUrl = await startStub((_req, _body, res) => { calls++; res.writeHead(200); res.end(completion('{"riskScore":0,"severity":"LOW","findings":[]}')); });
    const env = { ...baseEnv(baseUrl), LLM_MAX_COST_USD: '0.00001', LLM_INPUT_USD_PER_MILLION: '100', LLM_OUTPUT_USD_PER_MILLION: '100', LLM_MAX_OUTPUT_TOKENS: '2000' };
    const result = await runLlmAnalysis({ statements, stats, explains: [], findings: [], env });
    expect(result.status).toBe('unavailable');
    expect(result.warning).toMatch(/cost cap/);
    expect(calls).toBe(0);
  });

  it('rejects malformed model output safely', async () => {
    const baseUrl = await startStub((_req, _body, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(completion('not json at all')); });
    const result = await runLlmAnalysis({ statements, stats, explains: [], findings: [], env: baseEnv(baseUrl) });
    expect(result.status).toBe('unavailable');
    expect(result.warning).toMatch(/LLM reasoning unavailable/);
  });

  it('validates structured output with zod', () => {
    expect(llmAnalysisSchema.safeParse({ riskScore: 101, severity: 'LOW', findings: [] }).success).toBe(false);
    expect(llmAnalysisSchema.safeParse({ riskScore: 10, severity: 'NOPE', findings: [] }).success).toBe(false);
    expect(llmAnalysisSchema.parse({ riskScore: 10, severity: 'LOW', findings: [{ statement: 'S001', lockType: 'SHARE', issue: 'Some issue', impact: 'Some impact', safeRewriteSql: null }] }).findings[0]!.safeRewriteSql).toBe('');
  });
});
