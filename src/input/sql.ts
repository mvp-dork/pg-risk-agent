import type { Statement } from '../types.js';

export interface Token { text: string; upper: string; kind: 'word' | 'identifier' | 'literal' | 'symbol'; start: number; end: number }
export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < sql.length) {
    if (/\s/.test(sql[i]!)) { i++; continue; }
    if (sql.startsWith('--', i)) { const end = sql.indexOf('\n', i); i = end < 0 ? sql.length : end + 1; continue; }
    if (sql.startsWith('/*', i)) {
      let depth = 1; i += 2;
      while (i < sql.length && depth) {
        if (sql.startsWith('/*', i)) { depth++; i += 2; }
        else if (sql.startsWith('*/', i)) { depth--; i += 2; }
        else i++;
      }
      if (depth) throw new Error('Unterminated SQL block comment');
      continue;
    }
    const start = i;
    const char = sql[i]!;
    let kind: Token['kind'] = 'symbol';
    if (char === "'" || char === '"') {
      kind = char === '"' ? 'identifier' : 'literal';
      const escaped = char === "'" && start > 0 && /e/i.test(sql[start - 1]!) && (start < 2 || !/[\w$]/.test(sql[start - 2]!));
      i++;
      let closed = false;
      while (i < sql.length) {
        if (escaped && sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === char) {
          if (sql[i + 1] === char) { i += 2; continue; }
          i++; closed = true; break;
        }
        i++;
      }
      if (!closed) throw new Error('Unterminated SQL quoted value');
    } else if (char === '$' && /^\$(?:[A-Za-z_][\w]*)?\$/.test(sql.slice(i))) {
      kind = 'literal';
      const tag = /^\$(?:[A-Za-z_][\w]*)?\$/.exec(sql.slice(i))![0];
      const end = sql.indexOf(tag, i + tag.length);
      if (end < 0) throw new Error('Unterminated SQL dollar-quoted value');
      i = end + tag.length;
    } else if (/[A-Za-z_0-9]/.test(char)) {
      kind = 'word'; i++;
      while (i < sql.length && /[\w$]/.test(sql[i]!)) i++;
    } else i++;
    const text = sql.slice(start, i);
    tokens.push({ text, upper: kind === 'word' ? text.toUpperCase() : text, kind, start, end: i });
  }
  return tokens;
}
export function splitStatements(input: string, file: string): Statement[] {
  const tokens = tokenize(input);
  const statements: Statement[] = [];
  let start = 0;
  const append = (end: number) => {
    const raw = input.slice(start, end);
    const actual = tokenize(raw).find(t => t.text !== ';');
    if (actual) {
      const position = start + actual.start;
      statements.push({ id: '', sql: raw.trim().replace(/;\s*$/, ''), file, line: input.slice(0, position).split('\n').length });
    }
    start = end;
  };
  for (const token of tokens) if (token.text === ';') append(token.end);
  if (start < input.length) append(input.length);
  return statements;
}
export function words(sql: string): string[] { return tokenize(sql).map(t => t.upper); }
export function identifierValue(token: Token): string {
  return token.kind === 'identifier' ? token.text.slice(1, -1).replaceAll('""', '"') : token.text.toLowerCase();
}
export interface Relation { schema?: string; name: string; sql: string; end: number }
export function readRelation(tokens: Token[], offset: number): Relation | undefined {
  let i = offset;
  if (tokens[i]?.upper === 'ONLY') i++;
  if (tokens[i]?.upper === 'IF' && tokens[i + 1]?.upper === 'EXISTS') i += 2;
  const first = tokens[i];
  if (!first || !['word', 'identifier'].includes(first.kind)) return;
  if (tokens[i + 1]?.text === '.' && tokens[i + 2]) {
    const second = tokens[i + 2]!;
    if (!['word', 'identifier'].includes(second.kind)) return;
    return { schema: identifierValue(first), name: identifierValue(second), sql: `${first.text}.${second.text}`, end: i + 3 };
  }
  return { name: identifierValue(first), sql: first.text, end: i + 1 };
}
export function queryKind(sql: string): string | undefined {
  const tokens = tokenize(sql).filter(t => t.text !== ';');
  const first = tokens[0]?.upper;
  if (first && ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'VALUES', 'TABLE'].includes(first)) return first;
  if (first === 'WITH') return 'WITH';
  return undefined;
}
export function quoteIdentifier(value: string): string { return `"${value.replaceAll('"', '""')}"`; }
