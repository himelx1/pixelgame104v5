import Phaser from 'phaser';
import { WORLD_CONFIG } from '../config/worldConfig';
import { hashCoordsFloat, hashCoordsUint32 } from '../math/SeedManager';
import { WorldStateManager } from '../systems/WorldStateManager';
import { BiomeId, TileFlag, WaterType, WorldData } from '../world/types';
import {
  AnimalEntity,
  isAnimalTilePassable,
  stepAnimalAI,
} from './AnimalAI';
import {
  AnimalSpeciesConfig,
  AnimalState,
  getBiomeWildlifeCandidates,
  getWildlifeSpecies,
} from './AnimalSpeciesConfig';
import { getAnimalTextureKey } from './AnimalSpriteBuilder';

const CS = WORLD_CONFIG.CHUNK_SIZE;

export interface PersistedAnimalRecord {
  uid: string;
  speciesId: string;
  tx: number;
  ty: number;
  homeX: number;
  homeY: number;
  homeBiome: BiomeId;
  facingRight: boolean;
}

export interface WildlifeSavePayload {
  chunkPopulations: Record<string, PersistedAnimalRecord[]>;
}

/**
 * Deterministic, chunk-based wildlife ecosystem coordinator.
 * Spawns natural packs/individuals matched to each chunk's biome and shorelines,
 * preserves chunk populations across load/unload transitions without duplication,
 * and throttles distant creature updates for smooth mobile FPS.
 */
export class WildlifeManager {
  private readonly scene: Phaser.Scene;
  private readonly world: WorldData;
  private readonly worldState: WorldStateManager;

  private readonly active = new Map<string, AnimalEntity[]>();
  private readonly chunkCache = new Map<string, PersistedAnimalRecord[]>();
  private readonly spritePool: Array<{
    sprite: Phaser.GameObjects.Image;
    shadow: Phaser.GameObjects.Image;
  }> = [];

  private distantAccum = 0;

  constructor(
    scene: Phaser.Scene,
    world: WorldData,
    worldState: WorldStateManager,
    saved?: WildlifeSavePayload
  ) {
    this.scene = scene;
    this.world = world;
    this.worldState = worldState;

    if (saved?.chunkPopulations) {
      for (const [key, list] of Object.entries(saved.chunkPopulations)) {
        if (Array.isArray(list)) {
          this.chunkCache.set(key, list);
        }
      }
    }
  }

  private allocVisuals(
    speciesId: string
  ): { sprite: Phaser.GameObjects.Image; shadow: Phaser.GameObjects.Image } {
    const recycled = this.spritePool.pop();
    if (recycled) {
      recycled.sprite
        .setTexture(getAnimalTextureKey(speciesId, 'idle'))
        .setOrigin(0.5, 0.88)
        .setVisible(true)
        .setActive(true);
      recycled.shadow.setVisible(true).setActive(true);
      return recycled;
    }

    const shadow = this.scene.add
      .image(0, 0, 'shadow_small')
      .setOrigin(0.5, 0.5)
      .setAlpha(0.32);
    const sprite = this.scene.add
      .image(0, 0, getAnimalTextureKey(speciesId, 'idle'))
      .setOrigin(0.5, 0.88);
    return { sprite, shadow };
  }

  private releaseVisuals(a: AnimalEntity): void {
    a.sprite.setVisible(false).setActive(false);
    a.shadow.setVisible(false).setActive(false);
    if (this.spritePool.length < 96) {
      this.spritePool.push({ sprite: a.sprite, shadow: a.shadow });
    } else {
      a.sprite.destroy();
      a.shadow.destroy();
    }
  }

  public syncLoadedChunks(loadedChunkKeys: Iterable<{ key: string; cx: number; cy: number }>): void {
    const wanted = new Set<string>();
    for (const chunk of loadedChunkKeys) {
      wanted.add(chunk.key);
      if (!this.active.has(chunk.key)) {
        this.activateChunk(chunk.key, chunk.cx, chunk.cy);
      }
    }

    for (const [key, entities] of this.active) {
      if (!wanted.has(key)) {
        this.deactivateChunk(key, entities);
      }
    }
  }

