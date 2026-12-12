// CI guard for BRD invariants 1, 2, 3, 4 (build guide M-5). Exit 1 on any violation.
//
//   node tools/check_forbidden.mjs [--root <dir>]
//
// JS/TS sources are analysed with the TypeScript compiler API (comments and prose are ignored; string
// concatenation, template literals, same-file const aliases and ['u','n','d','o'].join('') are constant-folded), so
// the checks cannot be dodged by splitting a name or URL across tokens. Other files (Kotlin, Java, XML, Gradle,
// workflows, lockfile) use pattern checks. Fix a false positive by making a rule narrower and more precise,
// never by adding a blanket exemption.
//
//  1. Zero cost / no AI (D-02, D-12): no AI/LLM/on-device-model package in imports, require(), dynamic import(),
//     package.json, package-lock.json or Gradle files.
//  2. Zero takeback (Invariant 2): no undo/takeback/retract/rewind/popLastMove/... identifier, member, string key or
//     folded computed name anywhere in app/src (and Kotlin/Java declarations); computed member calls in live-game code.
//  3. Dynamic code loading: import()/require() must name a literal module (tools may resolve local files via
//     pathToFileURL/new URL(import.meta.url)); no remote or data: module specifiers; no eval / new Function.
//  4. Network (Invariants 1 and 4): every URL (literal, concatenated, template, protocol-relative, in any scanned
//     file) must start with an allowlisted URL prefix; a URL whose host is computed is rejected.
//     In app/src every fetch / sendBeacon / new WebSocket / new EventSource target must be a literal (or a same-file constant, or a
//     constant host with a computed path); XMLHttpRequest is refused; two wrapper files are allowlisted by name.
//     SQL REPLACE semantics (OR REPLACE, REPLACE INTO, ON CONFLICT REPLACE, OnConflictStrategy.REPLACE) are refused repo-wide.
//  5. Token hygiene (Invariant 4): access tokens never in the same file as localStorage / console logging.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, extname, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

// ------------------------------------------------------------------------------------------ configuration
const SCAN_DIRS = ['app/src', 'app/public', 'android', 'tools', '.github'];
const ROOT_FILES = ['app/index.html', 'package.json', 'package-lock.json', 'capacitor.config.ts', 'vite.config.ts', 'vitest.config.ts', 'tsconfig.json'];
const SKIP_DIRS = new Set(['node_modules', 'build', '.gradle', '.git', '.idea', 'dist', 'intermediates', 'outputs', '.cxx']);
// Capacitor copies the built web bundle here; the real sources are scanned instead.
const SKIP_PATH_PARTS = ['android/app/src/main/assets/public'];
const JS_EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx', '.mts', '.cts']);
const TEXT_EXT = new Set(['.kt', '.java', '.json', '.xml', '.gradle', '.kts', '.yml', '.yaml', '.properties', '.sh', '.toml', '.pro', '.html', '.htm', '.css', '.sql']);
const SELF = 'tools/check_forbidden.mjs';
// Files in app/src allowed to pass a non-literal target to fetch (see the runtime-URL rule in analyseSource).
const NETWORK_CALL_ALLOWED_FILES = new Set([
  'app/src/data/capacitorDb.ts',  // fetch(Capacitor.convertFileSrc(<local database file URL>)): reads the app's own file through the WebView server
  'app/src/data/puzzlePack.ts',   // fetchFn(url): the release-asset URL is checked against the GitHub Releases allowlist by the caller (puzzle packs)
]);

