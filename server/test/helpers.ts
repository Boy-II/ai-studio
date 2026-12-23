import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Client, type PoolConfig } from 'pg';
import { createApi, createHttpServer, type ApiApp } from '../src/app.ts';

export interface TestServer {
  baseUrl: string;
  api: ApiApp;
  databaseConfig: PoolConfig;
  close(): Promise<void>;
}

export interface TestDatabase {
  databaseConfig: PoolConfig;
  conninfo: string;
  dbName: string;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set. Run tests through "npm test" (test/run-tests.ts) so an isolated disposable PostgreSQL cluster is created.`
    );
  }
  return value;
}

function runOrThrow(command: string, args: string[]): { stdout: string; stderr: string } {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (status ${result.status}):\n${result.stdout ?? ''}\n${result.stderr ?? ''}`
    );
  }
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const host = requiredEnv('AI_STUDIO_TEST_PGHOST');
  const port = Number(requiredEnv('AI_STUDIO_TEST_PGPORT'));
  const user = requiredEnv('AI_STUDIO_TEST_PGUSER');
  const dbDir = requiredEnv('AI_STUDIO_TEST_P0_DATA_DB_DIR');
  const dbName = `ai_studio_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

  const admin = new Client({ host, port, user, database: 'postgres' });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${dbName}`);
  } finally {
    await admin.end();
  }

  const conninfo = `host=${host} port=${port} user=${user} dbname=${dbName}`;
  runOrThrow('bash', [join(dbDir, 'scripts', 'migrate.sh'), 'up', conninfo]);
  runOrThrow('psql', [
    conninfo,
    '-X',
    '-v',
    'ON_ERROR_STOP=1',
    '-q',
    '-f',
    join(dbDir, 'seeds', 'test_data.sql')
  ]);

  return {
    databaseConfig: { host, port, user, database: dbName },
    conninfo,
    dbName
  };
}

export async function startTestServer(
  options: {
    databaseConfig?: PoolConfig;
    maxBodyBytes?: number;
    analysisEndpoints?: { local?: string; cloud?: string };
  } = {}
): Promise<TestServer> {
  const databaseConfig = options.databaseConfig ?? (await createTestDatabase()).databaseConfig;
  const api = createApi({
    databaseConfig,
    maxBodyBytes: options.maxBodyBytes,
    analysisEndpoints: options.analysisEndpoints
  });
  const server = createHttpServer(api);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    api,
    databaseConfig,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await api.close();
    }
  };
}

export function runPsql(conninfo: string, args: string[]): { stdout: string; stderr: string } {
  return runOrThrow('psql', [conninfo, '-X', '-v', 'ON_ERROR_STOP=1', '-q', ...args]);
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
