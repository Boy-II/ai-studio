import type { AddressInfo } from 'node:net';
import { createApi, createHttpServer, type ApiApp } from '../src/app.ts';

export interface TestServer {
  baseUrl: string;
  api: ApiApp;
  close(): Promise<void>;
}

export async function startTestServer(options: { dbPath?: string; maxBodyBytes?: number } = {}): Promise<TestServer> {
  const api = createApi(options);
  const server = createHttpServer(api);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    api,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      api.close();
    }
  };
}

export interface ApiResponse {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

export async function request(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  options: { rawBody?: string; headers?: Record<string, string> } = {}
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  let payload: string | undefined;
  if (options.rawBody !== undefined) {
    payload = options.rawBody;
    headers['Content-Type'] ??= 'application/json';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['Content-Type'] ??= 'application/json';
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: payload
  });
  const text = await response.text();
  let json: any = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, headers: response.headers, text, json };
}

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function assertSnakeCaseKeys(value: unknown, path = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSnakeCaseKeys(item, `${path}[${index}]`));
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      if (!/^[a-z][a-z0-9_]*$/.test(key)) {
        throw new Error(`Non snake_case key '${key}' at ${path}`);
      }
      assertSnakeCaseKeys(child, `${path}.${key}`);
    }
  }
}