// AI / LLM / on-device generative-model packages (npm).
const AI_NPM = [
  /^openai$/, /^@openai\//, /^@azure\/openai$/, /^@anthropic-ai\//, /^anthropic$/, /^@google\/generative-ai$/, /^@google\/genai$/,
  /^@google-cloud\/(vertexai|aiplatform)$/, /^@aws-sdk\/client-bedrock(-runtime|-agent-runtime)?$/, /^langchain$/, /^@langchain\//,
  /^llamaindex$/, /^@llamaindex\//, /^ollama(-js|-ai-provider)?$/, /^@mlc-ai\//, /^web-llm$/, /^node-llama-cpp$/, /^llama-node$/,
  /^@llama-node\//, /^gpt4all$/, /^onnxruntime-genai$/, /^@xenova\/transformers$/, /^@huggingface\//, /^transformers$/,
  /^transformers\.js$/, /^@mediapipe\/tasks-genai$/, /^ai$/, /^@ai-sdk\//, /^cohere-ai$/, /^groq-sdk$/, /^@mistralai\//,
  /^replicate$/, /^together-ai$/, /^@openrouter\//, /^openrouter$/, /^genkit$/, /^@genkit-ai\//, /^@cloudflare\/ai$/,
  /^@tensorflow-models\/(gpt|llm|qna|universal-sentence-encoder)/, /^@wllama\//, /^wllama$/,
  // Pattern denylist (audit M4): a vendor / runtime family is refused whatever the exact package name.
  /^openai/, /^@openai\//, /^@anthropic/, /^@tensorflow\//, /^onnxruntime/, /^@google\/gemini/, /^@google\/generative-ai/, /^llama/, /^chatgpt/,
  /^tiktoken/, /^@dqbd\/tiktoken/, /^@vercel\/ai/, /^ai-sdk/,
];
// Android dependency coordinates / Gradle text.
const AI_GRADLE = /(generativeai|generative-ai|tasks-genai|mediapipe[:.-]+genai|aallam\.openai|com\.openai|anthropic|vertexai|firebase-ai|langchain4j|llama[-._]?cpp|llamacpp|ai\.edge\.aicore|gemini-?nano|ai\.djl|onnxruntime-genai|executorch|mlc[-._]llm|ollama|gpt4all|play-services-\w*genai|mlkit[.-]genai)/i;

// SQL that silently deletes rows without firing DELETE triggers when recursive_triggers is off (audit H1, migration 004).
// Also `ON CONFLICT REPLACE` (a column / table constraint in CREATE TABLE, or the statement form) and Room's OnConflictStrategy.REPLACE.
const REPLACE_SQL = /\bOR\s+REPLACE\b|\bREPLACE\s+INTO\b|\bON\s+CONFLICT\s+REPLACE\b|\bOnConflictStrategy\s*\.\s*REPLACE\b/i;
const REPLACE_SCOPE = /^/; // the whole repository (app/src, tools, android/, .github, root files)

// Takeback vocabulary, matched on the camelCase / snake_case words of a name (lower-cased).
const TAKEBACK_SINGLE = new Set(['undo', 'takeback', 'takebacks', 'retract', 'retraction', 'rewind', 'unmove', 'unplay', 'unmake']);
const DELETERS = new Set(['delete', 'remove', 'pop', 'erase', 'discard', 'truncate']);
const REVERTERS = new Set(['revert', 'rollback', 'reverse']);
const LAST = new Set(['last', 'previous', 'prev']);
const MOVE_NOUNS = new Set(['move', 'moves', 'ply', 'plies']);
const LIVE_GAME_PATH = /(^|\/)(services\/gameService\.ts|engine\/|components\/board\/|screens\/Play\/|lichess\/botBridge\.ts|lichess\/lichessStream)/;
// R21.6, explicitly approved 10 Dec 2026: only this named action crosses the persisted casual-game boundary.
// Other reversal names and all tournament/human-game paths remain forbidden; SQL/runtime tests enforce the 3-use limit.
const CASUAL_ACTION_PATHS = new Set(['app/src/services/casualPlay.ts', 'app/src/integration/realServices.ts', 'app/src/ui/services.ts', 'app/src/screens/Play/LiveGame.tsx']);

