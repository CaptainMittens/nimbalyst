import type { CallToolRequest, CallToolResult, JsonSchemaType, ListToolsResult } from "@modelcontextprotocol/server";
import { addFormats, Ajv, AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import { MCP_PROXY_TOOL_NAMES } from "@nimbalyst/runtime/ai/server";

export const proxyToolSchemas = [
  {
    name: MCP_PROXY_TOOL_NAMES.SEARCH,
    description: "Find Nimbalyst tools by name or keywords and return their input schemas.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
  {
    name: MCP_PROXY_TOOL_NAMES.CALL,
    description: "Run a discovered Nimbalyst tool. Encode its arguments as a JSON object string.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, arguments_json: { type: "string" } }, required: ["name", "arguments_json"] },
  },
];

export function searchProxyCatalog<T extends { name: string; description?: string }>(tools: T[], query: string): T[] {
  const term = query.trim().toLowerCase();
  if (!term) return [];
  const exact = tools.find(tool => tool.name.toLowerCase() === term);
  if (exact) return [exact];
  const words = term.split(/[\s_]+/).filter(Boolean);
  return tools.filter(tool => {
    const text = (tool.name + " " + (tool.description ?? "")).toLowerCase();
    return words.length > 0 && words.every(word => text.includes(word));
  }).sort((a, b) => Number(b.name.toLowerCase().includes(term)) - Number(a.name.toLowerCase().includes(term))).slice(0, 5);
}

// The rules of SDK v1. The v2 default throws on schemas that extensions already
// ship: a draft-04 `$schema`, or `items` as an array.
function createSchemaValidator(): AjvJsonSchemaValidator {
  const ajv = new Ajv({ strict: false, validateFormats: true, validateSchema: false, allErrors: true });
  addFormats(ajv);
  return new AjvJsonSchemaValidator(ajv);
}

// Static tool schemas share their validator. Session-specific schemas can be
// collected with their compiled validator when the tool list changes.
const validators = new WeakMap<JsonSchemaType, ReturnType<AjvJsonSchemaValidator["getValidator"]>>();
export function validateProxyArguments(schema: JsonSchemaType, args: Record<string, unknown>) {
  let validate = validators.get(schema);
  if (!validate) {
    validate = createSchemaValidator().getValidator(schema);
    validators.set(schema, validate);
  }
  return validate(args);
}

// The development server installs its handlers only during its listening lifetime.
// Keeping the binding here avoids initializing development services for ordinary MCP clients.
export interface ExtensionDevToolHandlers {
  list(): Promise<ListToolsResult>;
  call(request: CallToolRequest): Promise<CallToolResult>;
}

export let activeExtensionDevTools: ((workspacePath: string | undefined) => ExtensionDevToolHandlers) | undefined;

export function setActiveExtensionDevTools(factory: typeof activeExtensionDevTools): void {
  activeExtensionDevTools = factory;
}
