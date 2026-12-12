/** Search a supplied project snapshot without reading live source files. Compiler-backed TypeScript/JavaScript matches are distinguished from syntax and textual fallbacks, with explicit input/result limits. */
import * as ts from "typescript";
import type {
  ProjectWorkspaceSearchKind,
  ProjectWorkspaceSearchResponse,
  ProjectWorkspaceSearchResult,
  ProjectWorkspaceSearchSite,
} from "../../ports/index.js";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort } from "../../domain/index.js";

/** The app accepts at most this many results, so it stays fixed. */
const MAX_RESULTS = 200;
/** ADR-327: how much a text search scans (1 MiB per file, 16 MiB and 2,000 files in all by default) is the human's. */
interface TextScanBounds { readonly fileBytes: number; readonly totalBytes: number; readonly files: number }
const VIRTUAL_ROOT = "C:/orchestra-project";
const SEMANTIC_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const TEXT_EXTENSIONS = new Set([
  ...SEMANTIC_EXTENSIONS,
  ".html", ".htm", ".css", ".scss", ".json", ".md", ".txt", ".yaml", ".yml", ".toml", ".xml", ".svg",
  ".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".cs", ".go", ".java", ".kt", ".kts",
  ".php", ".ps1", ".psm1", ".py", ".rb", ".rs", ".scala", ".sh", ".swift", ".vue", ".svelte",
]);

interface SearchableFile {
  readonly path: string;
  readonly content: string;
  readonly extension: string;
}

/** Admit only supported text extensions to snapshot search. */
export function isSearchableProjectTextPath(path: string): boolean {
  return TEXT_EXTENSIONS.has(sourceExtension(path));
}

interface ResultCollector {
  readonly results: ProjectWorkspaceSearchResult[];
  truncated: boolean;
  add(result: ProjectWorkspaceSearchResult): void;
}

/**
 * UI-159/160: search only an already-captured, exclusion-filtered project-folder snapshot.
 * TypeScript/JavaScript references use the compiler checker; every other occurrence is
 * labeled textual rather than being promoted to semantic truth.
 */
export function searchProjectWorkspaceFiles(input: {
  readonly revision: string;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly kind: ProjectWorkspaceSearchKind;
  readonly query: string;
  /** ADR-387: where a definitions search was asked from; other kinds ignore it. */
  readonly site?: ProjectWorkspaceSearchSite;
  readonly limits?: AdjustableLimitsPort;
}): ProjectWorkspaceSearchResponse {
  const limits = input.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
  const scan: TextScanBounds = { fileBytes: limitAmount(limits, "textSearchFileMegabytes"),
    totalBytes: limitAmount(limits, "textSearchTotalMegabytes"), files: limits.value("textSearchFiles") };
  const query = input.query.trim();
  if (query.length === 0 || query.length > 128 || /[\u0000-\u001f\u007f]/u.test(query)) {
    throw new Error("PROJECT_WORKSPACE_SEARCH_INVALID");
  }
  const collector = resultCollector();
  if (input.kind === "files") {
    // Rank before applying the result limit so an exact path cannot be buried by generated copies.
    const needle = query.toLocaleLowerCase(), suffix = "/" + needle;
    const matches: { path: string; rank: number }[] = [];
    for (const path of input.files.keys()) {
      const folded = path.toLocaleLowerCase();
      if (!folded.includes(needle)) continue;
      matches.push({ path, rank: folded === needle ? 0 : folded.endsWith(suffix) ? 1 : 2 });
    }
    matches.sort((left, right) => left.rank - right.rank || lexical(left.path, right.path));
    for (const { path } of matches) {
      collector.add({ kind: "file", relativePath: path, name: path.split("/").at(-1)! });
      if (collector.truncated) break;
    }
  } else {
    const selected = searchableFiles(input.files, collector, scan);
    const program = typescriptProgram(selected.filter((file) => SEMANTIC_EXTENSIONS.has(file.extension)));
    if (input.kind === "symbols") collectSymbols(selected, program, query, collector);
    else if (input.kind === "functions") collectFunctions(selected, program, query, collector);
    else if (input.kind === "definitions") collectDefinitions(selected, program, query, input.site, collector);
    else collectReferences(selected, program, query, collector);
  }
  return {
    workspaceRevision: input.revision,
    kind: input.kind,
    query,
    results: collector.results,
    truncated: collector.truncated,
    coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true },
  };
}

