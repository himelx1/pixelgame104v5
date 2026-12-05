import { BALANCE_CONFIG } from '../config/balanceConfig';
import { getItemDef, ToolType, WorkstationKind } from '../data/ItemRegistry';
import { FarmingManager } from '../farming/FarmingManager';
import { CropKind } from '../farming/FarmingSpriteBuilder';
import { screenInputToIsoTileDir } from '../math/Isometric';
import { clamp } from '../math/Noise';
import { DroppedItem, PlacedObject, WorldStateManager } from '../systems/WorldStateManager';
import { BiomeId, TileFlag, VegetationInstance, WaterDepth, WaterType, WorldData } from '../world/types';
import { FacingDirection } from './PlayerController';

export type NodeActionKind = 'harvest' | 'pickup' | 'chop' | 'mine';

export type InteractionTarget =
  | {
      kind: 'cat';
      bonded: boolean;
      tileX: number;
      tileY: number;
      elevTier: number;
      dist: number;
      label: string;
      sublabel: string;
    }
  | {
      kind: 'farm_harvest';
      crop: CropKind;
      gx: number;
      gy: number;
      tileX: number;
      tileY: number;
      elevTier: number;
      dist: number;
      label: string;
      sublabel: string;
    }
  | {
      kind: 'farm_plant';
      crop: CropKind;
      gx: number;
      gy: number;
      tileX: number;
      tileY: number;
      elevTier: number;
      dist: number;
      label: string;
      sublabel: string;
    }
  | {
      kind: 'farm_water';
      gx: number;
      gy: number;
      tileX: number;
      tileY: number;
      elevTier: number;
      dist: number;
      label: string;
      sublabel: string;
    }
  | {
      kind: 'farm_till';
      gx: number;
      gy: number;
      tileX: number;
      tileY: number;
      elevTier: number;
      dist: number;
      label: string;
      sublabel: string;
    }
  | {
      kind: 'farm_inspect';
      gx: number;
      gy: number;
      tileX: number;
      tileY: number;
      elevTier: number;
      dist: number;
      label: string;
      sublabel: string;
    }
  | {
      kind: 'workstation';
      object: PlacedObject;
      tileX: number;
      tileY: number;
      elevTier: number;
      dist: number;
      label: string;
      sublabel: string;
    }
  | {
      kind: 'dropped';
      dropped: DroppedItem;
      tileX: number;
      tileY: number;
      elevTier: number;
      dist: number;
      label: string;
      sublabel: string;
    }
  | {
      kind: 'node';
      prop: VegetationInstance;
      action: NodeActionKind;
      needsTool?: ToolType;
      tileX: number;
      tileY: number;
      elevTier: number;
      dist: number;
      label: string;
      sublabel: string;
    }
  | {
      kind: 'water';
      waterType: WaterType;
      tileX: number;
      tileY: number;
      elevTier: number;
      dist: number;
      label: string;
      sublabel: string;
    }
  | {
      kind: 'sand';
      tileX: number;
      tileY: number;
      elevTier: number;
      dist: number;
      label: string;
      sublabel: string;
    };

export interface TargetSummary {
  kind: InteractionTarget['kind'];
  label: string;
  sublabel: string;
  needsTool?: ToolType;
  blockedHint?: string;
}

const WS_LABELS: Record<WorkstationKind, { label: string; sub: string }> = {
  campfire: { label: 'Campfire', sub: 'Cook & warm' },
  crafting_table: { label: 'Craft Table', sub: 'Workstation' },
  storage_chest: { label: 'Open Chest', sub: '16 slots' },
  bed: { label: 'Use Bed', sub: 'Sleep 8PM–6AM' },
  furnace: { label: 'Furnace', sub: 'Smelt & bake' },
  seed_processor: { label: 'Seed Processor', sub: 'Extract seeds' },
  water_converter: { label: 'Water Converter', sub: 'Purify & brew' },
  material_processor: { label: 'Material Press', sub: 'Refine alloys' },
  spell_maker: { label: 'Spell Maker', sub: 'Brew spells' },
  respawn_shrine: { label: 'Respawn Shrine', sub: 'Set spawn point' },
  sprinkler: { label: 'Sprinkler', sub: 'Auto-waters 3×3' },
  lantern: { label: 'Lantern', sub: 'Warm light' },
  fence: { label: 'Fence', sub: 'Enclosure' },
  decor: { label: 'Decoration', sub: 'Camp decor' },
};

