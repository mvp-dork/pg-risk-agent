# pg-risk-agent

Standalone CLI and CI tool that inspects PostgreSQL migrations and application queries against real PostgreSQL/Neon statistics, reasons about lock contention and query plans, and outputs deterministic risk reports plus zero-downtime SQL rewrites.

Nothing is ever executed against your schema: statistics come from read-only catalog views and queries run `EXPLAIN (FORMAT JSON)` inside a transaction that is always rolled back (`BEGIN TRANSACTION READ ONLY ... ROLLBACK`).

## How it works

| Module | What it does |
| --- | --- |
| Input collector (`src/input/`) | Reads `.sql` files or directories, git diff patches, JSON/JSONL query logs, PostgreSQL log lines, and stdin (`-`). |
| Live stats & EXPLAIN (`src/db.ts`) | Queries `pg_stat_user_tables` / `pg_indexes` / `pg_namespace` for row counts and existing indexes, and runs `EXPLAIN (FORMAT JSON)` for each statement inside a rolled-back read-only transaction. `--mock-stats` substitutes a JSON snapshot. |
| Rule + LLM core (`src/analyzer.ts`, `src/llm/`) | Deterministic Postgres lock-level rules (with live row-count/index evidence and composite-index suggestions) plus optional LLM reasoning (DeepSeek, Gemini, OpenAI, OpenRouter, or any OpenAI-compatible endpoint). |
| Reports & remediation (`src/report.ts`, `src/github.ts`) | Severity-ranked terminal, JSON, or Markdown output, safe replacement SQL (e.g. `CREATE INDEX CONCURRENTLY`, `NOT VALID` + `VALIDATE CONSTRAINT`), optional GitHub PR comment, and exit code 1 when findings meet `--fail-on`. |

## Quick start

```bash
npm install
npm run build
node dist/cli.js analyze fixtures/sample-migration.sql --mock-stats
```

Or link the binary (`npm link`) and run `pg-risk-agent analyze ...`.

## Usage

```bash
pg-risk-agent analyze <input> [options]
```

`<input>` can be a `.sql` file, a directory, a `.patch`/`.diff` file, a `.json`/`.jsonl` query log, a `.log` file, or `-` for stdin.

```bash
# Live PostgreSQL/Neon statistics and EXPLAIN plans
pg-risk-agent analyze migrations/ --db-url "$DATABASE_URL"

# Preview against bundled mock statistics (no database needed)
pg-risk-agent analyze migrations/ --mock-stats --format json

# CI: analyze newly added SQL in a diff and fail on HIGH or worse
git diff origin/main -- '*.sql' | pg-risk-agent analyze - --fail-on HIGH

# Markdown report for a PR comment (dry run first if you like)
pg-risk-agent analyze migrations/ --format markdown > risk-report.md
pg-risk-agent analyze migrations/ --github-pr 42 --repo owner/app --dry-run
pg-risk-agent analyze migrations/ --github-pr 42 --repo owner/app
```

### Options

| Option | Description |
| --- | --- |
| `--db-url <url>` | PostgreSQL connection URL. Defaults to `DATABASE_URL`. |
| `--mock-stats [file]` | Use a mock stats JSON instead of live statistics (default `fixtures/mock-stats.json`). EXPLAIN is skipped unless a database URL is also supplied. |
| `-f, --format <format>` | `terminal` (default), `json`, or `markdown`. |
| `--fail-on <severity>` | Exit 1 when the deterministic severity reaches `LOW`, `MEDIUM`, `HIGH` (default), or `CRITICAL`. |
| `--llm <mode>` | `auto` (default: use LLM when a provider key is configured), `off`, or `required` (exit 2 if analysis cannot complete). |
| `--model <model>` | Override the provider model name. |
| `--large-table-rows <count>` | Row threshold for flagging unfiltered sequential scans (default `100000`). |
| `--trace <file>` | Append full LLM request/response traces as JSONL (contains analyzed SQL, never API keys). |
| `--github-pr <number>` | Create or update a PR comment with the Markdown report. |
| `--repo <owner/name>` | Repository for `--github-pr`. Defaults to `GITHUB_REPOSITORY`. |
| `--dry-run` | With `--github-pr`, print the comment size without calling GitHub. |