/** Bound result count and retain a truncation flag when further matches exist. */
function resultCollector(): ResultCollector {
  const collector: ResultCollector = {
    results: [],
    truncated: false,
    /** Append within the result budget, otherwise mark the response incomplete. */
    add(result) {
      if (collector.results.length < MAX_RESULTS) collector.results.push(result);
      else collector.truncated = true;
    },
  };
  return collector;
}

/** Select bounded printable UTF-8 files in stable order and record skipped size/decoding coverage. */
function searchableFiles(files: ReadonlyMap<string, Uint8Array>, collector: ResultCollector, scan: TextScanBounds): SearchableFile[] {
  const selected: SearchableFile[] = [];
  let totalBytes = 0;
  for (const path of [...files.keys()].sort(lexical)) {
    const bytes = files.get(path)!;
    const extension = sourceExtension(path);
    if (!TEXT_EXTENSIONS.has(extension)) continue;
    if (selected.length >= scan.files || bytes.byteLength > scan.fileBytes || totalBytes + bytes.byteLength > scan.totalBytes) {
      collector.truncated = true;
      continue;
    }
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      collector.truncated = true;
      continue;
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(content)) continue;
    totalBytes += bytes.byteLength;
    selected.push({ path, content, extension });
  }
  return selected;
}

/** Build a compiler program entirely from virtual snapshot files, with no ambient libraries or disk access. */
function typescriptProgram(files: readonly SearchableFile[]): {
  readonly program: ts.Program;
  readonly paths: ReadonlyMap<string, string>;
} {
  const byVirtualPath = new Map(files.map((file) => [`${VIRTUAL_ROOT}/${file.path}`, file]));
  const paths = new Map([...byVirtualPath].map(([virtualPath, file]) => [virtualPath, file.path]));
  const directories = new Set<string>([VIRTUAL_ROOT]);
  for (const virtualPath of byVirtualPath.keys()) {
    const parts = virtualPath.split("/");
    for (let index = 2; index < parts.length; index += 1) directories.add(parts.slice(0, index).join("/"));
  }
  const options: ts.CompilerOptions = {
    allowJs: true,
    checkJs: false,
    jsx: ts.JsxEmit.Preserve,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noLib: true,
    noResolve: false,
    target: ts.ScriptTarget.Latest,
  };
  const host: ts.CompilerHost = {
    fileExists: (fileName) => byVirtualPath.has(normalizeVirtualPath(fileName)),
    readFile: (fileName) => byVirtualPath.get(normalizeVirtualPath(fileName))?.content,
    /** Parse only a supplied virtual file using its matching TS/JS language mode. */
    getSourceFile(fileName, languageVersion) {
      const normalized = normalizeVirtualPath(fileName), file = byVirtualPath.get(normalized);
      return file === undefined ? undefined : ts.createSourceFile(normalized, file.content, languageVersion, true, scriptKind(file.extension));
    },
    getDefaultLibFileName: () => "",
    writeFile: () => undefined,
    getCurrentDirectory: () => VIRTUAL_ROOT,
    getCanonicalFileName: (fileName) => normalizeVirtualPath(fileName),
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    directoryExists: (directoryName) => directories.has(normalizeVirtualPath(directoryName)),
    getDirectories: (directoryName) => {
      const normalized = normalizeVirtualPath(directoryName), prefix = `${normalized}/`;
      return [...directories].filter((entry) => entry.startsWith(prefix) && !entry.slice(prefix.length).includes("/"));
    },
  };
  return { program: ts.createProgram({ rootNames: [...byVirtualPath.keys()], options, host }), paths };
}

