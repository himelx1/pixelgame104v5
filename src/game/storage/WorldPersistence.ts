import { BALANCE_CONFIG } from '../config/balanceConfig';
import { WORLD_CONFIG } from '../config/worldConfig';
import { getItemDef } from '../data/ItemRegistry';
import type { FacingDirection } from '../engine/PlayerController';
import type { FarmingSavePayload } from '../farming/FarmingManager';
import { AudioSettings, DEFAULT_AUDIO_SETTINGS } from '../systems/AudioManager';
import type { SerializedExplorationState } from '../systems/ExplorationMapSystem';
import {
  EquipmentState,
  InventorySlot,
  sanitizeSingleSlot,
  sanitizeSlots,
} from '../systems/InventorySystem';
import { SurvivalState } from '../systems/SurvivalSystem';
import type { SerializedEffectsPayload as TemporaryEffectsSavePayload } from '../systems/TemporaryEffectsManager';
import type { WeatherSavePayload } from '../systems/WeatherManager';
import { SerializedWorldChanges } from '../systems/WorldStateManager';
import type { CatCompanionSavePayload } from '../wildlife/CatCompanionSystem';
import type { WildlifeSavePayload } from '../wildlife/WildlifeManager';

const DB_NAME = 'eight-world-db';
const DB_VERSION = 5;
const STORE_NAME = 'worlds';

// V5 active keys + V4 & V3 read-only seamless migration sources
const ACTIVE_KEY_V5 = 'active_world_v5';
const BACKUP_KEY_V5 = 'backup_world_v5';
const LS_KEY_V5 = 'eight_save_v5';

const ACTIVE_KEY_V4 = 'active_world_v4';
const BACKUP_KEY_V4 = 'backup_world_v4';
const LS_KEY_V4 = 'eight_save_v4';

const ACTIVE_KEY_V3 = 'active_world_v3';
const BACKUP_KEY_V3 = 'backup_world_v3';
const LS_KEY_V3 = 'eight_save_v3';

// Legacy V1/V2 read-only inspection keys
const LEGACY_ACTIVE_KEY = 'active_world';
const LEGACY_BACKUP_KEY = 'backup_world';
const LEGACY_LS_KEY = 'eight_save_v2';

const AUDIO_KEY = 'audio_settings';

/** Versioned V5 persistent save snapshot for 1024 x 1024 saves (backward compatible with V3 & V4) */
export interface WorldSaveDataV5 {
  schemaVersion: 5;
  worldGenVersion: number;
  seed: string;
  worldSize: number;
  chunkSize: number;
  clock: {
    day: number;
    minuteOfDay: number;
  };
  player: {
    tileX: number;
    tileY: number;
    facing: FacingDirection;
    survival: SurvivalState;
    inventory: InventorySlot[];
    equipment: EquipmentState;
    selectedQuickFoodId?: string | null;
  };
  changes: SerializedWorldChanges;
  exploration?: SerializedExplorationState;
  weather?: WeatherSavePayload;
  cat?: CatCompanionSavePayload;
  farming?: FarmingSavePayload;
  wildlife?: WildlifeSavePayload;
  effects?: TemporaryEffectsSavePayload;
  updatedAt: number;
}

export type WorldSaveDataV4 = WorldSaveDataV5;
export type WorldSaveDataV3 = WorldSaveDataV5;

/** Legacy V1/V2 save metadata surfaced safely when incompatible with 1024x1024 world gen */
export interface LegacyIncompatibleSaveInfo {
  schemaVersion: number;
  seed: string;
  day: number;
  worldSize: number;
  worldGenVersion: number;
  updatedAt: number;
}

export interface WorldSaveLoadStatus {
  activeSave: WorldSaveDataV5 | null;
  legacyIncompatible: LegacyIncompatibleSaveInfo | null;
}