// URL allowlist: exact URL prefixes per scope. A URL matches prefix P when it equals P or continues with / ? or #
// (or P ends with '/'), so https://lichess.org.evil.example and https://lichess.org@evil.example never match.
const NAMESPACE_URLS = ['http://schemas.android.com', 'http://www.w3.org', 'https://www.w3.org'];
const RUNTIME_URLS = [
  'https://www.googleapis.com/drive/v3/files',
  'https://www.googleapis.com/upload/drive/v3/files',
  'https://sheets.googleapis.com/v4/spreadsheets',
  'https://docs.google.com/spreadsheets/d/',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/oauth2/v3/certs',
  'https://accounts.google.com',
  'https://lichess.org', 'https://explorer.lichess.org', 'https://tablebase.lichess.ovh',
  'https://github.com/ahilsakthi/Chess-Instinct',
  'https://github.com/ahilsakthi/chess-instinct',      // the project's own source / Releases (optional puzzle packs)
  'https://objects.githubusercontent.com',                // GitHub Releases asset download redirect
  'https://release-assets.githubusercontent.com',         // newer GitHub Releases asset CDN (in-app update, D-26)
  // In-app update (D-26): read-only listing of the project's own releases; no other api.github.com path is allowed at runtime.
  'https://api.github.com/repos/ahilsakthi/Chess-Instinct/releases',
  'https://api.github.com/repos/ahilsakthi/chess-instinct/releases',
  'https://www.gnu.org/licenses/',                        // licence text shown in About
  ...NAMESPACE_URLS,
];
const BUILD_URLS = [
  ...RUNTIME_URLS,
  'https://database.lichess.org',                          // puzzle dump (release workflow)
  'https://github.com/official-stockfish/Stockfish',       // engine source / releases (fetch_stockfish)
  'https://github.com/official-stockfish/Stockfish.git',
  'https://github.com/${GITHUB_REPOSITORY}',               // workflow text
  'https://api.github.com/repos/ahilsakthi/Chess-Instinct',
  'https://services.gradle.org/distributions/',
  'https://downloads.gradle.org/distributions/',
  'https://registry.npmjs.org/',
];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '10.0.2.2']);
const DYN = '\u0001'; // placeholder for a non-constant part when folding expressions

const isBuildScope = (rel) => /^(tools|\.github)\//.test(rel) || /^android\/(?!app\/src\/)/.test(rel) || (ROOT_FILES.includes(rel) && !rel.startsWith('app/'));

// ------------------------------------------------------------------------------------------ helpers
function words(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.toLowerCase());
}

/**
 * Why `name` reads as a takeback / move-reversal API name, or null. Names that are ordinary review-navigation vocabulary
 * (stepBack, previousMove, goBack…Move, setFen / loadFen) are only takebacks inside live-game code (`live`): post-game review
 * may navigate and set up positions freely (BRD §0 item 2), but nothing of the kind may exist where an active game is handled.
 */
export function takebackReason(name, live = false) {
  const w = words(name);
  for (let i = 0; i < w.length; i++) {
    if (w[i] === 'restore' && ['snapshot', 'snapshots', 'checkpoint'].includes(w[i + 1])) return `"restore ${w[i + 1]}"`;
    if (w[i] === 'reset' && w[i + 1] === 'to' && (MOVE_NOUNS.has(w[i + 2]) || w[i + 2] === 'position')) return `"reset to ${w[i + 2]}"`;
    if (w[i] === 'roll' && w[i + 1] === 'back') {
      const j = ['last', 'previous', 'prev'].includes(w[i + 2]) ? i + 3 : i + 2;
      if (MOVE_NOUNS.has(w[j]) || w[j] === 'position' || w[j] === 'to') return '"roll back"';
    }
    if (live) {
      if (w[i] === 'step' && w[i + 1] === 'back') return '"step back"';
      if ((w[i] === 'previous' || w[i] === 'prev') && MOVE_NOUNS.has(w[i + 1])) return `"${w[i]} ${w[i + 1]}"`;
      if (w[i] === 'go' && w[i + 1] === 'back') return '"go back"';
      if ((w[i] === 'load' || w[i] === 'set') && w[i + 1] === 'fen') return `"${w[i]} fen"`;
    }
    if (TAKEBACK_SINGLE.has(w[i])) return `"${w[i]}"`;
    if (w[i] === 'take' && w[i + 1] === 'back') return '"take back"';
    if (w[i] === 'walk' && w[i + 1] === 'back') return '"walk back"'; // walkBack(): a takeback by another name
    if (w[i] === 'clear' && LAST.has(w[i + 1]) && MOVE_NOUNS.has(w[i + 2])) return `"clear ${w[i + 1]} ${w[i + 2]}"`; // clearLastMove
    if (REVERTERS.has(w[i]) && LAST.has(w[i + 1]) && w[i + 2] === undefined) return `"${w[i]} ${w[i + 1]}"`; // revertLast, rollbackLast
    if (w[i] === 'set' && w[i + 1] === 'position') return '"set position"';
    if (DELETERS.has(w[i]) || REVERTERS.has(w[i])) {
      let j = i + 1;
      const last = LAST.has(w[j]);
      if (last) j++;
      if (MOVE_NOUNS.has(w[j]) || (REVERTERS.has(w[i]) && w[j] === 'position')) return `"${w[i]} ${w[j]}"`;
    }
  }
  return null;
}

