import { readFileSync } from "node:fs";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";

type JsonSchema = {
  type?: string;
  enum?: unknown[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
};

// The published tool schema is what the Sidekick model reads to decide how to
// interpret a response. A status or reason the app can emit but the schema
// does not declare teaches the model to ignore it; a value the schema declares
// but the app can never emit teaches it to expect a state that never arrives.
const tools = JSON.parse(
  readFileSync(
    new URL("../extensions/sidekick-tools/tools.json", import.meta.url),
    "utf8",
  ),
) as Array<{
  name: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema & {
    properties: Record<string, { enum?: string[] }> & {
      recommendation?: {
        properties: {
          rule: { properties: { variantBasis: { enum: string[] } } };
        };
      };
    };
  };
}>;

const generatedDeclaration = readFileSync(
  new URL(
    "../extensions/sidekick-tools/shopify.d.ts",
    import.meta.url,
  ),
  "utf8",
);

const declarationSource = ts.createSourceFile(
  "shopify.d.ts",
  generatedDeclaration,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
);

function interfaceMembers(name: string): ts.NodeArray<ts.TypeElement> {
  let found: ts.InterfaceDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === name) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(declarationSource);
  expect(found, `generated declaration is missing interface ${name}`).toBeDefined();
  return found!.members;
}

function propertyName(member: ts.TypeElement): string | null {
  if (!ts.isPropertySignature(member)) return null;
  const { name } = member;
  return ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name)
    ? name.text
    : null;
}

function propertyAt(
  members: ts.NodeArray<ts.TypeElement>,
  name: string,
  path: string,
): ts.PropertySignature {
  const property = members.find((member) => propertyName(member) === name);
  expect(
    property,
    `generated declaration is missing schema path ${path}.${name}`,
  ).toBeDefined();
  return property as ts.PropertySignature;
}

function unwrapParentheses(type: ts.TypeNode): ts.TypeNode {
  let current = type;
  while (ts.isParenthesizedTypeNode(current)) current = current.type;
  return current;
}

function arrayElement(type: ts.TypeNode): ts.TypeNode | null {
  const current = unwrapParentheses(type);
  if (ts.isArrayTypeNode(current)) return current.elementType;
  if (
    ts.isTypeReferenceNode(current) &&
    current.typeName.getText(declarationSource) === "Array" &&
    current.typeArguments?.length === 1
  ) {
    return current.typeArguments[0];
  }
  return null;
}

function declaredStringValues(type: ts.TypeNode): string[] {
  const current = unwrapParentheses(type);
  const candidates = ts.isUnionTypeNode(current) ? current.types : [current];
  return candidates.flatMap((candidate) => {
    const value = unwrapParentheses(candidate);
    return ts.isLiteralTypeNode(value) && ts.isStringLiteral(value.literal)
      ? [value.literal.text]
      : [];
  });
}

function checkSchemaNode(
  schema: JsonSchema,
  declarationType: ts.TypeNode,
  path: string,
): void {
  if (schema.enum) {
    const expected = schema.enum.filter(
      (value): value is string => typeof value === "string",
    );
    expect(
      declaredStringValues(declarationType).sort(),
      `generated enum differs at schema path ${path}`,
    ).toEqual([...expected].sort());
  }

  if (schema.items) {
    const element = arrayElement(declarationType);
    expect(
      element,
      `generated declaration is not an array at schema path ${path}`,
    ).not.toBeNull();
    checkSchemaNode(schema.items, element!, `${path}[]`);
  }

  if (schema.properties) {
    const object = unwrapParentheses(declarationType);
    expect(
      ts.isTypeLiteralNode(object),
      `generated declaration is not an object at schema path ${path}`,
    ).toBe(true);
    checkSchemaProperties(
      schema,
      (object as ts.TypeLiteralNode).members,
      path,
    );
  }
}

function checkSchemaProperties(
  schema: JsonSchema,
  members: ts.NodeArray<ts.TypeElement>,
  path: string,
): void {
  for (const [name, child] of Object.entries(schema.properties ?? {})) {
    const property = propertyAt(members, name, path);
    expect(
      property.type,
      `generated declaration has no type at schema path ${path}.${name}`,
    ).toBeDefined();
    checkSchemaNode(child, property.type!, `${path}.${name}`);
  }
}

