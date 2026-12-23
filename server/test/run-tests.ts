import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveProvisioningSql, testRoles } from './helpers.ts';

const P0_DATA_COMMIT = '6a84f37764ab57aac733fc5dc49da761c5cf0200';
const EXPECTED_MIGRATION_UP_SHA256: Record<string, string> = {
  '0000_common_functions': '094e8d5615f87a77c3fc4247f1b30655d7d2696a0bef7d6eedda724cefd0cb11',
  '0001_sources_and_assets': '69aaca99245e6130f9c1b1a9f76da3ccb033e2ae6806d54b1beb4417ca0bdb4c',
  '0002_vocabulary_and_rules': '929d39c00045a07be3ed165159d1c271919690b9a5f6d382df004f0e2335c629',
  '0003_characters_and_costumes': '6cb32948f4e73c214c245323b2f841d51ee65b8f0823aa2001ade90c65870f25',
  '0004_recipe_snapshots': 'e09d0d4de9fe59b392e56407c22751aaef5be6937f1251716574da25eec84487',
  '0005_traditional_chinese_search': 'ea778792f8e684f5cf679c1cec5e383ad89595e14fad7fc24789430901114430',
  '0006_scenes_instances': '45ff32c703735bafacabac047e8edd3a7594d2faddb651b278ccfb2fde7ffc9f',
  '0007_approval_integrity': 'a4c351c904c990f68a07780e7810bc845f9bd53fa0c8d8dd23b9a98b7c335fe8',
  '0008_vocabulary_rollback_security':
    'e56a4c12a244b829aa2a7212c48dac2141bbbac0cbde87a1c371bf23d967e163',
  '0009_analysis_candidate_persistence':
    'fd608aa4846a5ebe6fe472b68e2e678e3928eb3d6544a1971d0ea6fceaa310bb'
};
const EXPECTED_PROVISIONING_SHA256: Record<string, string> = {
  'roles.sql': '40a35268a640a62de7d84341f4ad42e99daa929d7acc5e56f1c3b3724bf84247',
  'grants.sql': 'd789538962756a5b377345bd2871ada12174f4f776a369acd97a1fb1962ed6ad'
};
const EXPECTED_PROVISIONING_SCRIPT_SHA256: Record<string, string> = {
  'run_provisioning_tests.sh':
    'b4246af0c14c374c1d40a656f61e5244f5ba28eff6131f451d6760d1e392ce1d'
};
const EXPECTED_MIGRATION_DOWN_SHA256: Record<string, string> = {
  '0000_common_functions': '75048b28733559ed4be1ab131d2b1f8360084c928f6d88068fe2e2fcce9253ac',
  '0001_sources_and_assets': '0bba97118c5d3d75173648e60c0574c7bc57c31c5a6051f55ab163489753bff6',
  '0002_vocabulary_and_rules': 'd88432f61480ed5323df88fb677d06a484d653396f7151785adc459bc037e7c9',
  '0003_characters_and_costumes': '3981fdc27549ebd5c81c486b55b812254b0699fbd4ddd583c8c0bf169d911778',
  '0004_recipe_snapshots': '22d5b470b6357d836e79730bf41dc7c33efa428494e8251ee37925f7b4712ea8',
  '0005_traditional_chinese_search': '9334bdc031b267a8a853704dfb1cb30fb5f24f5e36c15d32aeb54dfdef80c318',
  '0006_scenes_instances': 'ea10658b6e06c1553570e21f77b7a74bdd15151947517822ad8689a25a41b2d7',
  '0007_approval_integrity': '60301caf4ace5d07fd7c885d56d3a64c8f29430bf1559b3c1f342a2017253906',
  '0008_vocabulary_rollback_security':
    '85569a5a3251955de0bc425b4f98f6fa0518b3628b841050a74f2e7542288462',
  '0009_analysis_candidate_persistence':
    '7d8f3ede15bc731a47068a16e80847d99b15f62e2657a8a4e2a32bd735156260'
};

