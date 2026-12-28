import pg from 'pg';
import { identifierValue, quoteIdentifier, readRelation, tokenize } from './input/sql.js';
import type { ExplainResult, PlanNode, StatsSnapshot, Statement, TableStats } from './types.js';

const { Pool } = pg;

export interface DatabaseOptions { dbUrl: string; statementTimeoutMs?: number; lockTimeoutMs?: number }

function redact(message: string, dbUrl: string): string {
  let output = message.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, 'postgresql://[redacted]');
  try {
    const password = new URL(dbUrl).password;
    if (password) output = output.replaceAll(decodeURIComponent(password), '[redacted]');
  } catch { /* invalid URLs are reported without connection details */ }
  return output.slice(0, 500);
}

export async function fetchLiveStats(options: DatabaseOptions): Promise<StatsSnapshot> {
  const pool = new Pool({
    connectionString: options.dbUrl, max: 1, connectionTimeoutMillis: 8_000,
    application_name: 'pg-risk-agent', options: '-c default_transaction_read_only=on',
  });
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query("SET LOCAL statement_timeout = '5s'");
    const relations = await client.query<{
      schemaname: string; relname: string; n_live_tup: string; seq_scan: string; idx_scan: string; total_bytes: string;
    }>(`
      SELECT n.nspname AS schemaname, c.relname,
             COALESCE(s.n_live_tup, 0)::text AS n_live_tup,
             COALESCE(s.seq_scan, 0)::text AS seq_scan,
             COALESCE(s.idx_scan, 0)::text AS idx_scan,
             pg_total_relation_size(c.oid)::text AS total_bytes
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
      WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', COALESCE(current_schema(), 'public'))
      ORDER BY pg_total_relation_size(c.oid) DESC
    `);
    const indexes = await client.query<{ schemaname: string; tablename: string; indexname: string; indexdef: string }>(`
      SELECT schemaname, tablename, indexname, indexdef
      FROM pg_indexes
      WHERE schemaname IN ('public', COALESCE(current_schema(), 'public'))
      ORDER BY schemaname, tablename, indexname
    `);
    await client.query('ROLLBACK');
    const byTable = new Map<string, TableStats>();
    for (const row of relations.rows) {
      const schema = row.schemaname === 'public' ? 'public' : row.schemaname;
      const cleanSchema = schema.startsWith('"') ? schema.slice(1, -1) : schema;
      const scan = Number(row.seq_scan), indexScan = Number(row.idx_scan);
      byTable.set(`${cleanSchema}.${row.relname}`.toLowerCase(), {
        schema: cleanSchema, name: row.relname, rowCount: Number(row.n_live_tup), seqScan: scan, idxScan: indexScan,
        totalBytes: Number(row.total_bytes), indexes: [],
      });
    }
    for (const row of indexes.rows) {
      const table = byTable.get(`${row.schemaname}.${row.tablename}`.toLowerCase());
      if (table) table.indexes.push({ schema: row.schemaname, table: row.tablename, name: row.indexname, definition: row.indexdef });
    }
    return { source: 'live', tables: [...byTable.values()] };
  } catch (error) {
    throw new Error(`Live PostgreSQL stats failed: ${redact((error as Error).message, options.dbUrl)}`, { cause: error });
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
    await pool.end();
  }
}

export function cteNames(sql: string): Set<string> {
  const tokens = tokenize(sql);
  const names = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i]!.upper !== 'WITH') continue;
    let j = i + 1;
    if (tokens[j]?.upper === 'RECURSIVE') j++;
    while (tokens[j]) {
      const name = tokens[j]!;
      if (!['word', 'identifier'].includes(name.kind)) break;
      const next = tokens[j + 1];
      if (next?.upper === 'AS' || (next?.text === '(' && tokens[j + 2]?.text === '(')) {
        names.add(identifierValue(name).toLowerCase());
        let depth = 0, k = j + 1;
        while (k < tokens.length) {
          if (tokens[k]!.text === '(') depth++;
          if (tokens[k]!.text === ')') { depth--; if (depth === 0) { k++; break; } }
          k++;
        }
        if (tokens[k]?.text === ',') { j = k + 1; continue; }
        break;
      }
      break;
    }
  }
  return names;
}

