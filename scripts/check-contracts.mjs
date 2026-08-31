#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FRONTEND = join(ROOT, "strat-ark-frontend");
const BACKEND = join(ROOT, "strat-ark-backend");
const TYPESCRIPT_PATH = join(FRONTEND, "node_modules", "typescript", "lib", "typescript.js");

if (!existsSync(TYPESCRIPT_PATH)) {
  throw new Error("缺少前端 TypeScript 依赖，请先在 strat-ark-frontend 执行 npm ci");
}

const require = createRequire(import.meta.url);
const ts = require(TYPESCRIPT_PATH);

function loadOpenApi() {
  const source = "import json; from main import app; print(json.dumps(app.openapi(), ensure_ascii=False))";
  const result = spawnSync("poetry", ["run", "python", "-c", source], {
    cwd: BACKEND,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`无法生成 OpenAPI：${result.stderr.trim()}`);
  return JSON.parse(result.stdout);
}

function loadProgram() {
  const configPath = join(FRONTEND, "tsconfig.json");
  const config = ts.readConfigFile(configPath, (path) => readFileSync(path, "utf8"));
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, FRONTEND);
  return ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
}

function literalPath(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (!ts.isTemplateExpression(node)) return null;
  return `${node.head.text}${node.templateSpans.map((span) => `{${span.expression.getText()}}${span.literal.text}`).join("")}`;
}

function pathMatches(openApiPath, frontendPath) {
  const expected = openApiPath.split("/").filter(Boolean);
  const actual = frontendPath.split("/").filter(Boolean);
  if (expected.length !== actual.length) return false;
  return expected.every((segment, index) => {
    const value = actual[index];
    if (value.startsWith("{")) return segment.startsWith("{");
    return segment.startsWith("{") || segment === value;
  });
}

function resolveRef(openApi, schema) {
  if (!schema || !schema.$ref) return schema;
  const name = schema.$ref.split("/").at(-1);
  return openApi.components.schemas[name];
}

function collapseSchema(openApi, schema) {
  let current = resolveRef(openApi, schema);
  if (!current) return null;
  const variants = current.anyOf ?? current.oneOf;
  if (variants) {
    const concrete = variants.find((item) => item.type !== "null") ?? variants[0];
    current = collapseSchema(openApi, concrete);
  }
  if (current?.allOf?.length === 1) current = collapseSchema(openApi, current.allOf[0]);
  return current;
}

function operationFor(openApi, method, frontendPath) {
  const candidates = [];
  for (const [path, operations] of Object.entries(openApi.paths)) {
    if (!pathMatches(path, frontendPath) || !operations[method]) continue;
    const score = path.split("/").filter(Boolean).filter((segment) => !segment.startsWith("{")).length;
    candidates.push({ path, operation: operations[method], score });
  }
  candidates.sort((left, right) => right.score - left.score);
  return candidates[0] ?? null;
}

function successSchema(operation) {
  const responses = operation.responses ?? {};
  const key = Object.keys(responses).find((status) => /^2\d\d$/.test(status));
  return key ? responses[key]?.content?.["application/json"]?.schema ?? null : null;
}

function responseDataSchema(openApi, operation) {
  const envelope = collapseSchema(openApi, successSchema(operation));
  return collapseSchema(openApi, envelope?.properties?.data ?? null);
}

function requestSchema(openApi, operation) {
  return collapseSchema(openApi, operation.requestBody?.content?.["application/json"]?.schema ?? null);
}

function unwrapType(type) {
  if (!type?.isUnion?.()) return type;
  const concrete = type.types.filter((item) => (item.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) === 0);
  return concrete.length === 1 ? concrete[0] : type;
}

function apiResponseDataType(checker, node) {
  const typeNode = node.typeArguments?.[0];
  if (!typeNode || !ts.isTypeReferenceNode(typeNode) || typeNode.typeArguments?.length !== 1) return null;
  if (typeNode.typeName.getText() !== "ApiResponse") return null;
  return checker.getTypeFromTypeNode(typeNode.typeArguments[0]);
}

function propertyOptional(symbol) {
  return (symbol.flags & ts.SymbolFlags.Optional) !== 0;
}

function typeKind(checker, type) {
  const value = unwrapType(type);
  if (!value) return "unknown";
  if (value.isUnion?.()) {
    const kinds = new Set(
      value.types
        .filter((item) => (item.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) === 0)
        .map((item) => typeKind(checker, item)),
    );
    return kinds.size === 1 ? [...kinds][0] : "unknown";
  }
  if (checker.isArrayType(value) || checker.isTupleType(value)) return "array";
  if (value.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral | ts.TypeFlags.TemplateLiteral)) return "string";
  if (value.flags & (ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral)) return "number";
  if (value.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) return "boolean";
  if (value.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void)) return "unknown";
  if (value.flags & ts.TypeFlags.Null) return "null";
  return value.getProperties().length > 0 || (value.flags & ts.TypeFlags.Object) ? "object" : "unknown";
}

function schemaKind(openApi, schema) {
  const value = collapseSchema(openApi, schema);
  if (!value) return "unknown";
  if (value.type === "integer") return "number";
  return value.type ?? (value.properties ? "object" : "unknown");
}

function arrayElementType(checker, type) {
  const value = unwrapType(type);
  return checker.getElementTypeOfArrayType(value) ?? value.typeArguments?.[0] ?? null;
}

function literalValues(type) {
  const value = unwrapType(type);
  const members = value?.isUnion?.() ? value.types : [value];
  const literals = members
    .filter(Boolean)
    .filter((item) => item.isStringLiteral?.() || item.isNumberLiteral?.())
    .map((item) => item.value);
  return literals.length === members.length ? literals : [];
}