/** Collect callable syntax from TS/JS and explicitly textual function matches from supported other languages. */
function collectFunctions(
  files: readonly SearchableFile[],
  compiled: ReturnType<typeof typescriptProgram>,
  query: string,
  collector: ResultCollector,
): void {
  const normalizedQuery = query.toLocaleLowerCase();
  for (const source of [...compiled.program.getSourceFiles()].sort((left, right) => lexical(left.fileName, right.fileName))) {
    const path = compiled.paths.get(normalizeVirtualPath(source.fileName));
    if (path === undefined) continue;
    const visit = (node: ts.Node): void => {
      const name = functionName(node, source);
      if (name !== undefined && name.text.toLocaleLowerCase().includes(normalizedQuery)) {
        const location = source.getLineAndCharacterOfPosition(name.position);
        collector.add({
          kind: "function",
          relativePath: path,
          name: name.text,
          line: location.line + 1,
          column: location.character + 1,
          snippet: sourceLine(source.text, location.line),
          resolution: "syntax",
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  for (const file of files) {
    if (SEMANTIC_EXTENSIONS.has(file.extension)) continue;
    const expression = functionExpression(file.extension);
    if (expression === undefined) continue;
    forEachLine(file.content, (line, lineNumber) => {
      const match = expression.exec(line);
      const name = match?.groups?.["name"];
      if (name === undefined || !name.toLocaleLowerCase().includes(normalizedQuery)) return;
      collector.add({ kind: "function", relativePath: file.path, name, line: lineNumber,
        column: line.indexOf(name) + 1, snippet: snippet(line), resolution: "textual" });
    });
  }
  collector.results.sort(resultOrder);
}

/**
 * UI-159/160: include every declaration-bound TypeScript/JavaScript identifier,
 * not merely callable declarations. Other admitted source files retain textual
 * matches so the result never overstates semantic coverage.
 */
function collectSymbols(
  files: readonly SearchableFile[],
  compiled: ReturnType<typeof typescriptProgram>,
  query: string,
  collector: ResultCollector,
): void {
  const checker = compiled.program.getTypeChecker(), normalizedQuery = query.toLocaleLowerCase();
  const semanticLocations = new Set<string>();
  for (const source of [...compiled.program.getSourceFiles()].sort((left, right) => lexical(left.fileName, right.fileName))) {
    const path = compiled.paths.get(normalizeVirtualPath(source.fileName));
    if (path === undefined) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        let symbol = checker.getSymbolAtLocation(node);
        if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
          try { symbol = checker.getAliasedSymbol(symbol); } catch { symbol = undefined; }
        }
        if (symbol !== undefined && (symbol.declarations?.length ?? 0) > 0 &&
            (node.text.toLocaleLowerCase().includes(normalizedQuery) || symbol.getName().toLocaleLowerCase().includes(normalizedQuery))) {
          const location = source.getLineAndCharacterOfPosition(node.getStart(source));
          const key = locationKey(path, location.line + 1, location.character + 1);
          semanticLocations.add(key);
          collector.add({ kind: "symbol", relativePath: path, name: node.text,
            line: location.line + 1, column: location.character + 1,
            snippet: sourceLine(source.text, location.line), resolution: "semantic" });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  for (const file of files) {
    forEachLine(file.content, (line, lineNumber) => {
      for (const column of textOccurrences(line, query)) {
        const key = locationKey(file.path, lineNumber, column);
        if (semanticLocations.has(key)) continue;
        collector.add({ kind: "symbol", relativePath: file.path, name: line.slice(column - 1, column - 1 + query.length),
          line: lineNumber, column, snippet: snippet(line), resolution: "textual" });
      }
    });
  }
  collector.results.sort(resultOrder);
}

/** Resolve TS/JS identifier uses through the checker, then add nonduplicate textual occurrences while excluding declaration names. */
function collectReferences(
  files: readonly SearchableFile[],
  compiled: ReturnType<typeof typescriptProgram>,
  query: string,
  collector: ResultCollector,
): void {
  const checker = compiled.program.getTypeChecker(), normalizedQuery = query.toLocaleLowerCase();
  const semanticLocations = new Set<string>(), declarationLocations = new Set<string>();
  for (const source of [...compiled.program.getSourceFiles()].sort((left, right) => lexical(left.fileName, right.fileName))) {
    const path = compiled.paths.get(normalizeVirtualPath(source.fileName));
    if (path === undefined) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        const location = source.getLineAndCharacterOfPosition(node.getStart(source));
        const key = locationKey(path, location.line + 1, location.character + 1);
        if (isDeclarationName(node)) declarationLocations.add(key);
        else {
          let symbol = checker.getSymbolAtLocation(node);
          if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
            try { symbol = checker.getAliasedSymbol(symbol); } catch { symbol = undefined; }
          }
          if (symbol !== undefined && (symbol.declarations?.length ?? 0) > 0 &&
              symbol.getName().toLocaleLowerCase().includes(normalizedQuery)) {
            semanticLocations.add(key);
            collector.add({ kind: "reference", relativePath: path, name: node.text,
              line: location.line + 1, column: location.character + 1,
              snippet: sourceLine(source.text, location.line), resolution: "semantic" });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  for (const file of files) {
    forEachLine(file.content, (line, lineNumber) => {
      for (const column of textOccurrences(line, query)) {
        const key = locationKey(file.path, lineNumber, column);
        if (semanticLocations.has(key) || declarationLocations.has(key)) continue;
        collector.add({ kind: "reference", relativePath: file.path, name: line.slice(column - 1, column - 1 + query.length),
          line: lineNumber, column, snippet: snippet(line), resolution: "textual" });
      }
    });
  }
  collector.results.sort(resultOrder);
}

/**
 * ADR-387: where a name is declared. At a TypeScript or JavaScript search site whose identifier still reads as the query,
 * the checker resolves that exact symbol, through imports, to its declarations; any other site falls back to parsed
 * declarations with exactly that name, plus declaration-shaped lines in other languages. Without a site the search lists
 * declarations whose names contain the text, as quick open does. Each result says how it was found.
 */
function collectDefinitions(
  files: readonly SearchableFile[],
  compiled: ReturnType<typeof typescriptProgram>,
  query: string,
  site: ProjectWorkspaceSearchSite | undefined,
  collector: ResultCollector,
): void {
  if (site !== undefined && resolveDefinitions(compiled, query, site, collector)) {
    collector.results.sort(resultOrder);
    return;
  }
  const normalizedQuery = query.toLocaleLowerCase();
  const named = (name: string): boolean => site !== undefined ? name === query : name.toLocaleLowerCase().includes(normalizedQuery);
  for (const source of [...compiled.program.getSourceFiles()].sort((left, right) => lexical(left.fileName, right.fileName))) {
    const path = compiled.paths.get(normalizeVirtualPath(source.fileName));
    if (path === undefined) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && named(node.text) && isDefinitionName(node)) {
        const location = source.getLineAndCharacterOfPosition(node.getStart(source));
        collector.add({ kind: "definition", relativePath: path, name: node.text, line: location.line + 1,
          column: location.character + 1, snippet: sourceLine(source.text, location.line), resolution: "syntax" });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  for (const file of files) {
    if (SEMANTIC_EXTENSIONS.has(file.extension)) continue;
    const declaration = declarationExpression(file.extension), callable = functionExpression(file.extension);
    if (declaration === undefined) continue;
    forEachLine(file.content, (line, lineNumber) => {
      // A declaration match ends with its name; a callable match ends just after it, before its parameters.
      const match = declaration.exec(line), call = match === null ? callable?.exec(line) : undefined;
      const name = match?.groups?.["name"] ?? call?.groups?.["name"];
      if (name === undefined || !named(name)) return;
      const index = match !== null ? match.index + match[0].length - name.length : call!.index + call![0].lastIndexOf(name);
      collector.add({ kind: "definition", relativePath: file.path, name, line: lineNumber, column: index + 1,
        snippet: snippet(line), resolution: "textual" });
    });
  }
  collector.results.sort(resultOrder);
}

/** Resolve the identifier at the site through the checker; false when the site is not a TS/JS name that reads as the query. */
function resolveDefinitions(
  compiled: ReturnType<typeof typescriptProgram>,
  query: string,
  site: ProjectWorkspaceSearchSite,
  collector: ResultCollector,
): boolean {
  const source = compiled.program.getSourceFile(`${VIRTUAL_ROOT}/${site.path}`);
  if (source === undefined || site.line > source.getLineStarts().length) return false;
  const lineStart = source.getLineStarts()[site.line - 1]!, lineEnd = source.getLineEndOfPosition(lineStart);
  const position = lineStart + site.column - 1;
  if (position > lineEnd) return false;
  const node = identifierAt(source, position);
  if (node === undefined || node.text !== query) return false;
  const checker = compiled.program.getTypeChecker(), named = checker.getSymbolAtLocation(node);
  let symbol = named;
  if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
    try { symbol = checker.getAliasedSymbol(symbol); } catch { symbol = undefined; }
  }
  const seen = new Set<string>();
  const add = (declarations: readonly ts.Declaration[]): void => {
    for (const declaration of declarations) {
      const declared = declaration.getSourceFile(), path = compiled.paths.get(normalizeVirtualPath(declared.fileName));
      if (path === undefined) continue;
      const name = ts.getNameOfDeclaration(declaration) ?? declaration;
      const location = declared.getLineAndCharacterOfPosition(name.getStart(declared));
      const key = locationKey(path, location.line + 1, location.character + 1);
      if (seen.has(key)) continue;
      seen.add(key);
      // An imported alias names the declaration by its own name.
      collector.add({ kind: "definition", relativePath: path, name: ts.isIdentifier(name) || ts.isPrivateIdentifier(name) ? name.text : query,
        line: location.line + 1, column: location.character + 1, snippet: sourceLine(declared.text, location.line), resolution: "semantic" });
    }
  };
  add(symbol?.declarations ?? []);
  // A name imported from outside the project folder (a package) resolves no further than its import.
  if (seen.size === 0 && named !== symbol) add(named?.declarations ?? []);
  return seen.size > 0;
}

/** The identifier whose text covers a position, or the one just before it, as an editor cursor at a word's end means it. */
function identifierAt(source: ts.SourceFile, position: number): ts.Identifier | undefined {
  const find = (at: number): ts.Identifier | undefined => {
    let found: ts.Identifier | undefined;
    const visit = (node: ts.Node): void => {
      if (at < node.getStart(source) || at >= node.getEnd()) return;
      if (ts.isIdentifier(node)) { found = node; return; }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  };
  return find(position) ?? (position > 0 ? find(position - 1) : undefined);
}

/**
 * A name that declares something a reader would jump to. Import and export aliases, parameters and object-literal keys
 * are left out, since a search by name alone would list every one of them.
 */
function isDefinitionName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isClassExpression(parent) ||
      ts.isFunctionExpression(parent) || ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent) ||
      ts.isEnumDeclaration(parent) || ts.isEnumMember(parent) || ts.isModuleDeclaration(parent) ||
      ts.isMethodDeclaration(parent) || ts.isMethodSignature(parent) || ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent) ||
      ts.isVariableDeclaration(parent)) return parent.name === node;
  return false;
}

/** A declaration keyword and the name it declares, for languages without a parser here; files without declarations give nothing. */
function declarationExpression(extension: string): RegExp | undefined {
  const keywords = (() => {
    switch (extension) {
      case ".py": return "def|class|async\\s+def";
      case ".rs": return "fn|struct|enum|trait|type|const|static|mod|union|macro_rules!";
      case ".go": return "func(?:\\s*\\([^)]*\\))?|type|const|var";
      case ".rb": return "def(?:\\s+self\\.)?|class|module";
      case ".ps1": case ".psm1": return "function|filter|class|enum";
      case ".sh": return "function";
      case ".swift": return "func|class|struct|enum|protocol|extension|typealias|let|var|actor";
      case ".kt": case ".kts": return "fun|class|interface|object|typealias|val|var";
      case ".scala": return "def|class|trait|object|type|val|var";
      case ".cs": case ".java": return "class|interface|enum|record|struct";
      case ".c": case ".cc": case ".cpp": case ".cxx": case ".h": case ".hh": case ".hpp": return "class|struct|enum(?:\\s+class)?|union|namespace|#define";
      case ".php": return "function|class|interface|trait|enum|const";
      default: return undefined;
    }
  })();
  // Modifiers and attributes may come first (pub, async, @objc); the name ends at an identifier boundary.
  return keywords === undefined ? undefined
    : new RegExp(`^\\s*(?:[\\w@#()]+\\s+)*?(?:${keywords})\\s+(?<name>[\\p{L}_$][\\p{L}\\p{N}_$]*)(?![\\p{L}\\p{N}_$])`, "u");
}

/** Extract names and source positions from supported callable declarations and function-valued bindings. */
function functionName(node: ts.Node, source: ts.SourceFile): { readonly text: string; readonly position: number } | undefined {
  let name: ts.PropertyName | ts.BindingName | undefined;
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) || ts.isMethodSignature(node)) name = node.name;
  else if (ts.isConstructorDeclaration(node)) return { text: "constructor", position: node.getStart(source) };
  else if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) &&
      node.initializer !== undefined && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) name = node.name;
  if (name === undefined) return undefined;
  const text = ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)
    ? name.text : name.getText(source);
  return text.length === 0 ? undefined : { text, position: name.getStart(source) };
}

