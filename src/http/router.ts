import { ParsedRequest } from './parser';
import { buildResponse } from './responseWriter';

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

type Handler = (req: ParsedRequest) => HttpResponse;

export class Router {
  private routes: Map<string, Map<string, Handler>> = new Map();

  add(method: string, path: string, handler: Handler): void {
    const m = method.toUpperCase();
    if (!this.routes.has(path)) this.routes.set(path, new Map());
    this.routes.get(path)!.set(m, handler);
  }

  handle(req: ParsedRequest): HttpResponse {
    const byPath = this.routes.get(req.path);
    if (!byPath) {
      return {
        status: 404,
        headers: { 'Content-Type': 'text/plain' },
        body: Buffer.from('Not Found\r\n'),
      };
    }

    const handler = byPath.get(req.method.toUpperCase());
    if (!handler) {
      return {
        status: 405,
        headers: { 'Content-Type': 'text/plain', 'Allow': [...byPath.keys()].join(', ') },
        body: Buffer.from('Method Not Allowed\r\n'),
      };
    }

    return handler(req);
  }
}

// Default demo routes for the standalone HTTP server mode.
export function createDefaultRouter(): Router {
  const router = new Router();

  // GET / → greeting
  router.add('GET', '/', (_req) => ({
    status: 200,
    headers: { 'Content-Type': 'text/plain' },
    body: Buffer.from('Hello from raw HTTP server\r\n'),
  }));

  // GET /echo → echo the request body back
  router.add('GET', '/echo', (req) => ({
    status: 200,
    headers: { 'Content-Type': 'application/octet-stream' },
    body: req.body,
  }));

  // POST /echo → echo the request body back
  router.add('POST', '/echo', (req) => ({
    status: 200,
    headers: { 'Content-Type': 'application/octet-stream' },
    body: req.body,
  }));

  // GET /headers → return received headers as JSON
  router.add('GET', '/headers', (req) => {
    const obj: Record<string, string> = {};
    req.headers.forEach((v, k) => { obj[k] = v; });
    const body = Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8');
    return {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body,
    };
  });

  return router;
}
