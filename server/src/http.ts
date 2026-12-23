import type { IncomingMessage, ServerResponse } from 'node:http';
import { ApiError } from './errors.ts';

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
}

export type RouteHandler = (context: RouteContext) => void | Promise<void>;

export interface RegisteredRoute {
  method: string;
  path: string;
}

interface CompiledRoute extends RegisteredRoute {
  regex: RegExp;
  paramNames: string[];
  handler: RouteHandler;
}

const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;

function compilePath(template: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  const escaped = template
    .split('/')
    .map((segment) => {
      const match = /^\{([a-zA-Z0-9_]+)\}$/.exec(segment);
      if (match) {
        const name = match[1] as string;
        paramNames.push(name);
        return '([^/]+)';
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp(`^${escaped}$`), paramNames };
}

function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.replace(/\/+$/, '') || '/';
  }
  return pathname;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body, 'utf8').toString());
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(body);
}

export function sendNoContent(res: ServerResponse): void {
  res.statusCode = 204;
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}

export { sendJson };

function sendError(res: ServerResponse, error: ApiError, extraHeaders?: Record<string, string>): void {
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }
  sendJson(res, error.status, {
    error: {
      code: error.code,
      message: error.message,
      details: error.details
    }
  });
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buffer.byteLength;
    if (total > maxBytes) {
      throw new ApiError(413, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  if (total === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(400, 'invalid_json', 'Request body must be valid JSON');
  }
}

export class Router {
  private readonly routes: CompiledRoute[] = [];
  private readonly maxBodyBytes: number;

  constructor(maxBodyBytes: number = DEFAULT_MAX_BODY_BYTES) {
    this.maxBodyBytes = maxBodyBytes;
  }

  add(method: string, path: string, handler: RouteHandler): this {
    const upperMethod = method.toUpperCase();
    if (this.routes.some((route) => route.method === upperMethod && route.path === path)) {
      throw new Error(`Duplicate route: ${upperMethod} ${path}`);
    }
    const { regex, paramNames } = compilePath(path);
    this.routes.push({ method: upperMethod, path, regex, paramNames, handler });
    return this;
  }

  registeredRoutes(): RegisteredRoute[] {
    return this.routes.map(({ method, path }) => ({ method, path }));
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://localhost');
      const pathname = normalizePathname(url.pathname);

      const pathMatches = this.routes
        .map((route) => ({ route, match: route.regex.exec(pathname) }))
        .filter((entry): entry is { route: CompiledRoute; match: RegExpExecArray } => entry.match !== null);

      if (pathMatches.length === 0) {
        sendError(res, new ApiError(404, 'not_found', 'Route not found'));
        return;
      }

      const methodMatch = pathMatches.find((entry) => entry.route.method === method);
      if (!methodMatch) {
        const allow = [...new Set(pathMatches.map((entry) => entry.route.method))].sort().join(', ');
        sendError(
          res,
          new ApiError(405, 'method_not_allowed', `Method ${method} is not allowed for this resource`),
          { Allow: allow }
        );
        return;
      }

      const params: Record<string, string> = {};
      methodMatch.route.paramNames.forEach((name, index) => {
        const raw = methodMatch.match[index + 1] as string;
        try {
          params[name] = decodeURIComponent(raw);
        } catch {
          throw new ApiError(400, 'invalid_path_parameter', `Invalid path parameter '${name}'`);
        }
      });

      const body =
        method === 'POST' || method === 'PATCH' || method === 'PUT'
          ? await readJsonBody(req, this.maxBodyBytes)
          : undefined;

      await methodMatch.route.handler({
        req,
        res,
        params,
        query: url.searchParams,
        body
      });
    } catch (error) {
      if (error instanceof ApiError) {
        if (!res.headersSent) {
          sendError(res, error);
        } else {
          res.end();
        }
        return;
      }
      console.error('[ai-studio] unhandled request error:', error);
      if (!res.headersSent) {
        sendError(res, new ApiError(500, 'internal_error', 'Internal server error'));
      } else {
        res.end();
      }
    }
  }
}
