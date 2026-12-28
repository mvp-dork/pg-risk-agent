import crypto from 'node:crypto';
import { cteNames, planNodes, referencedTables } from './db.js';
import { identifierValue, queryKind, readRelation, tokenize, type Token } from './input/sql.js';
import type { ExplainResult, Finding, PlanNode, Severity, StatsSnapshot, Statement, TableStats } from './types.js';
import { severityScore, severities } from './types.js';

const DEFAULT_LARGE_TABLE_ROWS = 100_000;
type AddFinding = Omit<Finding, 'id' | 'statementId' | 'rule'>;
type RuleInput = Omit<Finding, 'id' | 'statementId' | 'rule' | 'statement'>;
interface ResolvedTable { stats?: TableStats; key?: string; sizeUnknown: boolean }

function relationFromTokens(tokens: Token[], index: number) {
  return readRelation(tokens, index);
}
function bareKey(schema: string | undefined, name: string): string {
  return `${(schema ?? '').toLowerCase()}.${name.toLowerCase()}`;
}
function lookupTable(stats: StatsSnapshot, schema: string | undefined, name: string): ResolvedTable {
  const tables = stats.tables;
  let match = schema
    ? tables.find(t => t.schema.toLowerCase() === schema.toLowerCase() && t.name.toLowerCase() === name.toLowerCase())
    : tables.find(t => t.name.toLowerCase() === name.toLowerCase() && (t.schema === 'public' || t.schema === tables[0]?.schema));
  if (!match && !schema) match = tables.find(t => t.name.toLowerCase() === name.toLowerCase());
  if (!match) return { sizeUnknown: true };
  return { stats: match, key: bareKey(match.schema, match.name), sizeUnknown: false };
}
function lookupPlanTable(stats: StatsSnapshot, schema: string | undefined, name: string): TableStats | undefined {
  return lookupTable(stats, schema, name).stats;
}
function renderTokens(tokens: Token[], start: number, end: number): string {
  let out = '';
  for (let i = start; i < end; i++) {
    const text = tokens[i]!.text;
    if (!out) out = text;
    else if ([')', ',', ';', ']', '::'].includes(text)) out += text;
    else if (['(', '[', '.'].includes(text) || out.endsWith('.') || out.endsWith('::') || out.endsWith('(')) out += text;
    else out += ` ${text}`;
  }
  return out;
}
function stripTrailingSemicolon(sql: string): string { return sql.trim().replace(/;+\s*$/, ''); }
function clauseEndIndex(tokens: Token[], start: number): number {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const text = tokens[i]!.text;
    if (text === '(') depth++;
    else if (text === ')') depth = Math.max(0, depth - 1);
    else if (text === ',' && depth === 0) return i;
  }
  return tokens.length;
}
function ruleId(rule: string, statementId: string): string { return `${statementId}-${rule}`; }
function makeFinding(statementId: string, rule: string, value: AddFinding): Finding {
  return { id: ruleId(rule, statementId), statementId, rule, ...value };
}
function suggestedConstraintName(prefix: string, statementId: string): string {
  return `pg_risk_${prefix}_${statementId.toLowerCase()}`;
}
function guardedRewrite(sql: string): string {
  return `SET lock_timeout = '50ms';\n${stripTrailingSemicolon(sql)};`;
}
function columnNullGuard(tableSql: string, column: string, statementId: string): string {
  const name = suggestedConstraintName('nn', statementId);
  return [
    `ALTER TABLE ${tableSql} ADD CONSTRAINT ${name} CHECK (${column} IS NOT NULL) NOT VALID;`,
    `ALTER TABLE ${tableSql} VALIDATE CONSTRAINT ${name};`,
    `ALTER TABLE ${tableSql} ALTER COLUMN ${column} SET NOT NULL;`,
    `ALTER TABLE ${tableSql} DROP CONSTRAINT ${name};`,
  ].join('\n');
}
function extractColumnType(tokens: Token[], addIndex: number): { column: string; type: string; typeEnd: number } | undefined {
  let j = addIndex + 1;
  if (tokens[j]?.upper === 'COLUMN') j++;
  if (tokens[j]?.upper === 'IF' && tokens[j + 1]?.upper === 'NOT' && tokens[j + 2]?.upper === 'EXISTS') j += 3;
  const columnTok = tokens[j];
  if (!columnTok || !['word', 'identifier'].includes(columnTok.kind)) return;
  const typeStart = j + 1;
  let depth = 0, k = typeStart;
  const stop = new Set(['DEFAULT', 'NOT', 'NULL', 'CONSTRAINT', 'GENERATED', 'UNIQUE', 'PRIMARY', 'CHECK', 'REFERENCES', 'COLLATE']);
  while (k < tokens.length) {
    const tok = tokens[k]!;
    if (tok.text === '(') depth++;
    if (tok.text === ')') depth--;
    if (depth === 0 && (tok.text === ',' || tok.text === ';')) break;
    if (depth === 0 && stop.has(tok.upper)) break;
    k++;
  }
  if (k === typeStart) return;
  return { column: columnTok.text, type: renderTokens(tokens, typeStart, k), typeEnd: k };
}
function inlineUniqueRule(
  stmt: Statement, relationSql: string, tokens: Token[], addIndex: number, column: string, statsInfo: ResolvedTable,
): Finding | undefined {
  const nextAdd = tokens.findIndex((t, i) => i > addIndex && t.upper === 'ADD' && tokens[i - 1]?.text === ',');
  const end = nextAdd > 0 ? nextAdd - 1 : tokens.length;
  const segment = tokens.slice(addIndex, end);
  const unique = segment.findIndex((t, i) => t.upper === 'UNIQUE' || (t.upper === 'PRIMARY' && segment[i + 1]?.upper === 'KEY'));
  if (unique < 0) return;
  const isPrimary = segment[unique]!.upper === 'PRIMARY';
  const idxName = `pg_risk_${stmt.id.toLowerCase()}_uidx`;
  const rowCount = statsInfo.stats?.rowCount ?? null;
  return makeFinding(stmt.id, 'add-unique-constraint', {
    severity: 'CRITICAL', statement: stmt.sql, table: relationSql, lockType: 'ACCESS EXCLUSIVE',
    issue: `Adding an inline ${isPrimary ? 'PRIMARY KEY' : 'UNIQUE'} constraint on ${column} requires a blocking index build.`,
    impact: `The scan and index build happen under ACCESS EXCLUSIVE${rowCount !== null ? ` across ${rowCount.toLocaleString('en-US')} rows` : ''}, blocking reads and writes.`,
    safeRewriteSql: `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${relationSql} (${column});\nALTER TABLE ${relationSql} ADD CONSTRAINT ${idxName} ${isPrimary ? 'PRIMARY KEY' : 'UNIQUE'} USING INDEX ${idxName};`,
    rewriteNotes: ['Deduplicate conflicting rows before building the unique index.', 'CREATE INDEX CONCURRENTLY cannot run inside a transaction block.'],
    evidence: { table: statsInfo.key ?? relationSql, rowCount, sizeUnknown: statsInfo.sizeUnknown },
  });
}
function analyzeAlterTable(statement: Statement, stats: StatsSnapshot, largeRows: number): Finding[] {
  const tokens = tokenize(statement.sql).filter(t => t.text !== ';');
  const tableAt = tokens.findIndex(t => t.upper === 'TABLE');
  if (tableAt < 0) return [];
  const relation = readRelation(tokens, tableAt + 1);
  if (!relation) return [];
  const statsInfo = lookupTable(stats, relation.schema, relation.name);
  const rowCount = statsInfo.stats?.rowCount;
  const rowsText = rowCount === undefined ? 'unknown rows' : `${rowCount.toLocaleString('en-US')} rows`;
  const tableSql = relation.sql;
  const result: Finding[] = [];
  const add = (rule: string, value: RuleInput) => result.push(makeFinding(statement.id, rule, { statement: statement.sql, table: tableSql, ...value }));

  const addIndexes = tokens.map((t, i) => t.upper === 'ADD' ? i : -1).filter(i => i >= 0);
  let recognized = false;
  for (const addIndex of addIndexes) {
    const next = tokens[addIndex + 1];
    const isColumn = next && !['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN', 'EXCLUDE'].includes(next.upper);
    if (isColumn) {
      const info = extractColumnType(tokens, addIndex);
      if (!info) continue;
      recognized = true;
      const nextAdd = tokens.findIndex((t, i) => i > addIndex && t.upper === 'ADD' && tokens[i - 1]?.text === ',');
      const end = nextAdd > 0 ? nextAdd - 1 : tokens.length;
      const segment = tokens.slice(addIndex, end);
      const words = segment.map(t => t.upper);
      const defaultIndex = words.indexOf('DEFAULT');
      const notNull = words.some((w, i) => w === 'NOT' && words[i + 1] === 'NULL');
      const generatedStored = words.includes('GENERATED') && words.includes('STORED');
      const volatileDefault = defaultIndex >= 0 && /^(NOW|CURRENT_TIMESTAMP|CLOCK_TIMESTAMP|TIMEOFDAY|RANDOM|GEN_RANDOM_UUID|UUID_GENERATE_V4|NEXTVAL)$/.test(words.slice(defaultIndex + 1).find(w => /^[A-Z_0-9]+$/.test(w) && !['NULL', 'NOT'].includes(w)) ?? '');
      const inlineUnique = inlineUniqueRule(statement, tableSql, tokens, addIndex, info.column, statsInfo);
      if (inlineUnique) result.push(inlineUnique);
      if (generatedStored) {
        add('add-stored-generated-column', {
          severity: 'HIGH', lockType: 'ACCESS EXCLUSIVE',
          issue: `Adding stored generated column ${info.column} rewrites the entire table before the ACCESS EXCLUSIVE lock is released.`,
          impact: `A table rewrite of ${rowsText} blocks all reads and writes for the duration.`,
          safeRewriteSql: null,
          rewriteNotes: ['Use expand/contract: add a nullable plain column, deploy application writes, backfill in bounded batches, then swap reads.', 'A stored generated expression cannot be added in place without a rewrite.'],
          evidence: { table: statsInfo.key ?? tableSql, rowCount: rowCount ?? null, sizeUnknown: statsInfo.sizeUnknown },
        });
      } else if (volatileDefault) {
        const defaultExpr = renderTokens(segment, defaultIndex + 1, segment.length).replace(/\bNOT\s+NULL\b/i, '').replace(/\bCONSTRAINT\b[\s\S]*$/i, '').trim();
        add('add-column-volatile-default', {
          severity: 'HIGH', lockType: 'ACCESS EXCLUSIVE',
          issue: `Adding column ${info.column} with volatile DEFAULT rewrites every existing row.`,
          impact: `A table rewrite of ${rowsText} blocks all reads and writes for the duration.`,
          safeRewriteSql: `ALTER TABLE ${tableSql} ADD COLUMN IF NOT EXISTS ${info.column} ${info.type};\nALTER TABLE ${tableSql} ALTER COLUMN ${info.column} SET DEFAULT ${defaultExpr};\n-- Backfill existing rows in primary-key batches after deploy.`,
          rewriteNotes: ['PostgreSQL 11+ stores constant defaults as metadata without a rewrite; volatile defaults still rewrite all rows.', 'Backfill existing rows in bounded batches to limit WAL and bloat.'],
          evidence: { table: statsInfo.key ?? tableSql, rowCount: rowCount ?? null, defaultExpression: defaultExpr, sizeUnknown: statsInfo.sizeUnknown },
        });
      } else if (notNull && defaultIndex < 0) {
        if (rowCount === undefined || rowCount > 0) {
          add('add-not-null-column', {
            severity: 'HIGH', lockType: 'ACCESS EXCLUSIVE',
            issue: `Adding NOT NULL column ${info.column} without a DEFAULT fails on a non-empty table and takes ACCESS EXCLUSIVE.`,
            impact: `The migration will either fail or hold an ACCESS EXCLUSIVE lock on ${rowsText}.`,
            safeRewriteSql: `ALTER TABLE ${tableSql} ADD COLUMN IF NOT EXISTS ${info.column} ${info.type};\n-- Backfill existing rows in bounded batches, then:\n${columnNullGuard(tableSql, info.column, statement.id)}`,
            rewriteNotes: ['Deploy nullable column first, backfill in batches, then enforce NOT NULL.'],
            evidence: { table: statsInfo.key ?? tableSql, rowCount: rowCount ?? null, sizeUnknown: statsInfo.sizeUnknown },
          });
        }
      }
      continue;
    }
    // Constraint forms: ADD [CONSTRAINT name] CHECK / FOREIGN KEY / UNIQUE / PRIMARY KEY.
    const segmentEnd = clauseEndIndex(tokens, addIndex);
    const segment = tokens.slice(addIndex, segmentEnd);
    const clauseStart = tokens[addIndex]!.start;
    const clauseEnd = tokens[segmentEnd - 1]!.end;
    const clauseSql = statement.sql.slice(clauseStart, clauseEnd);
    const words = segment.map(t => t.upper);
    const hasNotValid = /\bNOT\s+VALID\b/i.test(clauseSql);
    const constraintNameMatch = /\bCONSTRAINT\s+("(?:[^"]|"")+"|[A-Za-z_][\w$]*)\s+(?:CHECK|FOREIGN|UNIQUE|PRIMARY|EXCLUDE)\b/i.exec(clauseSql);
    const constraintName = constraintNameMatch ? constraintNameMatch[1]! : undefined;
    const base = stripTrailingSemicolon(clauseSql);
    const rewriteStatement = (clause: string) =>
      stripTrailingSemicolon(`${statement.sql.slice(0, clauseStart)}${clause}${statement.sql.slice(clauseEnd)}`);
    const isCheck = words.includes('CHECK') && !words.includes('COLUMN');
    const isFk = words.includes('FOREIGN') && words.includes('KEY') || (words.includes('REFERENCES') && words.includes('ADD'));
    const isUnique = (words.includes('UNIQUE') || (words.includes('PRIMARY') && words.includes('KEY'))) && !words.includes('COLUMN');
    if (isCheck || isFk || isUnique) recognized = true;
    if (isCheck && !hasNotValid) {
      const name = constraintName ?? suggestedConstraintName('chk', statement.id);
      const withName = constraintName ? base : base.replace(/\bADD\s+CHECK\b/i, `ADD CONSTRAINT ${name} CHECK`);
      add('add-check-constraint', {
        severity: 'HIGH', lockType: 'ACCESS EXCLUSIVE',
        issue: `CHECK constraint${constraintName ? ` ${constraintName}` : ''} is added as VALID, forcing a full table scan under ACCESS EXCLUSIVE.`,
        impact: `Validating the condition scans ${rowsText} while reads and writes are blocked.`,
        safeRewriteSql: `${rewriteStatement(`${withName} NOT VALID`)};\nALTER TABLE ${tableSql} VALIDATE CONSTRAINT ${name};`,
        rewriteNotes: ['NOT VALID enforces the check for new rows immediately without scanning existing rows.', 'VALIDATE CONSTRAINT scans with SHARE UPDATE EXCLUSIVE, allowing reads and writes.'],
        evidence: { table: statsInfo.key ?? tableSql, rowCount: rowCount ?? null, sizeUnknown: statsInfo.sizeUnknown },
      });
    } else if (isFk && !hasNotValid) {
      const name = constraintName ?? suggestedConstraintName('fk', statement.id);
      const withName = constraintName ? base : base.replace(/\bADD\s+FOREIGN\s+KEY\b/i, `ADD CONSTRAINT ${name} FOREIGN KEY`);
      add('add-foreign-key', {
        severity: 'HIGH', lockType: 'SHARE ROW EXCLUSIVE',
        issue: `Foreign key${constraintName ? ` ${constraintName}` : ''} validates existing rows immediately and locks both tables against writes.`,
        impact: `The validating scan of ${rowsText} blocks writes on the referencing and referenced tables.`,
        safeRewriteSql: `${rewriteStatement(`${withName} NOT VALID`)};\nALTER TABLE ${tableSql} VALIDATE CONSTRAINT ${name};`,
        rewriteNotes: ['Validate referencing rows first to avoid failures after the lock is taken.', 'Add the foreign key NOT VALID, then validate in a separate step.'],
        evidence: { table: statsInfo.key ?? tableSql, rowCount: rowCount ?? null, sizeUnknown: statsInfo.sizeUnknown },
      });
    } else if (isUnique) {
      const keywordIndex = words.findIndex(w => w === 'UNIQUE' || w === 'PRIMARY');
      const parenStart = tokens.findIndex((t, i) => i >= addIndex + keywordIndex && t.text === '(');
      let columns = '<columns>';
      if (parenStart >= 0) {
        let depth = 0, k = parenStart;
        for (; k < tokens.length; k++) {
          if (tokens[k]!.text === '(') depth++;
          if (tokens[k]!.text === ')') { depth--; if (depth === 0) break; }
        }
        columns = statement.sql.slice(tokens[parenStart]!.end, tokens[k]?.start ?? statement.sql.length).trim();
      }
      const name = constraintName ?? suggestedConstraintName('uq', statement.id);
      const idxName = suggestedConstraintName('uidx', statement.id);
      const isPrimary = words.includes('PRIMARY') && words.includes('KEY');
      add('add-unique-constraint', {
        severity: 'CRITICAL', lockType: 'ACCESS EXCLUSIVE',
        issue: `Adding ${isPrimary ? 'PRIMARY KEY' : 'UNIQUE'} constraint builds its index while holding ACCESS EXCLUSIVE.`,
        impact: `Index creation over ${rowsText} blocks reads and writes for the full build.`,
        safeRewriteSql: `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${tableSql} (${columns});\nALTER TABLE ${tableSql} ADD CONSTRAINT ${name} ${isPrimary ? 'PRIMARY KEY' : 'UNIQUE'} USING INDEX ${idxName};`,
        rewriteNotes: ['Check for duplicate values before creating the unique index.', 'CREATE INDEX CONCURRENTLY cannot run inside a transaction block; it may leave an INVALID index if it fails.'],
        evidence: { table: statsInfo.key ?? tableSql, rowCount: rowCount ?? null, sizeUnknown: statsInfo.sizeUnknown },
      });
    }
  }

  const words = tokens.map(t => t.upper);
  // ALTER COLUMN forms.
  for (let i = 0; i < words.length; i++) {
    if (words[i] !== 'ALTER') continue;
    let j = i + 1;
    if (words[j] === 'COLUMN') j++;
    const column = tokens[j]?.text;
    if (!column) continue;
    const tail = words.slice(j + 1);
    if (['TYPE', 'SET', 'DROP', 'ADD', 'RESET'].includes(tail[0] ?? '')) recognized = true;
    const isType = tail[0] === 'TYPE' || (tail[0] === 'SET' && tail[1] === 'DATA' && tail[2] === 'TYPE');
    if (isType) {
      let typeStart = words.indexOf('TYPE', j + 1) + 1;
      if (typeStart <= 0) continue;
      let depth = 0, typeEnd = typeStart;
      while (typeEnd < tokens.length) {
        const t = tokens[typeEnd]!;
        if (t.text === '(') depth++;
        if (t.text === ')') depth--;
        if (depth === 0 && (t.text === ',' || t.text === ';' || t.upper === 'USING')) break;
        typeEnd++;
      }
      const newType = renderTokens(tokens, typeStart, typeEnd);
      add('alter-column-type', {
        severity: 'HIGH', lockType: 'ACCESS EXCLUSIVE',
        issue: `Changing type of column ${column} can rewrite the table and holds ACCESS EXCLUSIVE.`,
        impact: `A type change on ${rowsText} blocks reads and writes and may rewrite every row.`,
        safeRewriteSql: `ALTER TABLE ${tableSql} ADD COLUMN IF NOT EXISTS ${column}__new ${newType};\n-- Dual-write ${column}__new, backfill in batches, then switch reads and drop ${column} after deploy.`,
        rewriteNotes: ['Some binary-coercible type changes avoid a rewrite, but they still take ACCESS EXCLUSIVE; test with your exact types.', 'Use expand/contract for zero-downtime type changes.'],
        evidence: { table: statsInfo.key ?? tableSql, rowCount: rowCount ?? null, sizeUnknown: statsInfo.sizeUnknown },
      });
    } else if (tail[0] === 'SET' && tail[1] === 'NOT' && tail[2] === 'NULL') {
      add('set-not-null', {
        severity: 'HIGH', lockType: 'ACCESS EXCLUSIVE',
        issue: `SET NOT NULL on ${column} scans the whole table while holding ACCESS EXCLUSIVE.`,
        impact: `The scan of ${rowsText} blocks reads and writes.`,
        safeRewriteSql: columnNullGuard(tableSql, column, statement.id),
        rewriteNotes: ['Backfill NULLs first.', 'A validated CHECK (col IS NOT NULL) lets PostgreSQL 12+ skip the scan during SET NOT NULL.'],
        evidence: { table: statsInfo.key ?? tableSql, rowCount: rowCount ?? null, sizeUnknown: statsInfo.sizeUnknown },
      });
    } else if (tail[0] === 'DROP' && tail[1] === 'NOT' && tail[2] === 'NULL') {
      add('drop-not-null', {
        severity: 'MEDIUM', lockType: 'ACCESS EXCLUSIVE',
        issue: `DROP NOT NULL on ${column} is metadata-only but still takes ACCESS EXCLUSIVE.`,
        impact: 'The lock is brief, but it queues behind long queries and blocks new reads and writes while waiting.',
        safeRewriteSql: guardedRewrite(statement.sql),
        rewriteNotes: ['Apply after removing application assumptions that the column is non-null.', 'A short lock_timeout prevents queueing behind long transactions.'],
        evidence: { table: statsInfo.key ?? tableSql, rowCount: rowCount ?? null },
      });
    } else if (tail[0] === 'SET' && tail[1] === 'STATISTICS') {
      // SET STATISTICS takes SHARE UPDATE EXCLUSIVE and does not need a finding.
    } else if (tail[0] === 'DROP' && tail[1] === 'EXPRESSION') {
      // Metadata-only; ignore.
    }
  }
  const dropColumn = /\bDROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][\w$]*)/i.exec(stripTrailingSemicolon(statement.sql).slice(statement.sql.toLowerCase().indexOf('alter table')));
  if (dropColumn && /\bDROP\s+(?:COLUMN\s+)?/i.test(stripTrailingSemicolon(statement.sql))) {
    const col = dropColumn[1]!;
    if (!['CONSTRAINT', 'DEFAULT', 'NOT', 'EXPRESSION', 'IDENTITY'].includes(col.toUpperCase())) {
      recognized = true;
      add('drop-column', {
        severity: 'HIGH', lockType: 'ACCESS EXCLUSIVE',
        issue: `Dropping column ${col} is metadata-only but takes ACCESS EXCLUSIVE.`,
        impact: 'The lock is brief once acquired, but waiting behind a long query blocks all subsequent reads and writes.',
        safeRewriteSql: guardedRewrite(stripTrailingSemicolon(statement.sql).replace(/\bDROP\s+COLUMN\b/i, 'DROP COLUMN IF EXISTS').replace(/\bDROP\s+COLUMN\s+IF\s+EXISTS\s+IF\s+EXISTS\b/i, 'DROP COLUMN IF EXISTS')),
        rewriteNotes: ['Deploy application changes that stop referencing the column first (expand/contract).', 'Run during low traffic with lock_timeout and retry on lock timeout.'],
        evidence: { table: statsInfo.key ?? tableSql, rowCount: rowCount ?? null, sizeUnknown: statsInfo.sizeUnknown },
      });
    }
  }
  const dropConstraint = /\bDROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][\w$]*)/i.exec(statement.sql);
  if (dropConstraint) {
    recognized = true;
    add('drop-constraint', {
      severity: 'HIGH', lockType: 'ACCESS EXCLUSIVE',
      issue: `Dropping constraint ${dropConstraint[1]} takes ACCESS EXCLUSIVE on the table.`,
      impact: 'A brief metadata lock can still cause an outage if it queues behind a long transaction.',
      safeRewriteSql: guardedRewrite(stripTrailingSemicolon(statement.sql).replace(/\bDROP\s+CONSTRAINT\b/i, 'DROP CONSTRAINT IF EXISTS')),
      rewriteNotes: ['Deploy code that no longer relies on the constraint first.', 'Use lock_timeout and retry rather than waiting behind long transactions.'],
      evidence: { table: statsInfo.key ?? tableSql, rowCount: rowCount ?? null, sizeUnknown: statsInfo.sizeUnknown },
    });
  }
  const rename = /\bRENAME\s+(?:COLUMN\s+)?(?:"[^"]+"|[A-Za-z_][\w$]*)\s+TO\b/i.test(statement.sql);
  if (rename) {
    recognized = true;
    add('rename-object', {
      severity: 'MEDIUM', lockType: 'ACCESS EXCLUSIVE',
      issue: 'Renaming a table or column takes ACCESS EXCLUSIVE and breaks unprepared application queries.',
      impact: 'The lock is metadata-only, but old application versions will error immediately after the rename.',
      safeRewriteSql: null,
      rewriteNotes: ['Use expand/contract: add the new name, dual-write/read, deploy, then remove the old name.'],
      evidence: { table: statsInfo.key ?? tableSql, rowCount: rowCount ?? null },
    });
  }
  if (!result.length && !recognized && !/\bVALIDATE\s+CONSTRAINT\b/i.test(statement.sql)) {
    // Unclassified ALTER TABLE can still take ACCESS EXCLUSIVE (e.g. SET TABLESPACE, CLUSTER ON, OWNER TO).
    if (!/\b(?:SET\s+STATISTICS|DROP\s+EXPRESSION|SET\s+\()/i.test(statement.sql)) {
      add('unclassified-alter-table', {
        severity: 'MEDIUM', lockType: 'ACCESS EXCLUSIVE',
        issue: 'ALTER TABLE defaults to ACCESS EXCLUSIVE unless PostgreSQL documents a lower lock level for this subcommand.',
        impact: 'Long-running transactions ahead in the lock queue can stall application reads and writes.',
        safeRewriteSql: guardedRewrite(statement.sql),
        rewriteNotes: ['Confirm the lock level for your PostgreSQL version and run during low traffic with lock_timeout.', 'Prefer concurrent or NOT VALID alternatives where available.'],
        evidence: { table: statsInfo.key ?? tableSql, rowCount: rowCount ?? null, largeTableThreshold: largeRows },
      });
    }
  }
  return result;
}

