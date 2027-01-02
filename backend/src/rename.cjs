// The only inputs are the pinned compiler and JSON on stdin. The compiler host
// exposes an in-memory module tree, never the server's workspace or plugins.
'use strict';
const ts = require(process.argv[1]);
const path = require('node:path').posix;
const { files, target, new_name: next } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const root = '/workspace/';
const options = {
  noEmit: true, noLib: true, allowJs: true, checkJs: true, types: [],
  target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true,
  moduleDetection: ts.ModuleDetectionKind.Force, jsx: ts.JsxEmit.Preserve,
};

class RenameError extends Error {}
function fail(message) { throw new RenameError(message); }

// Read aliases as data only. No config loading, extends, plugins, or on-disk
// module resolution. Relative aliases stay inside the virtual workspace.
function configurePaths() {
  let dir = path.dirname(target.path);
  while (true) {
    for (const config of ['tsconfig.json', 'jsconfig.json']) {
      const name = path.join(dir, config);
      if (!Object.hasOwn(files, name)) continue;
      const parsed = ts.parseConfigFileTextToJson(name, files[name]);
      if (parsed.error) fail('Could not parse ' + name + ' for import aliases.');
      const { baseUrl, paths } = parsed.config?.compilerOptions || {};
      if (baseUrl || paths) {
        const base = path.resolve(root, dir, typeof baseUrl === 'string' ? baseUrl : '.');
        if (base !== '/workspace' && !base.startsWith(root)) fail('Import base is outside the synced workspace.');
        options.baseUrl = base;
      }
      if (paths && typeof paths === 'object' && Object.values(paths).every(v =>
        Array.isArray(v) && v.every(item => typeof item === 'string'))) options.paths = paths;
      return;
    }
    if (dir === '.') return;
    dir = path.dirname(dir);
  }
}

function serviceFor(sources) {
  const host = {
    getCompilationSettings: () => options,
    getCurrentDirectory: () => root,
    getDefaultLibFileName: () => '/no-lib.d.ts',
    getScriptFileNames: () => [...sources.keys()],
    getScriptVersion: () => '1',
    getScriptSnapshot: p => sources.has(p) ? ts.ScriptSnapshot.fromString(sources.get(p)) : undefined,
    useCaseSensitiveFileNames: () => true,
    fileExists: p => sources.has(p),
    readFile: p => sources.get(p),
    readDirectory: () => [],
  };
  return ts.createLanguageService(host);
}

function matchesKind(node) {
  switch (target.kind) {
    case 'class': return ts.isClassDeclaration(node);
    case 'type': return ts.isTypeAliasDeclaration(node);
    case 'interface': return ts.isInterfaceDeclaration(node);
    case 'enum': return ts.isEnumDeclaration(node);
    case 'method': return ts.isMethodDeclaration(node);
    case 'function': return ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node);
    default: return false;
  }
}

function declaration(service, name) {
  const source = service.getProgram().getSourceFile(root + target.path);
  if (!source) fail('Source file unavailable in the compiler workspace.');
  const found = [];
  function walk(node) {
    if (matchesKind(node) && node.name && ts.isIdentifier(node.name)
        && node.name.text === name
        && source.getLineAndCharacterOfPosition(node.name.getStart()).line + 1 === target.line) {
      found.push(node.name);
    }
    ts.forEachChild(node, walk);
  }
  walk(source);
  if (found.length !== 1) fail('Could not uniquely match the indexed declaration to a syntax node.');
  return found[0];
}

