import { Pool, type PoolClient, type PoolConfig, type QueryResult, type QueryResultRow } from 'pg';

export type Queryable = Pool | PoolClient;

export const PG_SCHEMA_CONTRACT = 'p0/data 79d4629 seven migrations 0000-0006 (public schema)';

export function createDatabasePool(config: PoolConfig): Pool {
  return new Pool(config);
}

export function requireDatabaseUrl(value: string | undefined): string {
  const url = value?.trim();
  if (!url) {
    throw new Error(
      'DATABASE_URL is required: this server uses PostgreSQL only (no SQLite fallback). ' +
        'Point it at a dedicated application database created with p0/data 79d4629 migrations 0000-0006.'
    );
  }
  return url;
}

export async function withTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original failure.
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function queryRows<T extends QueryResultRow>(
  db: Queryable,
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  const result: QueryResult<T> = await db.query<T>(sql, params);
  return result.rows;
}

export async function queryOne<T extends QueryResultRow>(
  db: Queryable,
  sql: string,
  params: unknown[] = []
): Promise<T | undefined> {
  const rows = await queryRows<T>(db, sql, params);
  return rows[0];
}

export function toIsoTimestamp(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp value from PostgreSQL: ${String(value)}`);
  }
  return date.toISOString();
}

export function countFromRow(row: { count?: number | string } | undefined): number {
  if (!row || row.count === undefined) return 0;
  return Number(row.count);
}