function inspectLegacyRecord(raw: unknown): LegacyIncompatibleSaveInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const seed = typeof rec.seed === 'string' ? rec.seed.trim() : '';
  if (!seed) return null;

  const schemaVersion = Number(rec.schemaVersion ?? 1);
  const worldSize = Number(rec.worldSize ?? 512);
  const worldGenVersion = Number(rec.worldGenVersion ?? (schemaVersion <= 1 ? 1 : 2));

  if (
    (schemaVersion === 3 || schemaVersion === 4 || schemaVersion === 5) &&
    worldSize === WORLD_CONFIG.WORLD_SIZE &&
    worldGenVersion >= 3
  ) {
    return null;
  }

  const clk = (rec.clock && typeof rec.clock === 'object' ? rec.clock : {}) as Record<
    string,
    unknown
  >;
  return {
    schemaVersion: Number.isFinite(schemaVersion) ? schemaVersion : 1,
    seed,
    day: Math.max(1, Math.floor(Number(clk.day) || 1)),
    worldSize: Number.isFinite(worldSize) ? worldSize : 512,
    worldGenVersion: Number.isFinite(worldGenVersion) ? worldGenVersion : 1,
    updatedAt: Number(rec.updatedAt) || 0,
  };
}

/**
 * Validate, sanitize, and seamlessly migrate V3, V4, or V5 1024x1024 world saves into schemaVersion 5.
 * Preserves inventory, equipment, stats, clock, exploration, placed workstations, farm plots,
 * cat bond state, and initializes defaults for new V5 features (effects, placedTiles, respawnPoint).
 */
