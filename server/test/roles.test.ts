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
      'p0/data 6a84f37 ten migrations 0000-0009 (public schema)'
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

  it('matches DBA provisioning contract: owner/app/approver separation and exact app allowlist', async () => {
    const roles = testRoles();
    const roleRows = await server.adminDb.query<{
      rolname: string;
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT rolname, rolcanlogin, rolsuper, rolbypassrls
       FROM pg_roles
       WHERE rolname = ANY($1::text[])
       ORDER BY rolname`,
      [[roles.ownerRole, roles.appRole, roles.approverRole]]
    );
    assert.deepEqual(
      roleRows.rows.map((row) => [row.rolname, row.rolcanlogin, row.rolsuper, row.rolbypassrls]),
      [
        [roles.appRole, true, false, false],
        [roles.approverRole, false, false, false],
        [roles.ownerRole, false, false, false]
      ]
    );
    const memberships = await server.adminDb.query<{
      app_approver: boolean;
      app_owner: boolean;
      approver_owner: boolean;
    }>(`
      SELECT pg_has_role('ai_studio_app', 'ai_studio_approver', 'MEMBER') AS app_approver,
             pg_has_role('ai_studio_app', 'ai_studio_owner', 'MEMBER') AS app_owner,
             pg_has_role('ai_studio_approver', 'ai_studio_owner', 'MEMBER') AS approver_owner
    `);
    assert.deepEqual(memberships.rows[0], {
      app_approver: false,
      app_owner: false,
      approver_owner: false
    });
    const approverLogin = await server.adminDb.query<{
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolbypassrls: boolean;
      is_approver_member: boolean;
    }>(
      `SELECT rolsuper, rolbypassrls, rolcanlogin,
              pg_has_role($1::text, 'ai_studio_approver', 'MEMBER') AS is_approver_member
       FROM pg_roles WHERE rolname = $1::text`,
      [roles.approverLogin]
    );
    assert.deepEqual(approverLogin.rows[0], {
      rolsuper: false,
      rolbypassrls: false,
      rolcanlogin: true,
      is_approver_member: true
    });
    const privileges = await server.adminDb.query<Record<string, boolean>>(`
      SELECT
        has_table_privilege('ai_studio_app', 'public.sources', 'SELECT') AS app_sources_select,
        has_table_privilege('ai_studio_app', 'public.sources', 'INSERT') AS app_sources_insert,
        has_table_privilege('ai_studio_app', 'public.sources', 'UPDATE') AS app_sources_update,
        has_table_privilege('ai_studio_app', 'public.characters', 'UPDATE') AS app_characters_update,
        has_table_privilege('ai_studio_app', 'public.model_rule_versions', 'SELECT') AS app_rules_select,
        has_table_privilege('ai_studio_app', 'public.vocabulary_batches', 'SELECT') AS app_vocab_select,
        has_table_privilege('ai_studio_app', 'public.vocabulary_batches', 'UPDATE') AS app_vocab_update,
        has_table_privilege('ai_studio_approver', 'public.model_rule_versions', 'SELECT') AS approver_rules_select,
        has_table_privilege('ai_studio_approver', 'public.vocabulary_batches', 'SELECT') AS approver_vocab_select,
        has_table_privilege('ai_studio_approver', 'public.vocabulary_batches', 'UPDATE') AS approver_vocab_update,
        has_table_privilege('ai_studio_approver', 'public.vocabulary_batches', 'DELETE') AS approver_vocab_delete,
        has_table_privilege('ai_studio_approver', 'public.vocabulary_entries', 'SELECT') AS approver_vocab_entries_select,
        has_table_privilege('ai_studio_approver', 'public.vocabulary_entries', 'UPDATE') AS approver_vocab_entries_update,
        has_table_privilege('ai_studio_approver', 'public.vocabulary_entries', 'DELETE') AS approver_vocab_entries_delete,
        has_table_privilege('ai_studio_approver', 'public.vocabulary_effective_events', 'SELECT') AS approver_vocab_events_select,
        has_table_privilege('ai_studio_approver', 'public.vocabulary_effective_events', 'INSERT') AS approver_vocab_events_insert,
        has_table_privilege('ai_studio_approver', 'public.search_documents', 'SELECT') AS approver_search_select,
        has_table_privilege('ai_studio_approver', 'public.search_documents', 'INSERT') AS approver_search_insert,
        has_table_privilege('ai_studio_approver', 'public.sources', 'SELECT') AS approver_sources_select,
        has_table_privilege('ai_studio_approver', 'public.source_snapshots', 'SELECT') AS approver_source_snapshots_select,
        has_function_privilege('ai_studio_app', 'public.ais_add_character_version(uuid,text,text,text,uuid)', 'EXECUTE') AS app_add_character_version,
        has_function_privilege('ai_studio_app', 'public.ais_approve_model_rule_version(uuid,text,text)', 'EXECUTE') AS app_approve,
        has_function_privilege('ai_studio_app', 'public.ais_reject_layout_template_version(uuid,text,text)', 'EXECUTE') AS app_reject,
        has_function_privilege('ai_studio_app', 'public.ais_rollback_vocabulary_batch(uuid,text,text)', 'EXECUTE') AS app_rollback,
        has_function_privilege('ai_studio_approver', 'public.ais_approve_model_rule_version(uuid,text,text)', 'EXECUTE') AS approver_approve,
        has_function_privilege('ai_studio_approver', 'public.ais_reject_layout_template_version(uuid,text,text)', 'EXECUTE') AS approver_reject,
        has_function_privilege('ai_studio_approver', 'public.ais_rollback_vocabulary_batch(uuid,text,text)', 'EXECUTE') AS approver_rollback,
        has_table_privilege('ai_studio_app', 'public.schema_migrations', 'SELECT') AS app_migrations_select,
        has_table_privilege('ai_studio_approver', 'public.schema_migrations', 'SELECT') AS approver_migrations_select,
        has_table_privilege('ai_studio_app', 'public.analysis_batches', 'SELECT') AS app_analysis_batches_select,
        has_table_privilege('ai_studio_app', 'public.analysis_batches', 'INSERT') AS app_analysis_batches_insert,
        has_table_privilege('ai_studio_app', 'public.analysis_candidates', 'SELECT') AS app_analysis_candidates_select,
        has_table_privilege('ai_studio_app', 'public.analysis_candidates', 'UPDATE') AS app_analysis_candidates_update,
        has_table_privilege('ai_studio_app', 'public.analysis_citation_attempts', 'SELECT') AS app_attempts_select,
        has_table_privilege('ai_studio_app', 'public.analysis_candidate_events', 'SELECT') AS app_events_select,
        has_table_privilege('ai_studio_app', 'public.analysis_batches_api', 'SELECT') AS app_batches_view_select,
        has_table_privilege('ai_studio_app', 'public.analysis_candidates_api', 'SELECT') AS app_candidates_view_select,
        has_table_privilege('ai_studio_app', 'public.analysis_vocabulary_entries_api', 'SELECT') AS app_vocab_view_select,
        has_table_privilege('ai_studio_app', 'public.analysis_rules_api', 'SELECT') AS app_rules_view_select,
        has_table_privilege('ai_studio_app', 'public.analysis_idempotency_keys', 'SELECT') AS app_idempotency_select,
        has_table_privilege('ai_studio_app', 'public.vocabulary_entries', 'SELECT') AS app_vocab_entries_select,
        has_table_privilege('ai_studio_app', 'public.layout_template_versions', 'SELECT') AS app_template_versions_select,
        has_table_privilege('ai_studio_app', 'public.rule_approval_events', 'SELECT') AS app_approval_events_select,
        has_table_privilege('ai_studio_app', 'public.analysis_batches', 'UPDATE') AS app_analysis_batches_update,
        has_table_privilege('ai_studio_approver', 'public.analysis_batches', 'SELECT') AS approver_analysis_batches_select,
        has_table_privilege('ai_studio_approver', 'public.analysis_candidates', 'SELECT') AS approver_analysis_candidates_select,
        has_table_privilege('ai_studio_approver', 'public.analysis_batches_api', 'SELECT') AS approver_analysis_batches_view_select,
        has_table_privilege('ai_studio_approver', 'public.analysis_rules_api', 'SELECT') AS approver_analysis_rules_view_select,
        has_table_privilege('ai_studio_approver', 'public.analysis_candidates', 'UPDATE') AS approver_analysis_candidates_update,
        has_function_privilege('ai_studio_app', 'public.ais_create_analysis_batch(text,text,text,text)', 'EXECUTE') AS app_create_analysis_batch,
        has_function_privilege('ai_studio_app', 'public.ais_complete_analysis_batch(uuid)', 'EXECUTE') AS app_complete_analysis_batch,
        has_function_privilege('ai_studio_app', 'public.ais_fail_analysis_batch(uuid)', 'EXECUTE') AS app_fail_analysis_batch,
        has_function_privilege('ai_studio_app', 'public.ais_create_analysis_candidate(uuid,text,text,text,text[],jsonb,boolean,uuid,jsonb,jsonb,text,text)', 'EXECUTE') AS app_create_analysis_candidate,
        has_function_privilege('ai_studio_app', 'public.ais_resubmit_analysis_candidate(uuid,boolean,jsonb,integer,jsonb)', 'EXECUTE') AS app_resubmit_analysis_candidate,
        has_function_privilege('ai_studio_app', 'public.ais_effective_vocabulary_entries(text)', 'EXECUTE') AS app_effective_vocabulary,
        has_function_privilege('ai_studio_app', 'public.ais_output_inputs(text)', 'EXECUTE') AS app_output_inputs,
        has_function_privilege('ai_studio_app', 'public.ais_search_page(text,text[],integer,integer,boolean)', 'EXECUTE') AS app_search_page,
        has_function_privilege('ai_studio_approver', 'public.ais_create_analysis_batch(text,text,text,text)', 'EXECUTE') AS approver_create_analysis_batch,
        has_function_privilege('ai_studio_approver', 'public.ais_output_inputs(text)', 'EXECUTE') AS approver_output_inputs,
        has_function_privilege('ai_studio_approver', 'public.ais_search_page(text,text[],integer,integer,boolean)', 'EXECUTE') AS approver_search_page
    `);
    assert.deepEqual(privileges.rows[0], {
      app_sources_select: true,
      app_sources_insert: true,
      app_sources_update: false,
      app_characters_update: true,
      app_rules_select: false,
      app_vocab_select: false,
      app_vocab_update: false,
      approver_rules_select: true,
      approver_vocab_select: true,
      approver_vocab_update: false,
      approver_vocab_delete: false,
      approver_vocab_entries_select: true,
      approver_vocab_entries_update: false,
      approver_vocab_entries_delete: false,
      approver_vocab_events_select: true,
      approver_vocab_events_insert: false,
      approver_search_select: false,
      approver_search_insert: false,
      approver_sources_select: false,
      approver_source_snapshots_select: false,
      app_add_character_version: true,
      app_approve: false,
      app_reject: false,
      app_rollback: false,
      approver_approve: true,
      approver_reject: true,
      approver_rollback: true,
      app_migrations_select: true,
      approver_migrations_select: true,
      app_analysis_batches_select: true,
      app_analysis_batches_insert: false,
      app_analysis_candidates_select: true,
      app_analysis_candidates_update: false,
      app_attempts_select: true,
      app_events_select: true,
      app_batches_view_select: true,
      app_candidates_view_select: true,
      app_vocab_view_select: true,
      app_rules_view_select: true,
      app_idempotency_select: false,
      app_vocab_entries_select: false,
      app_template_versions_select: false,
      app_approval_events_select: false,
      app_analysis_batches_update: false,
      approver_analysis_batches_select: false,
      approver_analysis_candidates_select: false,
      approver_analysis_batches_view_select: false,
      approver_analysis_rules_view_select: false,
      approver_analysis_candidates_update: false,
      app_create_analysis_batch: true,
      app_complete_analysis_batch: true,
      app_fail_analysis_batch: true,
      app_create_analysis_candidate: true,
      app_resubmit_analysis_candidate: true,
      app_effective_vocabulary: true,
      app_output_inputs: true,
      app_search_page: true,
      approver_create_analysis_batch: false,
      approver_output_inputs: false,
      approver_search_page: false
    });
    console.log('[roles] DBA provisioning contract verified: owner/app/approver separation, exact app allowlist, 0009 analysis grants, governance rights only approver');
  });

  it('0009 least-privilege probes: app lifecycle works while direct analysis/vocab/rules DML and governance EXECUTE fail 42501; approver has no analysis access', async () => {
    const roles = testRoles();
    const approverPool = new Pool({
      host: server.databaseConfig.host,
      port: server.databaseConfig.port,
      user: roles.approverLogin,
      database: server.databaseConfig.database
    });
    const appDenied = [
      ['SELECT vocabulary_entries', 'SELECT count(*) FROM vocabulary_entries'],
      ['SELECT model_rule_versions', 'SELECT count(*) FROM model_rule_versions'],
      ['SELECT layout_template_versions', 'SELECT count(*) FROM layout_template_versions'],
      ['SELECT rule_approval_events', 'SELECT count(*) FROM rule_approval_events'],
      ['INSERT analysis_batches', "INSERT INTO analysis_batches (id, mode, status) VALUES (gen_random_uuid(), 'manual', 'open')"],
      ['UPDATE analysis_candidates', "UPDATE analysis_candidates SET name = 'forged'"],
      ['DELETE analysis_candidate_events', 'DELETE FROM analysis_candidate_events'],
      ['INSERT vocabulary_entries', "INSERT INTO vocabulary_entries (batch_id, term) VALUES ('90000000-0000-4000-8000-000000000011', 'forged')"],
      ['EXECUTE approve', "SELECT * FROM ais_approve_model_rule_version('00000000-0000-4000-8000-000000000000'::uuid, 'app', NULL)"],
      ['EXECUTE rollback', "SELECT * FROM ais_rollback_vocabulary_batch('00000000-0000-4000-8000-000000000000'::uuid, 'app', NULL)"]
    ] as const;
    try {
      for (const [label, sql] of appDenied) {
        await assert.rejects(server.api.db.query(sql), (error: any) => {
          assert.equal(error.code, '42501', `${label}: ${error.message}`);
          console.log(`[roles] app 0009 denied ${label} SQLSTATE ${error.code}`);
          return true;
        });
      }
      // App can read the new analysis tables/views and execute lifecycle/read
      // functions, but the read views contain no rows for the fixtures as app.
      const appRead = await server.api.db.query<{ batches: number; entries: number; inputs: unknown; search: unknown }>(
        `SELECT (SELECT count(*)::int FROM analysis_batches_api) AS batches,
                (SELECT count(*)::int FROM analysis_vocabulary_entries_api) AS entries,
                ais_output_inputs(NULL) AS inputs,
                ais_search_page('雨夜', NULL, 5, 0, false) AS search`
      );
      assert.equal(typeof appRead.rows[0]?.batches, 'number');
      assert.equal(typeof appRead.rows[0]?.entries, 'number');
      assert.ok(appRead.rows[0]?.inputs && typeof appRead.rows[0]?.inputs === 'object');
      assert.ok(appRead.rows[0]?.search && typeof appRead.rows[0]?.search === 'object');

      const approverDenied = [
        ['SELECT analysis_batches', 'SELECT count(*) FROM analysis_batches'],
        ['SELECT analysis_candidates', 'SELECT count(*) FROM analysis_candidates'],
        ['SELECT analysis_rules_api', 'SELECT count(*) FROM analysis_rules_api'],
        ['EXECUTE create batch', "SELECT * FROM ais_create_analysis_batch('manual', NULL, NULL, NULL)"],
        ['EXECUTE output inputs', 'SELECT ais_output_inputs(NULL)'],
        ['EXECUTE search page', "SELECT ais_search_page('雨夜', NULL, 5, 0, false)"],
        ['EXECUTE complete batch', "SELECT * FROM ais_complete_analysis_batch('00000000-0000-4000-8000-000000000000'::uuid)"]
      ] as const;
      for (const [label, sql] of approverDenied) {
        await assert.rejects(approverPool.query(sql), (error: any) => {
          assert.equal(error.code, '42501', `${label}: ${error.message}`);
          console.log(`[roles] approver 0009 denied ${label} SQLSTATE ${error.code}`);
          return true;
        });
      }
    } finally {
      await approverPool.end();
    }
  });

  it('approver is SELECT-only on vocabulary tables: direct UPDATE/INSERT/DELETE rejected 42501 while rollback function EXECUTE works (0008)', async () => {
    const roles = testRoles();
    const pool = new Pool({
      host: server.databaseConfig.host,
      port: server.databaseConfig.port,
      user: roles.approverLogin,
      database: server.databaseConfig.database
    });
    const batchId = '90000000-0000-4000-8000-000000000011';
    try {
      const readable = await pool.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM vocabulary_batches'
      );
      assert.equal(Number(readable.rows[0]?.count), 2);

      for (const [label, sql, params] of [
        [
          'UPDATE vocabulary_batches',
          "UPDATE vocabulary_batches SET rollback_reason = 'approver-forged' WHERE id = $1::uuid",
          [batchId]
        ],
        [
          'UPDATE vocabulary_entries',
          'UPDATE vocabulary_entries SET is_enabled = false WHERE batch_id = $1::uuid',
          [batchId]
        ],
        [
          'INSERT vocabulary_effective_events',
          "INSERT INTO vocabulary_effective_events (batch_id, event_type, actor) VALUES ($1::uuid, 'entry_disabled', 'approver-forged')",
          [batchId]
        ],
        [
          'DELETE vocabulary_entries',
          'DELETE FROM vocabulary_entries WHERE batch_id = $1::uuid',
          [batchId]
        ]
      ] as const) {
        await assert.rejects(
          pool.query(sql, [...params]),
          (error: any) => {
            assert.equal(error.code, '42501', `${label}: ${error.message}`);
            console.log(
              `[roles] approver direct ${label} rejected SQLSTATE ${error.code}: ${error.message}`
            );
            return true;
          }
        );
      }

      // The 0008 SECURITY DEFINER rollback function remains callable by approver;
      // unknown UUID reaches the function's P0002 not-found path (not a permission error).
      await assert.rejects(
        pool.query(
          "SELECT * FROM ais_rollback_vocabulary_batch('00000000-0000-4000-8000-000000000000'::uuid, 'approver-probe', NULL)"
        ),
        (error: any) => {
          assert.equal(error.code, 'P0002');
          console.log('[roles] approver EXECUTE ais_rollback_vocabulary_batch reached function body (P0002 not-found)');
          return true;
        }
      );
    } finally {
      await pool.end();
    }
  });

  it('startup guard rejects owner/approver membership, CREATEROLE/CREATEDB and schema CREATE (N4 negative cases)', async () => {
    const roles = testRoles();
    const host = process.env.AI_STUDIO_TEST_PGHOST as string;
    const port = Number(process.env.AI_STUDIO_TEST_PGPORT);
    const database = String(server.databaseConfig.database);
    const superPool = new Pool({ host, port, user: roles.adminRole, database });
    const baseRole = 'ai_studio_n4_base';
    const negativeRoles: Array<{ name: string; grantSql: string; expected: RegExp }> = [
      {
        name: 'ai_studio_n4_owner_member',
        grantSql: `GRANT ai_studio_owner TO ai_studio_n4_owner_member`,
        expected: /member of ai_studio_owner/
      },
      {
        name: 'ai_studio_n4_approver_member',
        grantSql: `GRANT ai_studio_approver TO ai_studio_n4_approver_member`,
        expected: /member of ai_studio_approver/
      },
      {
        name: 'ai_studio_n4_createrole',
        grantSql: `ALTER ROLE ai_studio_n4_createrole CREATEROLE`,
        expected: /rolcreaterole=true/
      },
      {
        name: 'ai_studio_n4_createdb',
        grantSql: `ALTER ROLE ai_studio_n4_createdb CREATEDB`,
        expected: /rolcreatedb=true/
      },
      {
        name: 'ai_studio_n4_schema_create',
        grantSql: `GRANT CREATE ON SCHEMA public TO ai_studio_n4_schema_create`,
        expected: /has CREATE privilege on schema public/
      }
    ];
    try {
      for (const roleName of [baseRole, ...negativeRoles.map((entry) => entry.name)]) {
        await superPool.query(
          `CREATE ROLE ${roleName} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`
        );
        await superPool.query(`GRANT CONNECT ON DATABASE "${database}" TO ${roleName}`);
        await superPool.query(`GRANT USAGE ON SCHEMA public TO ${roleName}`);
      }
      for (const entry of negativeRoles) {
        await superPool.query(entry.grantSql);
      }

      const basePool = new Pool({ host, port, user: baseRole, database });
      try {
        await assert.doesNotReject(
          assertLeastPrivilegeDatabaseRole(basePool),
          'baseline temporary app-like role without forbidden privilege must pass'
        );
        console.log(`[roles] N4 baseline role ${baseRole} accepted by startup guard`);
      } finally {
        await basePool.end();
      }

      for (const entry of negativeRoles) {
        const pool = new Pool({ host, port, user: entry.name, database });
        try {
          await assert.rejects(
            assertLeastPrivilegeDatabaseRole(pool),
            (error: any) => {
              assert.match(error.message, /Refusing to start/);
              assert.match(error.message, entry.expected);
              console.log(`[roles] N4 startup guard rejected ${entry.name}: ${error.message}`);
              return true;
            }
          );
        } finally {
          await pool.end();
        }
      }
      // The real application role continues to pass the strengthened guard.
      await assert.doesNotReject(assertLeastPrivilegeDatabaseRole(server.api.pool));
    } finally {
      await superPool.end();
    }
  });

  it('startup guard refuses superuser and table-owner roles with clear errors', async () => {
    await assert.doesNotReject(assertLeastPrivilegeDatabaseRole(server.api.pool));
    const roles = testRoles();
    const host = process.env.AI_STUDIO_TEST_PGHOST as string;
    const port = Number(process.env.AI_STUDIO_TEST_PGPORT);
    const database = String(server.databaseConfig.database);

    const superPool = new Pool({ host, port, user: roles.adminRole, database });
    // Note: server.adminDb is the migration-owner pool, tested separately below.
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
