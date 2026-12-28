#!/usr/bin/env node
import 'dotenv/config';
import { Command, InvalidArgumentError } from 'commander';
import { analyzeInput } from './analyze.js';
import { publishPullRequestComment } from './github.js';
import { formatMarkdown, formatTerminal, shouldFail } from './report.js';
import { severityRank, severities, type AnalyzeOptions, type Severity } from './types.js';

const packageVersion = '0.1.0';
function parseSeverity(value: string): Severity {
  const upper = value.toUpperCase() as Severity;
  if (!severities.includes(upper)) throw new InvalidArgumentError('Expected one of LOW, MEDIUM, HIGH, CRITICAL.');
  return upper;
}
function parseNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new InvalidArgumentError('Expected a positive integer.');
  return parsed;
}
function parseLlmMode(value: string): 'auto' | 'off' | 'required' {
  if (!['auto', 'off', 'required'].includes(value)) throw new InvalidArgumentError('Expected auto, off, or required.');
  return value as 'auto' | 'off' | 'required';
}

const program = new Command();
program.name('pg-risk-agent').description('Read-only PostgreSQL migration and query risk analysis grounded in live statistics.').version(packageVersion);

program.command('analyze <input>')
  .description('Analyze a .sql file, directory, git patch, JSON/JSONL query log, or "-" for stdin.')
  .option('--db-url <url>', 'PostgreSQL connection URL (defaults to DATABASE_URL).')
  .option('--mock-stats [file]', 'Use a mock stats JSON file instead of live statistics (default: fixtures/mock-stats.json).')
  .option('-f, --format <format>', 'Output format: terminal, json, or markdown.', 'terminal')
  .option('--fail-on <severity>', 'Exit 1 when deterministic severity meets this threshold: LOW, MEDIUM, HIGH, or CRITICAL.', parseSeverity, 'HIGH' as Severity)
  .option('--llm <mode>', 'LLM reasoning mode: auto, off, or required.', parseLlmMode, 'auto' as const)
  .option('--model <model>', 'Override the provider model name.')
  .option('--large-table-rows <count>', 'Row threshold for flagging unfiltered sequential scans.', parseNumber, 100_000)
  .option('--trace <file>', 'Append full LLM request/response traces as JSONL (contains analyzed SQL; no API keys).')
  .option('--github-pr <number>', 'Create or update a PR comment with the Markdown report.', parseNumber)
  .option('--repo <owner/name>', 'GitHub repository for --github-pr (defaults to GITHUB_REPOSITORY).')
  .option('--dry-run', 'With --github-pr, build the report without calling GitHub.')
  .addHelpText('after', `\nExamples:\n  pg-risk-agent analyze migrations/ --db-url postgres://localhost/app\n  pg-risk-agent analyze migrations/ --mock-stats --format json\n  pg-risk-agent analyze migrations/ --format markdown > risk-report.md\n  git diff origin/main -- '*.sql' | pg-risk-agent analyze - --fail-on CRITICAL\n  pg-risk-agent analyze migrations/ --github-pr 42 --repo owner/app\n`)
  .action(async (input: string, opts: {
    dbUrl?: string; mockStats?: boolean | string; format: string; failOn: Severity; llm: 'auto' | 'off' | 'required';
    model?: string; largeTableRows: number; trace?: string; githubPr?: number; repo?: string; dryRun?: boolean;
  }) => {
    try {
      if (!['terminal', 'json', 'markdown'].includes(opts.format)) throw new Error('--format must be terminal, json, or markdown.');
      const dbUrl = opts.dbUrl || process.env.DATABASE_URL;
      if (opts.githubPr && opts.mockStats === undefined && !dbUrl) throw new Error('No database configured. Set DATABASE_URL, pass --db-url, or add --mock-stats.');
      const analyzeOptions: AnalyzeOptions = {
        dbUrl, mockStats: opts.mockStats, llmMode: opts.llm, model: opts.model,
        largeTableRows: opts.largeTableRows, traceFile: opts.trace,
      };
      const report = await analyzeInput(input, analyzeOptions);
      if (opts.llm === 'required' && report.llm.status !== 'completed') {
        console.error(`Error: --llm required but LLM analysis did not complete. ${report.llm.warning ?? ''}`.trim());
        process.exitCode = 2;
        return;
      }
      const fail = shouldFail(report, opts.failOn);
      if (opts.format === 'json') process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      else if (opts.format === 'markdown') process.stdout.write(formatMarkdown(report, opts.failOn));
      else process.stdout.write(formatTerminal(report, opts.failOn));
      if (opts.githubPr) {
        const repo = opts.repo || process.env.GITHUB_REPOSITORY || '';
        const result = await publishPullRequestComment({
          repo, pr: opts.githubPr, token: process.env.GITHUB_TOKEN ?? '',
          body: formatMarkdown(report, opts.failOn), dryRun: opts.dryRun,
        });
        if (opts.format !== 'json') {
          process.stderr.write(result.action === 'dry-run'
            ? `GitHub PR comment dry run: would publish ${formatMarkdown(report, opts.failOn).length} characters to ${repo}#${opts.githubPr}.\n`
            : `GitHub PR comment ${result.action}: ${result.url ?? `${repo}#${opts.githubPr}`}\n`);
        }
      }
      process.exitCode = fail ? 1 : 0;
    } catch (error) {
      console.error(`Error: ${(error as Error).message}`);
      process.exitCode = 2;
    }
  });

program.configureOutput({
  outputError: (str, write) => write(`Error: ${str.replace(/^error:\s*/i, '')}\n`),
});
await program.parseAsync(process.argv);
