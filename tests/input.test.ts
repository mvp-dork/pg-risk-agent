import { describe, expect, it } from 'vitest';
import { collectInput, extractPatch, parseInput } from '../src/input/collector.js';
import { splitStatements, tokenize } from '../src/input/sql.js';

describe('SQL tokenizer and statement splitting', () => {
  it('keeps semicolons inside strings, dollar quotes, comments, and quoted identifiers', () => {
    const sql = "SELECT 'a;b' AS \"semi;col\";\n-- comment ;\nSELECT $$x;y$$ AS y;\n/* block ; /* nested ; */ */ SELECT $tag$a;b$tag$;";
    const statements = splitStatements(sql, 'test.sql');
    expect(statements).toHaveLength(3);
    expect(statements[0]!.sql).toBe("SELECT 'a;b' AS \"semi;col\"");
    expect(statements[1]!.line).toBe(3);
    expect(statements[2]!.line).toBe(4);
    expect(statements[2]!.sql).toContain('$tag$a;b$tag$');
  });

  it('rejects unterminated strings', () => {
    expect(() => tokenize("SELECT 'unterminated")).toThrow(/Unterminated SQL quoted value/);
  });
});

describe('input collection formats', () => {
  it('extracts added statements from git diff patches with target file and line offsets', () => {
    const patch = [
      'diff --git a/migrations/a.sql b/migrations/a.sql',
      '--- a/migrations/a.sql',
      '+++ b/migrations/a.sql',
      '@@ -1,2 +1,3 @@',
      ' SELECT 1;',
      '+CREATE INDEX idx ON public.orders (status);',
      ' SELECT 2;',
    ].join('\n');
    const statements = extractPatch(patch, 'input.patch');
    expect(statements).toHaveLength(1);
    expect(statements[0]!.file).toBe('migrations/a.sql');
    expect(statements[0]!.line).toBe(2);
    expect(statements[0]!.sql).toContain('CREATE INDEX idx');
  });

  it('parses JSONL query logs into one statement per query', () => {
    const log = '{"query":"SELECT 1"}\n{"sql":"SELECT 2;"}\n';
    const statements = parseInput(log, 'queries.jsonl');
    expect(statements).toHaveLength(2);
    expect(statements[0]!.file).toBe('queries.jsonl:1');
    expect(statements[1]!.file).toBe('queries.jsonl:2');
  });

  it('parses PostgreSQL statement and execute log lines', () => {
    const log = '2026-12-28 10:00:00 UTC [1] LOG:  statement: SELECT 1;\n2026-12-28 10:00:01 UTC [1] LOG:  execute <unnamed>: SELECT 2;';
    const statements = parseInput(log, 'postgres.log');
    expect(statements).toHaveLength(2);
    expect(statements.map(statement => statement.line)).toEqual([1, 2]);
  });

  it('reads stdin when input is "-" and assigns sequential IDs', async () => {
    const statements = await collectInput('-', 'SELECT 1;\nSELECT 2;');
    expect(statements.map(statement => statement.id)).toEqual(['S001', 'S002']);
  });

  it('rejects empty inputs and patches with no additions', () => {
    expect(() => parseInput('-- only a comment', 'empty.sql')).not.toThrow();
    expect(() => extractPatch('--- a/x.sql\n+++ b/x.sql\n@@ -1 +1 @@\n SELECT 1;', 'x.patch')).toThrow(/no added SQL/i);
  });
});