function compareType({ checker, openApi, type, schema, direction, path, issues, depth = 0 }) {
  if (depth > 8 || !type || !schema) return;
  const expectedKind = typeKind(checker, type);
  const actualKind = schemaKind(openApi, schema);
  if (expectedKind === "unknown" || actualKind === "unknown" || expectedKind === "null") return;
  if (expectedKind !== actualKind) {
    issues.push(`${path}: TypeScript 为 ${expectedKind}，OpenAPI 为 ${actualKind}`);
    return;
  }

  const resolved = collapseSchema(openApi, schema);
  if (expectedKind === "array") {
    compareType({
      checker,
      openApi,
      type: arrayElementType(checker, type),
      schema: resolved.items,
      direction,
      path: `${path}[]`,
      issues,
      depth: depth + 1,
    });
    return;
  }

  const frontendEnums = literalValues(type);
  if (frontendEnums.length && resolved.enum?.length) {
    const requiredValues = direction === "response" ? resolved.enum : frontendEnums;
    const allowedValues = direction === "response" ? frontendEnums : resolved.enum;
    const unsupported = requiredValues.filter((value) => !allowedValues.includes(value));
    if (unsupported.length) issues.push(`${path}: 枚举不兼容 ${unsupported.join(", ")}`);
  }

  if (expectedKind !== "object") return;
  const schemaProperties = resolved.properties ?? {};
  const schemaRequired = new Set(resolved.required ?? []);
  const typeProperties = new Map(type.getProperties().map((symbol) => [symbol.getName(), symbol]));

  if (direction === "response") {
    for (const [name, symbol] of typeProperties) {
      if (!(name in schemaProperties)) {
        issues.push(`${path}.${name}: 前端读取该字段，但响应契约未声明`);
        continue;
      }
      const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
      if (!propertyOptional(symbol) && !schemaRequired.has(name)) {
        issues.push(`${path}.${name}: 前端要求必填，但响应契约允许缺失`);
      }
      if (declaration) {
        compareType({
          checker,
          openApi,
          type: checker.getTypeOfSymbolAtLocation(symbol, declaration),
          schema: schemaProperties[name],
          direction,
          path: `${path}.${name}`,
          issues,
          depth: depth + 1,
        });
      }
    }
  } else {
    for (const [name, symbol] of typeProperties) {
      if (!(name in schemaProperties)) {
        issues.push(`${path}.${name}: 前端可能发送该字段，但请求契约未声明`);
        continue;
      }
      const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
      if (declaration) {
        compareType({
          checker,
          openApi,
          type: checker.getTypeOfSymbolAtLocation(symbol, declaration),
          schema: schemaProperties[name],
          direction,
          path: `${path}.${name}`,
          issues,
          depth: depth + 1,
        });
      }
    }
    for (const name of schemaRequired) {
      const symbol = typeProperties.get(name);
      if (!symbol || propertyOptional(symbol)) issues.push(`${path}.${name}: 后端必填，但前端请求类型未设为必填`);
    }
  }
}

function inspectCalls(program, openApi) {
  const checker = program.getTypeChecker();
  const issues = [];
  let checked = 0;
  for (const source of program.getSourceFiles()) {
    if (!source.fileName.startsWith(join(FRONTEND, "src", "api"))) continue;
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const owner = node.expression.expression.getText(source);
        const method = node.expression.name.text.toLowerCase();
        if (owner === "apiClient" && ["get", "post", "put", "patch", "delete"].includes(method)) {
          const frontendPath = literalPath(node.arguments[0]);
          const display = `${relative(ROOT, source.fileName)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
          if (!frontendPath) {
            issues.push(`${display}: 无法静态解析 API 路径`);
          } else {
            const match = operationFor(openApi, method, frontendPath);
            if (!match) {
              issues.push(`${display}: ${method.toUpperCase()} ${frontendPath} 未在 OpenAPI 注册`);
            } else {
              checked += 1;
              const dataType = apiResponseDataType(checker, node);
              if (dataType) {
                compareType({
                  checker,
                  openApi,
                  type: dataType,
                  schema: responseDataSchema(openApi, match.operation),
                  direction: "response",
                  path: `${display} ${method.toUpperCase()} ${match.path} response.data`,
                  issues,
                });
              }
              if (["post", "put", "patch"].includes(method) && node.arguments[1]) {
                const bodyType = checker.getTypeAtLocation(node.arguments[1]);
                compareType({
                  checker,
                  openApi,
                  type: bodyType,
                  schema: requestSchema(openApi, match.operation),
                  direction: "request",
                  path: `${display} ${method.toUpperCase()} ${match.path} request`,
                  issues,
                });
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { checked, issues };
}

const openApi = loadOpenApi();
const program = loadProgram();
const diagnostics = ts.getPreEmitDiagnostics(program);
if (diagnostics.length) {
  const rendered = ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: (path) => path,
    getCurrentDirectory: () => FRONTEND,
    getNewLine: () => "\n",
  });
  throw new Error(`前端类型检查失败，无法执行契约审计：\n${rendered}`);
}

const { checked, issues } = inspectCalls(program, openApi);
console.log(`已检查 ${checked} 个前端 API 调用；OpenAPI 路径 ${Object.keys(openApi.paths).length} 条。`);
if (issues.length) {
  console.error(issues.map((issue) => `- ${issue}`).join("\n"));
  process.exitCode = 1;
} else {
  console.log("路径、方法、请求字段和响应字段契约一致。");
}
