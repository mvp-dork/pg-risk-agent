import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import OpenAI from 'openai';
import { buildPromptBundle, PROMPT_VERSION, type ChatMessage } from './prompt.js';
import { llmAnalysisSchema, type LlmAnalysisOutput } from './schema.js';
import type { ExplainResult, Finding, LlmResult, StatsSnapshot, Statement } from '../types.js';

export interface Pricing { inputPerMillion: number; outputPerMillion: number; source: 'configured' | 'default-estimate' }
export interface LlmConfig {
  provider: 'openai-compatible' | 'deepseek' | 'gemini' | 'openai' | 'openrouter';
  model: string; baseUrl: string; apiKey: string;
  maxOutputTokens: number; maxRequestCostUsd: number; timeoutMs: number; maxRetries: number;
  pricing: Pricing | null;
  promptVersion: string;
}
export interface LlmCallInput {
  statements: Statement[]; stats: StatsSnapshot; explains: ExplainResult[]; findings: Finding[];
  env?: NodeJS.ProcessEnv; mode?: 'auto' | 'off' | 'required'; modelOverride?: string; traceFile?: string;
}
interface TraceMeta { traceFile?: string }

function numberEnv(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}
function defaultPricing(model: string): Pricing | null {
  const lower = model.toLowerCase();
  if (lower.includes('deepseek-chat')) return { inputPerMillion: 0.28, outputPerMillion: 0.42, source: 'default-estimate' };
  if (lower.includes('gemini-2.5-flash')) return { inputPerMillion: 0.30, outputPerMillion: 2.50, source: 'default-estimate' };
  if (lower.includes('gpt-4o-mini')) return { inputPerMillion: 0.15, outputPerMillion: 0.60, source: 'default-estimate' };
  return null;
}
function resolvePricing(env: NodeJS.ProcessEnv, model: string): Pricing | null {
  const input = Number(env.LLM_INPUT_USD_PER_MILLION);
  const output = Number(env.LLM_OUTPUT_USD_PER_MILLION);
  if (env.LLM_INPUT_USD_PER_MILLION !== undefined && env.LLM_OUTPUT_USD_PER_MILLION !== undefined && Number.isFinite(input) && Number.isFinite(output) && input >= 0 && output >= 0) {
    return { inputPerMillion: input, outputPerMillion: output, source: 'configured' };
  }
  return defaultPricing(model);
}

export function resolveLlmConfig(env: NodeJS.ProcessEnv = process.env, modelOverride?: string): LlmConfig | undefined {
  let provider: LlmConfig['provider'] | undefined;
  let apiKey: string | undefined;
  let baseUrl: string | undefined;
  let defaultModel = '';
  if (env.LLM_API_KEY) {
    provider = 'openai-compatible'; apiKey = env.LLM_API_KEY; baseUrl = env.LLM_BASE_URL || 'https://api.deepseek.com'; defaultModel = 'deepseek-chat';
  } else if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) {
    provider = 'gemini'; apiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY; baseUrl = env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/'; defaultModel = 'gemini-2.5-flash';
  } else if (env.DEEPSEEK_API_KEY) {
    provider = 'deepseek'; apiKey = env.DEEPSEEK_API_KEY; baseUrl = env.LLM_BASE_URL || 'https://api.deepseek.com'; defaultModel = 'deepseek-chat';
  } else if (env.OPENAI_API_KEY) {
    provider = 'openai'; apiKey = env.OPENAI_API_KEY; baseUrl = env.OPENAI_BASE_URL || env.LLM_BASE_URL || 'https://api.openai.com/v1'; defaultModel = 'gpt-4o-mini';
  } else if (env.OPENROUTER_API_KEY) {
    provider = 'openrouter'; apiKey = env.OPENROUTER_API_KEY; baseUrl = env.OPENROUTER_BASE_URL || env.LLM_BASE_URL || 'https://openrouter.ai/api/v1'; defaultModel = 'openai/gpt-4o-mini';
  }
  if (!provider || !apiKey || !baseUrl) return;
  const model = modelOverride || env.LLM_MODEL || defaultModel;
  return {
    provider, model, baseUrl, apiKey,
    maxOutputTokens: Math.round(numberEnv(env.LLM_MAX_OUTPUT_TOKENS, 1200, 256, 2000)),
    maxRequestCostUsd: numberEnv(env.LLM_MAX_COST_USD, 0.10, 0.001, 100),
    timeoutMs: Math.round(numberEnv(env.LLM_TIMEOUT_MS, 20_000, 2_000, 120_000)),
    maxRetries: Math.round(numberEnv(env.LLM_MAX_RETRIES, 2, 0, 3)),
    pricing: resolvePricing(env, model),
    promptVersion: PROMPT_VERSION,
  };
}