export function normalizeSaveRecordV5(raw: unknown): WorldSaveDataV5 | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.seed !== 'string' || rec.seed.trim().length === 0) return null;

  const ver = Number(rec.schemaVersion);
  if (ver !== 3 && ver !== 4 && ver !== 5) return null;
  const worldSize = Number(rec.worldSize);
  const worldGenVersion = Number(rec.worldGenVersion);
  if (worldSize !== WORLD_CONFIG.WORLD_SIZE || worldGenVersion < 3) {
    return null;
  }

  const p = (rec.player && typeof rec.player === 'object'
    ? rec.player
    : {}) as Record<string, unknown>;
  const tileX = Number(p.tileX);
  const tileY = Number(p.tileY);

  const clk = (rec.clock && typeof rec.clock === 'object'
    ? rec.clock
    : {}) as Record<string, unknown>;
  const surv = (p.survival && typeof p.survival === 'object'
    ? p.survival
    : {}) as Partial<SurvivalState>;
  const eq = (p.equipment && typeof p.equipment === 'object'
    ? p.equipment
    : {}) as Partial<EquipmentState>;
  const ch = (rec.changes && typeof rec.changes === 'object'
    ? rec.changes
    : {}) as Partial<SerializedWorldChanges>;

  const validFacings = new Set(['down', 'up', 'left', 'right']);
  const facing: FacingDirection =
    typeof p.facing === 'string' && validFacings.has(p.facing)
      ? (p.facing as FacingDirection)
      : 'down';

  const clamp100 = (v: unknown, fallback: number) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(100, n));
  };

  const health = clamp100(surv.health, 100);
  const rawMin = Number(clk.minuteOfDay);
  const minuteOfDay = Number.isFinite(rawMin)
    ? ((rawMin % BALANCE_CONFIG.CLOCK.MINUTES_PER_DAY) +
        BALANCE_CONFIG.CLOCK.MINUTES_PER_DAY) %
      BALANCE_CONFIG.CLOCK.MINUTES_PER_DAY
    : BALANCE_CONFIG.CLOCK.START_MINUTE;

  const rawQuickFood = p.selectedQuickFoodId;
  const quickFoodDef = typeof rawQuickFood === 'string' ? getItemDef(rawQuickFood) : undefined;
  const selectedQuickFoodId =
    quickFoodDef && quickFoodDef.consume
      ? quickFoodDef.id
      : null;

  let exploration: SerializedExplorationState | undefined;
  if (rec.exploration && typeof rec.exploration === 'object') {
    const ex = rec.exploration as Record<string, unknown>;
    if (typeof ex.exploredRle === 'string' && Number(ex.gridSize) === WORLD_CONFIG.EXPLORATION.GRID_SIZE) {
      exploration = {
        gridSize: WORLD_CONFIG.EXPLORATION.GRID_SIZE,
        exploredRle: ex.exploredRle,
        discoveredLandmarks: Array.isArray(ex.discoveredLandmarks)
          ? ex.discoveredLandmarks.filter((v): v is string => typeof v === 'string')
          : [],
      };
    }
  }

  const weather =
    rec.weather && typeof rec.weather === 'object'
      ? (rec.weather as WeatherSavePayload)
      : undefined;
  const cat =
    rec.cat && typeof rec.cat === 'object'
      ? (rec.cat as CatCompanionSavePayload)
      : undefined;
  const farming =
    rec.farming && typeof rec.farming === 'object'
      ? (rec.farming as FarmingSavePayload)
      : undefined;
  const wildlife =
    rec.wildlife && typeof rec.wildlife === 'object'
      ? (rec.wildlife as WildlifeSavePayload)
      : undefined;
  const effects =
    rec.effects && typeof rec.effects === 'object'
      ? (rec.effects as TemporaryEffectsSavePayload)
      : undefined;

  return {
    schemaVersion: 5,
    worldGenVersion: BALANCE_CONFIG.WORLD_GEN_VERSION,
    seed: rec.seed.trim(),
    worldSize: WORLD_CONFIG.WORLD_SIZE,
    chunkSize: Number(rec.chunkSize) || WORLD_CONFIG.CHUNK_SIZE,
    clock: {
      day: Math.max(1, Math.floor(Number(clk.day) || BALANCE_CONFIG.CLOCK.START_DAY)),
      minuteOfDay,
    },
    player: {
      tileX: Number.isFinite(tileX) ? tileX : 512,
      tileY: Number.isFinite(tileY) ? tileY : 512,
      facing,
      survival: {
        health,
        hunger: clamp100(surv.hunger, 100),
        thirst: clamp100(surv.thirst, 100),
        temperature: clamp100(surv.temperature, BALANCE_CONFIG.SURVIVAL.IDEAL_TEMP),
        stamina: clamp100(surv.stamina, 100),
        isDead: health <= 0,
        deathCause: health <= 0 ? String(surv.deathCause || 'Survival hazard') : '',
      },
      inventory: sanitizeSlots(p.inventory, BALANCE_CONFIG.INVENTORY.PLAYER_SLOTS),
      equipment: {
        mainHand: sanitizeSingleSlot(eq.mainHand),
        offHand: sanitizeSingleSlot(eq.offHand),
      },
      selectedQuickFoodId,
    },
    changes: {
      nodes: Array.isArray(ch.nodes) ? ch.nodes : [],
      placedObjects: Array.isArray(ch.placedObjects) ? ch.placedObjects : [],
      droppedItems: Array.isArray(ch.droppedItems) ? ch.droppedItems : [],
      placedTiles: Array.isArray(ch.placedTiles) ? ch.placedTiles : [],
      respawnPoint: ch.respawnPoint && typeof ch.respawnPoint === 'object' ? ch.respawnPoint : null,
      discoveredRecipes: Array.isArray(ch.discoveredRecipes) ? ch.discoveredRecipes : [],
      nextIdCounter: Math.max(1, Math.floor(Number(ch.nextIdCounter) || 1)),
    },
    exploration,
    weather,
    cat,
    farming,
    wildlife,
    effects,
    updatedAt: Number(rec.updatedAt) || Date.now(),
  };
}

export const normalizeSaveRecordV4 = normalizeSaveRecordV5;
export const normalizeSaveRecordV3 = normalizeSaveRecordV5;