const WATER_NAMES: Record<WaterType, string> = {
  [WaterType.None]: 'Water',
  [WaterType.River]: 'Fresh river',
  [WaterType.Lake]: 'Fresh lake',
  [WaterType.Pond]: 'Fresh pond',
};

/**
 * Compute crisp 4-direction isometric facing from (fromX, fromY) toward (toX, toY).
 */
export function directionToward(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  fallback: FacingDirection = 'down'
): FacingDirection {
  const dx = toX - fromX;
  const dy = toY - fromY;
  if (Math.hypot(dx, dy) < 0.05) return fallback;
  // Project into 2:1 isometric screen axes
  const sx = dx - dy;
  const sy = (dx + dy) * 0.5;
  if (Math.abs(sx) >= Math.abs(sy) * 1.15) {
    return sx < 0 ? 'left' : 'right';
  }
  return sy < 0 ? 'up' : 'down';
}

/**
 * Find the closest reachable fresh water tile around the player (used for both
 * primary drinking and secondary waterskin filling button).
 */
export function findNearestWaterTile(
  world: WorldData,
  playerX: number,
  playerY: number,
  maxRange: number = BALANCE_CONFIG.INTERACTION.WATER_RANGE_TILES
): { tileX: number; tileY: number; elevTier: number; waterType: WaterType; dist: number } | null {
  const px = Math.floor(playerX);
  const py = Math.floor(playerY);
  const searchR = Math.ceil(maxRange) + 1;
  let best: {
    tileX: number;
    tileY: number;
    elevTier: number;
    waterType: WaterType;
    dist: number;
  } | null = null;

  for (let oy = -searchR; oy <= searchR; oy++) {
    const gy = py + oy;
    if (gy < 0 || gy >= world.size) continue;
    for (let ox = -searchR; ox <= searchR; ox++) {
      const gx = px + ox;
      if (gx < 0 || gx >= world.size) continue;
      const idx = gy * world.size + gx;
      const flags = world.tileFlags[idx];
      if ((flags & (TileFlag.FrozenWater | TileFlag.Lava)) !== 0) continue;
      const wt = world.waterType[idx] as WaterType;
      if (wt === WaterType.None) continue;
      const cx = gx + 0.5;
      const cy = gy + 0.5;
      const d = Math.hypot(cx - playerX, cy - playerY);
      if (d <= maxRange && (!best || d < best.dist)) {
        best = {
          tileX: cx,
          tileY: cy,
          elevTier: world.elevTier[idx],
          waterType: wt,
          dist: d,
        };
      }
    }
  }
  return best;
}

/**
 * Evaluate a single VegetationInstance to see if the player can currently interact with it.
 */