function estimateCost(usage: { prompt_tokens?: number; completion_tokens?: number } | undefined, pricing: Pricing | null): number | null {
  if (!usage || !pricing) return null;
  if (usage.prompt_tokens === undefined || usage.completion_tokens === undefined) return null;
  return Number(((usage.prompt_tokens * pricing.inputPerMillion + usage.completion_tokens * pricing.outputPerMillion) / 1_000_000).toFixed(6));
}
function estimatedMaxCost(messages: ChatMessage[], maxOutputTokens: number, pricing: Pricing | null): number | null {
  if (!pricing) return null;
  const inputTokensApprox = Math.ceil(messages.reduce((sum, message) => sum + message.content.length, 0) / 4);
  return (inputTokensApprox * pricing.inputPerMillion + maxOutputTokens * pricing.outputPerMillion) / 1_000_000;
}
async function writeTrace(meta: TraceMeta, event: Record<string, unknown>): Promise<void> {
  if (!meta.traceFile) return;
  try {
    await mkdir(path.dirname(meta.traceFile), { recursive: true });
    await appendFile(meta.traceFile, `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`, 'utf8');
  } catch { /* tracing must not take down analysis */ }
}
function parseModelJson(content: string): unknown {
  const trimmed = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  try { return JSON.parse(trimmed); } catch {
    const start = trimmed.indexOf('{'), end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error('Model response was not valid JSON');
  }
}
function retryDelayMs(error: unknown, attempt: number): number | null {
  const status = (error as { status?: number }).status;
  const retryable = status === 408 || status === 409 || status === 429 || (status !== undefined && status >= 500)
    || ['APIConnectionError', 'APIConnectionTimeoutError', 'RateLimitError', 'InternalServerError'].includes((error as Error).name);
  if (!retryable) return null;
  const headers = (error as { headers?: Headers }).headers;
  const retryAfter = headers?.get?.('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(5_000, seconds * 1000);
  }
  return Math.min(4_000, 400 * 2 ** attempt);
}
function sleep(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }

