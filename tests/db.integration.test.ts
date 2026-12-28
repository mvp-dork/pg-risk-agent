import { readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyzeInput, analyzeStatements } from '../src/analyze.js';
import { analyzeDeterministic, summarizeDeterministic } from '../src/analyzer.js';
import { explainStatements, fetchLiveStats, planNodes } from '../src/db.js';
import { splitStatements } from '../src/input/sql.js';
import { collectInput } from '../src/input/collector.js';
import { projectRoot } from './helpers.js';

const enabled = process.env.PG_RISK_INTEGRATION === '1';
const dbUrl = process.env.DATABASE_URL || 'postgresql://127.0.0.1:5432/app';

describe.runIf(enabled)('PostgreSQL integration (read-only analysis)', () => {
  beforeAll(async () => {
    const client = new pg.Client({ connectionString: dbUrl });
    await client.connect();
    const seed = await readFile(path.join(projectRoot, 'tests/seed.sql'), 'utf8');
    await client.query(seed);
    await client.end();
  }, 60_000);

  afterAll(async () => {
    // Tables are intentionally left seeded for local demos and the evaluation run.
  });

  it('fetches live statistics and indexes from pg_stat_user_tables and pg_indexes', async () => {
    const snapshot = await fetchLiveStats({ dbUrl });
    expect(snapshot.source).toBe('live');
    const orders = snapshot.tables.find(table => table.schema === 'public' && table.name === 'orders');
    expect(orders).toBeDefined();
    expect(orders!.rowCount).toBeGreaterThanOrEqual(100_000);
    expect(orders!.indexes.map(index => index.name)).toEqual(expect.arrayContaining(['orders_pkey', 'orders_customer_id_idx', 'orders_created_at_idx']));
    const flags = snapshot.tables.find(table => table.name === 'feature_flags');
    expect(flags?.rowCount).toBe(420);
  });

  it('runs EXPLAIN as JSON and classifies real seq/index scans', async () => {
    const statements = splitStatements(await readFile(path.join(projectRoot, 'fixtures/sample-queries.sql'), 'utf8'), 'sample-queries.sql')
      .map((statement, index) => ({ ...statement, id: `S${String(index + 1).padStart(3, '0')}` }));
    const { explains } = await explainStatements(statements, { dbUrl });
    expect(explains).toHaveLength(3);
    for (const explain of explains) expect(explain.error).toBeUndefined();
    const nodes = explains.map(explain => planNodes(explain.plan));
    expect(nodes[0]!.some(node => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'orders')).toBe(true);
    expect(nodes[1]!.some(node => String(node['Node Type']).includes('Index') && node['Relation Name'] === 'orders')).toBe(true);
    expect(nodes[2]!.some(node => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'feature_flags')).toBe(true);
  });

  it('analyzes live query plans against mock stats and finds the composite-index candidate', async () => {
    const report = await analyzeInput('fixtures/sample-queries.sql', {
      dbUrl, mockStats: true, llmMode: 'off', env: { ...process.env, DATABASE_URL: dbUrl },
    });
    expect(report.source).toBe('mock');
    const finding = report.findings.find(item => item.rule === 'seq-scan-large-table');
    expect(finding).toBeDefined();
    expect(finding!.statementId).toBe('S001');
    expect(finding!.lockType).toBe('ACCESS SHARE');
    expect(finding!.safeRewriteSql).toContain('CREATE INDEX CONCURRENTLY');
    expect(finding!.safeRewriteSql).toContain('status');
    expect(finding!.safeRewriteSql).toContain('total_cents');
    expect(report.findings.some(item => item.statementId === 'S002')).toBe(false);
    expect(report.findings.some(item => item.statementId === 'S003')).toBe(false);
  });

  it('finds a large-table seq scan using live stats only', async () => {
    const report = await analyzeInput('fixtures/sample-queries.sql', { dbUrl, llmMode: 'off' });
    expect(report.source).toBe('live');
    const ordersFinding = report.findings.find(item => item.statementId === 'S001' && item.rule === 'seq-scan-large-table');
    expect(ordersFinding).toBeDefined();
    expect(Number(ordersFinding!.evidence.rowCount)).toBeGreaterThanOrEqual(100_000);
  });

  it('never executes migration DDL: tables, rows, and columns are unchanged after analysis', async () => {
    const client = new pg.Client({ connectionString: dbUrl });
    await client.connect();
    const before = await client.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM public.orders');
    const report = await analyzeInput('fixtures/sample-migration.sql', { dbUrl, llmMode: 'off' });
    expect(report.findings.some(item => item.rule === 'add-check-constraint')).toBe(true);
    expect(report.findings.some(item => item.rule === 'add-unique-constraint')).toBe(true);
    const after = await client.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM public.orders');
    expect(after.rows[0]!.count).toBe(before.rows[0]!.count);
    const column = await client.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'risk_score'");
    expect(column.rowCount).toBe(0);
    const constraint = await client.query("SELECT 1 FROM pg_constraint WHERE conname = 'orders_total_check'");
    expect(constraint.rowCount).toBe(0);
    const index = await client.query("SELECT 1 FROM pg_indexes WHERE indexname = 'idx_orders_status'");
    expect(index.rowCount).toBe(0);
    await client.end();
  });

  it('reports EXPLAIN errors safely and rolls back failed read-only transactions', async () => {
    const statements = [{ id: 'S001', sql: 'SELECT * FROM public.definitely_missing_table', file: 'x.sql', line: 1 }];
    const { explains } = await explainStatements(statements, { dbUrl });
    expect(explains[0]!.error).toMatch(/definitely_missing_table/);
    const followUp = await explainStatements([{ id: 'S002', sql: 'SELECT 1 FROM public.orders LIMIT 1', file: 'x.sql', line: 1 }], { dbUrl });
    expect(followUp.explains[0]!.error).toBeUndefined();
    expect(followUp.explains[0]!.plan).toBeDefined();
  });

  it('produces a CRITICAL report from live statistics and mock ground truth', async () => {
    const statements = await collectInput('fixtures/sample-migration.sql');
    const report = await analyzeStatements(statements, { dbUrl, mockStats: true, llmMode: 'off' });
    expect(report.severity).toBe('CRITICAL');
    expect(summarizeDeterministic(analyzeDeterministic(statements, report.stats, report.explains, 100_000)).severity).toBe('CRITICAL');
  });
});