export function classifyResourceProp(
  prop: VegetationInstance,
  worldState: WorldStateManager,
  totalGameMin: number
): { action: NodeActionKind; label: string; sublabel: string; needsTool?: ToolType } | null {
  if (prop.resourceKind === 'decor') return null;

  const st = worldState.getNodeState(prop.nodeId);
  if (st?.depleted || st?.isStump) return null;

  const regen = prop.regenGameMin ?? 0;
  const isHarvested =
    regen > 0 &&
    st?.harvestedAtGameMin !== undefined &&
    totalGameMin - st.harvestedAtGameMin < regen;

  switch (prop.resourceKind) {
    case 'fruit_tree':
      if (!isHarvested) {
        return {
          action: 'harvest',
          label: 'Pick Apples',
          sublabel: 'By hand · regrows',
        };
      }
      // Once apples are harvested, player can also chop the tree with an axe
      return {
        action: 'chop',
        label: 'Chop Tree',
        sublabel: formatHpSub(st?.hp, prop.maxHp ?? BALANCE_CONFIG.INTERACTION.TREE_HP, 'Axe'),
        needsTool: 'axe',
      };

    case 'banana_tree':
      if (isHarvested) return null;
      return {
        action: 'harvest',
        label: 'Pick Bananas',
        sublabel: 'By hand · regrows',
      };

    case 'coconut_palm':
      if (isHarvested) return null;
      return {
        action: 'harvest',
        label: 'Pick Coconuts',
        sublabel: 'By hand · regrows',
      };

    case 'tree':
      return {
        action: 'chop',
        label: prop.kind === 'log' ? 'Chop Log' : 'Chop Tree',
        sublabel: formatHpSub(st?.hp, prop.maxHp ?? BALANCE_CONFIG.INTERACTION.TREE_HP, 'Axe'),
        needsTool: 'axe',
      };

    case 'rock':
      return {
        action: 'mine',
        label: 'Mine Rock',
        sublabel: formatHpSub(st?.hp, prop.maxHp ?? BALANCE_CONFIG.INTERACTION.ROCK_HP, 'Pickaxe'),
        needsTool: 'pickaxe',
      };

    case 'coal_rock':
      return {
        action: 'mine',
        label: 'Mine Coal',
        sublabel: formatHpSub(
          st?.hp,
          prop.maxHp ?? BALANCE_CONFIG.INTERACTION.COAL_ROCK_HP,
          'Pickaxe'
        ),
        needsTool: 'pickaxe',
      };

    case 'copper_rock':
    case 'iron_rock':
    case 'tin_rock':
    case 'silver_rock':
    case 'gold_rock':
    case 'crystal_rock':
    case 'mineral_rock': {
      const dropDef = prop.dropItemId ? getItemDef(prop.dropItemId) : undefined;
      return {
        action: 'mine',
        label: dropDef ? `Mine ${dropDef.name}` : 'Mine Ore',
        sublabel: formatHpSub(st?.hp, prop.maxHp ?? BALANCE_CONFIG.INTERACTION.COAL_ROCK_HP, 'Pickaxe'),
        needsTool: 'pickaxe',
      };
    }

    case 'wild_crop':
    case 'wild_fruit':
    case 'magic_flora': {
      if (isHarvested) return null;
      const dropDef = prop.dropItemId ? getItemDef(prop.dropItemId) : undefined;
      return {
        action: 'harvest',
        label: prop.harvestLabel ?? (dropDef ? `Gather ${dropDef.name}` : 'Gather'),
        sublabel: prop.resourceKind === 'magic_flora' ? 'Magical flora' : 'Wild · regrows',
      };
    }

    case 'relic_pickup':
      if (isHarvested) return null;
      return {
        action: 'pickup',
        label: prop.harvestLabel ?? 'Collect Relic',
        sublabel: 'Rare collectible',
      };

    case 'berry_bush':
      if (isHarvested) return null;
      return { action: 'harvest', label: 'Pick Berries', sublabel: 'By hand · regrows' };

    case 'carrot':
      if (isHarvested) return null;
      return { action: 'harvest', label: 'Pull Carrot', sublabel: 'By hand · regrows' };

    case 'potato':
      if (isHarvested) return null;
      return { action: 'harvest', label: 'Dig Potato', sublabel: 'By hand · regrows' };

    case 'tomato':
      if (isHarvested) return null;
      return { action: 'harvest', label: 'Pick Tomato', sublabel: 'By hand · regrows' };

    case 'cabbage':
      if (isHarvested) return null;
      return { action: 'harvest', label: 'Cut Cabbage', sublabel: 'By hand · regrows' };

    case 'corn':
      if (isHarvested) return null;
      return { action: 'harvest', label: 'Pick Corn', sublabel: 'By hand · regrows' };

    case 'onion':
      if (isHarvested) return null;
      return { action: 'harvest', label: 'Pull Onion', sublabel: 'By hand · regrows' };

    case 'mushroom':
      if (isHarvested) return null;
      return { action: 'harvest', label: 'Pick Mushroom', sublabel: 'By hand' };

    case 'branch':
      if (isHarvested) return null;
      return { action: 'pickup', label: 'Grab Branch', sublabel: 'Material' };

    case 'stone_pickup':
      if (isHarvested) return null;
      return { action: 'pickup', label: 'Grab Stone', sublabel: 'Material' };

    case 'fiber':
      if (isHarvested) return null;
      return { action: 'pickup', label: 'Pull Fiber', sublabel: 'Material' };

    case 'herb':
      if (isHarvested) return null;
      return { action: 'pickup', label: 'Pick Herb', sublabel: 'Wild herb' };

    default:
      return null;
  }
}

function formatHpSub(curHp: number | undefined, maxHp: number, _toolName: string): string {
  const rem = curHp ?? maxHp;
  return `${rem}/${maxHp} hits`;
}

function facingToScreenVec(facing: FacingDirection): { sx: number; sy: number } {
  switch (facing) {
    case 'left':
      return { sx: -1, sy: 0 };
    case 'right':
      return { sx: 1, sy: 0 };
    case 'up':
      return { sx: 0, sy: -1 };
    case 'down':
      return { sx: 0, sy: 1 };
  }
}

