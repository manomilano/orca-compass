import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homeDir } from '../../paths.js';
import { orcaUserDataPath } from '../../routing/orca-settings.js';
import { importSqlite } from '../../system/sqlite.js';
import { zstdDecompress, type ZstdDecompress } from '../../system/zstd.js';
import type { AgentDeps } from './deps.js';

export interface RawModel {
  id: string;
  efforts: string[];
  defaultEffort?: string;
  /** The provider's one-line description of the model's place in its lineup. */
  description?: string;
}

/**
 * The agents whose catalog entries are read: Claude Code's and Codex's model lists, and Antigravity's effort menus
 * (its models still come from agy, which names the ids it launches).
 */
export type OrcaCatalogAgent = 'claude' | 'codex' | 'antigravity';

/**
 * One row of Orca's catalog database: the probe Orca saved, or why it could not be read (worded to follow "its
 * newest <agent> row") and the agent its key names, which stays readable. No agent when the key names none.
 */
export type OrcaCatalogRow = { entry: unknown } | UnreadableRow;
type UnreadableRow = { agent?: string; unreadable: string };

export const description = (v: unknown): { description: string } | Record<string, never> =>
  typeof v === 'string' && v.trim() !== '' ? { description: v.trim() } : {};

export const parseJson = (text: string | undefined): any => {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Aliases (Claude's "opus") resolve to the model they launch and are listed once. */
function toRawModels(models: unknown[]): RawModel[] {
  const byId = new Map<string, RawModel>();
  for (const m of models as any[]) {
    if (typeof m?.id !== 'string') continue;
    const id = typeof m.resolvedModel === 'string' ? m.resolvedModel : m.id;
    if (byId.has(id)) continue;
    byId.set(id, {
      id,
      efforts: (Array.isArray(m.efforts) ? m.efforts : []).map((e: { value?: unknown }) => String(e?.value)),
      ...(typeof m.defaultEffort === 'string' ? { defaultEffort: m.defaultEffort } : {}),
      ...description(m.description),
    });
  }
  return [...byId.values()];
}

const listed = (entry: any, agent: string): unknown[] | undefined =>
  entry?.agent === agent && Array.isArray(entry?.discovered?.models) && entry.discovered.models.length > 0
    ? entry.discovered.models
    : undefined;

/** The models of an agent's newest Orca probe that found any, from catalog entries in the order Orca wrote them. */
export function fromOrcaEntries(entries: unknown[], agent: string): RawModel[] {
  return toRawModels(entries.map((e) => listed(e, agent)).filter((m) => m !== undefined).at(-1) ?? []);
}

/** The JSON catalog older Orca versions wrote: { entries: [...] }, newest last. */
export function fromOrcaCatalog(text: string | undefined, agent: string): RawModel[] {
  const entries = parseJson(text)?.entries;
  return Array.isArray(entries) ? fromOrcaEntries(entries, agent) : [];
}

/**
 * The models of an agent's newest probe that found any, from the database rows in the order Orca wrote them. A
 * row of the agent that cannot be read ends the search: an older probe never stands in for it. An unreadable row
 * whose key names no agent may be anyone's, so it counts for every agent.
 */
export function fromOrcaRows(rows: OrcaCatalogRow[], agent: string): { models: RawModel[] } | { unreadable: string } {
  for (const row of [...rows].reverse()) {
    if ('unreadable' in row) {
      if (row.agent === undefined) return { unreadable: `a row that names no agent ${row.unreadable}` };
      if (row.agent === agent) return { unreadable: `its newest ${agent} row ${row.unreadable}` };
      continue;
    }
    const models = listed(row.entry, agent);
    if (models) return { models: toRawModels(models) };
  }
  return { models: [] };
}

/** Orca's userData folder; a Windows machine without APPDATA gets the usual location. */
function orcaDir(env: NodeJS.ProcessEnv): string {
  const home = homeDir(env);
  return orcaUserDataPath(env, process.platform, home) ?? join(home, 'AppData', 'Roaming', 'orca');
}

/** Orca's model catalog: a SQLite database with one row per agent probe. */
export const orcaCatalogPath = (env: NodeJS.ProcessEnv): string => join(orcaDir(env), 'agent-model-catalog.db');

/** The JSON catalog Orca wrote before it moved to SQLite. */
export const orcaLegacyCatalogPath = (env: NodeJS.ProcessEnv): string => join(orcaDir(env), 'agent-model-catalog.json');

// Orca's row encodings: plain JSON, or "z1:" and base64 of one zstd frame for a row of 512 characters or more.
// Orca inflates at most 64 MiB, so a row it can read back fits here too.
const ZSTD_PREFIX = 'z1:';
export const MAX_ROW_BYTES = 64 * 1024 * 1024;

/**
 * The probe a row's value holds, or why it cannot be read. `zstd` is null on a Node.js without it. A value in
 * any other encoding is newer than this OrcaCompass: it is reported, never guessed at.
 */
export function decodeOrcaCatalogValue(value: unknown, zstd: ZstdDecompress | null = zstdDecompress ?? null): { entry: unknown } | { unreadable: string } {
  if (typeof value !== 'string') return { unreadable: 'is not stored as text' };
  if (!value.startsWith(ZSTD_PREFIX)) {
    const entry = parseJson(value);
    if (isEntry(entry)) return { entry };
    const prefix = /^[a-z][a-z0-9]{0,7}:/i.exec(value)?.[0];
    return { unreadable: prefix ? `uses an encoding this OrcaCompass version does not know (${prefix})` : 'is not a JSON catalog entry' };
  }
  if (!zstd) return { unreadable: `is compressed and this Node.js (${process.version}) has no zstd; Node 22.15 or later (23.8 or later on 23.x) is needed` };
  try {
    const entry = parseJson(zstd(Buffer.from(value.slice(ZSTD_PREFIX.length), 'base64'), MAX_ROW_BYTES).toString('utf8'));
    // Some Node.js versions (24.14) return nothing, without an error, for a frame that was cut short.
    return isEntry(entry) ? { entry } : { unreadable: 'is damaged: it does not decompress to a catalog entry' };
  } catch (e) {
    if ((e as { code?: unknown })?.code === 'ERR_BUFFER_TOO_LARGE') return { unreadable: 'is larger than 64 MiB decompressed' };
    return { unreadable: `could not be decompressed (${e instanceof Error ? e.message : String(e)})` };
  }
}

const isEntry = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The agent in a row's key, "<agent>\0<fingerprint>", or undefined when the key has another form. */
function keyAgent(key: unknown): string | undefined {
  if (!(key instanceof Uint8Array)) return undefined;
  const [agent, ...rest] = Buffer.from(key).toString('utf8').split('\0');
  return rest.length === 1 && /^[a-z0-9][a-z0-9._-]*$/i.test(agent) ? agent : undefined;
}

/**
 * Every row of Orca's catalog database, in the order Orca wrote them, or undefined when there is no database.
 * Opened read-only and closed before any row is decoded; Orca may be writing to it. Each row is decoded on its
 * own, so a damaged one leaves the others readable.
 */
export async function readOrcaCatalogRows(dbPath: string): Promise<OrcaCatalogRow[] | undefined> {
  if (!existsSync(dbPath)) return undefined;
  const { DatabaseSync } = await importSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let stored: Record<string, unknown>[];
  try {
    // The key as bytes: node:sqlite ends a text value at its first NUL.
    stored = db.prepare('SELECT CAST(key AS BLOB) AS key, value FROM rows ORDER BY seq').all();
  } finally {
    db.close();
  }
  return stored.map(({ key, value }) => {
    const row = decodeOrcaCatalogValue(value);
    const agent = 'unreadable' in row ? keyAgent(key) : undefined;
    return agent === undefined ? row : { agent, ...row };
  });
}

export interface OrcaModels {
  /** The catalog the models came from; unset when Orca lists none for the agent. */
  path?: string;
  models: RawModel[];
  /** Why the catalog database was not used, e.g. a Node.js without node:sqlite or a row that cannot be read. */
  skipped?: string;
}

/**
 * An agent's models as Orca lists them for its model picker, with each model's efforts: Orca's
 * catalog database, then the JSON file older Orca versions wrote. These are the models Orca can launch, so they
 * come first.
 */
export async function orcaModels(deps: AgentDeps, agent: OrcaCatalogAgent): Promise<OrcaModels> {
  const db = orcaCatalogPath(deps.env);
  let skipped: string | undefined;
  if (deps.readOrcaCatalog) {
    try {
      const newest = fromOrcaRows((await deps.readOrcaCatalog(db)) ?? [], agent);
      if ('unreadable' in newest) skipped = `Orca's model catalog skipped: ${newest.unreadable}`;
      else if (newest.models.length > 0) return { path: db, models: newest.models };
    } catch (e) {
      skipped = `Orca's model catalog skipped: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  const legacy = orcaLegacyCatalogPath(deps.env);
  const models = fromOrcaCatalog(deps.readFile(legacy), agent);
  if (models.length > 0) return { path: legacy, models, ...(skipped ? { skipped } : {}) };
  return { models: [], ...(skipped ? { skipped } : {}) };
}

/** A discovery note that also says why Orca's catalog was skipped, when it was. */
export const withSkipped = (note: string, orca: OrcaModels): string => (orca.skipped ? `${note}; ${orca.skipped}` : note);