export function referencedTables(sql: string): string[] {
  const tokens = tokenize(sql);
  const ctes = cteNames(sql);
  const found: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    if (!['FROM', 'JOIN'].includes(tokens[i]!.upper)) continue;
    let j = i + 1;
    if (tokens[i]!.upper === 'FROM') {
      const relation = readRelation(tokens, j);
      if (relation && !ctes.has(relation.name.toLowerCase())) add(relation.sql, relation.name);
      if (relation) j = relation.end;
      continue;
    }
    const relation = readRelation(tokens, j);
    if (relation && !ctes.has(relation.name.toLowerCase())) add(relation.sql, relation.name);
  }
  function add(sqlName: string, bare: string) {
    const key = bare.toLowerCase();
    if (!seen.has(key) && sqlName !== '(') { seen.add(key); found.push(sqlName); }
  }
  return found;
}

function flattenPlan(node: PlanNode | undefined, depth = 0, out: PlanNode[] = []): PlanNode[] {
  if (!node || depth > 20) return out;
  out.push(node);
  for (const child of node.Plans ?? []) flattenPlan(child, depth + 1, out);
  return out;
}

function summarizePlan(node: PlanNode | undefined): PlanNode | undefined {
  if (!node) return;
  const copy: PlanNode = { ...node };
  delete copy.Plans;
  if (node.Plans) copy.Plans = node.Plans.map(summarizePlan).filter((n): n is PlanNode => Boolean(n));
  return copy;
}

export async function explainStatements(
  statements: Statement[], options: DatabaseOptions,
): Promise<{ explains: ExplainResult[]; stats: StatsSnapshot }> {
  const pool = new Pool({
    connectionString: options.dbUrl, max: 1, connectionTimeoutMillis: 8_000,
    application_name: 'pg-risk-agent', options: '-c default_transaction_read_only=on',
  });
  const statementTimeout = options.statementTimeoutMs ?? 5_000;
  const lockTimeout = options.lockTimeoutMs ?? 250;
  const explains: ExplainResult[] = [];
  try {
    for (const statement of statements) {
      if (!referencedTables(statement.sql).length) continue;
      let client;
      try { client = await pool.connect(); } catch (error) {
        explains.push({ statementId: statement.id, error: redact((error as Error).message, options.dbUrl) });
        continue;
      }
      let broken = false;
      try {
        await client.query('BEGIN TRANSACTION READ ONLY');
        await client.query(`SET LOCAL statement_timeout = '${statementTimeout}ms'`);
        await client.query(`SET LOCAL lock_timeout = '${lockTimeout}ms'`);
        const result = await client.query<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
          `EXPLAIN (FORMAT JSON, COSTS TRUE, VERBOSE FALSE) ${statement.sql.trim().replace(/;+\s*$/, '')}`,
        );
        const plan = result.rows[0]?.['QUERY PLAN']?.[0]?.Plan;
        if (!plan) throw new Error('PostgreSQL returned no query plan');
        explains.push({ statementId: statement.id, plan });
      } catch (error) {
        explains.push({ statementId: statement.id, error: redact((error as Error).message, options.dbUrl) });
        broken = true;
      } finally {
        try { await client.query('ROLLBACK'); } catch { broken = true; }
        client.release(broken);
      }
    }
  } finally {
    await pool.end();
  }
  const stats: StatsSnapshot = { source: 'live', tables: [] };
  // EXPLAIN pins only the tables it actually references; live stats are fetched once separately by the caller.
  return { explains, stats };
}

export function tablesForAnalysis(sql: string, schema: string, table: string): string[] {
  return [`${quoteIdentifier(schema)}.${quoteIdentifier(table)}`];
}

export function planNodes(plan: PlanNode | undefined): PlanNode[] { return flattenPlan(plan); }
export { summarizePlan };
