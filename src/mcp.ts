import fs from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';
import { SuiteRunner } from './runner/suiteRunner.js';
import type { RunnerOptions } from './runner/types.js';
import type { HttpMethod, TestCase, TestSpecification } from './spec/types.js';
import { validateSpecification } from './spec/validator.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const SERVER_INFO = {
  name: 'api-contract-tester',
  version: '0.3.0',
};

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export const MCP_TOOLS = [
  {
    name: 'validate_contract_spec',
    description:
      'Validate an API Contract Tester JSON specification (from specPath or inline spec object) without sending network requests.',
    inputSchema: {
      type: 'object',
      properties: {
        specPath: {
          type: 'string',
          description: 'Path to a contract test specification JSON file.',
        },
        spec: {
          type: 'object',
          description: 'Inline TestSpecification JSON object to validate directly.',
        },
      },
    },
  },
  {
    name: 'import_openapi_spec',
    description:
      'Generate an API Contract Tester TestSpecification JSON suite from an OpenAPI 3.x YAML/JSON file or inline string.',
    inputSchema: {
      type: 'object',
      properties: {
        openapiPath: {
          type: 'string',
          description: 'Path to OpenAPI 3.x YAML or JSON file.',
        },
        openapiContent: {
          type: 'string',
          description: 'Raw OpenAPI 3.x YAML or JSON content.',
        },
        baseUrl: {
          type: 'string',
          description: 'Override baseUrl in generated specification.',
        },
        name: {
          type: 'string',
          description: 'Test suite name override.',
        },
      },
    },
  },
  {
    name: 'run_contract_suite',
    description:
      'Execute or dry-run an API Contract Tester suite against a target base URL (supports SSRF protection and dry-run cURL previews).',
    inputSchema: {
      type: 'object',
      properties: {
        specPath: {
          type: 'string',
          description: 'Path to JSON contract test specification file.',
        },
        spec: {
          type: 'object',
          description: 'Inline TestSpecification object.',
        },
        baseUrl: {
          type: 'string',
          description: 'Target API base URL (overrides spec.config.baseUrl).',
        },
        allowDestructive: {
          type: 'boolean',
          description: 'Allow POST/PUT/PATCH/DELETE methods (default false unless set).',
        },
        blockPrivateNetworks: {
          type: 'boolean',
          description: 'Block loopback/RFC1918/metadata targets via SSRF shield.',
        },
        dryRun: {
          type: 'boolean',
          description: 'Return cURL command previews without executing network calls.',
        },
        filter: {
          type: 'string',
          description: 'Regex or substring filter for test IDs/names.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Per-request timeout in milliseconds.',
        },
      },
    },
  },
] as const;

interface OpenApiDocLike {
  openapi?: string;
  swagger?: string;
  info?: { title?: string; description?: string };
  servers?: Array<{ url: string }>;
  paths?: Record<string, Record<string, Record<string, unknown>>>;
}

function buildSpecFromOpenApi(
  rawContent: string,
  options: { baseUrl?: string; name?: string },
): TestSpecification {
  const doc = yaml.parse(rawContent) as OpenApiDocLike;
  if (!doc || typeof doc !== 'object' || (!doc.openapi && !doc.swagger)) {
    throw new Error('Invalid OpenAPI specification: missing "openapi" or "swagger" version.');
  }
  const suiteName = options.name ?? doc.info?.title ?? 'Imported OpenAPI Contract Tests';
  const baseUrl = options.baseUrl ?? doc.servers?.[0]?.url ?? 'http://127.0.0.1:3000';
  const supported = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
  const tests: TestCase[] = [];
  const usedIds = new Set<string>();

  for (const [rawPath, pathItem] of Object.entries(doc.paths ?? {})) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    for (const [methodKey, op] of Object.entries(pathItem)) {
      const lower = methodKey.toLowerCase();
      if (!supported.has(lower)) continue;
      const method = lower.toUpperCase() as HttpMethod;
      const opId = typeof op.operationId === 'string' ? op.operationId : undefined;
      let baseId = opId
        ? opId.replace(/[^a-zA-Z0-9_-]/g, '_')
        : `${lower}-${rawPath
            .replace(/[^a-zA-Z0-9]/g, '-')
            .replace(/-+/g, '-')
            .replace(/^-|-$/g, '')}`;
      if (!baseId || baseId === lower) baseId = `${lower}-test`;
      let testId = baseId;
      let idx = 1;
      while (usedIds.has(testId)) testId = `${baseId}-${idx++}`;
      usedIds.add(testId);

      const convertedPath = rawPath.replace(/\{([^}]+)\}/g, '${$1}');
      tests.push({
        id: testId,
        name: (typeof op.summary === 'string' && op.summary) || `${method} ${rawPath}`,
        description: typeof op.description === 'string' ? op.description : undefined,
        request: {
          method,
          path: convertedPath.startsWith('/') ? convertedPath : `/${convertedPath}`,
        },
        expect: { status: 200 },
      });
    }
  }
  if (tests.length === 0) {
    throw new Error('No supported HTTP operations found in OpenAPI document.');
  }
  return {
    version: '1.0.0',
    name: suiteName,
    description: doc.info?.description,
    config: { baseUrl, allowDestructive: true },
    tests,
  };
}

