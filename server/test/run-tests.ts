import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const P0_DATA_COMMIT = '79d462910d7efe97afa7fd09f02b6e1717ea07bf';
const EXPECTED_0006_UP_SHA256 = '45ff32c703735bafacabac047e8edd3a7594d2faddb651b278ccfb2fde7ffc9f';
const EXPECTED_0006_DOWN_SHA256 = 'ea10658b6e06c1553570e21f77b7a74bdd15151947517822ad8689a25a41b2d7';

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

  // Formal source of truth is the seven-migration data layer at p0-data commit 79d4629.
  // Never copy server/migrations-draft or write into p0-data; verify the extracted hashes.
  const p0Up = join(dbDir, 'migrations', '0006_scenes_instances.up.sql');
  const p0Down = join(dbDir, 'migrations', '0006_scenes_instances.down.sql');
  const p0UpSha = createHash('sha256').update(readFileSync(p0Up)).digest('hex');
  const p0DownSha = createHash('sha256').update(readFileSync(p0Down)).digest('hex');
  if (p0UpSha !== EXPECTED_0006_UP_SHA256 || p0DownSha !== EXPECTED_0006_DOWN_SHA256) {
    throw new Error(
      `p0-data ${P0_DATA_COMMIT} 0006 SHA-256 mismatch: up=${p0UpSha}, down=${p0DownSha}; ` +
        'expected the approved r2 hashes.'
    );
  }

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
