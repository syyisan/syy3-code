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

const unreadable = (node: ts.Node) =>
  new Error(`Unrecognized schema: ${node.getText().replaceAll(/\s+/g, " ").slice(0, 80)}`);

/** The argument of `node` when it is itself `Schema.<name>(argument)`. */
const schemaArgument = (node: ts.Node, name: string): ts.Expression | undefined =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  node.expression.name.text === name &&
  node.expression.expression.getText() === "Schema" &&
  node.arguments[0] !== undefined
    ? unwrap(node.arguments[0])
    : undefined;

function literals(node: ts.Node): string[] {
  const values = schemaArgument(node, "Literals");
  const elements =
    values !== undefined && ts.isArrayLiteralExpression(values)
      ? values.elements
      : [schemaArgument(node, "Literal")];
  return elements.map((element) => {
    if (element === undefined || !ts.isStringLiteralLike(element)) throw unreadable(node);
    return element.text;
  });
}

/**
 * The `type` literals of a struct's fields, following fields spread from another constant.
 * Undefined when nothing here sets `type`, "hidden" when a spread this cannot read might.
 */
function fieldTypes(file: ts.SourceFile, fields: ts.Node): string[] | "hidden" | undefined {
  if (!ts.isObjectLiteralExpression(fields)) throw unreadable(fields);
  let types: string[] | "hidden" | undefined;
  for (const property of fields.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spread = unwrap(property.expression);
      const isFields = ts.isPropertyAccessExpression(spread) && spread.name.text === "fields";
      const source = isFields ? unwrap(spread.expression) : spread;
      const target = ts.isIdentifier(source) ? declaration(file, source.text) : undefined;
      const spreadFields = target && isFields ? schemaArgument(target, "Struct") : target;
      types =
        spreadFields !== undefined && ts.isObjectLiteralExpression(spreadFields)
          ? (fieldTypes(file, spreadFields) ?? types)
          : "hidden";
      continue;
    }
    const { name } = property;
    if (name === undefined || ts.isComputedPropertyName(name)) throw unreadable(property);
    if (name.text !== "type") continue;
    if (!ts.isPropertyAssignment(property)) throw unreadable(property);
    types = literals(unwrap(property.initializer));
  }
  return types;
}

/** The `type` values of one union member, which can itself be a union. */
function memberTypes(file: ts.SourceFile, node: ts.Node): string[] {
  if (ts.isIdentifier(node)) {
    const target = declaration(file, node.text);
    if (target === undefined) throw unreadable(node);
    return memberTypes(file, target);
  }
  const members = schemaArgument(node, "Union");
  if (members !== undefined) {
    if (!ts.isArrayLiteralExpression(members)) throw unreadable(node);
    return members.elements.flatMap((member) => memberTypes(file, unwrap(member)));
  }
  const fields = schemaArgument(node, "Struct");
  if (fields === undefined) throw unreadable(node);
  const types = fieldTypes(file, fields);
  if (types === undefined || types === "hidden") {
    throw new Error(`A member without a type: ${node.getText().slice(0, 80)}`);
  }
  return types;
}

/** What a local function returns, when it has a single `return`. */
function returned(builder: ts.Node): ts.Expression {
  if (ts.isArrowFunction(builder) && !ts.isBlock(builder.body)) return unwrap(builder.body);
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isReturnStatement(node) && node.expression) found.push(unwrap(node.expression));
    if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
  };
  ts.forEachChild(builder, visit);
  if (found.length !== 1) throw unreadable(builder);
  return found[0]!;
}

/**
 * The `type` values of the union (or the literals) declared as `name`. Throws on any shape it does
 * not recognize, because a member it skipped would be a new type nobody hears about.
 */
export function declaredTypes(source: string, name: string): string[] {
  const file = parse(source);
  const node = declaration(file, name);
  if (node === undefined) throw new Error(`${name} is not declared.`);
  if (schemaArgument(node, "Literals") ?? schemaArgument(node, "Literal")) return literals(node);
  // A union a local function builds: `turnItemSchema(Schema.DateTimeUtc)`.
  const builder =
    ts.isCallExpression(node) && ts.isIdentifier(node.expression)
      ? declaration(file, node.expression.text)
      : undefined;
  return memberTypes(file, builder === undefined ? node : returned(builder));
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

/** What one top-level name of a module is, and what it reaches. */
export interface Declaration {
  /** Printed without comments, so an edit to a comment is not a change. */
  readonly code: string;
  /** Top-level names it uses. */
  readonly uses: ReadonlySet<string>;
  /** Modules it imports while it runs. */
  readonly loads: ReadonlySet<string>;
}

/** A name in another module; `*` stands for all of it. No module means this one. */
interface Source {
  readonly from?: string;
  readonly name: string;
}

export interface ModuleOutline {
  /** The whole module, for what cannot be traced to one name. */
  readonly whole: Declaration;
  readonly declarations: ReadonlyMap<string, Declaration>;
  /** Everything that runs when the module loads, whichever name was wanted from it. */
  readonly onLoad: Declaration;
  readonly imports: ReadonlyMap<string, Source>;
  readonly exports: ReadonlyMap<string, Source>;
  /** Modules behind `export * from`. */
  readonly stars: ReadonlyArray<string>;
  /** Every module that loads with this one. */
  readonly modules: ReadonlyArray<string>;
}

const printer = ts.createPrinter({ removeComments: true });

const boundNames = (name: ts.BindingName): string[] =>
  ts.isIdentifier(name)
    ? [name.text]
    : name.elements.flatMap((element) =>
        ts.isOmittedExpression(element) ? [] : boundNames(element.name),
      );

/** Whether evaluating `node` can do more than make a value: it calls or assigns something. */
const canAct = (node: ts.Node): boolean =>
  ts.isCallExpression(node) ||
  ts.isNewExpression(node) ||
  ts.isTaggedTemplateExpression(node) ||
  ts.isAwaitExpression(node) ||
  ts.isDeleteExpression(node) ||
  ts.isDecorator(node) ||
  ts.isClassStaticBlockDeclaration(node) ||
  ts.isPostfixUnaryExpression(node) ||
  (ts.isPrefixUnaryExpression(node) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken ||
      node.operator === ts.SyntaxKind.MinusMinusToken)) ||
  (ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
  (!ts.isFunctionLike(node) && ts.forEachChild(node, canAct) === true);

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind) =>
  ts.canHaveModifiers(node) &&
  ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) === true;

