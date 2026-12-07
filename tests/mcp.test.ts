import { describe, expect, it } from 'vitest';
import { handleMcpRequest, MCP_PROTOCOL_VERSION, SERVER_INFO } from '../src/mcp.js';

describe('api-contract-tester MCP server', () => {
  it('handles initialize, ping, and tools/list', async () => {
    const init = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(init?.result).toEqual({
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });

    const ping = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(ping?.result).toEqual({});

    const list = await handleMcpRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const tools = (list?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual([
      'validate_contract_spec',
      'import_openapi_spec',
      'run_contract_suite',
    ]);
  });

  it('validates inline specs, imports OpenAPI, and runs dry-run suite via tools/call', async () => {
    const openapiRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'import_openapi_spec',
        arguments: {
          openapiContent: JSON.stringify({
            openapi: '3.0.3',
            info: { title: 'Sample Service' },
            servers: [{ url: 'https://api.example.com' }],
            paths: {
              '/health': {
                get: {
                  operationId: 'getHealth',
                  summary: 'Health check',
                  responses: { '200': { description: 'OK' } },
                },
              },
            },
          }),
        },
      },
    });
    const generated = JSON.parse(
      ((openapiRes?.result as { content: Array<{ text: string }> }).content[0] as { text: string })
        .text,
    );
    expect(generated.name).toBe('Sample Service');
    expect(generated.tests).toHaveLength(1);

    const valRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'validate_contract_spec',
        arguments: { spec: generated },
      },
    });
    const valPayload = JSON.parse(
      ((valRes?.result as { content: Array<{ text: string }> }).content[0] as { text: string })
        .text,
    );
    expect(valPayload.valid).toBe(true);
    expect(valPayload.testCount).toBe(1);

    const dryRunRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'run_contract_suite',
        arguments: { spec: generated, dryRun: true },
      },
    });
    const runPayload = JSON.parse(
      ((dryRunRes?.result as { content: Array<{ text: string }> }).content[0] as { text: string })
        .text,
    );
    expect(runPayload.results[0].curlPreview).toContain('https://api.example.com/health');
  });
});
