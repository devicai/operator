import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { TerminalGateway } from './terminal.gateway';

const key = randomBytes(32).toString('hex');

function session(headers: Record<string, string | undefined>, required = false) {
  const client = Object.assign(new EventEmitter(), {
    close: jest.fn(),
    send: jest.fn(),
    readyState: WebSocket.OPEN,
  });
  const config = {
    auth: { enabled: true, strategy: 'api-key', apiKeys: [{ key }] },
    extensions: {
      properties: [{ name: 'tenant', headerName: 'X-Tenant', required }],
    },
  };
  const registry = { get: jest.fn(async () => 'sandbox-box') };
  const repository = {
    findOne: jest.fn(async (_query, scope) =>
      scope.tenant === 'owner'
        ? { name: 'sandbox-box', status: 'running' }
        : null,
    ),
  };
  const runtime = {
    get: jest.fn(async () => ({
      status: 'running',
      connect: async () => ({ openShell: async () => ({}) }),
    })),
  };
  const gateway = new TerminalGateway(
    registry as any,
    config as any,
    repository as any,
    runtime as any,
  );
  gateway.handleConnection(client as any, { headers } as any);
  return {
    client,
    repository,
    runtime,
    close: () => gateway.handleDisconnect(client as any),
  };
}

describe('terminal authentication', () => {
  it('requires API credentials and any configured scope before accepting messages', () => {
    for (const headers of [
      {},
      { 'x-api-key': randomBytes(32).toString('hex') },
      { 'x-api-key': key },
    ]) {
      const sessionState = session(headers, true);
      expect(sessionState.client.close).toHaveBeenCalledWith(
        1008,
        expect.any(String),
      );
      expect(sessionState.client.listenerCount('message')).toBe(0);
      sessionState.close();
    }
  });

  it.each(['owner', 'other'])(
    'checks the %s tenant on attach',
    async (tenant) => {
      const { client, repository, runtime, close } = session(
        {
          authorization: 'Bearer ' + key,
          'x-tenant': tenant,
        },
        true,
      );
      try {
        client.emit(
          'message',
          JSON.stringify({ type: 'attach', sandboxId: 'box' }),
        );
        await new Promise((resolve) => setImmediate(resolve));
        expect(repository.findOne).toHaveBeenCalledWith(
          { sandboxId: 'box' },
          { tenant },
        );
        expect(runtime.get).toHaveBeenCalledTimes(tenant === 'owner' ? 1 : 0);
        expect(JSON.parse(client.send.mock.calls[0][0]).type).toBe(
          tenant === 'owner' ? 'attached' : 'error',
        );
      } finally {
        close();
      }
    },
  );
});
