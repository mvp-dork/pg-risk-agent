import { z } from 'zod';
import { severities } from '../types.js';

export const llmFindingSchema = z.object({
  statement: z.string().min(1).max(40),
  lockType: z.string().min(1).max(80),
  issue: z.string().min(5).max(600),
  impact: z.string().min(5).max(600),
  safeRewriteSql: z.string().max(8000).nullish().transform(value => value?.trim() ?? ''),
});

export const llmAnalysisSchema = z.object({
  riskScore: z.coerce.number().min(0).max(100),
  severity: z.enum(severities),
  findings: z.array(llmFindingSchema).max(12),
});

export type LlmAnalysisOutput = z.infer<typeof llmAnalysisSchema>;
