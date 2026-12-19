/**
 * Keeps the interface translatable. Fails when
 *  - text with Chinese (CJK) characters in src/ is not the message of a `t()`, `tc()`, `tx()`, or `tLater()` call;
 *  - a message is not a plain string literal, or a call runs at module scope (before the locale is known);
 *  - a message has no English entry, or an English entry has no call;
 *  - the placeholders of a message, its English entry, and the call's values differ.
 *
 * Run with `npm run check:i18n`; `npm run lint` runs it too.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import ts from "typescript";

const APP_DIR = resolve(import.meta.dirname, "..");
const SRC = join(APP_DIR, "src");
const CATALOG = "src/shared/locales/en.ts";

/** Functions whose first argument is a message, when imported from an `i18n` module; `tc` takes a context second. */
const TRANSLATORS = new Set(["t", "tc", "tx", "tLater"]);

/** CJK text that stays as written in every language: language names, shown in their own language. */
const ALLOWED: Record<string, string[]> = {
  "src/shared/i18n.ts": ["中文"],
  // Reply languages the Agent setting offers; the value is written to settings.json as shown.
  "src/renderer/features/settings/pages.tsx": ["简体中文", "繁體中文", "日本語"],
};

const CJK = /[⺀-⿟　-〿぀-ヿ㄀-ㄯ㆐-ㇿ㐀-䶿一-鿿豈-﫿︰-﹏＀-￯]/;
/** Same as PLACEHOLDER in src/shared/i18n.ts: `{name}`, but not `${NAME}`. */
const PLACEHOLDER = /(?<!\$)\{([A-Za-z_]\w*)\}/g;

interface Problem {
  file: string;
  line: number;
  column: number;
  message: string;
}

interface Use {
  key: string;
  file: string;
  line: number;
  column: number;
}

const problems: Problem[] = [];
const uses: Use[] = [];

function report(file: string, source: ts.SourceFile, node: ts.Node, message: string): void {
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
  problems.push({ file, line: line + 1, column: character + 1, message });
}

const placeholders = (text: string) => [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]!))].sort();
const sameNames = (a: string[], b: string[]) => a.length === b.length && a.every((name, i) => name === b[i]);
const list = (names: string[]) => (names.length ? names.map((n) => `{${n}}`).join(", ") : "none");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [path] : [];
  });
}

function parse(path: string): ts.SourceFile {
  const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, kind);
}

const isPlainString = (node: ts.Node | undefined): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral =>
  !!node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));

/** The translation functions a file imports from an i18n module: local name to exported name. */
function translatorsOf(source: ts.SourceFile): Map<string, string> {
  const names = new Map<string, string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!/(?:^|\/)i18n$/.test(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (TRANSLATORS.has(imported)) names.set(element.name.text, imported);
    }
  }
  return names;
}

/** Whether `node` runs only when a function runs, rather than once when the module loads. */
function insideFunction(node: ts.Node): boolean {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isFunctionLike(at) || ts.isClassStaticBlockDeclaration(at)) return true;
    if (ts.isPropertyDeclaration(at) && !at.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)) return true;
  }
  return false;
}

function checkCall(file: string, source: ts.SourceFile, call: ts.CallExpression, translator: string, allowed: Set<ts.Node>): void {
  const [first, ...rest] = call.arguments;
  const context = translator === "tc" ? rest.shift() : undefined;
  const values = rest[0];
  const name = call.expression.getText(source);
  if (!isPlainString(first)) {
    report(file, source, first ?? call, `${name}() needs a string literal as its message, so the message can be found and translated`);
    return;
  }
  if (translator === "tc" && !(isPlainString(context) && /^[a-z][a-z-]*$/.test(context.text))) {
    report(file, source, context ?? call, `${name}() needs a short lowercase English context literal as its second argument`);
    return;
  }
  allowed.add(first);
  const { line, character } = source.getLineAndCharacterOfPosition(first.getStart(source));
  const key = isPlainString(context) ? `${first.text}#${context.text}` : first.text;
  uses.push({ key, file, line: line + 1, column: character + 1 });
  if (!insideFunction(call)) report(file, source, call, `${name}() runs at module scope, before the locale is set; call it where the text is used`);

  const expected = placeholders(first.text);
  if (!values) {
    if (expected.length) report(file, source, call, `${name}("${first.text}") has placeholders ${list(expected)} but no values`);
    return;
  }
  if (!ts.isObjectLiteralExpression(values) || values.properties.some((p) => ts.isSpreadAssignment(p))) return;
  const given = values.properties
    .map((p) => (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : ""))
    .filter(Boolean)
    .sort();
  if (!sameNames(expected, given)) report(file, source, values, `values ${list(given)} do not match the placeholders ${list(expected)} of "${first.text}"`);
}