export function outlineModule(source: string): ModuleOutline {
  const file = parse(source);
  const outline = (node: ts.Node): Declaration => {
    const uses = new Set<string>();
    const loads = new Set<string>();
    const visit = (child: ts.Node): void => {
      if (ts.isImportDeclaration(child)) return;
      if (ts.isCallExpression(child) && child.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const [specifier] = child.arguments;
        if (specifier && ts.isStringLiteralLike(specifier)) loads.add(specifier.text);
      }
      const isKey =
        (ts.isPropertyAccessExpression(child.parent) || ts.isPropertyAssignment(child.parent)) &&
        child.parent.name === child;
      if (ts.isIdentifier(child) && !isKey) uses.add(child.text);
      ts.forEachChild(child, visit);
    };
    ts.forEachChild(node, visit);
    return { code: printer.printNode(ts.EmitHint.Unspecified, node, file), uses, loads };
  };
  const joined = (parts: ReadonlyArray<Declaration>): Declaration => ({
    code: parts.map(({ code }) => code).join("\n"),
    uses: new Set(parts.flatMap(({ uses }) => [...uses])),
    loads: new Set(parts.flatMap(({ loads }) => [...loads])),
  });
  const declarations = new Map<string, Declaration>();
  const imports = new Map<string, Source>();
  const exports = new Map<string, Source>();
  const stars: string[] = [];
  const modules: string[] = [];
  const onLoad: Declaration[] = [];
  const declare = (statement: ts.Statement, node: ts.Node, names: ReadonlyArray<string>) => {
    const part = outline(node);
    if (canAct(node)) onLoad.push(part);
    for (const name of names) {
      // Overloads, and an enum or namespace declared in parts, share one name.
      const earlier = declarations.get(name);
      declarations.set(name, earlier ? joined([earlier, part]) : part);
      if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) continue;
      const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
      exports.set(isDefault ? "default" : name, { name });
    }
  };
  for (const statement of file.statements) {
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) continue;
    if (ts.isVariableStatement(statement)) {
      for (const entry of statement.declarationList.declarations) {
        declare(statement, entry, boundNames(entry.name));
      }
    } else if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isEnumDeclaration(statement) ||
      ts.isModuleDeclaration(statement)
    ) {
      declare(statement, statement, [statement.name?.text ?? "default"]);
    } else if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (clause?.isTypeOnly || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
      const from = statement.moduleSpecifier.text;
      modules.push(from);
      if (clause?.name) imports.set(clause.name.text, { from, name: "default" });
      const bindings = clause?.namedBindings;
      if (bindings === undefined) continue;
      if (ts.isNamespaceImport(bindings)) {
        imports.set(bindings.name.text, { from, name: "*" });
        continue;
      }
      for (const { name, propertyName, isTypeOnly } of bindings.elements) {
        if (!isTypeOnly) imports.set(name.text, { from, name: (propertyName ?? name).text });
      }
    } else if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      const specifier = statement.moduleSpecifier;
      const from = specifier && ts.isStringLiteralLike(specifier) ? { from: specifier.text } : {};
      if (from.from !== undefined) modules.push(from.from);
      const bindings = statement.exportClause;
      if (bindings === undefined) {
        if (from.from !== undefined) stars.push(from.from);
      } else if (ts.isNamespaceExport(bindings)) {
        exports.set(bindings.name.text, { ...from, name: "*" });
      } else {
        for (const { name, propertyName, isTypeOnly } of bindings.elements) {
          if (!isTypeOnly) exports.set(name.text, { ...from, name: (propertyName ?? name).text });
        }
      }
    } else {
      // `export default <value>`, and any statement that is not a declaration.
      const part = outline(statement);
      onLoad.push(part);
      if (!ts.isExportAssignment(statement)) continue;
      declarations.set("default", part);
      exports.set("default", { name: "default" });
    }
  }
  return {
    whole: outline(file),
    declarations,
    onLoad: joined(onLoad),
    imports,
    exports,
    stars,
    modules,
  };
}