function analyzeCreateIndex(statement: Statement, stats: StatsSnapshot): Finding | undefined {
  const match = /^\s*CREATE\s+(UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?/i.exec(statement.sql);
  if (!match || match[2]) return;
  const tokens = tokenize(statement.sql);
  const onAt = tokens.findIndex(t => t.upper === 'ON');
  const relation = onAt >= 0 ? readRelation(tokens, onAt + 1) : undefined;
  const info = relation ? lookupTable(stats, relation.schema, relation.name) : { sizeUnknown: true };
  const rowCount = info.stats?.rowCount;
  const replacement = statement.sql.replace(/^(\s*CREATE\s+(?:UNIQUE\s+)?INDEX)\s+/i, '$1 CONCURRENTLY ');
  const table = relation?.sql ?? '<table>';
  return makeFinding(statement.id, 'create-index-non-concurrent', {
    severity: 'HIGH', statement: statement.sql, table, lockType: 'SHARE',
    issue: `CREATE ${match[1] ? 'UNIQUE ' : ''}INDEX without CONCURRENTLY blocks writes on ${table} for the entire build.`,
    impact: `Reads continue, but INSERT/UPDATE/DELETE wait behind the index build${rowCount !== undefined ? ` on ${rowCount.toLocaleString('en-US')} rows` : ''}.`,
    safeRewriteSql: replacement,
    rewriteNotes: ['CREATE INDEX CONCURRENTLY cannot run inside a transaction block.', 'If the concurrent build fails it leaves an INVALID index that must be dropped or reindexed.', 'Prefer IF NOT EXISTS for idempotency.'],
    evidence: { table: info.key ?? table, rowCount: rowCount ?? null, existingIndexes: info.stats?.indexes.map(i => i.definition) ?? [], sizeUnknown: info.sizeUnknown },
  });
}

function analyzeReindex(statement: Statement, stats: StatsSnapshot): Finding | undefined {
  const match = /^\s*REINDEX\s+(?:\([^)]*\)\s*)?(INDEX|TABLE|SCHEMA|DATABASE|SYSTEM)\s+(?:CONCURRENTLY\s+)?/i.exec(statement.sql);
  if (!match || /\bCONCURRENTLY\b/i.test(statement.sql)) return;
  const replacement = statement.sql.replace(/\b(INDEX|TABLE|SCHEMA|DATABASE|SYSTEM)\s+/i, '$1 CONCURRENTLY ');
  return makeFinding(statement.id, 'reindex-non-concurrent', {
    severity: 'HIGH', statement: statement.sql, table: undefined, lockType: 'SHARE',
    issue: `REINDEX ${match[1]!.toUpperCase()} without CONCURRENTLY blocks writes while rebuilding.`,
    impact: 'Writes wait for the rebuild; ACCESS EXCLUSIVE is taken at the start and end for some object types.',
    safeRewriteSql: /\b(INDEX|TABLE|SCHEMA|DATABASE)\b/i.test(statement.sql) ? replacement : null,
    rewriteNotes: ['REINDEX ... CONCURRENTLY cannot run inside a transaction block.', 'CONCURRENTLY is not supported for every REINDEX target; check the object type.'],
    evidence: { targetType: match[1]!.toUpperCase(), sizeUnknown: true, ...statsHint(stats) },
  });
}
function statsHint(_stats: StatsSnapshot): Record<string, unknown> { return {}; }

