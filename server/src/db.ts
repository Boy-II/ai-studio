import { Pool, type PoolClient, type PoolConfig, type QueryResult, type QueryResultRow } from 'pg';

export type Queryable = Pool | PoolClient;

export const PG_SCHEMA_CONTRACT = 'p0/data cb03ef6 eight migrations 0000-0007 (public schema)';

export function createDatabasePool(config: PoolConfig): Pool {
  return new Pool(config);
}

export function requireDatabaseUrl(value: string | undefined): string {
  const url = value?.trim();
  if (!url) {
    throw new Error(
      'DATABASE_URL is required: this server uses PostgreSQL only (no SQLite fallback). ' +
        'Point it at a dedicated application database created with p0/data cb03ef6 migrations 0000-0007.'
    );
  }
  return url;
}

export interface RoleCheckQueryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: R[] }>;
}

/**
 * Startup guard (G blocker 5): the API must connect with a least-privilege
 * application role. Refuse to start if the current role is superuser, can
 * bypass RLS, or owns any public-schema relation/table (migration owner).
 */
export async function assertLeastPrivilegeDatabaseRole(
  db: RoleCheckQueryable
): Promise<void> {
  const result = await db.query<{
    rolname: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolcreaterole: boolean;
    rolcreatedb: boolean;
    is_owner_member: boolean;
    is_approver_member: boolean;
    can_create_public: boolean;
    owns_public_relations: boolean;
  }>(`
    SELECT r.rolname,
           r.rolsuper,
           r.rolbypassrls,
           r.rolcreaterole,
           r.rolcreatedb,
           pg_has_role(current_user, 'ai_studio_owner', 'MEMBER') AS is_owner_member,
           pg_has_role(current_user, 'ai_studio_approver', 'MEMBER') AS is_approver_member,
           has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_public,
           EXISTS (
             SELECT 1
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
               AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
               AND c.relowner = r.oid
           ) AS owns_public_relations
    FROM pg_roles r
    WHERE r.rolname = current_user
  `);
  const role = result.rows[0];
  if (!role) {
    throw new Error(
      'Refusing to start: could not resolve current_user in pg_roles; refusing unknown database role.'
    );
  }
  const violations: string[] = [];
  if (role.rolsuper) violations.push('rolsuper=true (superuser)');
  if (role.rolbypassrls) violations.push('rolbypassrls=true (RLS bypass)');
  if (role.rolcreaterole) violations.push('rolcreaterole=true');
  if (role.rolcreatedb) violations.push('rolcreatedb=true');
  if (role.is_owner_member) violations.push('member of ai_studio_owner');
  if (role.is_approver_member) violations.push('member of ai_studio_approver');
  if (role.can_create_public) violations.push('has CREATE privilege on schema public');
  if (role.owns_public_relations) {
    violations.push('owns public-schema tables/relations (migration owner)');
  }
  if (violations.length > 0) {
    throw new Error(
      `Refusing to start: database role '${role.rolname}' is not a least-privilege application role ` +
        `(${violations.join('; ')}). Use a dedicated non-superuser, NOBYPASSRLS, NOCREATEROLE, ` +
        'NOCREATEDB application role that owns no tables and has no CREATE on schema public, ' +
        'is not a member of ai_studio_owner or ai_studio_approver, and owns no tables ' +
        '(e.g. ai_studio_app); run migrations as ai_studio_owner and governance as the separate ' +
        'AI_STUDIO_APPROVER_DATABASE_URL identity.'
    );
  }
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