/** Identify declaration/import/export name positions so they are not presented as reference uses. */
function isDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if ("name" in parent && (parent as { readonly name?: ts.Node }).name === node) return true;
  return (ts.isImportSpecifier(parent) && (parent.name === node || parent.propertyName === node)) ||
    (ts.isExportSpecifier(parent) && (parent.name === node || parent.propertyName === node));
}

/** Choose a language-specific textual function pattern when semantic parsing is unavailable. */
function functionExpression(extension: string): RegExp | undefined {
  switch (extension) {
    case ".py": return /^\s*(?:async\s+)?def\s+(?<name>[A-Za-z_]\w*)\s*\(/u;
    case ".rs": return /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+(?<name>[A-Za-z_]\w*)\s*(?:<|\()/u;
    case ".go": return /^\s*func\s+(?:\([^)]*\)\s*)?(?<name>[A-Za-z_]\w*)\s*\(/u;
    case ".rb": return /^\s*def\s+(?:self\.)?(?<name>[A-Za-z_]\w*[!?=]?)\b/u;
    case ".ps1": case ".psm1": return /^\s*function\s+(?<name>[A-Za-z_][\w-]*)\b/iu;
    case ".sh": return /^\s*(?<name>[A-Za-z_]\w*)\s*\(\)\s*\{/u;
    case ".swift": return /^\s*(?:[\w@]+\s+)*func\s+(?<name>[A-Za-z_]\w*)\s*\(/u;
    case ".kt": case ".kts": return /^\s*(?:[\w@]+\s+)*fun\s+(?<name>[A-Za-z_]\w*)\s*\(/u;
    case ".c": case ".cc": case ".cpp": case ".cxx": case ".h": case ".hh": case ".hpp":
    case ".cs": case ".java": case ".php": case ".scala":
      return /^\s*(?:(?:public|private|protected|static|final|virtual|override|async|extern|inline|abstract|synchronized)\s+)*(?:[A-Za-z_$][\w$<>,.?\[\]:*&]*\s+)+(?<name>[A-Za-z_$][\w$]*)\s*\(/u;
    default: return undefined;
  }
}

/** Find case-insensitive whole-identifier textual matches and return one-based columns. */
function textOccurrences(line: string, query: string): number[] {
  const result: number[] = [], lower = line.toLocaleLowerCase(), needle = query.toLocaleLowerCase();
  let offset = 0;
  while (offset <= lower.length - needle.length) {
    const index = lower.indexOf(needle, offset);
    if (index < 0) break;
    const before = index === 0 ? "" : line[index - 1]!, after = line[index + query.length] ?? "";
    if (!identifierCharacter(before) && !identifierCharacter(after)) result.push(index + 1);
    offset = index + Math.max(needle.length, 1);
  }
  return result;
}

/** Define Unicode letter/number and identifier punctuation boundaries for textual matches. */
function identifierCharacter(value: string): boolean { return value !== "" && /[\p{L}\p{N}_$-]/u.test(value); }
/** Read the lowercased filename extension from a snapshot-relative path. */
function sourceExtension(path: string): string {
  const name = path.split("/").at(-1)!, index = name.lastIndexOf(".");
  return index < 0 ? "" : name.slice(index).toLocaleLowerCase();
}
/** Choose the TypeScript parser mode from the supported semantic extension. */
function scriptKind(extension: string): ts.ScriptKind {
  if (extension === ".tsx") return ts.ScriptKind.TSX;
  if (extension === ".jsx") return ts.ScriptKind.JSX;
  return [".js", ".mjs", ".cjs"].includes(extension) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}
/** Normalize separators in virtual compiler paths without consulting the filesystem. */
function normalizeVirtualPath(path: string): string { return path.replaceAll("\\", "/"); }
/** Encode a path/line/column identity for semantic-versus-textual deduplication. */
function locationKey(path: string, line: number, column: number): string { return JSON.stringify([path, line, column]); }
/** Select a source line and apply the display snippet bound. */
function sourceLine(content: string, zeroBasedLine: number): string { return snippet(content.split(/\r?\n/u)[zeroBasedLine] ?? ""); }
/** Trim a displayed source line and visibly truncate it to the snippet limit. */
function snippet(line: string): string {
  const compact = line.trim();
  return compact.length <= 240 ? compact : `${compact.slice(0, 237)}…`;
}
/** Visit text with one-based line coordinates for user-facing search results. */
function forEachLine(content: string, visit: (line: string, oneBasedLine: number) => void): void {
  content.split(/\r?\n/u).forEach((line, index) => visit(line, index + 1));
}
/** Provide stable code-unit ordering independent of locale settings. */
function lexical(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
/** Order collected results by semantic/syntax/textual resolution, then file and source position. */
function resultOrder(left: ProjectWorkspaceSearchResult, right: ProjectWorkspaceSearchResult): number {
  const leftResolution = "resolution" in left ? left.resolution : "", rightResolution = "resolution" in right ? right.resolution : "";
  return (leftResolution === "semantic" ? 0 : leftResolution === "syntax" ? 1 : 2) -
    (rightResolution === "semantic" ? 0 : rightResolution === "syntax" ? 1 : 2) ||
    lexical(left.relativePath, right.relativePath) ||
    (("line" in left ? left.line : 0) - ("line" in right ? right.line : 0)) ||
    (("column" in left ? left.column : 0) - ("column" in right ? right.column : 0));
}