const testDir = dirname(fileURLToPath(import.meta.url));
const serverDir = resolve(testDir, '..');
const repoRoot = resolve(serverDir, '..');

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: Buffer } = {}): void {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    input: options.input,
    encoding: 'utf8'
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (status ${result.status}):\n${result.stdout ?? ''}\n${result.stderr ?? ''}`
    );
  }
}

function extractP0Data(targetDir: string): string {
  const archive = spawnSync('git', ['-C', repoRoot, 'archive', P0_DATA_COMMIT, 'db'], {
    encoding: 'buffer',
    maxBuffer: 32 * 1024 * 1024
  });
  if (archive.error) throw archive.error;
  if (archive.status !== 0) {
    throw new Error(
      `Failed to archive p0/data ${P0_DATA_COMMIT} from ${repoRoot}: ${archive.stderr?.toString() ?? ''}`
    );
  }
  run('tar', ['-x', '-C', targetDir], { input: archive.stdout });
  return join(targetDir, 'db');
}

function main(): void {
  const workRoot = mkdtempSync(join(tmpdir(), 'ai-studio-p0-pg-'));
  const pgdata = join(workRoot, 'data');
  const sock = join(workRoot, 'sock');
  const pglog = join(workRoot, 'postgres.log');
  const port = String(56000 + (process.pid % 2000));
  const dbDir = extractP0Data(workRoot);

  // Formal source of truth is the ten-migration data layer at p0-data commit 6a84f37
  // (0000-0009). Never copy server/migrations-draft or write into p0-data; verify all hashes.
  for (const [name, expectedUp] of Object.entries(EXPECTED_MIGRATION_UP_SHA256)) {
    const actualUp = createHash('sha256')
      .update(readFileSync(join(dbDir, 'migrations', `${name}.up.sql`)))
      .digest('hex');
    const actualDown = createHash('sha256')
      .update(readFileSync(join(dbDir, 'migrations', `${name}.down.sql`)))
      .digest('hex');
    if (actualUp !== expectedUp || actualDown !== EXPECTED_MIGRATION_DOWN_SHA256[name]) {
      throw new Error(
        `p0-data ${P0_DATA_COMMIT} ${name} SHA-256 mismatch: up=${actualUp}, down=${actualDown}`
      );
    }
  }
  // Formal provisioning files/scripts from the same pinned p0-data commit (never working tree).
  for (const [name, expected] of Object.entries(EXPECTED_PROVISIONING_SHA256)) {
    const provisioningPath = join(dbDir, 'provisioning', name);
    if (!existsSync(provisioningPath)) {
      throw new Error(`p0-data ${P0_DATA_COMMIT} missing db/provisioning/${name}`);
    }
    const actual = createHash('sha256').update(readFileSync(provisioningPath)).digest('hex');
    if (actual !== expected) {
      throw new Error(
        `p0-data ${P0_DATA_COMMIT} db/provisioning/${name} SHA-256 mismatch: actual=${actual}`
      );
    }
    const tempMirrorPath = join(testDir, `provisioning-${name.replace('.sql', '')}.temp.sql`);
    if (existsSync(tempMirrorPath)) {
      const mirrorActual = createHash('sha256')
        .update(readFileSync(tempMirrorPath))
        .digest('hex');
      if (mirrorActual !== expected) {
        throw new Error(
          `B temp mirror ${tempMirrorPath} differs from committed p0-data ${P0_DATA_COMMIT} ${name}: actual=${mirrorActual}`
        );
      }
    }
  }
  for (const [name, expected] of Object.entries(EXPECTED_PROVISIONING_SCRIPT_SHA256)) {
    const scriptPath = join(dbDir, 'scripts', name);
    if (!existsSync(scriptPath)) {
      throw new Error(`p0-data ${P0_DATA_COMMIT} missing db/scripts/${name}`);
    }
    const actual = createHash('sha256').update(readFileSync(scriptPath)).digest('hex');
    if (actual !== expected) {
      throw new Error(
        `p0-data ${P0_DATA_COMMIT} db/scripts/${name} SHA-256 mismatch: actual=${actual}`
      );
    }
  }
  const p0UpSha = EXPECTED_MIGRATION_UP_SHA256['0006_scenes_instances'] as string;

  let started = false;
  let exitCode = 1;
  try {
    mkdirSync(sock, { recursive: true });
    const baseEnv = {
      ...process.env,
      PGHOST: sock,
      PGPORT: port,
      PGUSER: 'postgres'
    };
    run('initdb', ['-D', pgdata, '-U', 'postgres', '--auth=trust', '--no-locale', '-E', 'UTF8'], {
      env: baseEnv
    });
    run(
      'pg_ctl',
      [
        '-D',
        pgdata,
        '-o',
        `-p ${port} -k ${sock} -c listen_addresses=`,
        '-l',
        pglog,
        'start'
      ],
      { env: baseEnv }
    );
    started = true;

    // G blocker 5 + DBA contract: provision ai_studio_owner (NOLOGIN migration
    // owner), ai_studio_app (LOGIN least-privilege), ai_studio_approver (NOLOGIN
    // approval-only). Prefer A's authoritative db/provisioning/roles.sql +
    // grants.sql when present in the pinned p0-data archive; until A's commit
    // lands, use B temp equivalents mirroring the DBA contract.
    const provisioning = resolveProvisioningSql(dbDir, testDir);
    run('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-q', '-f', provisioning.rolesSql], {
      env: baseEnv
    });
    // Test-only deployment login granted A's NOLOGIN ai_studio_approver group
    // (production deployment creates its own controlled approver login).
    const { approverRole, approverLogin } = testRoles();
    run(
      'psql',
      [
        '-X',
        '-v',
        'ON_ERROR_STOP=1',
        '-q',
        '-c',
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${approverLogin}') THEN CREATE ROLE ${approverLogin} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE; END IF; END $$;`,
        '-c',
        `GRANT ${approverRole} TO ${approverLogin};`
      ],
      { env: baseEnv }
    );
    console.log(
      `[run-tests] role provisioning source=${provisioning.source} roles=${provisioning.rolesSql} grants=${provisioning.grantsSql}; test approver login=${approverLogin} member of ${approverRole}`
    );

    const testFiles = readdirSync(testDir)
      .filter((name) => name.endsWith('.test.ts'))
      .sort()
      .map((name) => join(testDir, name));

    const result = spawnSync(process.execPath, ['--test', ...testFiles], {
      cwd: serverDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        AI_STUDIO_TEST_PGHOST: sock,
        AI_STUDIO_TEST_PGPORT: port,
        AI_STUDIO_TEST_PGUSER: 'postgres',
        AI_STUDIO_TEST_OWNER_ROLE: 'ai_studio_owner',
        AI_STUDIO_TEST_APP_ROLE: 'ai_studio_app',
        AI_STUDIO_TEST_P0_DATA_DB_DIR: dbDir,
        AI_STUDIO_TEST_P0_DATA_COMMIT: P0_DATA_COMMIT,
        AI_STUDIO_TEST_0006_UP_SHA256: p0UpSha
      }
    });
    if (result.error) throw result.error;
    exitCode = result.status ?? 1;
  } finally {
    if (started) {
      spawnSync('pg_ctl', ['-D', pgdata, '-m', 'immediate', 'stop'], {
        stdio: 'ignore',
        env: { ...process.env, PGHOST: sock, PGPORT: port, PGUSER: 'postgres' }
      });
    }
    rmSync(workRoot, { recursive: true, force: true });
  }
  process.exit(exitCode);
}

main();