function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function readKey(db: IDBDatabase, key: string): Promise<unknown> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function tryReadLocalStorage(key: string): unknown {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Inspect V5 saves first, then seamlessly migrate any valid V4 or V3 1024x1024 save into V5,
 * and surface V1/V2 incompatible saves strictly read-only.
 */
export async function loadWorldSaveStatus(): Promise<WorldSaveLoadStatus> {
  const db = await openDatabase();
  const v5Candidates: unknown[] = [];
  const v4Candidates: unknown[] = [];
  const v3Candidates: unknown[] = [];

  if (db) {
    v5Candidates.push(await readKey(db, ACTIVE_KEY_V5));
    v5Candidates.push(await readKey(db, BACKUP_KEY_V5));
    v4Candidates.push(await readKey(db, ACTIVE_KEY_V4));
    v4Candidates.push(await readKey(db, BACKUP_KEY_V4));
    v3Candidates.push(await readKey(db, ACTIVE_KEY_V3));
    v3Candidates.push(await readKey(db, BACKUP_KEY_V3));
  }
  v5Candidates.push(tryReadLocalStorage(LS_KEY_V5));
  v4Candidates.push(tryReadLocalStorage(LS_KEY_V4));
  v3Candidates.push(tryReadLocalStorage(LS_KEY_V3));

  for (const raw of [...v5Candidates, ...v4Candidates, ...v3Candidates]) {
    const normalized = normalizeSaveRecordV5(raw);
    if (normalized) {
      return { activeSave: normalized, legacyIncompatible: null };
    }
  }

  const legacyCandidates: unknown[] = [...v5Candidates, ...v4Candidates, ...v3Candidates];
  if (db) {
    legacyCandidates.push(await readKey(db, LEGACY_ACTIVE_KEY));
    legacyCandidates.push(await readKey(db, LEGACY_BACKUP_KEY));
  }
  legacyCandidates.push(tryReadLocalStorage(LEGACY_LS_KEY));

  for (const raw of legacyCandidates) {
    const legacy = inspectLegacyRecord(raw);
    if (legacy) {
      return { activeSave: null, legacyIncompatible: legacy };
    }
  }

  return { activeSave: null, legacyIncompatible: null };
}

export async function loadActiveWorldSave(): Promise<WorldSaveDataV5 | null> {
  const status = await loadWorldSaveStatus();
  return status.activeSave;
}

export async function saveActiveWorld(data: WorldSaveDataV5): Promise<boolean> {
  const payload: WorldSaveDataV5 = {
    ...data,
    schemaVersion: 5,
    worldGenVersion: BALANCE_CONFIG.WORLD_GEN_VERSION,
    worldSize: WORLD_CONFIG.WORLD_SIZE,
    updatedAt: Date.now(),
  };

  let saved = false;
  const db = await openDatabase();
  if (db) {
    try {
      const existing = await readKey(db, ACTIVE_KEY_V5);
      saved = await new Promise<boolean>((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        if (existing) {
          store.put(existing, BACKUP_KEY_V5);
        }
        store.put(payload, ACTIVE_KEY_V5);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      });
    } catch {
      saved = false;
    }
  }

  try {
    const json = JSON.stringify(payload);
    if (json.length < 2_400_000) {
      window.localStorage.setItem(LS_KEY_V5, json);
      saved = true;
    }
  } catch {
    // ignore quota errors
  }

  return saved;
}

export async function loadAudioSettings(): Promise<AudioSettings> {
  const db = await openDatabase();
  let raw: unknown = null;
  if (db) {
    raw = await readKey(db, AUDIO_KEY);
  }
  if (!raw) {
    raw = tryReadLocalStorage('eight_audio_v2');
  }
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_AUDIO_SETTINGS };
  const s = raw as Partial<AudioSettings>;
  const c = (v: unknown, fb: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : fb;
  };
  return {
    masterVolume: c(s.masterVolume, DEFAULT_AUDIO_SETTINGS.masterVolume),
    sfxVolume: c(s.sfxVolume, DEFAULT_AUDIO_SETTINGS.sfxVolume),
    ambientVolume: c(s.ambientVolume, DEFAULT_AUDIO_SETTINGS.ambientVolume),
    muted: Boolean(s.muted),
  };
}

export async function saveAudioSettings(settings: AudioSettings): Promise<void> {
  try {
    window.localStorage.setItem('eight_audio_v2', JSON.stringify(settings));
  } catch {
    // ignore
  }
  const db = await openDatabase();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(settings, AUDIO_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore
  }
}
