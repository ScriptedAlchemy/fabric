import { createRequire } from "node:module";
import type { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import { isRecord } from "@fabric/contract/wire";
import { UsageError } from "./usage.ts";

const load = createRequire(import.meta.url);

function literal(node: Node, path: string, depth = 0): unknown {
  while (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression") node = node.expression;
  if (node.type === "StringLiteral" || node.type === "NumericLiteral" || node.type === "BooleanLiteral") return node.value;
  if (node.type === "NullLiteral") return null;
  const invalid = () => new UsageError(`${path} must use static fields and literal values.`);
  if (node.type === "ArrayExpression") return node.elements.map(item => {
    if (item?.type !== "StringLiteral" && item?.type !== "NumericLiteral") throw invalid();
    return item.value;
  });
  if (node.type !== "ObjectExpression" || depth > 1) throw invalid();
  const fields: Record<string, unknown> = Object.create(null);
  for (const property of node.properties) {
    if (property.type !== "ObjectProperty" || property.computed || property.shorthand) throw invalid();
    const { key, value } = property;
    const name = key.type === "Identifier" ? key.name : key.type === "StringLiteral" ? key.value : undefined;
    if (!name || name === "__proto__") throw invalid();
    if (Object.hasOwn(fields, name)) throw new UsageError(`${path} repeats ${name}.`);
    fields[name] = literal(value, path + " " + name, depth + 1);
  }
  return fields;
}

export function fabricDeclarations(file: string, source: string) {
  const parser: { parse: typeof parse } = load("@babel/parser");
  let ast;
  try {
    ast = parser.parse(source, { sourceFilename: file, sourceType: "module", plugins: file.endsWith(".ts") ? ["typescript"] : [] });
  } catch (error) {
    throw new UsageError(`${file}: ${error instanceof Error ? error.message : "Invalid module."}`);
  }
  const declarations: { project?: Record<string, unknown>; task?: Record<string, unknown>; run: boolean } = { run: false };
  function requireDirectExport(name: string) {
    if (name === "project" || name === "task") {
      throw new UsageError(`${file}: declare export const ${name} directly with static fields.`);
    }
  }
  for (const statement of ast.program.body) {
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ExportSpecifier" && specifier.exportKind === "type") continue;
      const { exported } = specifier;
      requireDirectExport(exported.type === "Identifier" ? exported.name : exported.value);
    }
    const decl = statement.declaration;
    if (decl && "id" in decl && decl.id?.type === "Identifier") requireDirectExport(decl.id.name);
    if (decl?.type === "FunctionDeclaration" && decl.id?.name === "run" && !decl.generator) declarations.run = true;
    if (decl?.type !== "VariableDeclaration") continue;
    for (const { id, init } of decl.declarations) {
      if (id.type !== "Identifier") {
        const { getOuterBindingIdentifiers }: typeof import("@babel/types") = load("@babel/types");
        for (const name of Object.keys(getOuterBindingIdentifiers(id))) requireDirectExport(name);
        continue;
      }
      if (id.name === "run" && decl.kind === "const" &&
          (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression" && !init.generator)) declarations.run = true;
      if (id.name !== "task" && id.name !== "project") continue;
      const value = decl.kind === "const" && init && literal(init, file + (id.name === "project" ? "" : " task"));
      if (!isRecord(value)) {
        throw new UsageError(`${file}: export const ${id.name} must be an object with static fields.`);
      }
      declarations[id.name] = value;
    }
  }
  return declarations;
}
