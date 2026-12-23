import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { Pool } from 'pg';
import { assertLeastPrivilegeDatabaseRole, PG_SCHEMA_CONTRACT } from '../src/db.ts';
import { startTestServer, testRoles, type TestServer } from './helpers.ts';

describe('least-privilege database roles and startup guard (G blocker 5)', () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer();
  });

  after(async () => {
    await server.close();
  });

  it('runs API tests as ai_studio_app (NOSUPERUSER NOBYPASSRLS non-owner) and rejects DDL with SQLSTATE 42501', async () => {
    const roles = testRoles();
    const identity = await server.api.db.query<{
      current_user: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      owns_public_relations: boolean;
    }>(`
      SELECT current_user,
             r.rolsuper,
             r.rolbypassrls,
             EXISTS (
               SELECT 1 FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relowner = r.oid
             ) AS owns_public_relations
      FROM pg_roles r
      WHERE r.rolname = current_user
    `);
    assert.equal(identity.rows[0]?.current_user, roles.appRole);
    assert.equal(identity.rows[0]?.rolsuper, false);
    assert.equal(identity.rows[0]?.rolbypassrls, false);
    assert.equal(identity.rows[0]?.owns_public_relations, false);
    assert.equal(
      PG_SCHEMA_CONTRACT,
      'p0/data 14cacc0 eight migrations 0000-0007 (public schema)'
    );
    await assert.doesNotReject(assertLeastPrivilegeDatabaseRole(server.api.pool));
    console.log(
      `[roles] API connection current_user=${identity.rows[0]?.current_user} rolsuper=false rolbypassrls=false owns_public_relations=false`
    );

    await assert.rejects(
      server.api.db.query('CREATE TABLE app_ddl_probe (id integer)'),
      (error: any) => {
        assert.equal(error.code, '42501');
        console.log(`[roles] app CREATE TABLE rejected SQLSTATE ${error.code}: ${error.message}`);
        return true;
      }
    );
    await assert.rejects(
      server.api.db.query('ALTER TABLE sources ADD COLUMN app_ddl_probe text'),
      (error: any) => {
        assert.equal(error.code, '42501');
        console.log(`[roles] app ALTER TABLE rejected SQLSTATE ${error.code}: ${error.message}`);
        return true;
      }
    );
  });

  it('startup guard refuses superuser and table-owner roles with clear errors', async () => {
    await assert.doesNotReject(assertLeastPrivilegeDatabaseRole(server.api.pool));
    const roles = testRoles();
    const host = process.env.AI_STUDIO_TEST_PGHOST as string;
    const port = Number(process.env.AI_STUDIO_TEST_PGPORT);
    const database = String(server.databaseConfig.database);

    const superPool = new Pool({ host, port, user: roles.adminRole, database });
    try {
      await assert.rejects(
        assertLeastPrivilegeDatabaseRole(superPool),
        (error: any) => {
          assert.match(error.message, /Refusing to start/);
          assert.match(error.message, /superuser/);
          console.log(`[roles] startup guard rejected superuser: ${error.message}`);
          return true;
        }
      );
    } finally {
      await superPool.end();
    }

    const ownerPool = new Pool({
      host,
      port,
      user: roles.adminRole,
      database,
      options: `-c role=${roles.ownerRole}`
    });
    try {
      await assert.rejects(
        assertLeastPrivilegeDatabaseRole(ownerPool),
        (error: any) => {
          assert.match(error.message, /Refusing to start/);
          assert.match(error.message, /owns public-schema/);
          console.log(`[roles] startup guard rejected table owner: ${error.message}`);
          return true;
        }
      );
    } finally {
      await ownerPool.end();
    }
  });

  it('refuses to start the server process with a superuser DATABASE_URL', async () => {
    const roles = testRoles();
    const host = process.env.AI_STUDIO_TEST_PGHOST as string;
    const port = String(process.env.AI_STUDIO_TEST_PGPORT);
    const database = String(server.databaseConfig.database);
    const url = `postgresql://${encodeURIComponent(roles.adminRole)}@/${encodeURIComponent(
      database
    )}?host=${encodeURIComponent(host)}&port=${port}`;
    const serverDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const result = spawnSync(process.execPath, ['src/main.ts'], {
      cwd: serverDir,
      env: { ...process.env, DATABASE_URL: url, PORT: '48999' },
      encoding: 'utf8',
      timeout: 10000
    });
    assert.notEqual(result.status, 0, 'main.ts must exit non-zero for a superuser role');
    const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    assert.match(combined, /Refusing to start/);
    assert.match(combined, /superuser/);
    console.log(`[roles] node src/main.ts refused superuser DATABASE_URL: ${combined.trim()}`);
  });
});
