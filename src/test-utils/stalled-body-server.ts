import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A local HTTP server that sends a 200 status and headers, writes the first
 * bytes of a JSON body, then never finishes the body. It exercises clients
 * that must keep their timeout armed while reading the response body.
 */
export interface StalledBodyServer {
  url: string;
  close(): Promise<void>;
}

export async function startStalledBodyServer(status = 200): Promise<StalledBodyServer> {
  const open = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    req.resume();
    open.add(res);
    res.on('close', () => open.delete(res));
    res.writeHead(status, { 'content-type': 'application/json' });
    res.write('{"partial":');
    // No res.end(): the body stalls forever.
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => {
      for (const res of open) res.destroy();
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
