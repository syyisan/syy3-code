import ts from "typescript-legacy";

export type Migration = { readonly id: number; readonly name: string; readonly path: string };

const parse = (source: string) =>
  ts.createSourceFile("upstream.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

const unwrap = (node: ts.Expression): ts.Expression =>
  ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)
    ? unwrap(node.expression)
    : node;

/** The value of a top-level `const`, or the function declared under that name. */
function declaration(file: ts.SourceFile, name: string): ts.Node | undefined {
  for (const statement of file.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
    if (!ts.isVariableStatement(statement)) continue;
    const found = statement.declarationList.declarations.find(
      (entry) => ts.isIdentifier(entry.name) && entry.name.text === name,
    );
    if (found?.initializer) return unwrap(found.initializer);
  }
  return undefined;
}

function find<A>(node: ts.Node, match: (node: ts.Node) => A | undefined): A | undefined {
  return match(node) ?? ts.forEachChild(node, (child) => find(child, match));
}

/** The first argument of the first `Schema.<name>(...)` call at or below `node`. */
const schemaArgument = (node: ts.Node, name: string): ts.Expression | undefined =>
  find(node, (current) =>
    ts.isCallExpression(current) &&
    ts.isPropertyAccessExpression(current.expression) &&
    current.expression.name.text === name &&
    current.expression.expression.getText() === "Schema"
      ? current.arguments[0]
      : undefined,
  );

function literals(node: ts.Node): string[] {
  const values = schemaArgument(node, "Literals");
  const elements =
    values === undefined
      ? [schemaArgument(node, "Literal")]
      : ts.isArrayLiteralExpression(unwrap(values))
        ? (unwrap(values) as ts.ArrayLiteralExpression).elements
        : [undefined];
  return elements.map((element) => {
    if (element === undefined || !ts.isStringLiteralLike(element)) {
      throw new Error(`Expected string literals in: ${node.getText().slice(0, 80)}`);
    }
    return element.text;
  });
}

/** The `type` literals of a struct's fields, following fields spread from another constant. */
function fieldTypes(file: ts.SourceFile, node: ts.Node): string[] {
  const fields = ts.isObjectLiteralExpression(node) ? node : schemaArgument(node, "Struct");
  if (fields === undefined || !ts.isObjectLiteralExpression(fields)) return [];
  return fields.properties.flatMap((property) => {
    if (ts.isPropertyAssignment(property)) {
      return property.name.getText() === "type" ? literals(property.initializer) : [];
    }
    if (!ts.isSpreadAssignment(property)) return [];
    const spread =
      ts.isPropertyAccessExpression(property.expression) &&
      property.expression.name.text === "fields"
        ? property.expression.expression
        : property.expression;
    const target = ts.isIdentifier(spread) ? declaration(file, spread.text) : undefined;
    return target === undefined ? [] : fieldTypes(file, target);
  });
}

/**
 * The `type` values of the union (or the literals) declared as `name`. Throws on any shape it does
 * not recognize, because a member it skipped would be a new type nobody hears about.
 */
export function declaredTypes(source: string, name: string): string[] {
  const file = parse(source);
  const node = declaration(file, name);
  if (node === undefined) throw new Error(`${name} is not declared.`);
  // A union a local function builds: `turnItemSchema(Schema.DateTimeUtc)`.
  const builder =
    ts.isCallExpression(node) && ts.isIdentifier(node.expression)
      ? declaration(file, node.expression.text)
      : undefined;
  const members = schemaArgument(builder ?? node, "Union");
  if (members === undefined) return literals(node);
  if (!ts.isArrayLiteralExpression(members)) throw new Error(`${name} is not a union of a list.`);
  return members.elements.flatMap((member) => {
    const target = ts.isIdentifier(member) ? declaration(file, member.text) : member;
    const types = target === undefined ? [] : fieldTypes(file, target);
    if (types.length === 0) {
      throw new Error(`${name} has a member without a type: ${member.getText().slice(0, 80)}`);
    }
    return types;
  });
}

/** The migrations listed in `Migrations.ts`, with each file's path as the loader imports it. */
export function listedMigrations(source: string): Migration[] {
  const entries = declaration(parse(source), "migrationEntries");
  if (entries === undefined || !ts.isArrayLiteralExpression(entries)) {
    throw new Error("migrationEntries is not a list.");
  }
  return entries.elements.map((entry) => {
    const [id, name, load] = ts.isArrayLiteralExpression(entry) ? entry.elements : [];
    const path =
      load === undefined
        ? undefined
        : find(load, (node) =>
            ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
              ? node.arguments[0]
              : undefined,
          );
    if (
      id === undefined ||
      !ts.isNumericLiteral(id) ||
      name === undefined ||
      !ts.isStringLiteralLike(name) ||
      path === undefined ||
      !ts.isStringLiteralLike(path)
    ) {
      throw new Error(`Unrecognized migration entry: ${entry.getText().slice(0, 80)}`);
    }
    return { id: Number(id.text), name: name.text, path: path.text };
  });
}

/** What one top-level name of a module is, and the names it uses. */
export interface Declaration {
  /** Printed without comments, so an edit to a comment is not a change. */
  readonly code: string;
  readonly uses: ReadonlySet<string>;
}

export interface ModuleOutline {
  /** The whole module, for what cannot be traced to one name. */
  readonly whole: Declaration;
  readonly declarations: ReadonlyMap<string, Declaration>;
  /** Local or re-exported name to where it comes from; `*` stands for a whole module. */
  readonly imports: ReadonlyMap<string, { readonly from: string; readonly name: string }>;
}

const printer = ts.createPrinter({ removeComments: true });

export function outlineModule(source: string): ModuleOutline {
  const file = parse(source);
  const outline = (node: ts.Node): Declaration => {
    const uses = new Set<string>();
    const visit = (child: ts.Node): void => {
      if (ts.isImportDeclaration(child)) return;
      const isKey =
        (ts.isPropertyAccessExpression(child.parent) || ts.isPropertyAssignment(child.parent)) &&
        child.parent.name === child;
      if (ts.isIdentifier(child) && !isKey) uses.add(child.text);
      ts.forEachChild(child, visit);
    };
    ts.forEachChild(node, visit);
    return { code: printer.printNode(ts.EmitHint.Unspecified, node, file), uses };
  };
  const declarations = new Map<string, Declaration>();
  const imports = new Map<string, { from: string; name: string }>();
  for (const statement of file.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const entry of statement.declarationList.declarations) {
        if (ts.isIdentifier(entry.name)) declarations.set(entry.name.text, outline(entry));
      }
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name !== undefined
    ) {
      declarations.set(statement.name.text, outline(statement));
    } else if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
      const from = statement.moduleSpecifier;
      if (from === undefined || !ts.isStringLiteralLike(from)) continue;
      const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined;
      if ((ts.isImportDeclaration(statement) ? clause : statement)?.isTypeOnly) continue;
      if (clause?.name) imports.set(clause.name.text, { from: from.text, name: "default" });
      const bindings = ts.isImportDeclaration(statement)
        ? clause?.namedBindings
        : statement.exportClause;
      if (bindings === undefined) continue;
      if (ts.isNamespaceImport(bindings) || ts.isNamespaceExport(bindings)) {
        imports.set(bindings.name.text, { from: from.text, name: "*" });
        continue;
      }
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        const name = (element.propertyName ?? element.name).text;
        imports.set(element.name.text, { from: from.text, name });
      }
    }
  }
  return { whole: outline(file), declarations, imports };
}