function capitalizeWord(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Scan nearby cat companion, farm plots, workstations, dropped items, resource nodes, water, and desert sand
 * to select the highest-priority closest contextual target.
 */
export function findBestInteractionTarget(params: {
  world: WorldData;
  worldState: WorldStateManager;
  nearbyProps: readonly VegetationInstance[];
  playerX: number;
  playerY: number;
  playerFacing: FacingDirection;
  totalGameMin: number;
  equippedTool: ToolType | null;
  equippedSeedCrop?: CropKind | null;
  cat?: { tx: number; ty: number; elevTier: number; bonded: boolean } | null;
  farming?: FarmingManager | null;
  hasFullWaterskin?: boolean;
  wateringCanCharges?: number;
  /** Optional explicit world tile clicked/tapped by player */
  pointerTile?: { tileX: number; tileY: number } | null;
}): InteractionTarget | null {
  const {
    world,
    worldState,
    nearbyProps,
    playerX,
    playerY,
    playerFacing,
    totalGameMin,
    equippedTool,
    equippedSeedCrop = null,
    cat = null,
    farming = null,
    hasFullWaterskin = false,
    wateringCanCharges = 0,
    pointerTile,
  } = params;

  const ic = BALANCE_CONFIG.INTERACTION;
  let bestTarget: InteractionTarget | null = null;
  let bestScore = Infinity;

  const focusX = pointerTile ? pointerTile.tileX : playerX;
  const focusY = pointerTile ? pointerTile.tileY : playerY;
  const pTier =
    world.elevTier[
      clamp(Math.floor(playerY), 0, world.size - 1) * world.size +
        clamp(Math.floor(playerX), 0, world.size - 1)
    ];

  const consider = (target: InteractionTarget, priorityBias: number) => {
    const focusDist = Math.hypot(target.tileX - focusX, target.tileY - focusY);
    if (pointerTile && focusDist > 1.6) return;
    const score = (pointerTile ? focusDist * 1.4 : target.dist) + priorityBias;
    if (score < bestScore) {
      bestScore = score;
      bestTarget = target;
    }
  };

  // 0. Special Immortal Cat Companion (ONLY pettable animal in the world!)
  if (cat) {
    const cDist = Math.hypot(cat.tx - playerX, cat.ty - playerY);
    if (cDist <= 2.35 && Math.abs(cat.elevTier - pTier) <= 1) {
      consider(
        {
          kind: 'cat',
          bonded: cat.bonded,
          tileX: cat.tx,
          tileY: cat.ty,
          elevTier: cat.elevTier,
          dist: cDist,
          label: cat.bonded ? 'Pet Cat' : 'Pet Stray Cat',
          sublabel: cat.bonded ? 'Bonded companion ♥' : 'Friendly cat ♥',
        },
        -0.42
      );
    }
  }

  // 0b. Farming Plots (Harvest mature, plant seeds, water crops, or till arable ground)
  if (farming) {
    for (const plot of farming.plots.values()) {
      const cx = plot.gx + 0.5;
      const cy = plot.gy + 0.5;
      const dist = Math.hypot(cx - playerX, cy - playerY);
      if (dist > 2.25 || Math.abs(plot.elevTier - pTier) > 1) continue;

      if (plot.crop && plot.stage >= 4) {
        const cropDef = getItemDef(plot.crop);
        consider(
          {
            kind: 'farm_harvest',
            crop: plot.crop,
            gx: plot.gx,
            gy: plot.gy,
            tileX: cx,
            tileY: cy,
            elevTier: plot.elevTier,
            dist,
            label: `Harvest ${cropDef?.name ?? capitalizeWord(plot.crop)}`,
            sublabel: 'Mature crop · tap for options',
          },
          -0.4
        );
      } else if (!plot.crop && equippedSeedCrop) {
        const cropDef = getItemDef(equippedSeedCrop);
        consider(
          {
            kind: 'farm_plant',
            crop: equippedSeedCrop,
            gx: plot.gx,
            gy: plot.gy,
            tileX: cx,
            tileY: cy,
            elevTier: plot.elevTier,
            dist,
            label: `Plant ${cropDef?.name ?? capitalizeWord(equippedSeedCrop)}`,
            sublabel: 'Tilled soil',
          },
          -0.38
        );
      } else if (
        plot.crop &&
        !plot.watered &&
        (equippedTool === 'watering_can' || (pointerTile && (wateringCanCharges > 0 || hasFullWaterskin)))
      ) {
        const canReady = equippedTool === 'watering_can' && wateringCanCharges > 0;
        consider(
          {
            kind: 'farm_water',
            gx: plot.gx,
            gy: plot.gy,
            tileX: cx,
            tileY: cy,
            elevTier: plot.elevTier,
            dist,
            label: canReady
              ? 'Water Crop'
              : equippedTool === 'watering_can'
                ? 'Can Empty'
                : 'Water Crop',
            sublabel:
              equippedTool === 'watering_can'
                ? `${wateringCanCharges}/8 charges`
                : 'Uses Waterskin',
          },
          equippedTool === 'watering_can' ? -0.44 : -0.1
        );
      } else if (pointerTile) {
        // Direct click/tap onto any empty or growing farm plot opens tile inspector/seed picker
        const cropDef = plot.crop ? getItemDef(plot.crop) : undefined;
        consider(
          {
            kind: 'farm_inspect',
            gx: plot.gx,
            gy: plot.gy,
            tileX: cx,
            tileY: cy,
            elevTier: plot.elevTier,
            dist,
            label: cropDef ? `Inspect ${cropDef.name}` : 'Farm Tile',
            sublabel: plot.crop ? `Stage ${plot.stage + 1}/5 · growing` : 'Tap to plant seeds',
          },
          -0.32
        );
      }
    }

    if (equippedTool === 'hoe') {
      let targetGx: number;
      let targetGy: number;
      if (pointerTile) {
        targetGx = Math.floor(pointerTile.tileX);
        targetGy = Math.floor(pointerTile.tileY);
      } else {
        const fv = facingToScreenVec(playerFacing);
        const dir = screenInputToIsoTileDir(fv.sx, fv.sy);
        targetGx = Math.floor(playerX + dir.dx * 0.95);
        targetGy = Math.floor(playerY + dir.dy * 0.95);
      }
      const dist = Math.hypot(targetGx + 0.5 - playerX, targetGy + 0.5 - playerY);
      if (dist <= 2.3 && farming.canTillTile(targetGx, targetGy).ok) {
        const tElev = world.elevTier[targetGy * world.size + targetGx];
        if (Math.abs(tElev - pTier) <= 1) {
          consider(
            {
              kind: 'farm_till',
              gx: targetGx,
              gy: targetGy,
              tileX: targetGx + 0.5,
              tileY: targetGy + 0.5,
              elevTier: tElev,
              dist,
              label: 'Till Soil',
              sublabel: 'Wooden Hoe · farmland',
            },
            -0.3
          );
        }
      }
    }
  }

  // 1. Placed workstations (skip passive fences/lanterns unless directly clicked)
  for (const obj of worldState.placedObjects.values()) {
    const dist = Math.hypot(obj.tileX - playerX, obj.tileY - playerY);
    if (dist > ic.WORKSTATION_RANGE_TILES) continue;
    if (Math.abs(obj.elevTier - pTier) > 1) continue;
    if ((obj.kind === 'fence' || obj.kind === 'lantern' || obj.kind === 'decor') && !pointerTile) {
      continue;
    }
    const info = WS_LABELS[obj.kind] ?? { label: obj.kind, sub: 'Workstation' };
    const itemLabel = obj.itemId ? getItemDef(obj.itemId)?.name : undefined;
    let label = itemLabel ?? info.label;
    let sub = info.sub;
    if (obj.campfire) {
      sub = obj.campfire.readySlot
        ? 'Food ready!'
        : obj.campfire.isLit
          ? `Lit · ${Math.ceil(obj.campfire.burnRemainingSec)}s`
          : 'Unlit · add fuel';
    } else if (obj.furnace) {
      sub = obj.furnace.outputSlot
        ? 'Output ready!'
        : obj.furnace.burnRemainingSec > 0
          ? `Smelting · ${Math.ceil(obj.furnace.burnRemainingSec)}s`
          : 'Idle kiln';
    } else if (obj.seedProcessor) {
      sub = obj.seedProcessor.outputSlot
        ? 'Seeds ready!'
        : obj.seedProcessor.inputSlot
          ? `Processing · ${Math.ceil(obj.seedProcessor.processDurationSec - obj.seedProcessor.processElapsedSec)}s`
          : 'Insert crops';
    } else if (obj.machine) {
      sub = obj.machine.readySlot
        ? 'Ready!'
        : obj.machine.activeJob
          ? `Working · ${Math.ceil(obj.machine.activeJob.durationSec - obj.machine.activeJob.elapsedSec)}s`
          : info.sub;
    } else if (obj.kind === 'respawn_shrine') {
      const active = worldState.respawnPoint?.shrineId === obj.id;
      label = active ? 'Shrine (Active)' : 'Respawn Shrine';
      sub = active ? 'Active respawn point' : 'Tap to bind respawn';
    }
    consider(
      {
        kind: 'workstation',
        object: obj,
        tileX: obj.tileX,
        tileY: obj.tileY,
        elevTier: obj.elevTier,
        dist,
        label,
        sublabel: sub,
      },
      obj.kind === 'fence' || obj.kind === 'lantern' || obj.kind === 'decor' ? 0.15 : -0.45
    );
  }

  // 2. Dropped item bundles
  for (const drop of worldState.droppedItems.values()) {
    const dist = Math.hypot(drop.tileX - playerX, drop.tileY - playerY);
    if (dist > ic.RANGE_TILES) continue;
    const def = getItemDef(drop.itemId);
    const name = def?.name ?? drop.itemId;
    consider(
      {
        kind: 'dropped',
        dropped: drop,
        tileX: drop.tileX,
        tileY: drop.tileY,
        elevTier: drop.elevTier,
        dist,
        label: `Take ${name}`,
        sublabel: drop.quantity > 1 ? `×${drop.quantity} dropped` : 'Dropped item',
      },
      -0.38
    );
  }

  // 3. Natural resource nodes (prefer hand-gatherables & matching equipped tool slightly)
  for (let i = 0; i < nearbyProps.length; i++) {
    const prop = nearbyProps[i];
    const dist = Math.hypot(prop.tileX - playerX, prop.tileY - playerY);
    const maxR = prop.kind === 'tree' || prop.kind === 'rock' ? ic.RANGE_TILES + 0.2 : ic.RANGE_TILES;
    if (dist > maxR) continue;
    if (Math.abs(prop.elevTier - pTier) > 1) continue;

    const classified = classifyResourceProp(prop, worldState, totalGameMin);
    if (!classified) continue;

    let bias = 0;
    if (classified.action === 'pickup' || classified.action === 'harvest') {
      bias = -0.22;
    } else if (classified.needsTool && equippedTool === classified.needsTool) {
      bias = -0.2;
    } else if (classified.needsTool && equippedTool !== classified.needsTool) {
      bias = 0.35; // Let closer hand-gatherables win when tool isn't equipped
    }

    consider(
      {
        kind: 'node',
        prop,
        action: classified.action,
        needsTool: classified.needsTool,
        tileX: prop.tileX,
        tileY: prop.tileY,
        elevTier: prop.elevTier,
        dist,
        label: classified.label,
        sublabel: classified.sublabel,
      },
      bias
    );
  }

  // 4. Nearby safe fresh water (rivers, lakes, ponds)
  const water = findNearestWaterTile(world, playerX, playerY, ic.WATER_RANGE_TILES);
  if (water && Math.abs(water.elevTier - pTier) <= 1) {
    consider(
      {
        kind: 'water',
        waterType: water.waterType,
        tileX: water.tileX,
        tileY: water.tileY,
        elevTier: water.elevTier,
        dist: water.dist,
        label: 'Drink Water',
        sublabel: WATER_NAMES[water.waterType],
      },
      0.28
    );
  }

  // 5. Fallback dry desert sand scooping (no closer target and pointer isn't targeting something else)
  if (!bestTarget && !pointerTile) {
    const gx = clamp(Math.floor(playerX), 0, world.size - 1);
    const gy = clamp(Math.floor(playerY), 0, world.size - 1);
    const idx = gy * world.size + gx;
    if (
      world.waterDepth[idx] === WaterDepth.Land &&
      (world.tileFlags[idx] & TileFlag.Lava) === 0 &&
      world.biome[idx] === BiomeId.Desert
    ) {
      bestTarget = {
        kind: 'sand',
        tileX: gx + 0.5,
        tileY: gy + 0.5,
        elevTier: world.elevTier[idx],
        dist: 0.4,
        label: 'Scoop Sand',
        sublabel: 'Dry desert ground',
      };
    }
  }

  return bestTarget;
}