  private activateChunk(key: string, cx: number, cy: number): void {
    let records = this.chunkCache.get(key);
    if (!records) {
      records = this.seedChunkWildlife(key, cx, cy);
      this.chunkCache.set(key, records);
    }

    const spawned: AnimalEntity[] = [];
    for (const rec of records) {
      const sp = getWildlifeSpecies(rec.speciesId);
      if (!sp) continue;

      const gx = Math.max(2, Math.min(this.world.size - 3, Math.floor(rec.tx)));
      const gy = Math.max(2, Math.min(this.world.size - 3, Math.floor(rec.ty)));
      const elevTier = this.world.elevTier[gy * this.world.size + gx];
      const { sprite, shadow } = this.allocVisuals(sp.id);

      const ent: AnimalEntity = {
        uid: rec.uid,
        species: sp,
        chunkKey: key,
        homeX: rec.homeX,
        homeY: rec.homeY,
        homeBiome: rec.homeBiome,
        tx: rec.tx,
        ty: rec.ty,
        vx: 0,
        vy: 0,
        elevTier,
        facingRight: rec.facingRight,
        state: 'idle',
        stateTimer: 0.4 + Math.random() * 1.8,
        targetX: rec.tx,
        targetY: rec.ty,
        flyLiftPx: sp.gait === 'fly' ? 10 : 0,
        hopPhase: Math.random() * Math.PI * 2,
        animTimer: Math.random() * 4,
        frameName: 'idle',
        sprite,
        shadow,
      };
      spawned.push(ent);
    }

    this.active.set(key, spawned);
  }

  private deactivateChunk(key: string, entities: AnimalEntity[]): void {
    const records: PersistedAnimalRecord[] = [];
    for (const a of entities) {
      records.push({
        uid: a.uid,
        speciesId: a.species.id,
        tx: Number(a.tx.toFixed(2)),
        ty: Number(a.ty.toFixed(2)),
        homeX: a.homeX,
        homeY: a.homeY,
        homeBiome: a.homeBiome,
        facingRight: a.facingRight,
      });
      this.releaseVisuals(a);
    }
    this.chunkCache.set(key, records);
    this.active.delete(key);
  }

  /**
   * Deterministically generates species groups for a chunk based on its habitat tiles & shorelines.
   */
  private seedChunkWildlife(
    key: string,
    cx: number,
    cy: number
  ): PersistedAnimalRecord[] {
    const out: PersistedAnimalRecord[] = [];
    const baseGx = cx * CS;
    const baseGy = cy * CS;
    const size = this.world.size;

    // Sample candidate walkable spots inside this chunk
    const landSpots: Array<{ gx: number; gy: number; biome: BiomeId; nearWater: boolean }> = [];
    for (let ly = 2; ly < CS - 2; ly += 4) {
      for (let lx = 2; lx < CS - 2; lx += 4) {
        const gx = baseGx + lx;
        const gy = baseGy + ly;
        if (gx < 3 || gy < 3 || gx >= size - 3 || gy >= size - 3) continue;
        const idx = gy * size + gx;
        if (this.world.waterType[idx] !== WaterType.None) continue;
        if ((this.world.tileFlags[idx] & TileFlag.Lava) !== 0) continue;
        if (this.worldState.isSolidObstacleAt(gx, gy)) continue;

        // Avoid cluttering the immediate player spawn tile (~3.5 tiles)
        const dSpawn = Math.hypot(gx - this.world.spawn.tileX, gy - this.world.spawn.tileY);
        if (dSpawn < 4.5) continue;

        let nearWater = false;
        for (let dy = -2; dy <= 2 && !nearWater; dy += 2) {
          for (let dx = -2; dx <= 2; dx += 2) {
            const w = this.world.waterType[(gy + dy) * size + (gx + dx)];
            if (w !== WaterType.None) {
              nearWater = true;
              break;
            }
          }
        }
        landSpots.push({
          gx,
          gy,
          biome: this.world.biome[idx] as BiomeId,
          nearWater,
        });
      }
    }

    if (landSpots.length === 0) return out;

    // Density gate (~65% of habitable chunks carry 1-2 packs, capping global density cleanly)
    const popRoll = hashCoordsFloat(this.world.rootSeed, cx, cy, 404);
    if (popRoll > 0.72) return out;

    const numPacks = popRoll < 0.25 && landSpots.length > 10 ? 2 : 1;
    let seq = 0;

    for (let p = 0; p < numPacks; p++) {
      const anchorRoll = hashCoordsUint32(this.world.rootSeed, cx * 7 + p, cy * 11, 405);
      const anchor = landSpots[anchorRoll % landSpots.length];
      const candidates = getBiomeWildlifeCandidates(anchor.biome);
      if (candidates.length === 0) continue;

      // Boost shoreline specialists if anchor is near river/lake
      let totalW = 0;
      const weights = candidates.map((c) => {
        const mult = c.prefersWaterEdge ? (anchor.nearWater ? 2.8 : 0.22) : 1;
        const w = c.spawnWeight * mult;
        totalW += w;
        return w;
      });

      let pick = hashCoordsFloat(this.world.rootSeed, cx + p * 13, cy + p * 19, 406) * totalW;
      let chosen: AnimalSpeciesConfig = candidates[0];
      for (let i = 0; i < candidates.length; i++) {
        pick -= weights[i];
        if (pick <= 0) {
          chosen = candidates[i];
          break;
        }
      }

      const [minG, maxG] = chosen.groupSize;
      const span = Math.max(1, maxG - minG + 1);
      const count =
        minG +
        (hashCoordsUint32(this.world.rootSeed, cx + p * 5, cy, 407) % span);

      for (let m = 0; m < count; m++) {
        const ox =
          (hashCoordsFloat(this.world.rootSeed, anchor.gx + m * 3, anchor.gy, 408) - 0.5) * 3.5;
        const oy =
          (hashCoordsFloat(this.world.rootSeed, anchor.gx, anchor.gy + m * 3, 409) - 0.5) * 3.5;
        const gx = Math.max(3, Math.min(size - 4, Math.round(anchor.gx + ox)));
        const gy = Math.max(3, Math.min(size - 4, Math.round(anchor.gy + oy)));
        const idx = gy * size + gx;
        if (!isAnimalTilePassable(chosen, this.world, this.worldState, gx, gy, this.world.elevTier[idx], chosen.canFly)) {
          continue;
        }
        out.push({
          uid: `wl_${key}_${seq++}`,
          speciesId: chosen.id,
          tx: gx + 0.5,
          ty: gy + 0.5,
          homeX: anchor.gx + 0.5,
          homeY: anchor.gy + 0.5,
          homeBiome: anchor.biome,
          facingRight: (hashCoordsUint32(this.world.rootSeed, gx, gy, 410) & 1) === 0,
        });
      }
    }

    return out;
  }