### Exit codes

- `0`: analysis completed and no findings met the `--fail-on` threshold.
- `1`: deterministic findings met `--fail-on`.
- `2`: invalid input, connection/configuration error, or `--llm required` could not complete.

## Deterministic rules

Rules cover `ALTER TABLE` lock hazards and safe/unsafe DDL:

- `add-check-constraint`, `add-unique-constraint`, `add-foreign-key` (blocking validation vs `NOT VALID` + `VALIDATE CONSTRAINT` / `USING INDEX`)
- `add-not-null-column`, `set-not-null`, `drop-not-null`
- `alter-column-type`, `add-column-volatile-default`, `add-stored-generated-column`
- `create-index-non-concurrent`, `reindex-non-concurrent`
- `drop-column`, `drop-table`, `drop-constraint`, `rename-object`, `truncate-table`, `vacuum-full`
- `seq-scan-large-table`, `seq-scan-filtered-table`, `unbounded-dml`
- `unclassified-alter-table` (unknown `ALTER TABLE` forms flagged for review)

Each finding includes the table, row count, existing indexes, lock type, impact, and a `safeRewriteSql` where one exists. Rewrites are suggestions only — the tool never applies them.

## LLM reasoning

Set one of these provider keys in the environment (or `.env`):

- `DEEPSEEK_API_KEY` (default model `deepseek-chat`)
- `GEMINI_API_KEY` or `GOOGLE_API_KEY` (default `gemini-2.5-flash`)
- `OPENAI_API_KEY` (default `gpt-4o-mini`)
- `OPENROUTER_API_KEY`
- `LLM_API_KEY` + optional `LLM_BASE_URL` for any OpenAI-compatible endpoint

Optional tuning: `LLM_MODEL`, `LLM_MAX_OUTPUT_TOKENS` (default 1200), `LLM_MAX_COST_USD` (per-request cost ceiling, default 0.10), `LLM_TIMEOUT_MS` (20000), `LLM_MAX_RETRIES` (2), `LLM_INPUT_USD_PER_MILLION` / `LLM_OUTPUT_USD_PER_MILLION`.

The model receives the deterministic findings, table statistics, row counts, and summarized EXPLAIN plans, and returns a validated JSON analysis. Model output is filtered to real statement IDs and merged into the report; failures degrade to deterministic findings with a warning unless `--llm required` is set.

## Environment

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL/Neon connection string. |
| `GITHUB_TOKEN` | Required to publish a PR comment (not needed with `--dry-run`). |
| `GITHUB_REPOSITORY` | Default `owner/name` for `--github-pr`. |
| Provider keys above | Optional LLM reasoning. |

## Testing and evaluation

```bash
npm test               # unit tests and 20+ golden deterministic cases
npm run typecheck
npm run eval           # golden-case evaluation with precision/recall; runs LLM checks when configured
```

`npm run eval` prints deterministic case pass/fail plus rule-level precision and recall across `tests/golden-cases.json`, and reports LLM keyword/benign checks (tokens, estimated cost, latency) when a provider key is present. Use `--llm off` to force deterministic-only evaluation, `--llm required` to fail if no provider is configured, or `--json` for machine-readable output.

Integration tests target a disposable PostgreSQL database (local or a Neon branch):

```bash
psql "$DATABASE_URL" -f tests/seed.sql
PG_RISK_INTEGRATION=1 DATABASE_URL="$DATABASE_URL" npm run test:integration
```

The integration suite verifies live stats collection, read-only rolled-back EXPLAIN, and policy enforcement against the seeded schema.

## Example CI step

```yaml
- name: PostgreSQL migration risk check
  env:
    DATABASE_URL: ${{ secrets.STAGING_DATABASE_URL }}
    DEEPSEEK_API_KEY: ${{ secrets.DEEPSEEK_API_KEY }}
  run: |
    npm ci && npm run build
    git diff origin/${{ github.base_ref }} -- '*.sql' | node dist/cli.js analyze - --fail-on HIGH
```
