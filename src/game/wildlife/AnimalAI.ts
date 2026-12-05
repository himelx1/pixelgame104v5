import Phaser from 'phaser';
import { computeGroundDepth, tileToScreen } from '../math/Isometric';
import { WorldStateManager } from '../systems/WorldStateManager';
import { BiomeId, TileFlag, WaterType, WorldData } from '../world/types';
import { AnimalSpeciesConfig, AnimalState } from './AnimalSpeciesConfig';
import { AnimalFrameName, getAnimalTextureKey } from './AnimalSpriteBuilder';

export interface AnimalEntity {
  uid: string;
  species: AnimalSpeciesConfig;
  chunkKey: string;
  homeX: number;
  homeY: number;
  homeBiome: BiomeId;
  tx: number;
  ty: number;
  vx: number;
  vy: number;
  elevTier: number;
  facingRight: boolean;
  state: AnimalState;
  stateTimer: number;
  targetX: number;
  targetY: number;
  flyLiftPx: number;
  hopPhase: number;
  animTimer: number;
  frameName: AnimalFrameName;
  sprite: Phaser.GameObjects.Image;
  shadow: Phaser.GameObjects.Image;
}

export interface AnimalUpdateContext {
  world: WorldData;
  worldState: WorldStateManager;
  playerX: number;
  playerY: number;
  isNight: boolean;
  isRaining: boolean;
  neighbors: readonly AnimalEntity[];
}

export function isAnimalTilePassable(
  species: AnimalSpeciesConfig,
  world: WorldData,
  worldState: WorldStateManager,
  gx: number,
  gy: number,
  fromElev: number,
  isFlying: boolean
): boolean {
  if (gx < 2 || gy < 2 || gx >= world.size - 2 || gy >= world.size - 2) return false;
  const idx = gy * world.size + gx;
  const flags = world.tileFlags[idx];
  if ((flags & TileFlag.Lava) !== 0) return false;

  const water = world.waterType[idx];
  if (water !== WaterType.None && !species.canSwim && !isFlying) {
    return false;
  }

  const nextElev = world.elevTier[idx];
  if (!isFlying && Math.abs(nextElev - fromElev) > 1) return false;

  if (!isFlying && worldState.isSolidObstacleAt(gx, gy)) return false;
  return true;
}

function findNearbyWaterTarget(
  world: WorldData,
  tx: number,
  ty: number,
  radius: number
): { x: number; y: number } | null {
  const cx = Math.floor(tx);
  const cy = Math.floor(ty);
  let bestDist = Infinity;
  let best: { x: number; y: number } | null = null;
  for (let dy = -radius; dy <= radius; dy += 2) {
    for (let dx = -radius; dx <= radius; dx += 2) {
      const gx = cx + dx;
      const gy = cy + dy;
      if (gx < 2 || gy < 2 || gx >= world.size - 2 || gy >= world.size - 2) continue;
      const idx = gy * world.size + gx;
      if (world.waterType[idx] !== WaterType.None) {
        const d = dx * dx + dy * dy;
        if (d < bestDist) {
          bestDist = d;
          best = { x: gx + 0.5, y: gy + 0.5 };
        }
      }
    }
  }
  return best;
}

function pickWeightedBehavior(
  a: AnimalEntity,
  ctx: AnimalUpdateContext
): { state: AnimalState; duration: number } {
  const sp = a.species;
  const w = sp.behaviorWeights;
  const preferSleep =
    (sp.diurnal === 'day' && ctx.isNight) ||
    (sp.diurnal === 'night' && !ctx.isNight);

  const wanderW = preferSleep ? w.wander * 0.35 : w.wander;
  const eatW = w.eat;
  const drinkW = w.drink;
  const restW = ctx.isRaining ? w.rest * 1.45 : w.rest;
  const sleepW = preferSleep ? Math.max(25, w.sleep * 4.5) : w.sleep;

  const total = wanderW + eatW + drinkW + restW + sleepW;
  let roll = Math.random() * total;

  if ((roll -= wanderW) < 0) {
    return { state: 'wander', duration: 2.2 + Math.random() * 2.8 };
  }
  if ((roll -= eatW) < 0) {
    return { state: 'eat', duration: 2.0 + Math.random() * 2.5 };
  }
  if ((roll -= drinkW) < 0) {
    const waterSpot = findNearbyWaterTarget(ctx.world, a.tx, a.ty, 7);
    if (waterSpot) {
      a.targetX = waterSpot.x;
      a.targetY = waterSpot.y;
      return { state: 'drink', duration: 2.6 + Math.random() * 1.8 };
    }
    return { state: 'eat', duration: 2.0 + Math.random() * 1.8 };
  }
  if ((roll -= restW) < 0) {
    return { state: 'rest', duration: 2.6 + Math.random() * 3.4 };
  }
  return { state: 'sleep', duration: preferSleep ? 6.0 + Math.random() * 5.0 : 3.2 + Math.random() * 2.5 };
}