function analyzeDml(statement: Statement): Finding | undefined {
  const kind = queryKind(statement.sql);
  if (kind !== 'UPDATE' && kind !== 'DELETE') return;
  const tokens = tokenize(statement.sql);
  if (tokens.some(t => t.upper === 'WHERE')) return;
  return makeFinding(statement.id, 'unbounded-dml', {
    severity: 'HIGH', statement: statement.sql, table: undefined, lockType: 'ROW EXCLUSIVE',
    issue: `Unbounded ${kind} has no WHERE clause and locks/touches every row in one transaction.`,
    impact: 'Long transactions hold row locks and bloat/WAL for the whole statement, blocking vacuum and causing replication lag.',
    safeRewriteSql: null,
    rewriteNotes: ['Chunk by primary key (for example 5,000 rows per batch) with a bounded WHERE predicate and commit between batches.', 'Add a WHERE clause (use WHERE false for a deliberate no-op dry run).'],
    evidence: { dml: kind, hasWhere: false },
  });
}

function analyzeDestructive(statement: Statement, stats: StatsSnapshot): Finding[] {
  const sql = stripTrailingSemicolon(statement.sql);
  const tokens = tokenize(sql);
  const first = tokens[0]?.upper;
  const result: Finding[] = [];
  if (first === 'DROP' && tokens[1]?.upper === 'TABLE') {
    const relation = readRelation(tokens, 2);
    const table = relation?.sql ?? '<table>';
    const info = relation ? lookupTable(stats, relation.schema, relation.name) : { sizeUnknown: true };
    result.push(makeFinding(statement.id, 'drop-table', {
      severity: 'HIGH', statement: statement.sql, table, lockType: 'ACCESS EXCLUSIVE',
      issue: `DROP TABLE ${table} takes ACCESS EXCLUSIVE and permanently deletes all data.`,
      impact: 'Instant metadata change under ACCESS EXCLUSIVE; irreversible data loss once committed.',
      safeRewriteSql: guardedRewrite(sql.replace(/\bDROP\s+TABLE\b/i, 'DROP TABLE IF EXISTS')),
      rewriteNotes: ['Use expand/contract: stop application reads and writes first, take a backup, deploy, then drop during a maintenance window.', 'Never run this automatically; verify the target database.'],
      evidence: { table: info.key ?? table, rowCount: info.stats?.rowCount ?? null, destructive: true, sizeUnknown: info.sizeUnknown },
    }));
  }
  if (first === 'TRUNCATE') {
    const target = tokens[1]?.upper === 'TABLE' ? 2 : 1;
    const relation = readRelation(tokens, target);
    const table = relation?.sql ?? '<table>';
    const info = relation ? lookupTable(stats, relation.schema, relation.name) : { sizeUnknown: true };
    result.push(makeFinding(statement.id, 'truncate-table', {
      severity: 'HIGH', statement: statement.sql, table, lockType: 'ACCESS EXCLUSIVE',
      issue: `TRUNCATE ${table} takes ACCESS EXCLUSIVE and removes all rows irreversibly.`,
      impact: 'Blocks all reads and writes; cannot be rolled back for other sessions after commit.',
      safeRewriteSql: null,
      rewriteNotes: ['Use batched DELETE by primary key when rows must be removed online; TRUNCATE cannot be made zero-downtime.', 'Take a backup and verify the target database before running.'],
      evidence: { table: info.key ?? table, rowCount: info.stats?.rowCount ?? null, destructive: true, sizeUnknown: info.sizeUnknown },
    }));
  }
  if (first === 'VACUUM' && tokens.some(t => t.upper === 'FULL')) {
    const fullIndex = tokens.findIndex(t => t.upper === 'FULL');
    const relation = readRelation(tokens, fullIndex + 1);
    const table = relation?.sql ?? '<table>';
    const info = relation ? lookupTable(stats, relation.schema, relation.name) : { sizeUnknown: true };
    result.push(makeFinding(statement.id, 'vacuum-full', {
      severity: 'HIGH', statement: statement.sql, table, lockType: 'ACCESS EXCLUSIVE',
      issue: 'VACUUM FULL rewrites the table while holding ACCESS EXCLUSIVE.',
      impact: `Blocks all reads and writes${info.stats ? ` across ${info.stats.rowCount.toLocaleString('en-US')} rows` : ''} and requires free disk space for a new table copy.`,
      safeRewriteSql: `VACUUM (ANALYZE) ${table};`,
      rewriteNotes: ['Use plain VACUUM (ANALYZE) for routine maintenance.', 'Use pg_repack or a logical rebuild when tables need online compaction.'],
      evidence: { table: info.key ?? table, rowCount: info.stats?.rowCount ?? null, sizeUnknown: info.sizeUnknown },
    }));
  }
  return result;
}

