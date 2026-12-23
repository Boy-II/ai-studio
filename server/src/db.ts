import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('personal_prompt', 'official_skill', 'community_skill')),
  provider TEXT NOT NULL,
  source_url TEXT,
  source_reference TEXT,
  authorization_confirmed_by_boyi INTEGER NOT NULL DEFAULT 0 CHECK (authorization_confirmed_by_boyi IN (0, 1)),
  third_party_auto_fetched INTEGER NOT NULL DEFAULT 0 CHECK (third_party_auto_fetched IN (0, 1)),
  redistribution_authorization_evidence TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_snapshots (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id),
  snapshot_number INTEGER NOT NULL CHECK (snapshot_number >= 1),
  raw_text TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
  captured_source_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (source_id, snapshot_number)
);

CREATE TABLE IF NOT EXISTS characters (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  personality TEXT NOT NULL,
  story TEXT NOT NULL,
  worldview TEXT NOT NULL,
  relationships_json TEXT NOT NULL DEFAULT '[]',
  default_appearance_variant_id TEXT,
  default_costume_version_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS appearance_variants (
  id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL REFERENCES characters(id),
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  label TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  fixed_appearance_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (character_id, version_number)
);

CREATE TABLE IF NOT EXISTS costumes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  character_id TEXT REFERENCES characters(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS costume_versions (
  id TEXT PRIMARY KEY,
  costume_id TEXT NOT NULL REFERENCES costumes(id),
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  label TEXT,
  description TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (costume_id, version_number)
);

CREATE TABLE IF NOT EXISTS scenes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scene_instances (
  id TEXT PRIMARY KEY,
  scene_id TEXT NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL REFERENCES characters(id),
  appearance_variant_id TEXT NOT NULL REFERENCES appearance_variants(id),
  costume_version_id TEXT REFERENCES costume_versions(id),
  action TEXT NOT NULL DEFAULT '',
  position TEXT NOT NULL DEFAULT '',
  panel TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_source_snapshots_source ON source_snapshots(source_id, snapshot_number);
CREATE INDEX IF NOT EXISTS idx_appearance_variants_character ON appearance_variants(character_id, version_number);
CREATE INDEX IF NOT EXISTS idx_costumes_character ON costumes(character_id);
CREATE INDEX IF NOT EXISTS idx_costume_versions_costume ON costume_versions(costume_id, version_number);
CREATE INDEX IF NOT EXISTS idx_scene_instances_scene ON scene_instances(scene_id);
CREATE INDEX IF NOT EXISTS idx_scene_instances_character ON scene_instances(character_id);

CREATE TRIGGER IF NOT EXISTS trg_source_snapshots_no_update
BEFORE UPDATE ON source_snapshots
BEGIN
  SELECT RAISE(ABORT, 'source_snapshots_are_immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_source_snapshots_no_delete
BEFORE DELETE ON source_snapshots
BEGIN
  SELECT RAISE(ABORT, 'source_snapshots_are_immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_appearance_variants_no_update
BEFORE UPDATE ON appearance_variants
BEGIN
  SELECT RAISE(ABORT, 'appearance_variants_are_immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_appearance_variants_no_delete
BEFORE DELETE ON appearance_variants
BEGIN
  SELECT RAISE(ABORT, 'appearance_variants_are_immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_costume_versions_no_update
BEFORE UPDATE ON costume_versions
BEGIN
  SELECT RAISE(ABORT, 'costume_versions_are_immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_costume_versions_no_delete
BEFORE DELETE ON costume_versions
BEGIN
  SELECT RAISE(ABORT, 'costume_versions_are_immutable');
END;
`;

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(SCHEMA_V1);
  return db;
}

export function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
