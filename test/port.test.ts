import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, test } from 'node:test';
import { isGuysAt, pickPort, portFree } from '../src/server/port.js';

const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

function listen(handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void): Promise<number> {
  return new Promise((resolvePromise) => {
    const server = createServer(handler);
    servers.push(server);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolvePromise(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
}

test('端口：空闲就原样用，不折腾', async () => {
  const free = await listen((_req, res) => res.end('x'));
  const s = servers.pop();
  await new Promise((r) => s!.close(r));
  const picked = await pickPort({ host: '127.0.0.1', port: free, token: 't' });
  assert.equal(picked.port, free);
  assert.equal(picked.existing, false);
});

test('端口：上面已经有一个带同令牌的 Guys，就复用而不是再起一个', async () => {
  const port = await listen((req, res) => {
    if (req.headers.authorization === 'Bearer secret' && req.url === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ provider: 'deepseek', tasks: 0 }));
      return;
    }
    res.writeHead(401).end();
  });
  const same = await pickPort({ host: '127.0.0.1', port, token: 'secret' });
  assert.equal(same.port, port);
  assert.equal(same.existing, true);
});

test('端口：被别的程序占着就顺延，且令牌不对不算自己人', async () => {
  const port = await listen((_req, res) => res.writeHead(200).end(JSON.stringify({ hello: 'not-guys' })));
  assert.equal(await portFree(port, '127.0.0.1'), false);
  assert.equal(await isGuysAt(port, 'secret'), false, '返回体里没有 provider 就不当作 Guys');
  const picked = await pickPort({ host: '127.0.0.1', port, token: 'secret' });
  assert.notEqual(picked.port, port);
  assert.equal(picked.port, port + 1);
  assert.equal(picked.existing, false);
});