function textOf(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isRegularExpressionLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join("${…}");
  if (ts.isJsxText(node)) return node.text.trim();
  return null;
}

function checkFile(path: string): void {
  const file = relative(APP_DIR, path).split(sep).join("/");
  const source = parse(path);
  const translators = translatorsOf(source);
  const allowed = new Set<ts.Node>();
  const permitted = new Set(ALLOWED[file] ?? []);

  const visit = (node: ts.Node): void => {
    const translator = ts.isCallExpression(node) && ts.isIdentifier(node.expression) ? translators.get(node.expression.text) : undefined;
    if (translator) checkCall(file, source, node as ts.CallExpression, translator, allowed);
    const text = textOf(node);
    if (text !== null && CJK.test(text) && !allowed.has(node) && !permitted.has(text)) {
      const shown = text.length > 60 ? `${text.slice(0, 60)}…` : text;
      report(file, source, node, `untranslated text "${shown.replace(/\s+/g, " ")}"; pass it to t()`);
    }
    // A template's parts are reported with the template.
    if (!ts.isTemplateExpression(node)) ts.forEachChild(node, visit);
    else for (const span of node.templateSpans) visit(span.expression);
  };
  visit(source);
}

interface Entry {
  key: string;
  names: string[];
  node: ts.Node;
}

function catalogEntries(): { entries: Map<string, Entry>; source: ts.SourceFile } {
  const source = parse(join(APP_DIR, CATALOG));
  const entries = new Map<string, Entry>();
  let object: ts.ObjectLiteralExpression | undefined;
  const find = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "en" && node.initializer) {
      let init: ts.Expression = node.initializer;
      while (ts.isSatisfiesExpression(init) || ts.isAsExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
      if (ts.isObjectLiteralExpression(init)) object = init;
    }
    ts.forEachChild(node, find);
  };
  find(source);
  if (!object) {
    report(CATALOG, source, source, "no `en` object literal found");
    return { entries, source };
  }

  for (const property of object.properties) {
    if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || isPlainString(property.name))) {
      report(CATALOG, source, property, 'entries must be `"source": english` pairs');
      continue;
    }
    const key = property.name.text;
    if (entries.has(key)) report(CATALOG, source, property, `"${key}" has more than one entry`);
    const value = property.initializer;
    let names: string[];
    if (isPlainString(value)) {
      names = placeholders(value.text);
      if (CJK.test(value.text)) report(CATALOG, source, value, `the English text for "${key}" has Chinese characters`);
    } else if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
      const [param] = value.parameters;
      if (param && !ts.isObjectBindingPattern(param.name)) {
        report(CATALOG, source, param, `destructure the values of "${key}", e.g. ({ count }) =>, so their names can be checked`);
        names = placeholders(key);
      } else {
        names = (param?.name as ts.ObjectBindingPattern | undefined)?.elements.map((e) => (e.propertyName ?? e.name).getText(source)).sort() ?? [];
      }
      if (CJK.test(value.getText(source))) report(CATALOG, source, value, `the English text for "${key}" has Chinese characters`);
    } else {
      report(CATALOG, source, value, `the entry for "${key}" must be a string literal or a function; write placeholders as {name}`);
      continue;
    }
    entries.set(key, { key, names, node: property });
  }
  return { entries, source };
}

for (const path of sourceFiles(SRC)) {
  if (relative(APP_DIR, path).split(sep).join("/") !== CATALOG) checkFile(path);
}

const { entries, source: catalog } = catalogEntries();
const used = new Set<string>();
for (const use of uses) {
  used.add(use.key);
  if (!entries.has(use.key)) problems.push({ ...use, message: `"${use.key}" has no English entry in ${CATALOG}` });
}
for (const entry of entries.values()) {
  if (!used.has(entry.key)) report(CATALOG, catalog, entry.node, `"${entry.key}" is not used by any t() call`);
  const expected = placeholders(entry.key);
  const isFunction = !isPlainString((entry.node as ts.PropertyAssignment).initializer);
  // A function entry may leave out a value it does not need; a string entry must use the same placeholders.
  const fits = isFunction ? entry.names.every((name) => expected.includes(name)) : sameNames(expected, entry.names);
  if (!fits) report(CATALOG, catalog, entry.node, `placeholders differ: "${entry.key}" has ${list(expected)}, the English entry ${list(entry.names)}`);
}

problems.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
for (const p of problems) console.error(`${p.file}:${p.line}:${p.column}  ${p.message}`);
if (problems.length > 0) {
  console.error(`\ncheck:i18n: ${problems.length} problem${problems.length === 1 ? "" : "s"}`);
  process.exit(1);
}
console.log(`check:i18n: ${entries.size} messages, ${uses.length} calls, no untranslated text`);