function references(service, symbol) {
  const path = symbol.getSourceFile().fileName;
  const position = symbol.getStart();
  const preferences = { providePrefixAndSuffixTextForRename: true };
  if (!service.getRenameInfo(path, position, preferences).canRename) fail('The compiler cannot rename this declaration.');
  const locations = service.findRenameLocations(path, position, false, false, preferences) || [];
  if (!locations.length || locations.length > 10000) fail('Expected between 1 and 10,000 resolved references.');
  const byFile = new Map();
  const program = service.getProgram();
  for (const loc of locations) {
    const file = program.getSourceFile(loc.fileName);
    const { start, length } = loc.textSpan;
    const token = ts.getTokenAtPosition(file, start);
    // A computed property such as obj["foo"] can be in RenameLocations even
    // with findInStrings=false. Leave literal text and JSDoc untouched.
    if (!ts.isIdentifier(token) || token.getStart() !== start || token.end !== start + length) continue;
    if (file.text.slice(start, start + length) !== symbol.text) {
      fail('A reference uses a different spelling. Use an explicit import alias before renaming.');
    }
    if (!byFile.has(loc.fileName)) byFile.set(loc.fileName, []);
    byFile.get(loc.fileName).push({ start, length, prefix: loc.prefixText || '', suffix: loc.suffixText || '' });
  }
  if (!byFile.get(path)?.some(loc => loc.start === position)) fail('Missing declaration in rename references.');
  for (const spans of byFile.values()) spans.sort((a, b) => a.start - b.start);
  return byFile;
}

function plan() {
  const keyword = ts.stringToToken(next);
  if (!ts.isIdentifierText(next, ts.ScriptTarget.ESNext)
      || (keyword != null && keyword <= ts.SyntaxKind.LastFutureReservedWord)
      || ['await', 'arguments', 'eval', 'constructor'].includes(next)) {
    fail('Choose a valid, non-reserved JavaScript identifier.');
  }
  configurePaths();
  const sources = new Map(Object.entries(files).filter(([filename]) => !filename.endsWith('.json'))
    .map(([filename, source]) => [root + filename, source]));
  const service = serviceFor(sources);
  const binding = declaration(service, target.name);
  const locations = references(service, binding);
  const expected = new Map();
  const result = [];
  for (const [name, spans] of locations) {
    if (service.getSyntacticDiagnostics(name).length) fail('Fix syntax errors in ' + name.slice(root.length) + ' first.');
    const source = sources.get(name);
    const positions = [];
    const edits = [];
    let cursor = 0, bytes = 0, changed = '';
    for (const { start, length, prefix, suffix } of spans) {
      if (start < cursor) fail('Overlapping semantic edits.');
      const unchanged = source.slice(cursor, start);
      changed += unchanged;
      bytes += Buffer.byteLength(unchanged);
      const after = prefix + next + suffix;
      edits.push({ start: bytes, after });
      positions.push(changed.length + prefix.length);
      changed += after;
      bytes += Buffer.byteLength(target.name);
      cursor = start + length;
    }
    expected.set(name, positions);
    sources.set(name, changed + source.slice(cursor));
    result.push({ path: name.slice(root.length), edits });
  }
  service.dispose();

  // Bind the new program from scratch. Reject captures (including ones that
  // are legal syntax), accidental merges and broken references in importers.
  const check = serviceFor(sources);
  const renamed = references(check, declaration(check, next));
  const collision = 'The new name would conflict with another binding or change reference resolution.';
  if (renamed.size !== expected.size) fail(collision);
  for (const [name, positions] of expected) {
    const refs = renamed.get(name);
    if (refs?.length !== positions.length || positions.some((p, i) => p !== refs[i].start)) fail(collision);
    if (check.getSyntacticDiagnostics(name).length) fail('The new name would create invalid syntax.');
    // Some duplicate declarations are errors even if the compiler resolves
    // calls to only one of the conflicting names.
    const conflictCodes = new Set([2300, 2323, 2393, 2440, 2451, 2484, 2652, 2687, 2717]);
    if (check.getSemanticDiagnostics(name).some(d => conflictCodes.has(d.code) &&
        d.start !== undefined && d.file.text.slice(d.start, d.start + d.length) === next)) fail(collision);
  }
  check.dispose();
  return {
    files: result,
    warnings: ['Only references resolved in synced JavaScript and TypeScript modules are included. Check dynamic access, project aliases and external callers separately.'],
  };
}

try {
  process.stdout.write(JSON.stringify(plan()));
} catch (err) {
  if (!(err instanceof RenameError)) throw err;
  process.stdout.write(JSON.stringify({error: err.message}));
}