  public update(
    dtSec: number,
    playerX: number,
    playerY: number,
    isNight: boolean,
    isRaining: boolean
  ): void {
    if (dtSec <= 0) return;
    const clampedDt = Math.min(0.08, dtSec);
    this.distantAccum += clampedDt;
    const tickDistant = this.distantAccum >= 0.22;
    const distantDt = tickDistant ? this.distantAccum : 0;
    if (tickDistant) this.distantAccum = 0;

    // Gather flat neighbor list once per update for herd checks
    const allActive: AnimalEntity[] = [];
    for (const list of this.active.values()) {
      for (let i = 0; i < list.length; i++) {
        allActive.push(list[i]);
      }
    }

    const ctx = {
      world: this.world,
      worldState: this.worldState,
      playerX,
      playerY,
      isNight,
      isRaining,
      neighbors: allActive,
    };

    for (let i = 0; i < allActive.length; i++) {
      const a = allActive[i];
      const dist = Math.hypot(a.tx - playerX, a.ty - playerY);
      if (dist <= 16.5) {
        stepAnimalAI(a, clampedDt, ctx);
      } else if (dist <= 30 && tickDistant) {
        stepAnimalAI(a, distantDt, ctx);
      }
    }
  }

  public getAllActiveAnimals(): readonly AnimalEntity[] {
    const out: AnimalEntity[] = [];
    for (const list of this.active.values()) {
      for (let i = 0; i < list.length; i++) out.push(list[i]);
    }
    return out;
  }

  public getChunkDebugCount(key: string): number {
    return this.active.get(key)?.length ?? this.chunkCache.get(key)?.length ?? 0;
  }

  public serialize(): WildlifeSavePayload {
    // Sync active chunks back into cache before writing save payload
    for (const [key, entities] of this.active) {
      this.chunkCache.set(
        key,
        entities.map((a) => ({
          uid: a.uid,
          speciesId: a.species.id,
          tx: Number(a.tx.toFixed(2)),
          ty: Number(a.ty.toFixed(2)),
          homeX: a.homeX,
          homeY: a.homeY,
          homeBiome: a.homeBiome,
          facingRight: a.facingRight,
        }))
      );
    }

    // Cap stored chunks to most recent 140 chunks so saves stay lightweight
    const entries = Array.from(this.chunkCache.entries());
    const sliced = entries.length > 140 ? entries.slice(entries.length - 140) : entries;
    const chunkPopulations: Record<string, PersistedAnimalRecord[]> = {};
    for (const [k, v] of sliced) {
      chunkPopulations[k] = v;
    }
    return { chunkPopulations };
  }

  public destroy(): void {
    for (const list of this.active.values()) {
      for (const a of list) {
        a.sprite.destroy();
        a.shadow.destroy();
      }
    }
    for (const pooled of this.spritePool) {
      pooled.sprite.destroy();
      pooled.shadow.destroy();
    }
    this.active.clear();
    this.spritePool.length = 0;
  }
}