function loadSpecInput(args: Record<string, unknown>): unknown {
  if (args.spec && typeof args.spec === 'object') {
    return args.spec;
  }
  if (typeof args.specPath === 'string' && args.specPath.trim()) {
    const resolved = path.resolve(process.cwd(), args.specPath.trim());
    return JSON.parse(fs.readFileSync(resolved, 'utf-8')) as unknown;
  }
  throw new Error('Provide either "specPath" or inline "spec" object.');
}

async function executeTool(
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; content: Array<{ type: 'text'; text: string }> }> {
  if (toolName === 'validate_contract_spec') {
    const raw = loadSpecInput(args);
    const result = validateSpecification(raw);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              valid: result.valid,
              name: result.spec?.name ?? null,
              version: result.spec?.version ?? null,
              testCount: result.spec?.tests.length ?? 0,
              errors: result.errors,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  if (toolName === 'import_openapi_spec') {
    let rawContent = typeof args.openapiContent === 'string' ? args.openapiContent : '';
    if (!rawContent && typeof args.openapiPath === 'string' && args.openapiPath.trim()) {
      const resolved = path.resolve(process.cwd(), args.openapiPath.trim());
      rawContent = fs.readFileSync(resolved, 'utf-8');
    }
    if (!rawContent.trim()) {
      throw new Error('Provide either "openapiPath" or "openapiContent".');
    }
    const spec = buildSpecFromOpenApi(rawContent, {
      baseUrl: typeof args.baseUrl === 'string' ? args.baseUrl : undefined,
      name: typeof args.name === 'string' ? args.name : undefined,
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(spec, null, 2) }],
    };
  }

  if (toolName === 'run_contract_suite') {
    const raw = loadSpecInput(args);
    const validation = validateSpecification(raw);
    if (!validation.valid || !validation.spec) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({ valid: false, errors: validation.errors }, null, 2),
          },
        ],
      };
    }
    const spec = validation.spec;
    const baseUrl = (typeof args.baseUrl === 'string' && args.baseUrl) || spec.config?.baseUrl;
    if (!baseUrl) {
      throw new Error('Missing baseUrl in arguments and spec.config.baseUrl.');
    }
    const runnerOptions: RunnerOptions = {
      baseUrl,
      allowDestructive:
        typeof args.allowDestructive === 'boolean' ? args.allowDestructive : undefined,
      blockPrivateNetworks:
        typeof args.blockPrivateNetworks === 'boolean' ? args.blockPrivateNetworks : undefined,
      dryRun: typeof args.dryRun === 'boolean' ? args.dryRun : undefined,
      filter: typeof args.filter === 'string' ? args.filter : undefined,
      timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
      env: process.env,
    };
    const runner = new SuiteRunner();
    const summary = await runner.runSuite(spec, runnerOptions);
    return {
      content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
    };
  }

  throw new Error(`Unknown tool: ${toolName}`);
}

export async function handleMcpRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
  const { id, method, params } = req;

  if (method === 'notifications/initialized' || method === '$/cancelRequest') {
    return null;
  }
  const rpcId = id ?? null;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: rpcId,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }
  if (method === 'ping') {
    return { jsonrpc: '2.0', id: rpcId, result: {} };
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id: rpcId, result: { tools: MCP_TOOLS } };
  }
  if (method === 'tools/call') {
    const toolName = String(params?.name ?? '');
    const args = (params?.arguments ?? {}) as Record<string, unknown>;
    try {
      const result = await executeTool(toolName, args);
      return { jsonrpc: '2.0', id: rpcId, result };
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Unknown tool:')) {
        return { jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: err.message } };
      }
      return {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      };
    }
  }

  if (id === undefined) return null;
  return {
    jsonrpc: '2.0',
    id: rpcId,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

export function startMcpServer(): void {
  let buffer = Buffer.alloc(0);

  const dispatchMessage = (rawJson: string): void => {
    try {
      const req = JSON.parse(rawJson) as JsonRpcRequest;
      void handleMcpRequest(req).then((res) => {
        if (res) {
          process.stdout.write(`${JSON.stringify(res)}\n`);
        }
      });
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
      );
    }
  };

  process.stdin.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      const asText = buffer.toString('utf-8');
      if (asText.startsWith('Content-Length:')) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const altEnd = headerEnd === -1 ? buffer.indexOf('\n\n') : headerEnd;
        const sepLen = headerEnd !== -1 ? 4 : 2;
        if (altEnd === -1) break;
        const header = buffer.subarray(0, altEnd).toString('utf-8');
        const match = /Content-Length:\s*(\d+)/i.exec(header);
        if (!match?.[1]) {
          buffer = buffer.subarray(altEnd + sepLen);
          continue;
        }
        const length = parseInt(match[1], 10);
        const total = altEnd + sepLen + length;
        if (buffer.length < total) break;
        const body = buffer.subarray(altEnd + sepLen, total).toString('utf-8');
        buffer = buffer.subarray(total);
        dispatchMessage(body);
      } else {
        const nlIdx = buffer.indexOf('\n');
        if (nlIdx === -1) break;
        const line = buffer.subarray(0, nlIdx).toString('utf-8').trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (line) dispatchMessage(line);
      }
    }
  });
}
