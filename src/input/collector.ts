import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { splitStatements } from './sql.js';
import type { Statement } from '../types.js';

const MAX_BYTES = 2 * 1024 * 1024;
export function extractPatch(text: string, file: string): Statement[] {
  const result: Statement[] = [];
  let target = file, line = 1, buffer = '', bufferLine = 1, added = false;
  let addedLines = new Set<number>();
  const flush = () => {
    if (added) {
      for (const statement of splitStatements(buffer, target)) {
        const shifted = { ...statement, line: statement.line + bufferLine - 1 };
        const endLine = shifted.line + shifted.sql.split('\n').length - 1;
        if ([...addedLines].some(addedLine => addedLine >= shifted.line && addedLine <= endLine)) result.push(shifted);
      }
    }
    buffer = ''; added = false; addedLines = new Set<number>();
  };
  for (const row of text.split('\n')) {
    if (row.startsWith('+++ ')) { flush(); target = row.slice(4).replace(/^b\//, '').split('\t')[0]!; continue; }
    const hunk = /^@@ .*\+(\d+)(?:,\d+)? @@/.exec(row);
    if (hunk) { flush(); line = Number(hunk[1]); bufferLine = line; continue; }
    if (row.startsWith('diff --git')) { flush(); continue; }
    if (row.startsWith('+') && !row.startsWith('+++')) { buffer += row.slice(1) + '\n'; added = true; addedLines.add(line); line++; }
    else if (row.startsWith(' ')) { buffer += row.slice(1) + '\n'; line++; }
  }
  flush();
  if (!result.length) throw new Error('Patch has no added SQL. Supply complete SQL statements and enough context in each hunk.');
  return result;
}
export function parseInput(text: string, file: string): Statement[] {
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error(`Input exceeds ${MAX_BYTES} bytes: ${file}`);
  if (/^(?:diff --git |--- .*\n\+\+\+ )/m.test(text) || /\.(patch|diff)$/i.test(file)) return extractPatch(text, file);
  if (/\.jsonl?$/i.test(file)) {
    const parsed: unknown[] = file.endsWith('.jsonl') ? text.split('\n').filter(s => s.trim()).map(s => JSON.parse(s)) : [JSON.parse(text)];
    const entries = parsed.flatMap(item => Array.isArray(item) ? item : [item]);
    return entries.flatMap((entry, i) => {
      const query = typeof entry === 'string' ? entry : entry && typeof entry === 'object' ? (entry as Record<string, unknown>).query ?? (entry as Record<string, unknown>).sql : undefined;
      if (typeof query !== 'string') throw new Error(`Query log entry ${i + 1} requires a query or sql string`);
      return splitStatements(query, `${file}:${i + 1}`);
    });
  }
  if (/\.log$/i.test(file)) {
    return text.split('\n').flatMap((row, i) => {
      const match = /\b(?:statement|execute [^:]+):\s*(.*)$/i.exec(row);
      if (!match) return [];
      return splitStatements(match[1]!, file).map(s => ({ ...s, line: i + 1 }));
    });
  }
  return splitStatements(text, file);
}
export async function collectInput(input: string, stdin?: string): Promise<Statement[]> {
  let result: Statement[];
  if (input === '-') {
    const data = stdin ?? await new Promise<string>((resolve, reject) => {
      let text = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => {
        text += chunk;
        if (Buffer.byteLength(text) > MAX_BYTES) { reject(new Error('stdin input exceeds 2 MiB')); process.stdin.destroy(); }
      });
      process.stdin.on('end', () => resolve(text)); process.stdin.on('error', reject);
    });
    result = parseInput(data, 'stdin.sql');
  } else {
    const files: string[] = [];
    const walk = async (name: string): Promise<void> => {
      const info = await stat(name);
      if (info.isDirectory()) {
        for (const entry of (await readdir(name, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
          if (entry.isSymbolicLink() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
          if (entry.isDirectory() || /\.(sql|patch|diff|json|jsonl|log)$/i.test(entry.name)) await walk(path.join(name, entry.name));
        }
      } else {
        if (info.size > MAX_BYTES) throw new Error(`Input exceeds 2 MiB: ${name}`);
        files.push(name);
      }
      if (files.length > 200) throw new Error('Input exceeds 200 files');
    };
    await walk(input);
    result = [];
    for (const file of files) result.push(...parseInput(await readFile(file, 'utf8'), path.relative(process.cwd(), file) || file));
  }
  if (!result.length) throw new Error('No SQL statements found in input');
  if (result.length > 500) throw new Error('Input exceeds 500 SQL statements');
  return result.map((statement, i) => ({ ...statement, id: `S${String(i + 1).padStart(3, '0')}` }));
}
