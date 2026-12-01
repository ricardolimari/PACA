import * as http from 'node:http';
import * as https from 'node:https';

export interface AgentHttpResult {
  status: number;
  body: string;
  ms: number;
}

/** GET simples ao agente (teste de conexão), com token e tempo limite. */
export function agentGet(
  origin: string,
  path: string,
  token: string,
  actor: string,
  timeoutMs = 8000,
): Promise<AgentHttpResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const url = new URL(origin + path);
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          'x-paca-actor': actor,
          accept: 'application/json',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf-8'),
            ms: Date.now() - started,
          }),
        );
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () =>
      req.destroy(
        new Error(`sem resposta em ${Math.round(timeoutMs / 1000)} s`),
      ),
    );
    req.on('error', reject);
    req.end();
  });
}
