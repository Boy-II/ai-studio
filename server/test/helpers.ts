import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Pool, type PoolConfig } from 'pg';
import { createApi, createHttpServer, type ApiApp } from '../src/app.ts';

export interface TestServer {
  baseUrl: string;
  api: ApiApp;
  databaseConfig: PoolConfig;
  /** Migration-owner role pool for test-only fixture/setup/cleanup SQL (never used by API). */
  adminDb: Pool;
  close(): Promise<void>;
}

export interface TestDatabase {
  /** Least-privilege application role config used by API tests. */
  databaseConfig: PoolConfig;
  /** Application-role psql conninfo. */
  conninfo: string;
  /** Cluster admin (superuser) conninfo for SQL-level A suites/DDL probes. */
  adminConninfo: string;
  /** Migration owner role conninfo (ai_studio_owner, set via startup options). */
  ownerConninfo: string;
  /** Controlled deployment-style approver login config (member of ai_studio_approver). */
  approverConfig: PoolConfig;
  dbName: string;
  appRole: string;
  ownerRole: string;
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

function runOrThrow(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv } = {}
): { stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: options.env ?? process.env
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (status ${result.status}):\n${result.stdout ?? ''}\n${result.stderr ?? ''}`
    );
  }
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export function testRoles(): {
  adminRole: string;
  ownerRole: string;
  appRole: string;
  approverRole: string;
  approverLogin: string;
} {
  return {
    adminRole: process.env.AI_STUDIO_TEST_PGUSER ?? 'postgres',
    ownerRole: process.env.AI_STUDIO_TEST_OWNER_ROLE ?? 'ai_studio_owner',
    appRole: process.env.AI_STUDIO_TEST_APP_ROLE ?? 'ai_studio_app',
    approverRole: process.env.AI_STUDIO_TEST_APPROVER_ROLE ?? 'ai_studio_approver',
    approverLogin: process.env.AI_STUDIO_TEST_APPROVER_LOGIN ?? 'ai_studio_approver_test'
  };
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withFileLock<T>(lockPath: string, work: () => T): T {
  const deadline = Date.now() + 30000;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for provisioning lock ${lockPath}`);
      }
      sleepSync(25);
    }
  }
  try {
    return work();
  } finally {
    closeSync(fd);
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore cleanup race
    }
  }
}

export interface ProvisioningSqlPaths {
  rolesSql: string;
  grantsSql: string;
  source: 'official-p0-data' | 'temp-b-equivalent';
}

/**
 * Prefer A's authoritative db/provisioning/{roles,grants}.sql when present in the
 * pinned p0-data archive (or via AI_STUDIO_PROVISIONING_DIR). Until A's commit
 * lands, fall back to B's temporary equivalents mirroring the DBA contract
 * (ai_studio_owner / ai_studio_app / ai_studio_approver + exact grants).
 */