export async function runLlmAnalysis(input: LlmCallInput): Promise<LlmResult> {
  if (input.mode === 'off') return { status: 'disabled', model: 'disabled' };
  const env = input.env ?? process.env;
  const config = resolveLlmConfig(env, input.modelOverride);
  if (!config) {
    const message = 'LLM reasoning skipped: set DEEPSEEK_API_KEY, GEMINI_API_KEY, GOOGLE_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY, or LLM_API_KEY with LLM_BASE_URL.';
    return input.mode === 'required'
      ? { status: 'unavailable', model: 'unconfigured', warning: message }
      : { status: 'disabled', model: 'unconfigured', warning: message };
  }
  const bundle = buildPromptBundle(input.statements, input.stats, input.explains, input.findings);
  const meta: TraceMeta = { traceFile: input.traceFile };
  const safeMeta = { provider: config.provider, model: config.model, baseUrlHost: (() => { try { return new URL(config.baseUrl).host; } catch { return 'invalid-url'; } })(), promptVersion: config.promptVersion };
  const estimate = estimatedMaxCost(bundle.messages, config.maxOutputTokens, config.pricing);
  if (estimate !== null && estimate > config.maxRequestCostUsd) {
    const warning = `LLM reasoning skipped: estimated max request cost $${estimate.toFixed(4)} exceeds cost cap $${config.maxRequestCostUsd.toFixed(4)} (raise LLM_MAX_COST_USD).`;
    await writeTrace(meta, { event: 'llm_skipped', ...safeMeta, reason: 'cost_cap', estimatedMaxCostUsd: estimate, maxRequestCostUsd: config.maxRequestCostUsd, tools: [], toolCalls: [], steps: 0 });
    return { status: 'unavailable', model: config.model, warning };
  }
  const client = new OpenAI({ apiKey: config.apiKey, baseURL: config.baseUrl, timeout: config.timeoutMs, maxRetries: 0 });
  const startedAt = Date.now();
  let lastError = 'unknown LLM error';
  let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
  for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
    const attemptStarted = Date.now();
    await writeTrace(meta, {
      event: 'llm_request', ...safeMeta, attempt: attempt + 1, maxAttempts: config.maxRetries + 1,
      messages: bundle.messages, promptTruncated: bundle.truncated,
      tools: [], toolCalls: [], agentLoop: { maxSteps: 1, step: 1, sideEffects: 'none' },
      limits: { maxOutputTokens: config.maxOutputTokens, timeoutMs: config.timeoutMs, maxRequestCostUsd: config.maxRequestCostUsd },
      pricing: config.pricing,
    });
    try {
      const response = await client.chat.completions.create({
        model: config.model,
        messages: bundle.messages,
        temperature: 0,
        max_tokens: config.maxOutputTokens,
        response_format: { type: 'json_object' },
      });
      usage = response.usage;
      const content = response.choices[0]?.message?.content ?? '';
      const parsed = llmAnalysisSchema.parse(parseModelJson(content));
      const validIds = new Set(input.statements.map(statement => statement.id));
      const filtered: LlmAnalysisOutput = {
        ...parsed,
        findings: parsed.findings.filter(finding => validIds.has(finding.statement)),
      };
      const latencyMs = Date.now() - startedAt;
      const estimatedCostUsd = estimateCost(usage, config.pricing);
      await writeTrace(meta, {
        event: 'llm_response', ...safeMeta, attempt: attempt + 1, status: 'completed',
        latencyMs, usage: usage ?? null, estimatedCostUsd,
        pricingSource: config.pricing?.source ?? 'unpriced',
        rawContent: content, parsedOutput: filtered, tools: [], toolCalls: [], steps: 1,
      });
      return {
        status: 'completed', model: config.model, analysis: filtered, latencyMs,
        inputTokens: usage?.prompt_tokens, outputTokens: usage?.completion_tokens, estimatedCostUsd,
      };
    } catch (error) {
      const err = error as { status?: number; message?: string; name?: string };
      lastError = `${err.name ?? 'Error'}${err.status ? ` (HTTP ${err.status})` : ''}: ${(err.message ?? String(error)).slice(0, 300)}`;
      const delay = retryDelayMs(error, attempt);
      await writeTrace(meta, {
        event: 'llm_attempt_failed', ...safeMeta, attempt: attempt + 1, error: lastError,
        retryable: delay !== null, retryInMs: delay, elapsedMs: Date.now() - attemptStarted,
        tools: [], toolCalls: [],
      });
      if (delay === null || attempt === config.maxRetries) break;
      await sleep(delay);
    }
  }
  const latencyMs = Date.now() - startedAt;
  await writeTrace(meta, { event: 'llm_failed', ...safeMeta, error: lastError, latencyMs, steps: 0, tools: [], toolCalls: [] });
  return { status: 'unavailable', model: config.model, warning: `LLM reasoning unavailable: ${lastError}`, latencyMs };
}