function declarationInterfaceName(
  toolName: string,
  direction: "Input" | "Output",
): string {
  const base = toolName
    .split("_")
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join("");
  return `${base}${direction}`;
}

function tool(name: string) {
  const found = tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`tools.json has no ${name} tool`);
  return found;
}

describe("sidekick tools.json contract", () => {
  it("keeps every generated declaration path aligned with its tool schema", () => {
    for (const entry of tools) {
      for (const [direction, schema] of [
        ["Input", entry.inputSchema],
        ["Output", entry.outputSchema],
      ] as const) {
        const interfaceName = declarationInterfaceName(entry.name, direction);
        checkSchemaProperties(
          schema,
          interfaceMembers(interfaceName),
          `${entry.name}.${direction.toLowerCase()}`,
        );
      }
    }
  });

  it("declares exactly the three read tools", () => {
    expect(tools.map((entry) => entry.name)).toEqual([
      "catalog_overview",
      "lookup_sku",
      "get_sku_recommendation",
    ]);
  });

  it("declares every status get_sku_recommendation can emit", () => {
    expect(
      tool("get_sku_recommendation").outputSchema.properties.status.enum,
    ).toEqual([
      "ok",
      "stale",
      "insufficient_data",
      "ambiguous_scope",
      "unavailable",
      "temporarily_unavailable",
    ]);
  });

  it("declares every tool-level and recommendation refusal reason", () => {
    // tied_scope_labels was added rather than folded into ambiguous_scope: a
    // tie is the one unproven scope the merchant can answer directly, because
    // the warning names the store's own labels that tied. A reason the app can
    // emit but the schema omits teaches the model to ignore it.
    expect(
      tool("get_sku_recommendation").outputSchema.properties.reason?.enum,
    ).toEqual([
      "ambiguous_scope",
      "tied_scope_labels",
      "unsupported_variant",
      "no_supported_pattern",
      "namespace_exhausted",
      "access_unavailable",
    ]);
    // Neither read path can fail to prove a recommendation scope, but every
    // tool can return the shared neutral access refusal.
    for (const name of ["catalog_overview", "lookup_sku"]) {
      const properties = tool(name).outputSchema.properties;
      expect(properties.status.enum).not.toContain("ambiguous_scope");
      expect(properties.status.enum).toContain("unavailable");
      expect(properties.reason?.enum).toEqual(["access_unavailable"]);
    }
  });

  it("declares which population the sample was drawn from", () => {
    // catalog_rows_considered changed meaning when retrieval became
    // request-targeted: it now counts distinct SKUs in the SELECTED CATEGORY
    // when there is one. Without this field the model reads a category sample
    // as a catalog sample and cannot tell the difference.
    expect(
      tool("get_sku_recommendation").outputSchema.properties.sample_scope?.enum,
    ).toEqual(["category", "catalog"]);
  });

  it("declares the store's own categories a no-match refusal offers back", () => {
    // ambiguous_scope used to name nothing the merchant could act on, so the
    // model asked "which category?" of a merchant who was never told what the
    // categories were. The labels ride along with that refusal now, and a field
    // the schema does not declare is a field the model is taught to ignore.
    const properties = tool("get_sku_recommendation").outputSchema
      .properties as Record<string, JsonSchema>;
    expect(properties.store_categories?.type).toBe("array");
    expect(properties.store_categories?.items?.type).toBe("string");
    expect(properties.store_categories_truncated?.type).toBe("boolean");
    // Present only on that refusal, so neither field may be required.
    const required = (
      tool("get_sku_recommendation").outputSchema as { required?: string[] }
    ).required;
    expect(required).toEqual(["status"]);
  });

  it("no longer advertises an unsupported variant basis", () => {
    // An unsupported variant is a refusal now, so no returned rule can carry
    // that basis.
    expect(
      tool("get_sku_recommendation").outputSchema.properties.recommendation
        ?.properties.rule.properties.variantBasis.enum,
    ).toEqual(["exact_catalog_match", "catalog_default"]);
  });
});