function pickWanderTarget(a: AnimalEntity, ctx: AnimalUpdateContext): void {
  const distFromHome = Math.hypot(a.tx - a.homeX, a.ty - a.homeY);
  if (distFromHome > 11) {
    a.targetX = a.homeX + (Math.random() - 0.5) * 3;
    a.targetY = a.homeY + (Math.random() - 0.5) * 3;
    a.state = 'return_to_habitat';
    a.stateTimer = 4.5;
    return;
  }

  // Herd cohesion gently pulls social animals toward same-species groupmates
  let herdPullX = 0;
  let herdPullY = 0;
  if (a.species.herdFactor > 0.25) {
    let count = 0;
    for (let i = 0; i < ctx.neighbors.length; i++) {
      const n = ctx.neighbors[i];
      if (n !== a && n.species.id === a.species.id) {
        const d = Math.hypot(n.tx - a.tx, n.ty - a.ty);
        if (d > 2.2 && d < 10) {
          herdPullX += (n.tx - a.tx) * a.species.herdFactor * 0.45;
          herdPullY += (n.ty - a.ty) * a.species.herdFactor * 0.45;
          count++;
        }
      }
    }
    if (count > 0) {
      herdPullX /= count;
      herdPullY /= count;
    }
  }

  const angle = Math.random() * Math.PI * 2;
  const dist = a.species.sizeCategory === 'tiny' ? 1.8 + Math.random() * 2.8 : 2.5 + Math.random() * 4.5;
  a.targetX = a.tx + Math.cos(angle) * dist + herdPullX;
  a.targetY = a.ty + Math.sin(angle) * dist + herdPullY;
}

