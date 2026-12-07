/** mark_due_item: a local setting (no Moodle call), audited with its key and state. */

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import type { ServiceContext } from '../../src/core/context';
import { buildMcpServer } from '../../src/core/mcp/server';
import { makeFakeContext } from '../helpers/fake-context';

async function connect(ctx: ServiceContext) {
  const server = buildMcpServer(ctx);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const textOf = (r: { content?: unknown }) => (r.content as Array<{ text?: string }>)[0]?.text ?? '';

describe('mark_due_item', () => {
  it('is a read-scope local setting that names where keys come from and when to use it', async () => {
    const client = await connect(makeFakeContext({ scopes: ['moodle:read'] }).ctx);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'mark_due_item');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(tool?.description).toContain('get_due_items');
    expect(tool?.description).toMatch(/forum posts are already detected/);
    expect(tool?.inputSchema.required).toEqual(['item_key', 'state']);
  });

  it('saves, clears and audits a mark without calling Moodle', async () => {
    const f = makeFakeContext({ scopes: ['moodle:read'] });
    const client = await connect(f.ctx);
    const done = await client.callTool({ name: 'mark_due_item', arguments: { item_key: 'cm:5001', state: 'done' } });
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent).toEqual({ key: 'cm:5001', state: 'done' });
    expect(textOf(done)).toContain('Marked done');
    expect([...f.state.dueMarks.values()]).toMatchObject([{ userId: f.ctx.user.id, key: 'cm:5001', state: 'done' }]);

    const cleared = await client.callTool({
      name: 'mark_due_item',
      arguments: { item_key: 'cm:5001', state: 'clear' },
    });
    expect(cleared.structuredContent).toEqual({ key: 'cm:5001', state: null });
    expect(f.state.dueMarks.size).toBe(0);
    expect(f.api.calls).toEqual([]);

    await Promise.all(f.deferred);
    const audit = f.state.audit.map((a) => [a.action, a.actor, a.detail]);
    expect(audit).toHaveLength(4);
    expect(audit).toEqual(
      expect.arrayContaining([
        ['settings:due_mark', 'mcp:Test', { key: 'cm:5001', state: 'done' }],
        ['tool:mark_due_item', 'mcp:Test', { item_key: 'cm:5001', state: 'done' }],
        ['settings:due_mark', 'mcp:Test', { key: 'cm:5001', state: null }],
        ['tool:mark_due_item', 'mcp:Test', { item_key: 'cm:5001', state: 'clear' }],
      ]),
    );
  });

  it('rejects a key that is not a due item key', async () => {
    const f = makeFakeContext({ scopes: ['moodle:read'] });
    const client = await connect(f.ctx);
    const r = await client.callTool({ name: 'mark_due_item', arguments: { item_key: 'Report 3', state: 'done' } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('due item key');
    expect(f.state.dueMarks.size).toBe(0);
  });
});