export function resolveProvisioningSql(
  dbDir: string,
  testDir: string,
  overrideDir: string | undefined = process.env.AI_STUDIO_PROVISIONING_DIR
): ProvisioningSqlPaths {
  const provisioningDir = overrideDir ?? join(dbDir, 'provisioning');
  const officialRoles = join(provisioningDir, 'roles.sql');
  const officialGrants = join(provisioningDir, 'grants.sql');
  if (existsSync(officialRoles) && existsSync(officialGrants)) {
    return { rolesSql: officialRoles, grantsSql: officialGrants, source: 'official-p0-data' };
  }
  return {
    rolesSql: join(testDir, 'provisioning-roles.temp.sql'),
    grantsSql: join(testDir, 'provisioning-grants.temp.sql'),
    source: 'temp-b-equivalent'
  };
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const host = requiredEnv('AI_STUDIO_TEST_PGHOST');
  const port = Number(requiredEnv('AI_STUDIO_TEST_PGPORT'));
  const { adminRole, ownerRole, appRole, approverLogin } = testRoles();
  const dbDir = requiredEnv('AI_STUDIO_TEST_P0_DATA_DB_DIR');
  const dbName = `ai_studio_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const testDir = fileURLToPath(new URL('.', import.meta.url));
  const provisioning = resolveProvisioningSql(dbDir, testDir);

  // G blocker 5 + DBA contract: owner owns public objects and runs migrate;
  // app is least-privilege (no DDL/approval/reject/TRUNCATE); approver is NOLOGIN.
  const admin = new Client({ host, port, user: adminRole, database: 'postgres' });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${dbName} OWNER ${ownerRole}`);
  } finally {
    await admin.end();
  }

  const adminConninfo = `host=${host} port=${port} user=${adminRole} dbname=${dbName}`;
  // ai_studio_owner is NOLOGIN (migration owner); run psql/tests in that role
  // via libpq startup options while session_user remains the cluster admin.
  const ownerConninfo = `${adminConninfo} options='-c role=${ownerRole}'`;
  const appConninfo = `host=${host} port=${port} user=${appRole} dbname=${dbName}`;

  const psqlFile = (conninfo: string, file: string): void => {
    runOrThrow('psql', [conninfo, '-X', '-v', 'ON_ERROR_STOP=1', '-q', '-f', file]);
  };
  // roles.sql is idempotent; normalize this fresh DB ownership/schema owner and
  // grants before migrations. It also contains cluster-wide ALTER ROLE / REVOKE
  // membership statements, so serialize it across parallel test file processes
  // to avoid "tuple concurrently updated" on pg_authid.
  withFileLock(join(tmpdir(), `ai-studio-p0-provisioning-${port}.lock`), () => {
    psqlFile(adminConninfo, provisioning.rolesSql);
  });

  // Migrations and deterministic fixtures run as ai_studio_owner, never as app.
  runOrThrow('bash', [join(dbDir, 'scripts', 'migrate.sh'), 'up', ownerConninfo]);
  runOrThrow('psql', [
    ownerConninfo,
    '-X',
    '-v',
    'ON_ERROR_STOP=1',
    '-q',
    '-f',
    join(dbDir, 'seeds', 'test_data.sql')
  ]);
  // Apply post-migration least-privilege grants (official grants.sql if pinned
  // p0-data provides it; otherwise B temp equivalent mirroring DBA contract).
  psqlFile(adminConninfo, provisioning.grantsSql);

  return {
    databaseConfig: { host, port, user: appRole, database: dbName },
    conninfo: appConninfo,
    adminConninfo,
    ownerConninfo,
    approverConfig: { host, port, user: approverLogin, database: dbName },
    dbName,
    appRole,
    ownerRole
  };
}

export async function startTestServer(
  options: {
    databaseConfig?: PoolConfig;
    maxBodyBytes?: number;
    analysisEndpoints?: { local?: string; cloud?: string };
    governanceDatabaseConfig?: PoolConfig;
    governanceDatabaseUrl?: string;
    governanceOperators?: Record<string, string>;
  } = {}
): Promise<TestServer> {
  const databaseConfig = options.databaseConfig ?? (await createTestDatabase()).databaseConfig;
  const api = createApi({
    databaseConfig,
    maxBodyBytes: options.maxBodyBytes,
    analysisEndpoints: options.analysisEndpoints,
    governanceDatabaseConfig: options.governanceDatabaseConfig,
    governanceDatabaseUrl: options.governanceDatabaseUrl,
    governanceOperators: options.governanceOperators
  });
  const { adminRole, ownerRole } = testRoles();
  // DBA contract: owner runs migrate/fixture/cleanup; app only calls API.
  const adminDb = new Pool({
    host: databaseConfig.host,
    port: databaseConfig.port,
    user: adminRole,
    database: databaseConfig.database,
    options: `-c role=${ownerRole}`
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
    adminDb,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await api.close();
      await adminDb.end();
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