function filterColumns(filter: string): string[] {
  const candidates: Array<{ col: string; priority: number; order: number }> = [];
  const cleaned = filter.replace(/::\s*[a-z_][a-z0-9_.]*(?:\s+(?:varying|precision))?/gi, '');
  const pattern = /\b([a-z_][a-z0-9_]*)\b\s*\)?\s*(=|<>|<=|>=|<|>|BETWEEN\b|IN\s*\(|IS\s+(?:NOT\s+)?NULL)/gi;
  const reserved = new Set(['true', 'false', 'null', 'and', 'or', 'not', 'case', 'when', 'then', 'else', 'end']);
  for (const match of cleaned.matchAll(pattern)) {
    const col = match[1]!.toLowerCase();
    const operator = match[2]!.toUpperCase();
    if (reserved.has(col) || candidates.some(item => item.col === col) || /^\d/.test(col)) continue;
    const equality = operator === '=' || operator === '<>' || operator.startsWith('IN') || operator.startsWith('IS');
    candidates.push({ col, priority: equality ? 0 : 1, order: candidates.length });
  }
  return candidates
    .sort((a, b) => a.priority - b.priority || a.order - b.order)
    .slice(0, 3)
    .map(item => item.col);
}
function analyzeQueryStatement(statement: Statement, stats: StatsSnapshot, explains: ExplainResult[], largeRows: number): Finding[] {
  const kind = queryKind(statement.sql);
  if (!kind) return [];
  if (!['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'VALUES', 'TABLE', 'WITH'].includes(kind)) return [];
  if (!['SELECT', 'WITH'].includes(kind)) return [];
  const explain = explains.find(e => e.statementId === statement.id);
  if (!explain?.plan) return [];
  const tokens = tokenize(statement.sql);
  if (!tokens.some(t => ['FROM', 'JOIN'].includes(t.upper))) return [];
  const ctes = cteNames(statement.sql);
  const result: Finding[] = [];
  const seen = new Set<string>();
  for (const node of planNodes(explain.plan)) {
    if (node['Node Type'] !== 'Seq Scan') continue;
    const relationName = node['Relation Name'];
    if (!relationName) continue;
    const lowerName = relationName.toLowerCase();
    if (ctes.has(lowerName) || seen.has(`${node.Schema ?? 'public'}.${lowerName}`)) continue;
    const tableStats = lookupPlanTable(stats, node.Schema, relationName);
    if (!tableStats || tableStats.rowCount <= 0) continue;
    const filter = typeof node.Filter === 'string' ? node.Filter : undefined;
    const large = tableStats.rowCount >= largeRows;
    if (!large && (!filter || tableStats.rowCount < 1000)) continue;
    seen.add(`${tableStats.schema}.${tableStats.name}`.toLowerCase());
    const qualified = `${tableStats.schema}.${tableStats.name}`;
    const cols = filter ? filterColumns(filter) : [];
    const indexName = `${tableStats.name}_${cols.join('_') || 'filter'}_idx`;
    const safeRewriteSql = cols.length
      ? `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${indexName} ON ${qualified} (${cols.join(', ')});`
      : null;
    result.push(makeFinding(statement.id, large ? 'seq-scan-large-table' : 'seq-scan-filtered-table', {
      severity: large ? 'HIGH' : 'MEDIUM', statement: statement.sql, table: qualified, lockType: 'ACCESS SHARE',
      issue: `Planner chose a sequential scan on ${qualified} (${tableStats.rowCount.toLocaleString('en-US')} estimated rows${filter ? ', with filter predicate' : ''}).`,
      impact: large
        ? `Reading and discarding ${tableStats.rowCount.toLocaleString('en-US')} rows per execution increases latency and I/O as the table grows.`
        : `Scanning ${tableStats.rowCount.toLocaleString('en-US')} rows to apply a filter adds avoidable work on a frequent query path.`,
      safeRewriteSql,
      rewriteNotes: cols.length
        ? ['Candidate index is inferred from the EXPLAIN filter; verify selectivity and existing indexes before applying.', 'CREATE INDEX CONCURRENTLY cannot run inside a transaction block.', 'Compare with a composite index covering equality predicates first, then range/order columns; re-run EXPLAIN after building.']
        : ['Filter columns could not be extracted safely from the plan; inspect the predicate and existing indexes before designing a composite index.', 'Use CREATE INDEX CONCURRENTLY and re-run EXPLAIN after building.'],
      evidence: {
        table: qualified, rowCount: tableStats.rowCount, largeTableThreshold: largeRows,
        planNodeType: node['Node Type'], planRows: node['Plan Rows'] ?? null, planTotalCost: node['Total Cost'] ?? null,
        filter: filter ?? null, seqScan: tableStats.seqScan, idxScan: tableStats.idxScan,
        existingIndexes: tableStats.indexes.map(i => i.definition),
      },
    }));
  }
  return result;
}

export function analyzeDeterministic(
  statements: Statement[], stats: StatsSnapshot, explains: ExplainResult[], largeTableRows = DEFAULT_LARGE_TABLE_ROWS,
): Finding[] {
  const findings: Finding[] = [];
  for (const statement of statements) {
    const tokens = tokenize(statement.sql);
    const first = tokens[0]?.upper;
    const second = tokens[1]?.upper;
    if (first === 'ALTER' && second === 'TABLE') findings.push(...analyzeAlterTable(statement, stats, largeTableRows));
    else if (first === 'CREATE' && (second === 'INDEX' || second === 'UNIQUE')) {
      const finding = analyzeCreateIndex(statement, stats);
      if (finding) findings.push(finding);
    } else if (first === 'REINDEX') {
      const finding = analyzeReindex(statement, stats);
      if (finding) findings.push(finding);
    } else if (first === 'DROP' || first === 'TRUNCATE' || first === 'VACUUM') {
      findings.push(...analyzeDestructive(statement, stats));
    } else if (['UPDATE', 'DELETE'].includes(first ?? '')) {
      const finding = analyzeDml(statement);
      if (finding) findings.push(finding);
    }
    findings.push(...analyzeQueryStatement(statement, stats, explains, largeTableRows));
  }
  // Deduplicate by rule + statement + table.
  const seen = new Set<string>();
  return findings.filter(f => {
    const key = `${f.statementId}|${f.rule}|${f.table ?? ''}|${f.issue}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function summarizeDeterministic(findings: Finding[]): { severity: Severity; riskScore: number; bySeverity: Record<Severity, number> } {
  const bySeverity: Record<Severity, number> = { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 };
  for (const finding of findings) bySeverity[finding.severity]++;
  const severity = [...severities].reverse().find(s => bySeverity[s] > 0) ?? 'LOW';
  const riskScore = findings.length
    ? Math.min(100, severityScore[severity] + Math.min(15, (findings.length - 1) * 3))
    : 0;
  return { severity: findings.length ? severity : 'LOW', riskScore, bySeverity };
}

export function stableHash(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);
}

export { referencedTables };