export function stepAnimalAI(
  a: AnimalEntity,
  dtSec: number,
  ctx: AnimalUpdateContext
): void {
  const sp = a.species;
  const distToPlayer = Math.hypot(a.tx - ctx.playerX, a.ty - ctx.playerY);

  // Threat reaction check (never traps player or hurts player; realistic natural wildlife)
  if (distToPlayer < sp.fleeRadius && a.state !== 'flee') {
    if (sp.fleeStyle === 'defensive_curl') {
      a.state = 'rest';
      a.stateTimer = 2.4;
      a.vx = 0;
      a.vy = 0;
    } else {
      a.state = 'flee';
      a.stateTimer = 2.6 + Math.random() * 1.4;
      const awayX = a.tx - ctx.playerX;
      const awayY = a.ty - ctx.playerY;
      const len = Math.hypot(awayX, awayY) || 1;
      let fleeX = a.tx + (awayX / len) * 6.5 + (Math.random() - 0.5) * 2.2;
      let fleeY = a.ty + (awayY / len) * 6.5 + (Math.random() - 0.5) * 2.2;

      if (sp.fleeStyle === 'dive_water') {
        const w = findNearbyWaterTarget(ctx.world, a.tx, a.ty, 7);
        if (w) {
          fleeX = w.x;
          fleeY = w.y;
        }
      }
      a.targetX = fleeX;
      a.targetY = fleeY;
    }
  } else if (
    distToPlayer < sp.alertRadius &&
    distToPlayer >= sp.fleeRadius &&
    a.state !== 'flee' &&
    a.state !== 'alert' &&
    a.state !== 'return_to_habitat'
  ) {
    a.state = 'alert';
    a.stateTimer = 1.1 + Math.random() * 0.9;
    a.vx = 0;
    a.vy = 0;
    // Turn head subtly toward player
    const isoDx = ctx.playerX - a.tx - (ctx.playerY - a.ty);
    if (Math.abs(isoDx) > 0.1) {
      a.facingRight = isoDx >= 0;
    }
  }

  // State timer & transitions
  a.stateTimer -= dtSec;
  if (a.stateTimer <= 0) {
    if (a.state === 'flee') {
      const distHome = Math.hypot(a.tx - a.homeX, a.ty - a.homeY);
      if (distHome > 11) {
        a.state = 'return_to_habitat';
        a.targetX = a.homeX;
        a.targetY = a.homeY;
        a.stateTimer = 4.5;
      } else {
        a.state = 'idle';
        a.stateTimer = 1.2 + Math.random() * 1.4;
      }
    } else if (a.state === 'alert') {
      if (distToPlayer < sp.fleeRadius * 1.1) {
        a.state = 'flee';
        a.stateTimer = 2.4;
      } else {
        a.state = 'idle';
        a.stateTimer = 1.2;
      }
    } else if (a.state === 'wander' || a.state === 'walk' || a.state === 'run' || a.state === 'return_to_habitat') {
      a.state = 'idle';
      a.stateTimer = 1.0 + Math.random() * 2.2;
    } else {
      const next = pickWeightedBehavior(a, ctx);
      a.state = next.state;
      a.stateTimer = next.duration;
      if (a.state === 'wander') {
        pickWanderTarget(a, ctx);
      }
    }
  }

  // Movement computation
  const isMoving =
    a.state === 'wander' ||
    a.state === 'walk' ||
    a.state === 'run' ||
    a.state === 'flee' ||
    a.state === 'return_to_habitat' ||
    (a.state === 'drink' && Math.hypot(a.targetX - a.tx, a.targetY - a.ty) > 1.0);

  const isAirborne =
    (sp.canFly && a.state === 'flee') || sp.gait === 'fly';

  if (isMoving) {
    const dx = a.targetX - a.tx;
    const dy = a.targetY - a.ty;
    const dist = Math.hypot(dx, dy);

    if (dist < 0.35) {
      if (a.state === 'drink') {
        a.vx = 0;
        a.vy = 0;
      } else {
        a.state = 'idle';
        a.stateTimer = 1.0 + Math.random() * 1.6;
        a.vx = 0;
        a.vy = 0;
      }
    } else {
      let speed = a.state === 'flee' || a.state === 'run' ? sp.runSpeed : sp.walkSpeed;

      // Hop-gait pulse: rabbits, frogs, hares move in springy bursts!
      if (sp.gait === 'hop' && a.state !== 'flee') {
        a.hopPhase += dtSec * 6.5;
        const burst = Math.max(0.15, Math.sin(a.hopPhase));
        speed *= 0.45 + burst * 0.85;
      }

      const stepX = (dx / dist) * speed * dtSec;
      const stepY = (dy / dist) * speed * dtSec;
      const nx = a.tx + stepX;
      const ny = a.ty + stepY;
      const ngx = Math.floor(nx);
      const ngy = Math.floor(ny);

      if (isAnimalTilePassable(sp, ctx.world, ctx.worldState, ngx, ngy, a.elevTier, isAirborne)) {
        a.tx = nx;
        a.ty = ny;
        a.vx = stepX / Math.max(0.001, dtSec);
        a.vy = stepY / Math.max(0.001, dtSec);
        a.elevTier = ctx.world.elevTier[ngy * ctx.world.size + ngx];

        const isoDx = stepX - stepY;
        if (Math.abs(isoDx) > 0.004) {
          a.facingRight = isoDx >= 0;
        }
      } else {
        // Blocked by cliff/water/obstacle: pick a fresh open direction rather than sliding clumsily
        if (a.state === 'flee') {
          const altAngle = Math.random() * Math.PI * 2;
          a.targetX = a.tx + Math.cos(altAngle) * 5;
          a.targetY = a.ty + Math.sin(altAngle) * 5;
        } else {
          a.state = 'idle';
          a.stateTimer = 0.8 + Math.random() * 1.1;
          a.vx = 0;
          a.vy = 0;
        }
      }
    }
  } else {
    a.vx = 0;
    a.vy = 0;
  }

  // Flight lift interpolation
  const targetLift =
    sp.gait === 'fly'
      ? a.state === 'rest' || a.state === 'sleep'
        ? 0
        : 10 + Math.sin(a.animTimer * 4.5) * 3
      : isAirborne
        ? 22
        : 0;
  a.flyLiftPx += (targetLift - a.flyLiftPx) * Math.min(1, dtSec * 5.5);

  // Choose sprite animation frame
  a.animTimer += dtSec;
  let frameName: AnimalFrameName = 'idle';
  if (a.state === 'rest' || a.state === 'sleep') {
    frameName = 'rest';
  } else if (a.state === 'eat' || a.state === 'drink') {
    frameName = Math.floor(a.animTimer * 2.2) % 2 === 0 ? 'rest' : 'idle';
  } else if (isMoving || isAirborne) {
    const rate = a.state === 'flee' ? 9.5 : 5.5;
    frameName = Math.floor(a.animTimer * rate) % 2 === 0 ? 'move_a' : 'move_b';
  }

  if (frameName !== a.frameName) {
    a.frameName = frameName;
    a.sprite.setTexture(getAnimalTextureKey(sp.id, frameName));
  }

  // Position sprite & subtle shadow
  const idx =
    Math.floor(a.ty) * ctx.world.size + Math.floor(a.tx);
  const inWater =
    idx >= 0 &&
    idx < ctx.world.waterType.length &&
    ctx.world.waterType[idx] !== WaterType.None &&
    !isAirborne;
  const spPos = tileToScreen(a.tx, a.ty, a.elevTier - (inWater ? 0.22 : 0));

  a.sprite
    .setPosition(Math.round(spPos.x), Math.round(spPos.y - a.flyLiftPx + (inWater ? 3 : 0)))
    .setFlipX(!a.facingRight)
    .setDepth(computeGroundDepth(a.tx, a.ty, isAirborne ? 1.5 : 0.14));

  a.shadow
    .setPosition(Math.round(spPos.x), Math.round(spPos.y + 1))
    .setScale(
      sp.sizeCategory === 'large'
        ? 1.1
        : sp.sizeCategory === 'medium'
          ? 0.85
          : sp.sizeCategory === 'small'
            ? 0.65
            : 0.45
    )
    .setAlpha(inWater ? 0.16 : Math.max(0.14, 0.36 - a.flyLiftPx * 0.008))
    .setDepth(-50000 + computeGroundDepth(a.tx, a.ty) * 0.01);
}
