// Splits a SQL script into single, comment-free, one-line statements.
//
// Why: @capacitor-community/sqlite (Android) splits scripts itself (UtilsSQLite.getStatementsArray: split on ";\n", glue trigger
// pieces back on an "END" line, strip "--" comments per line). On our migrations that yields EMPTY statements, and executing
// an empty statement fails with "Execute: not an error (code 0)" -> the app could not start on a real phone. So the adapter
// sends ONE statement per execute() call, already cleaned, and the plugin's splitter then has nothing to get wrong.
//
// Handles: '...' strings ('' escape), "..." identifiers, `-- line` and `/* block */` comments, and
// CREATE TRIGGER ... BEGIN ... END (a ';' inside the body does not end the statement; CASE ... END inside a body is tracked).

const WORD = /[A-Za-z_]/;

export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let i = 0;
  const n = sql.length;
  let isTrigger = false;
  let inBody = false;     // between BEGIN and the closing END of a trigger
  let caseDepth = 0;      // CASE ... END expressions inside a trigger body
  let bodyClosed = false; // the trigger's own END was seen: the next ';' ends the statement
  let firstWords: string[] = [];

  const flush = () => {
    const s = cur.trim();
    if (s.length > 0) out.push(s);
    cur = ''; isTrigger = false; inBody = false; caseDepth = 0; bodyClosed = false; firstWords = [];
  };
  const pushSpace = () => { if (cur.length > 0 && !cur.endsWith(' ')) cur += ' '; };

  while (i < n) {
    const c = sql[i]!;
    const d = sql[i + 1];
    if (/\s/.test(c)) { pushSpace(); i++; continue; }
    if (c === '-' && d === '-') { while (i < n && sql[i] !== '\n') i++; pushSpace(); continue; }
    if (c === '/' && d === '*') { const e = sql.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; pushSpace(); continue; }
    if (c === "'" || c === '"') {
      const q = c; let j = i + 1;
      for (;;) {
        if (j >= n) throw new Error('splitSqlStatements: unterminated quote');
        if (sql[j] === q) { if (sql[j + 1] === q) { j += 2; continue; } break; }
        j++;
      }
      cur += sql.slice(i, j + 1); i = j + 1; continue;
    }
    if (WORD.test(c)) {
      let j = i; while (j < n && /[A-Za-z0-9_$]/.test(sql[j]!)) j++;
      const word = sql.slice(i, j); const up = word.toUpperCase();
      if (firstWords.length < 3) { firstWords.push(up); if (firstWords[0] === 'CREATE' && (firstWords[1] === 'TRIGGER' || (firstWords[1] === 'TEMP' || firstWords[1] === 'TEMPORARY') && firstWords[2] === 'TRIGGER')) isTrigger = true; }
      // A qualified column such as NEW.end is an identifier, not a trigger terminator.
      if (isTrigger && !cur.trimEnd().endsWith('.')) {
        if (up === 'BEGIN' && !inBody) inBody = true;
        else if (inBody && up === 'CASE') caseDepth++;
        else if (inBody && up === 'END') { if (caseDepth > 0) caseDepth--; else { inBody = false; bodyClosed = true; } }
      }
      cur += word; i = j; continue;
    }
    if (c === ';') {
      if (isTrigger && !bodyClosed) { cur += ';'; i++; continue; }
      i++; flush(); continue;
    }
    cur += c; i++;
  }
  if (isTrigger && !bodyClosed && cur.trim().length > 0) throw new Error('splitSqlStatements: CREATE TRIGGER without END');
  flush();
  return out;
}