/** The AI package a module specifier refers to, or null. */
export function aiPackage(spec) {
  const s = spec.replace(/^node:/, '');
  if (/^(\.|\/|[a-z]+:)/i.test(s)) return null;
  const parts = s.split('/');
  const pkg = s.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  return AI_NPM.some((re) => re.test(pkg) || re.test(s)) ? pkg : null;
}

function urlAllowed(url, allow, protocolRelative = false) {
  const u = url.replace(/^(https?):/i, (m) => m.toLowerCase());
  // ws:/wss: are accepted too, because the on-device QA harness talks to the WebView's DevTools socket on a local host
  // (tools/qa): the same local-host rule applies, so a remote socket still fails.
  const m = /^(?:https?|wss?):\/\/([^/?#\u0001]*)/i.exec(u);
  // A protocol-relative //localhost/x.js or //10.0.2.2/x.js is not an explicit local-development URL: it takes the page's scheme
  // and is how a script gets pulled from a LAN host, so only the allowlisted hosts pass.
  if (!protocolRelative && m && LOCAL_HOSTS.has(m[1].toLowerCase().replace(/:\d+$/, ''))) return true;
  return allow.some((p) => {
    if (!u.startsWith(p)) return false;
    if (p.endsWith('/')) return true;
    const next = u.charAt(p.length);
    return next === '' || next === '/' || next === '?' || next === '#';
  });
}

const URL_RE = /(?:(?<![A-Za-z0-9+.-])(?:https?|wss?|ftp):\/\/|(?<![A-Za-z0-9:/.\\])\/\/(?=[A-Za-z0-9-]+\.[A-Za-z0-9]|[A-Za-z0-9-]+[/?#:]|\[[0-9A-Fa-f:]+\]))((?:\$\{[^}\s]*\}|[^\s'"`<>\\)\]},;])*)/gi;

/** Problems for every URL found in `text` (already constant-folded when it comes from code). */
function urlProblems(text, allow, where) {
  const out = [];
  for (const m of text.matchAll(URL_RE)) {
    const trimmed = m[1].replace(/[.:!?]+$/, ''); // sentence punctuation after a URL in prose
    const lead = m[0].slice(0, m[0].length - m[1].length);
    const rest = trimmed;
    const url = (lead.startsWith('//') ? 'https:' : '') + lead + trimmed;
    const shown = url.split(DYN).join('…');
    if (rest.startsWith(DYN)) { out.push(`${where}: URL with a computed host (${lead}…) cannot be checked against the allowlist (Invariant 1)`); continue; }
    if (rest === '') continue; // a bare scheme on its own ('https://') is not a URL
    if (/^[^/?#]*@/.test(rest)) { out.push(`${where}: URL with user-info ${shown} (Invariant 1)`); continue; }
    if (!urlAllowed(url, allow, lead.startsWith('//'))) out.push(`${where}: non-allowlisted URL ${shown} (Invariant 1)`);
  }
  return out;
}

// ------------------------------------------------------------------------------------------ JS / TS analysis
function scriptKind(ext) {
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  return ext === '.js' || ext === '.mjs' || ext === '.cjs' ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

/** Analyses one JS/TS source. `rel` is its repo-relative path (decides scope). Returns problem strings. */
export function analyseSource(rel, src) {
  const problems = [];
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, scriptKind(extname(rel)));
  const buildScope = isBuildScope(rel);
  const allow = buildScope ? BUILD_URLS : RUNTIME_URLS;
  const inApp = rel.startsWith('app/src/');
  const live = LIVE_GAME_PATH.test(rel);
  const line = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const report = (n, msg) => problems.push(`${rel}:${line(n)}: ${msg}`);

  // Same-file const aliases, for folding.
  const consts = new Map();
  const collect = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (n.parent.flags & ts.NodeFlags.Const)) consts.set(n.name.text, n.initializer);
    ts.forEachChild(n, collect);
  };
  collect(sf);

  /** Constant-folds a string expression; unknown parts become DYN. null when it is not string-like at all. */
  const fold = (e, depth = 0) => {
    if (depth > 12) return null;
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e)
      || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(e))) return fold(e.expression, depth + 1);
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
    if (ts.isTemplateExpression(e)) {
      let s = e.head.text;
      for (const sp of e.templateSpans) s += (fold(sp.expression, depth + 1) ?? DYN) + sp.literal.text;
      return s;
    }
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const l = fold(e.left, depth + 1), r = fold(e.right, depth + 1);
      if (l === null && r === null) return null;
      return (l ?? DYN) + (r ?? DYN);
    }
    if (ts.isIdentifier(e) && consts.has(e.text)) return fold(consts.get(e.text), depth + 1);
    if (ts.isNumericLiteral(e)) return e.text;
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
      const c = e.expression, name = c.name.text;
      if (name === 'join' && ts.isArrayLiteralExpression(c.expression)) {
        const sepStr = e.arguments[0] ? fold(e.arguments[0], depth + 1) ?? DYN : ',';
        return c.expression.elements.map((x) => fold(x, depth + 1) ?? DYN).join(sepStr);
      }
      if (name === 'concat') {
        const base = fold(c.expression, depth + 1);
        if (base !== null) return base + e.arguments.map((a) => fold(a, depth + 1) ?? DYN).join('');
      }
      if (name === 'fromCharCode' && ts.isIdentifier(c.expression) && c.expression.text === 'String')
        return e.arguments.map((a) => (ts.isNumericLiteral(a) ? String.fromCharCode(Number(a.text)) : DYN)).join('');
      if (name === 'toLowerCase' || name === 'toUpperCase' || name === 'trim') {
        const base = fold(c.expression, depth + 1);
        if (base !== null) return base[name]();
      }
    }
    return null;
  };

  const checkName = (n, name, kind) => {
    if (name === 'takeBack' && CASUAL_ACTION_PATHS.has(rel)) return;
    const why = takebackReason(name, live);
    if (why) report(n, `takeback-style ${kind} "${name}" ${why} (Invariant 2)`);
  };
  const checkSpecifier = (n, spec, how) => {
    const ai = aiPackage(spec);
    if (ai) report(n, `forbidden AI/LLM ${how} of ${ai} (D-02)`);
    if (/^(https?:|data:|blob:|\/\/)/i.test(spec)) report(n, `remote or inline module specifier in ${how} (${spec.slice(0, 40)})`);
  };
  const seen = new Set();

  // Runtime-decoded URLs (atob, String.fromCharCode in a variable, a config value...) cannot be proven against the allowlist
  // statically, so in app/src every fetch / sendBeacon call and every new WebSocket / EventSource must target a string literal
  // (or a same-file const that folds to one with no computed part). XMLHttpRequest is refused outright (nothing uses it).
  // Only the files in NETWORK_CALL_ALLOWED_FILES may pass a variable, each for a documented reason. Limit: this cannot see
  // `const f = fetch; f(x)` or a computed `globalThis['fe' + 'tch']`; the AI/URL literal checks above still apply to every string.
  const GLOBALS = new Set(['globalThis', 'window', 'self', 'global']);
  const networkCallee = (c) => {
    if (ts.isIdentifier(c) && c.text === 'fetch') return 'fetch';
    if (ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression)) {
      if (c.name.text === 'fetch' && GLOBALS.has(c.expression.text)) return 'fetch';
      if (c.name.text === 'sendBeacon' && c.expression.text === 'navigator') return 'sendBeacon';
    }
    return null;
  };
  const networkCtor = (c) => {
    const name = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && GLOBALS.has(c.expression.text) ? c.name.text : null;
    return name === 'WebSocket' || name === 'EventSource' || name === 'XMLHttpRequest' ? name : null;
  };
  const requireLiteralTarget = (n, what) => {
    if (what === 'XMLHttpRequest') { report(n, 'XMLHttpRequest is not used in this app; use the native HTTP client (Invariants 1 and 4)'); return; }
    const arg = n.arguments?.[0];
    const f = arg ? fold(arg) : null;
    // A constant scheme + host with a computed path / query (`https://host/x?fen=${fen}`) is fine: the host is what the allowlist checks.
    const hostFixed = f !== null && /^(?:https?|wss?):\/\/[^\u0001/?#]+/.test(f);
    if (f === null || (f.includes(DYN) && !hostFixed)) report(n, `${what}() target is not a string literal or a constant, so it cannot be checked against the URL allowlist (Invariant 1)`);
  };

  const visit = (n) => {
    // ---- imports / require / dynamic import
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) checkSpecifier(n, n.moduleSpecifier.text, 'import');
    else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) checkSpecifier(n, n.moduleSpecifier.text, 'export-from');
    else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteral(n.moduleReference.expression))
      checkSpecifier(n, n.moduleReference.expression.text, 'import-require');
    else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal)) checkSpecifier(n, n.argument.literal.text, 'import type');
    else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const isDynImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
      if (isDynImport || isRequire) {
        const arg = n.arguments[0];
        const what = isDynImport ? 'dynamic import()' : 'require()';
        const spec = arg ? fold(arg) : null;
        if (spec !== null && !spec.includes(DYN)) checkSpecifier(n, spec, what);
        else {
          const text = arg ? arg.getText(sf) : '';
          const localResolve = /pathToFileURL\(/.test(text) || (/new URL\(/.test(text) && /import\.meta\.url/.test(text));
          if (!(rel.startsWith('tools/') && localResolve)) report(n, `${what} with a non-literal specifier cannot be checked (load only literal modules)`);
        }
      }
      if (inApp && ts.isIdentifier(callee) && (callee.text === 'eval' || callee.text === 'Function')) report(n, `${callee.text}() is forbidden (it hides computed calls)`);
      if (live && ts.isElementAccessExpression(callee) && fold(callee.argumentExpression) === null)
        report(n, 'computed member call in live-game code (a takeback could hide behind a computed name)');
      if (inApp && !NETWORK_CALL_ALLOWED_FILES.has(rel)) {
        const net = networkCallee(callee);
        if (net) requireLiteralTarget(n, net);
      }
    } else if (inApp && ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'Function') report(n, 'new Function() is forbidden');
    if (inApp && ts.isNewExpression(n) && !NETWORK_CALL_ALLOWED_FILES.has(rel)) {
      const net = networkCtor(n.expression);
      if (net) requireLiteralTarget(n, net);
    }

    // ---- takeback names: identifiers, property names, string keys, folded computed names
    if (inApp) {
      if (ts.isIdentifier(n) || (ts.isPrivateIdentifier && ts.isPrivateIdentifier(n))) checkName(n, n.text.replace(/^#/, ''), 'name');
      else if (ts.isElementAccessExpression(n)) {
        const f = fold(n.argumentExpression);
        if (f !== null && !f.includes(DYN)) checkName(n, f, 'computed member');
      } else if (ts.isComputedPropertyName(n)) {
        const f = fold(n.expression);
        if (f !== null && !f.includes(DYN)) checkName(n, f, 'computed key');
      } else if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && /^[A-Za-z_$][\w$]*$/.test(n.text)
        && !ts.isImportDeclaration(n.parent) && !ts.isExportDeclaration(n.parent)) checkName(n, n.text, 'string key');
    }

    // ---- URLs: each maximal string expression once (a concatenation / template is examined as a whole)
    if (!seen.has(n) && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n) || ts.isCallExpression(n)
      || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken))) {
      const f = fold(n);
      if (f !== null && f.length > 2) {
        problems.push(...urlProblems(f, allow, `${rel}:${line(n)}`));
        if (REPLACE_SCOPE.test(rel) && REPLACE_SQL.test(f)) problems.push(`${rel}:${line(n)}: SQL "OR REPLACE" / "REPLACE INTO" deletes rows without firing delete guards (use INSERT .. ON CONFLICT DO UPDATE)`);
        const mark = (c) => { seen.add(c); ts.forEachChild(c, mark); };
        ts.forEachChild(n, mark);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  if (inApp && /access_token|accessToken/.test(src) && /(localStorage|console\.(log|info|debug))/.test(src))
    problems.push(`${rel}: possible token leak to localStorage/logs (Invariant 4) — review`);
  return problems;
}

// ------------------------------------------------------------------------------------------ other file types
/**
 * Joins adjacent string literals ("a" + "b", across lines too) so a URL split over a concatenation is checked as a whole
 * (Kotlin, Java, Gradle). Newlines swallowed by a join are re-added after the merged literal to keep line numbers right.
 */
export function joinAdjacentLiterals(src) {
  let cur = src;
  for (let guard = 0; guard < 50; guard++) {
    const next = cur
      .replace(/"((?:[^"\\\n]|\\.)*)"([ \t]*(?:\r?\n[ \t]*)?)\+([ \t]*(?:\r?\n[ \t]*)?)"((?:[^"\\\n]|\\.)*)"/g,
        (_m, a, w1, w2, b) => `"${a}${b}"${'\n'.repeat(((w1 + w2).match(/\n/g) ?? []).length)}`)
      .replace(/'((?:[^'\\\n]|\\.)*)'([ \t]*(?:\r?\n[ \t]*)?)\+([ \t]*(?:\r?\n[ \t]*)?)'((?:[^'\\\n]|\\.)*)'/g,
        (_m, a, w1, w2, b) => `'${a}${b}'${'\n'.repeat(((w1 + w2).match(/\n/g) ?? []).length)}`);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/** Pattern checks for Kotlin, Java, XML, Gradle, workflows, scripts, web assets (.html/.css) and SQL. */
export function analyseText(rel, srcRaw) {
  const problems = [];
  const allow = isBuildScope(rel) ? BUILD_URLS : RUNTIME_URLS;
  const ext = extname(rel);
  let src = ext === '.properties' ? srcRaw.replace(/\\:/g, ':') : srcRaw;
  // Generated Capacitor manifests use these identifiers as XML namespaces; they are never network requests.
  // Keep them out of the runtime URL allowlist, so using the same string in Kotlin/JS still fails.
  if (ext === '.xml') src = src.replace(/(\bxmlns(?::[\w.-]+)?\s*=\s*["'])(http:\/\/cordova\.apache\.org\/ns\/1\.0|http:\/\/schemas\.amazon\.com\/apk\/res\/android)(["'])/g,
    (_match, prefix, value, quote) => prefix + ' '.repeat(value.length) + quote);
  // The generated puzzle source citation records the offline pack's origin. It is not a runtime endpoint.
  if (rel === 'app/src/generated/content.json') src = src.replace(/^([\t ]*"source_url"[\t ]*:[\t ]*")(https:\/\/database\.lichess\.org\/lichess_db_puzzle\.csv\.zst)("[\t ]*,?[\t ]*\r?)$/gm,
    (_match, prefix, value, suffix) => prefix + ' '.repeat(value.length) + suffix);
  if (/\.(kt|java|gradle|kts)$/.test(rel)) src = joinAdjacentLiterals(src);
  if (ext === '.sql' || /\.(kt|java|gradle|kts)$/.test(rel)) {
    // Comments may talk about REPLACE; code (and SQL inside Kotlin / Java strings) may not use it. Blank the comments (keeping
    // newlines) before the check. Kotlin / Java comments are blanked too, which may over-blank a `//` inside a string: only
    // the REPLACE check looks at this copy.
    let code = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
    code = ext === '.sql' ? code.replace(/--[^\n]*/g, '') : code.replace(/(^|[^:"'])\/\/[^\n]*/g, '$1');
    if (REPLACE_SCOPE.test(rel) && REPLACE_SQL.test(code)) problems.push(`${rel}: SQL "OR REPLACE" / "REPLACE INTO" / "ON CONFLICT REPLACE" deletes rows without firing delete guards (use INSERT .. ON CONFLICT DO UPDATE)`);
  }
  if (/\.html?$/.test(rel)) {
    if (/<script\b[^>]*\bsrc\s*=\s*["']?\s*(?:data:|blob:|javascript:)/i.test(src)) problems.push(`${rel}: script loaded from a data:/blob:/javascript: URL (Invariant 1)`);
  }
  src.split('\n').forEach((ln, i) => {
    const where = `${rel}:${i + 1}`;
    // JVM unit-test vectors deliberately contain rejected URLs; these files are never packaged in the app.
    // Production native code and its actual request policy are still scanned in full.
    if (!rel.startsWith('android/app/src/test/')) problems.push(...urlProblems(ln, allow, where));
    if (/https?:\/\/(?:\$\{?\w|["']\s*\+)/.test(ln)) problems.push(`${where}: URL with a computed host cannot be checked against the allowlist (Invariant 1)`);
    if (/\.(gradle|kts|toml|xml)$/.test(rel) && AI_GRADLE.test(ln)) problems.push(`${where}: forbidden AI/LLM dependency (D-02)`);
    if (/\.(kt|java)$/.test(rel)) {
      for (const m of ln.matchAll(/\b(?:fun|void|val|var)\s+(?:<[^>]*>\s*)?(?:[\w.]+\.)?([A-Za-z_]\w*)\s*[(:=]/g)) {
        const why = takebackReason(m[1], LIVE_GAME_PATH.test(rel));
        if (why) problems.push(`${where}: takeback-style declaration "${m[1]}" ${why} (Invariant 2)`);
      }
      for (const m of ln.matchAll(/^\s*import\s+([\w.]+)/g)) if (AI_GRADLE.test(m[1])) problems.push(`${where}: forbidden AI/LLM import ${m[1]} (D-02)`);
    }
  });
  return problems;
}

function analysePackageJson(rel, src) {
  const problems = [];
  let json;
  try { json = JSON.parse(src); } catch { return [`${rel}: invalid JSON`]; }
  if (rel === 'package.json') {
    const all = { ...json.dependencies, ...json.devDependencies, ...json.optionalDependencies, ...json.peerDependencies };
    for (const [k, v] of Object.entries(all)) {
      if (aiPackage(k)) problems.push(`${rel}: forbidden AI/LLM dependency ${k} (D-02)`);
      if (/^(git\+|git:|github:|https?:)/i.test(String(v))) problems.push(`${rel}: dependency ${k} is fetched from ${String(v).slice(0, 40)} (pin a registry version)`);
    }
  } else {
    for (const [key, pkg] of Object.entries(json.packages ?? {})) {
      const name = key.replace(/^.*node_modules\//, '') || pkg?.name || '';
      if (name && aiPackage(name)) problems.push(`${rel}: forbidden AI/LLM package ${name} in the lockfile (D-02)`);
      const resolved = pkg?.resolved;
      if (typeof resolved === 'string' && !resolved.startsWith('https://registry.npmjs.org/'))
        problems.push(`${rel}: ${name || key} resolves from non-registry ${resolved.slice(0, 60)} (Invariant 1)`);
    }
    for (const name of Object.keys(json.dependencies ?? {})) if (aiPackage(name)) problems.push(`${rel}: forbidden AI/LLM package ${name} in the lockfile (D-02)`);
  }
  return problems;
}

// ------------------------------------------------------------------------------------------ driver
function collectFiles(root) {
  const files = [];
  const walk = (dirAbs) => {
    let es;
    try { es = readdirSync(dirAbs); } catch { return; }
    for (const e of es) {
      if (SKIP_DIRS.has(e)) continue;
      const p = join(dirAbs, e);
      const rel = relative(root, p).split(sep).join('/');
      if (SKIP_PATH_PARTS.some((s) => rel === s || rel.startsWith(s + '/'))) continue;
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p);
      else if (JS_EXT.has(extname(p)) || TEXT_EXT.has(extname(p))) files.push(rel);
    }
  };
  for (const d of SCAN_DIRS) walk(join(root, d));
  for (const f of ROOT_FILES) if (existsSync(join(root, f)) && !files.includes(f)) files.push(f);
  return files;
}

/** Scans a repository checkout. Returns { problems, files }. */
export function checkForbidden(root = process.cwd()) {
  const files = collectFiles(root);
  const problems = [];
  for (const rel of files) {
    if (rel === SELF) continue;
    let src;
    try { src = readFileSync(join(root, rel), 'utf8'); } catch (e) { problems.push(`${rel}: unreadable (${e.message})`); continue; }
    if (rel === 'package.json' || rel === 'package-lock.json') problems.push(...analysePackageJson(rel, src));
    if (JS_EXT.has(extname(rel))) problems.push(...analyseSource(rel, src));
    else if (rel !== 'package-lock.json') problems.push(...analyseText(rel, src)); // lockfile: funding URLs are metadata; resolved URLs are checked above
  }
  return { problems, files: files.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const i = process.argv.indexOf('--root');
  const { problems, files } = checkForbidden(i > 0 ? process.argv[i + 1] : process.cwd());
  if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
  console.log(`check_forbidden: OK (${files} files)`);
}
