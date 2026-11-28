import * as THREE from 'three';
import { MAP_CONFIG, MAP_ROADS, MAP_ZONES } from './mapData.js';
import { getProceduralTexture } from '../utils/TextureFactory.js';

/**
 * Deterministic seeded PRNG (Mulberry32).
 * Ensures the entire island, nature scatter, and props are identical every run.
 * @param {number} seed
 * @returns {() => number}
 */
export function createSeededRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2D(ix, iz) {
  const n = Math.sin(ix * 127.1 + iz * 311.7 + MAP_CONFIG.seed * 0.001) * 43758.5453123;
  return n - Math.floor(n);
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function valueNoise2D(x, z) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;

  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);

  const a = hash2D(ix, iz);
  const b = hash2D(ix + 1, iz);
  const c = hash2D(ix, iz + 1);
  const d = hash2D(ix + 1, iz + 1);

  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm2D(x, z) {
  let sum = 0;
  let amp = 0.55;
  let freq = 1;
  for (let i = 0; i < 3; i += 1) {
    sum += amp * (valueNoise2D(x * freq, z * freq) * 2 - 1);
    freq *= 2.07;
    amp *= 0.48;
  }
  return sum;
}

/**
 * Shortest distance from point (px, pz) to a line segment AB.
 */
export function distanceToSegmentSq(px, pz, ax, az, bx, bz) {
  const abx = bx - ax;
  const abz = bz - az;
  const apx = px - ax;
  const apz = pz - az;
  const abLenSq = abx * abx + abz * abz;
  if (abLenSq <= 1e-6) return apx * apx + apz * apz;
  const t = Math.max(0, Math.min(1, (apx * abx + apz * abz) / abLenSq));
  const cx = ax + abx * t;
  const cz = az + abz * t;
  const dx = px - cx;
  const dz = pz - cz;
  return dx * dx + dz * dz;
}

/**
 * Computes minimum squared distance from (x, z) to any dirt road segment.
 */
export function getMinRoadDistance(x, z) {
  let minSq = Infinity;
  let nearestWidth = 4;
  for (const road of MAP_ROADS) {
    const dSq = distanceToSegmentSq(x, z, road.from.x, road.from.z, road.to.x, road.to.z);
    if (dSq < minSq) {
      minSq = dSq;
      nearestWidth = road.width;
    }
  }
  return { distance: Math.sqrt(minSq), width: nearestWidth };
}

/**
 * Procedural terrain heightmap at world coordinates (x, z).
 * Preserves the 400x400 map layout, rolling hills, and 6 POI plateaus while
 * placing the coastline & beach drop-off along a single South coastal bay
 * and keeping the other three sides natural dry land with gentle boundary ridges.
 *
 * @param {number} x
 * @param {number} z
 * @param {number | null} [_refY=null]
 * @returns {number}
 */
export function getTerrainHeight(x, z, _refY = null) {
  const half = MAP_CONFIG.islandHalfSize;

  // Single coastal section along the South edge (centered at x = -10, spanning ~[-125..+105])
  const bayCenter = -10;
  const bayHalfSpan = 108;
  const bayDx = Math.abs(x - bayCenter) / bayHalfSpan;
  const coastNoise =
    Math.sin(x * 0.032 + 0.7) * 5.2 +
    Math.cos(x * 0.068 - 1.1) * 3.0 +
    fbm2D(x * 0.014, z * 0.014) * 6.5;
  // Shoreline curves smoothly from z ~ 154m in bay center back past z = 200m at bay flanks
  const bayCoastZ = 154 + bayDx * bayDx * 36 + coastNoise;

  // 1 inland -> 0 at South bay shoreline -> negative underwater only inside the South bay
  const bayT = z - bayCoastZ;
  const islandMask = 1 - smoothstep(-22, 10, bayT);
  const shoreFade = smoothstep(22, -12, bayT);

  // Gentle rolling hills (identical interior height profile)
  const broadHills = fbm2D(x * 0.012 + 4.2, z * 0.012 - 2.7) * 3.4;
  const fineUndulation = fbm2D(x * 0.032 - 1.5, z * 0.032 + 3.1) * 0.9;

  // Extra elevation around Rocky Hills (north)
  const rockyZone = MAP_ZONES[3];
  const dRocky = Math.hypot(x - rockyZone.x, z - rockyZone.z);
  const rockyRise = (1 - smoothstep(14, 66, dRocky)) * 4.0;

  let height = -3.4 + shoreFade * 4.8 + islandMask * (1.8 + broadHills + fineUndulation + rockyRise);

  // Keep non-coastal dry ground safely above beach/sand threshold away from the South bay
  const dryLandFloor = Math.max(1.78, 1.95 + broadHills * 0.22 + fineUndulation * 0.22);
  if (shoreFade > 0.92 && height < dryLandFloor) {
    height = dryLandFloor;
  }

  // Natural gentle boundary hills along North, West, and East map rims (outside playable center, masked off the South bay)
  const edgeW = smoothstep(half - 24, half, -x);
  const edgeE = smoothstep(half - 24, half, x);
  const edgeN = smoothstep(half - 24, half, -z);
  const edgeSdry = smoothstep(half - 22, half, z) * smoothstep(0.95, 1.35, bayDx);
  const rimMask = Math.max(edgeW, edgeE, edgeN, edgeSdry) * shoreFade;
  if (rimMask > 0.001) {
    const rimUndulation = 2.6 + fbm2D(x * 0.025 + 1.1, z * 0.025 - 0.8) * 1.1;
    height += rimMask * rimUndulation;
  }

  // Smoothly flatten POI centers into buildable plateaus
  for (const zone of MAP_ZONES) {
    const d = Math.hypot(x - zone.x, z - zone.z);
    if (d < zone.radius * 1.15) {
      const blend = 1 - smoothstep(zone.radius * 0.45, zone.radius * 1.15, d);
      height = height * (1 - blend) + zone.plateauHeight * blend;
    }
  }

  return height;
}

/**
 * Returns true when (x, z) is above shallow water and walkable.
 * @param {number} x
 * @param {number} z
 */
export function isWalkablePoint(x, z) {
  return getTerrainHeight(x, z) >= MAP_CONFIG.minWalkableHeight;
}

/**
 * Finds the nearest dry walkable point by stepping inland toward map center.
 * Used when a skydiver or bot lands outside playable bounds or on water.
 * @param {number} x
 * @param {number} z
 * @param {{ x: number, z: number }} [out]
 * @returns {{ x: number, z: number }}
 */
export function findNearestBeach(x, z, out = { x: 0, z: 0 }) {
  if (isWalkablePoint(x, z)) {
    out.x = x;
    out.z = z;
    return out;
  }

  const dist = Math.hypot(x, z) || 1;
  const dirX = -x / dist;
  const dirZ = -z / dist;
  for (let step = 2; step <= dist + 24; step += 2.5) {
    const cx = x + dirX * step;
    const cz = z + dirZ * step;
    if (isWalkablePoint(cx, cz)) {
      out.x = cx;
      out.z = cz;
      return out;
    }
  }

  out.x = MAP_CONFIG.playerSpawn.x;
  out.z = MAP_CONFIG.playerSpawn.z;
  return out;
}

const TERRAIN_CHUNK_GRID = 5;
const TERRAIN_CHUNK_SIZE = MAP_CONFIG.islandSize / TERRAIN_CHUNK_GRID;
const TERRAIN_HIGH_SEGS = 32;
const TERRAIN_LOW_SEGS = 12;

const _colorGrassOlive = new THREE.Color(0x5b723b);
const _colorGrassDeep = new THREE.Color(0x3f532c);
const _colorPatchDry = new THREE.Color(0x7c7243);
const _colorSoilBare = new THREE.Color(0x6b5841);
const _tmpColor = new THREE.Color();
const _zoneColor = new THREE.Color();

/**
 * Computes terrain surface normal analytically via central differences of getTerrainHeight(x, z),
 * guaranteeing 100% seamless smooth normals across LOD chunk borders.
 */
function sampleTerrainNormal(x, z, out) {
  const eps = 0.65;
  const hx = getTerrainHeight(x + eps, z) - getTerrainHeight(x - eps, z);
  const hz = getTerrainHeight(x, z + eps) - getTerrainHeight(x, z - eps);
  const nx = -hx;
  const ny = eps * 2;
  const nz = -hz;
  const invLen = 1 / Math.hypot(nx, ny, nz);
  out[0] = nx * invLen;
  out[1] = ny * invLen;
  out[2] = nz * invLen;
}

/**
 * Computes vertex color and terrain blend masks (x = road, y = concrete pad, z = grass/soil variation) at (x, z).
 */
function sampleTerrainVertexData(x, z, outColor, outMask) {
  const broadPatch = valueNoise2D(x * 0.022 + 5.7, z * 0.022 - 3.4);
  const midPatch = valueNoise2D(x * 0.048 - 9.1, z * 0.048 + 6.2);
  const dryPatch = valueNoise2D(x * 0.017 - 3.2, z * 0.017 + 7.4);
  const n = broadPatch * 0.65 + midPatch * 0.35;

  _tmpColor.copy(_colorGrassOlive).lerp(_colorGrassDeep, n);
  if (dryPatch > 0.52) {
    _tmpColor.lerp(_colorPatchDry, Math.min(1, (dryPatch - 0.52) * 1.15));
  }
  if (midPatch < 0.30) {
    _tmpColor.lerp(_colorSoilBare, (0.30 - midPatch) * 1.35);
  }

  for (let i = 0; i < MAP_ZONES.length; i += 1) {
    const zone = MAP_ZONES[i];
    const d = Math.hypot(x - zone.x, z - zone.z);
    if (d < zone.radius) {
      const blend = (1 - smoothstep(zone.radius * 0.35, zone.radius, d)) * 0.38;
      _zoneColor.setHex(zone.groundTint).multiplyScalar(0.88);
      _tmpColor.lerp(_zoneColor, blend);
    }
  }

  outColor[0] = _tmpColor.r;
  outColor[1] = _tmpColor.g;
  outColor[2] = _tmpColor.b;

  const { distance, width } = getMinRoadDistance(x, z);
  const roadVal = 1 - Math.min(1, distance / (width * 1.25));

  let padVal = 0;
  for (let i = 0; i < MAP_ZONES.length; i += 1) {
    const zObj = MAP_ZONES[i];
    if (zObj.id === 'cargo_bay' || zObj.id === 'office') {
      const d = Math.hypot(x - zObj.x, z - zObj.z);
      const p = 1 - Math.min(1, d / (zObj.radius * 0.56));
      if (p > padVal) padVal = p;
    }
  }

  outMask[0] = roadVal;
  outMask[1] = padVal;
  outMask[2] = n;
}

/**
 * Builds one terrain chunk geometry (segs x segs) in world coordinates with analytic smooth normals
 * and a subtle downward edge skirt to keep high/low LOD chunk borders watertight.
 */
function buildTerrainChunkGeometry(minX, minZ, chunkSize, segs) {
  const rowVerts = segs + 1;
  const surfaceCount = rowVerts * rowVerts;
  const skirtCount = rowVerts * 4;
  const totalVerts = surfaceCount + skirtCount;

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const colors = new Float32Array(totalVerts * 3);
  const terrainMasks = new Float32Array(totalVerts * 3);
  const treeShade = new Float32Array(totalVerts);

  const tmpNorm = [0, 1, 0];
  const tmpCol = [0, 0, 0];
  const tmpMask = [0, 0, 0];

  for (let iz = 0; iz <= segs; iz += 1) {
    const vz = minZ + (iz / segs) * chunkSize;
    const vCoord = iz / segs;
    for (let ix = 0; ix <= segs; ix += 1) {
      const vx = minX + (ix / segs) * chunkSize;
      const uCoord = ix / segs;
      const idx = iz * rowVerts + ix;
      const vy = getTerrainHeight(vx, vz);

      sampleTerrainNormal(vx, vz, tmpNorm);
      sampleTerrainVertexData(vx, vz, tmpCol, tmpMask);

      positions[idx * 3] = vx;
      positions[idx * 3 + 1] = vy;
      positions[idx * 3 + 2] = vz;

      normals[idx * 3] = tmpNorm[0];
      normals[idx * 3 + 1] = tmpNorm[1];
      normals[idx * 3 + 2] = tmpNorm[2];

      uvs[idx * 2] = uCoord;
      uvs[idx * 2 + 1] = vCoord;

      colors[idx * 3] = tmpCol[0];
      colors[idx * 3 + 1] = tmpCol[1];
      colors[idx * 3 + 2] = tmpCol[2];

      terrainMasks[idx * 3] = tmpMask[0];
      terrainMasks[idx * 3 + 1] = tmpMask[1];
      terrainMasks[idx * 3 + 2] = tmpMask[2];
    }
  }

  // Copy boundary attributes to downward skirt rings (drop by 0.35m)
  const skirtDrop = 0.35;
  const copySkirtVert = (srcIdx, dstIdx) => {
    positions[dstIdx * 3] = positions[srcIdx * 3];
    positions[dstIdx * 3 + 1] = positions[srcIdx * 3 + 1] - skirtDrop;
    positions[dstIdx * 3 + 2] = positions[srcIdx * 3 + 2];

    normals[dstIdx * 3] = normals[srcIdx * 3];
    normals[dstIdx * 3 + 1] = normals[srcIdx * 3 + 1];
    normals[dstIdx * 3 + 2] = normals[srcIdx * 3 + 2];

    uvs[dstIdx * 2] = uvs[srcIdx * 2];
    uvs[dstIdx * 2 + 1] = uvs[srcIdx * 2 + 1];

    colors[dstIdx * 3] = colors[srcIdx * 3];
    colors[dstIdx * 3 + 1] = colors[srcIdx * 3 + 1];
    colors[dstIdx * 3 + 2] = colors[srcIdx * 3 + 2];

    terrainMasks[dstIdx * 3] = terrainMasks[srcIdx * 3];
    terrainMasks[dstIdx * 3 + 1] = terrainMasks[srcIdx * 3 + 1];
    terrainMasks[dstIdx * 3 + 2] = terrainMasks[srcIdx * 3 + 2];
  };

  const skirtOffsetNorth = surfaceCount;
  const skirtOffsetSouth = surfaceCount + rowVerts;
  const skirtOffsetWest = surfaceCount + rowVerts * 2;
  const skirtOffsetEast = surfaceCount + rowVerts * 3;

  for (let i = 0; i < rowVerts; i += 1) {
    copySkirtVert(i, skirtOffsetNorth + i); // iz = 0
    copySkirtVert(segs * rowVerts + i, skirtOffsetSouth + i); // iz = segs
    copySkirtVert(i * rowVerts, skirtOffsetWest + i); // ix = 0
    copySkirtVert(i * rowVerts + segs, skirtOffsetEast + i); // ix = segs
  }

  const surfaceIndices = segs * segs * 6;
  const skirtIndices = segs * 4 * 6;
  const indices = new Uint32Array(surfaceIndices + skirtIndices);
  let ptr = 0;

  for (let iz = 0; iz < segs; iz += 1) {
    for (let ix = 0; ix < segs; ix += 1) {
      const a = iz * rowVerts + ix;
      const b = a + 1;
      const c = a + rowVerts;
      const d = c + 1;
      indices[ptr++] = a;
      indices[ptr++] = c;
      indices[ptr++] = b;
      indices[ptr++] = b;
      indices[ptr++] = c;
      indices[ptr++] = d;
    }
  }

  for (let i = 0; i < segs; i += 1) {
    // North edge (iz = 0, facing -Z)
    const n0 = i;
    const n1 = i + 1;
    const ns0 = skirtOffsetNorth + i;
    const ns1 = skirtOffsetNorth + i + 1;
    indices[ptr++] = n0;
    indices[ptr++] = n1;
    indices[ptr++] = ns0;
    indices[ptr++] = n1;
    indices[ptr++] = ns1;
    indices[ptr++] = ns0;

    // South edge (iz = segs, facing +Z)
    const s0 = segs * rowVerts + i;
    const s1 = s0 + 1;
    const ss0 = skirtOffsetSouth + i;
    const ss1 = skirtOffsetSouth + i + 1;
    indices[ptr++] = s0;
    indices[ptr++] = ss0;
    indices[ptr++] = s1;
    indices[ptr++] = s1;
    indices[ptr++] = ss0;
    indices[ptr++] = ss1;

    // West edge (ix = 0, facing -X)
    const w0 = i * rowVerts;
    const w1 = (i + 1) * rowVerts;
    const ws0 = skirtOffsetWest + i;
    const ws1 = skirtOffsetWest + i + 1;
    indices[ptr++] = w0;
    indices[ptr++] = ws0;
    indices[ptr++] = w1;
    indices[ptr++] = w1;
    indices[ptr++] = ws0;
    indices[ptr++] = ws1;

    // East edge (ix = segs, facing +X)
    const e0 = i * rowVerts + segs;
    const e1 = (i + 1) * rowVerts + segs;
    const es0 = skirtOffsetEast + i;
    const es1 = skirtOffsetEast + i + 1;
    indices[ptr++] = e0;
    indices[ptr++] = e1;
    indices[ptr++] = es0;
    indices[ptr++] = e1;
    indices[ptr++] = es1;
    indices[ptr++] = es0;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('aTerrainMask', new THREE.BufferAttribute(terrainMasks, 3));
  geometry.setAttribute('aTreeShade', new THREE.BufferAttribute(treeShade, 1));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * Builds the 400x400 island terrain mesh as a 5x5 LOD chunk grid with realistic PBR shading:
 * - High subdivision near the player (~1.67m vertex spacing), coarse near horizon (~5m spacing)
 * - Low preset uses lightweight MeshLambertMaterial without normal-map overhead
 * - Medium/High presets use MeshStandardMaterial with world-space PBR grass, soil, dirt road,
 *   gravel/rock, sand, roughness map, and distance-faded tangent-space normal map
 * - Seamless analytic vertex normals across chunk borders
 *
 * @returns {{
 *   mesh: THREE.Group,
 *   applyTreeDarkening: (trees: Array<{ x: number, z: number, sx?: number }>) => void,
 *   applyBuildingDarkening: (buildings: Array<{ x: number, z: number, w: number, d: number, rotY?: number }>) => void,
 *   setGraphicsPreset: (presetId: string) => void,
 *   updateVisibility: (px: number, pz: number, altitude?: number, frustum?: THREE.Frustum | null) => void,
 *   dispose: () => void
 * }}
 */
export function createIslandTerrain() {
  const surfacePackTex = getProceduralTexture('terrainSurfacePackPbr');
  const normalRoughTex = getProceduralTexture('terrainNormalRoughPbr');

  const normalStrengthUniform = { value: 1.0 };

  const pbrMaterial = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.88,
    metalness: 0.0,
  });

  pbrMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.uSurfacePackTex = { value: surfacePackTex };
    shader.uniforms.uNormalRoughTex = { value: normalRoughTex };
    shader.uniforms.uNormalStrength = normalStrengthUniform;

    shader.vertexShader =
      `attribute vec3 aTerrainMask;\nattribute float aTreeShade;\nvarying vec3 vTerrainWorld;\nvarying vec3 vTerrainMask;\nvarying float vTreeShade;\nvarying float vTerrainSlope;\nvarying vec3 vTerrainViewT;\nvarying vec3 vTerrainViewB;\n` +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
         vTerrainWorld = position;
         vTerrainMask = aTerrainMask;
         vTreeShade = aTreeShade;
         vec3 _tN = normalize(objectNormal);
         vTerrainSlope = 1.0 - clamp(_tN.y, 0.0, 1.0);
         vec3 _tT = normalize(cross(_tN, vec3(0.0, 0.0, 1.0)));
         vec3 _tB = normalize(cross(_tT, _tN));
         vTerrainViewT = normalize(normalMatrix * _tT);
         vTerrainViewB = normalize(normalMatrix * _tB);`
      );

    shader.fragmentShader =
      `uniform sampler2D uSurfacePackTex;\nuniform sampler2D uNormalRoughTex;\nuniform float uNormalStrength;\nvarying vec3 vTerrainWorld;\nvarying vec3 vTerrainMask;\nvarying float vTreeShade;\nvarying float vTerrainSlope;\nvarying vec3 vTerrainViewT;\nvarying vec3 vTerrainViewB;\n` +
      shader.fragmentShader
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
           float h = vTerrainWorld.y;
           float _viewDist = length(vViewPosition);

           // Crisp close-range UVs (~2.78m tile) + rotated macro UVs (~10.9m tile) with distance-adaptive blend
           vec2 uvFine = vTerrainWorld.xz * 0.36;
           vec2 uvCoarse = mat2(0.866, -0.5, 0.5, 0.866) * vTerrainWorld.xz * 0.092 + vec2(0.37, 0.71);
           float coarseMix = mix(0.34, 0.72, smoothstep(18.0, 72.0, _viewDist));

           // 4 unconditional texture fetches total (down from 12): packed biome details + normal/AO/roughness
           vec4 detFine = texture2D(uSurfacePackTex, uvFine);
           vec4 detCoarse = texture2D(uSurfacePackTex, uvCoarse);
           vec4 nrFine = texture2D(uNormalRoughTex, uvFine);
           vec4 nrCoarse = texture2D(uNormalRoughTex, uvCoarse);

           vec4 det = mix(detFine, detCoarse, coarseMix);
           float microAo = mix(nrFine.b, nrCoarse.b, coarseMix * 0.75);
           float microRough = mix(nrFine.a, nrCoarse.a, coarseMix * 0.80);

           // Low-frequency organic patches (olive meadow, dry khaki grass, exposed topsoil)
           float macroPatch = 0.5 + 0.5 * sin(vTerrainWorld.x * 0.052 + cos(vTerrainWorld.z * 0.046) * 1.9);
           float microPatch = 0.5 + 0.5 * cos(vTerrainWorld.z * 0.135 - sin(vTerrainWorld.x * 0.115) * 1.6);
           float soilPatchWave = 0.5 + 0.5 * sin(vTerrainWorld.x * 0.095 - cos(vTerrainWorld.z * 0.088) * 2.1);
           float grassTone = mix(0.88, 1.12, macroPatch * 0.65 + microPatch * 0.35);

           // Packed channel tonal shaping (R=grass, G=dirt, B=rock, A=sand)
           float grassCurve = mix(0.56, 1.18, det.r * det.r * 0.52 + det.r * 0.48);
           float dirtCurve = mix(0.50, 1.18, det.g);
           float rockCurve = mix(0.42, 1.24, det.b);
           float sandCurve = mix(0.72, 1.12, det.a);

           vec3 seabedCol = vec3(0.15, 0.29, 0.27) * sandCurve;
           vec3 wetSandCol = vec3(0.49, 0.40, 0.27) * sandCurve;
           vec3 sandCol = vec3(0.72, 0.64, 0.46) * sandCurve;

           // Realistic military grass base + blade-tip dry thatch highlights + crevice AO
           float bladeTip = smoothstep(0.62, 0.92, detFine.r);
           vec3 grassCol = diffuseColor.rgb * grassCurve * 1.08 * grassTone;
           vec3 dryFieldTint = vec3(0.48, 0.44, 0.26) * grassCurve;
           grassCol = mix(grassCol, dryFieldTint, smoothstep(0.64, 0.92, macroPatch) * 0.34 + bladeTip * 0.20);

           // Exposed topsoil patches with pebble grit contrast on worn ground & steeper slopes
           float pebbleFlecks = smoothstep(0.66, 0.90, detFine.g);
           vec3 soilCol = mix(vec3(0.36, 0.27, 0.18), vec3(0.52, 0.45, 0.36), pebbleFlecks * 0.42) * dirtCurve;
           float slopeSoil = smoothstep(0.06, 0.17, vTerrainSlope);
           float patchSoil = smoothstep(0.66, 0.88, soilPatchWave * 0.7 + (1.0 - vTerrainMask.z) * 0.3);
           float soilBlend = clamp(max(patchSoil * 0.62, slopeSoil * 0.72), 0.0, 0.78);
           grassCol = mix(grassCol, soilCol, soilBlend);

           // Micro-AO crevices
           float aoShade = mix(0.74, 1.06, microAo);
           grassCol *= aoShade;

           vec3 rockCol = vec3(0.33, 0.34, 0.32) * rockCurve * mix(0.72, 1.08, microAo);
           float roadCore = smoothstep(0.64, 0.92, vTerrainMask.x);
           vec3 dirtRoadCol = mix(vec3(0.40, 0.31, 0.21), vec3(0.32, 0.24, 0.16), roadCore * 0.28) * dirtCurve * mix(0.78, 1.04, microAo);
           vec3 gravelShoulderCol = mix(vec3(0.42, 0.39, 0.34), vec3(0.54, 0.50, 0.44), pebbleFlecks * 0.46) * mix(rockCurve, dirtCurve, 0.48);
           vec3 padCol = vec3(0.36, 0.38, 0.40) * mix(rockCurve, dirtCurve, 0.38) * mix(0.84, 1.04, microAo);

           // Smooth elevation blends: seabed -> wet sand -> dry sand -> grass/soil
           vec3 groundCol = mix(seabedCol, wetSandCol, smoothstep(-0.32, 0.16, h));
           groundCol = mix(groundCol, sandCol, smoothstep(0.20, 0.66, h));
           groundCol = mix(groundCol, grassCol, smoothstep(1.16, 1.68, h));

           // Exposed rocky strata on high hills & steeper slopes
           float heightRock = smoothstep(4.5, 6.6, h + (macroPatch - 0.5) * 0.9);
           float slopeRock = smoothstep(0.11, 0.24, vTerrainSlope + (microPatch - 0.5) * 0.04);
           float rockyMask = clamp(max(heightRock * 0.82, slopeRock * 0.78), 0.0, 1.0);
           groundCol = mix(groundCol, rockCol, rockyMask);

           // Dirt roads with natural gravel/pebble transition shoulder & military concrete pads
           float aboveSand = smoothstep(1.32, 1.65, h);
           float edgeJitter = (microPatch - 0.5) * 0.09 + (soilPatchWave - 0.5) * 0.04;
           float roadSample = vTerrainMask.x + edgeJitter;
           float pebbleHalo = smoothstep(0.18, 0.42, roadSample) * (1.0 - smoothstep(0.48, 0.66, roadSample)) * aboveSand;
           float roadEdge = smoothstep(0.36, 0.64, roadSample) * aboveSand;
           float padEdge = smoothstep(0.32, 0.54, vTerrainMask.y) * aboveSand;

           groundCol = mix(groundCol, gravelShoulderCol, pebbleHalo * 0.68);
           groundCol = mix(groundCol, dirtRoadCol, roadEdge * 0.92);
           groundCol = mix(groundCol, padCol, padEdge * 0.86);

           // Baked canopy dapple + trunk/building perimeter ground contact occlusion
           groundCol *= (1.0 - clamp(vTreeShade, 0.0, 1.0) * 0.36 * smoothstep(0.6, 1.4, h));

           diffuseColor.rgb = groundCol;

           // Material-aware PBR roughness & bump weight from packed roughness channel
           float wetShoreMask = 1.0 - smoothstep(-0.05, 0.42, h);
           float grassRough = mix(0.78, 0.95, microRough);
           float hardRough = mix(0.56, 0.91, microRough);
           float terrainRoughnessVal = mix(grassRough, hardRough, clamp(soilBlend + rockyMask + roadEdge + pebbleHalo, 0.0, 1.0));
           terrainRoughnessVal = mix(terrainRoughnessVal, 0.34, wetShoreMask * 0.88);
           terrainRoughnessVal = mix(terrainRoughnessVal, 0.78, padEdge * 0.85);
           float terrainBumpWeight = mix(0.95, 1.38, clamp(rockyMask + pebbleHalo + slopeSoil + roadEdge * 0.45, 0.0, 1.0)) * (1.0 - wetShoreMask * 0.62);`
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
           roughnessFactor = clamp(terrainRoughnessVal, 0.28, 0.96);`
        )
        .replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>
           float _normDistFade = 1.0 - smoothstep(26.0, 82.0, _viewDist);
           float _nWeight = uNormalStrength * terrainBumpWeight * _normDistFade;
           if (_nWeight > 0.01) {
             vec2 _nA = nrFine.rg * 2.0 - 1.0;
             vec2 _nB = nrCoarse.rg * 2.0 - 1.0;
             vec2 _nBrot = mat2(0.866, 0.5, -0.5, 0.866) * _nB;
             vec2 _nXY = mix(_nA, _nBrot, mix(0.32, 0.62, smoothstep(16.0, 64.0, _viewDist))) * _nWeight;
             float _nZ = sqrt(max(0.08, 1.0 - min(0.92, dot(_nXY, _nXY))));
             normal = normalize(vTerrainViewT * _nXY.x + vTerrainViewB * _nXY.y + normal * _nZ);
           }`
        );
  };

  // Ultra-lightweight Lambert material for Low preset (single packed texture read per pixel)
  const lowMaterial = new THREE.MeshLambertMaterial({
    vertexColors: true,
  });

  lowMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.uSurfacePackTex = { value: surfacePackTex };

    shader.vertexShader =
      `attribute vec3 aTerrainMask;\nattribute float aTreeShade;\nvarying vec3 vTerrainWorld;\nvarying vec3 vTerrainMask;\nvarying float vTreeShade;\nvarying float vTerrainSlope;\n` +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
         vTerrainWorld = position;
         vTerrainMask = aTerrainMask;
         vTreeShade = aTreeShade;
         vTerrainSlope = 1.0 - clamp(normalize(objectNormal).y, 0.0, 1.0);`
      );

    shader.fragmentShader =
      `uniform sampler2D uSurfacePackTex;\nvarying vec3 vTerrainWorld;\nvarying vec3 vTerrainMask;\nvarying float vTreeShade;\nvarying float vTerrainSlope;\n` +
      shader.fragmentShader.replace(
        '#include <color_fragment>',
        `#include <color_fragment>
         float h = vTerrainWorld.y;
         vec2 uvA = vTerrainWorld.xz * 0.22;

         vec4 det = texture2D(uSurfacePackTex, uvA);
         float grassCurve = mix(0.58, 1.15, det.r);
         float dirtCurve = mix(0.52, 1.16, det.g);
         float rockCurve = mix(0.46, 1.20, det.b);
         float sandCurve = mix(0.74, 1.10, det.a);

         float macroPatch = 0.5 + 0.5 * sin(vTerrainWorld.x * 0.052 + cos(vTerrainWorld.z * 0.046) * 1.9);
         vec3 seabedCol = vec3(0.15, 0.29, 0.27) * sandCurve;
         vec3 wetSandCol = vec3(0.49, 0.40, 0.27) * sandCurve;
         vec3 sandCol = vec3(0.72, 0.64, 0.46) * sandCurve;

         vec3 grassCol = diffuseColor.rgb * grassCurve * 1.08 * mix(0.90, 1.08, macroPatch);
         vec3 soilCol = vec3(0.38, 0.29, 0.19) * dirtCurve;
         grassCol = mix(grassCol, soilCol, smoothstep(0.06, 0.17, vTerrainSlope) * 0.7);

         vec3 rockCol = vec3(0.33, 0.34, 0.32) * rockCurve;
         vec3 dirtRoadCol = vec3(0.40, 0.31, 0.21) * dirtCurve;
         vec3 padCol = vec3(0.36, 0.38, 0.40) * mix(rockCurve, dirtCurve, 0.4);

         vec3 groundCol = mix(seabedCol, wetSandCol, smoothstep(-0.32, 0.16, h));
         groundCol = mix(groundCol, sandCol, smoothstep(0.20, 0.66, h));
         groundCol = mix(groundCol, grassCol, smoothstep(1.16, 1.68, h));

         float rockyMask = clamp(max(smoothstep(4.5, 6.6, h) * 0.80, smoothstep(0.12, 0.24, vTerrainSlope) * 0.75), 0.0, 1.0);
         groundCol = mix(groundCol, rockCol, rockyMask);

         float aboveSand = smoothstep(1.32, 1.65, h);
         float roadEdge = smoothstep(0.35, 0.63, vTerrainMask.x) * aboveSand;
         float padEdge = smoothstep(0.32, 0.54, vTerrainMask.y) * aboveSand;
         groundCol = mix(groundCol, dirtRoadCol, roadEdge * 0.92);
         groundCol = mix(groundCol, padCol, padEdge * 0.86);

         groundCol *= (1.0 - clamp(vTreeShade, 0.0, 1.0) * 0.34 * smoothstep(0.6, 1.4, h));

         diffuseColor.rgb = groundCol;`
      );
  };

  const group = new THREE.Group();
  /**
   * @type {Array<{
   *   mesh: THREE.Mesh,
   *   highGeo: THREE.BufferGeometry,
   *   lowGeo: THREE.BufferGeometry,
   *   minX: number,
   *   maxX: number,
   *   minZ: number,
   *   maxZ: number,
   *   cx: number,
   *   cz: number,
   *   isHigh: boolean
   * }>}
   */
  const chunks = [];
  const half = MAP_CONFIG.islandHalfSize;

  for (let cz = 0; cz < TERRAIN_CHUNK_GRID; cz += 1) {
    const minZ = -half + cz * TERRAIN_CHUNK_SIZE;
    const maxZ = minZ + TERRAIN_CHUNK_SIZE;
    const centerZ = minZ + TERRAIN_CHUNK_SIZE * 0.5;
    for (let cx = 0; cx < TERRAIN_CHUNK_GRID; cx += 1) {
      const minX = -half + cx * TERRAIN_CHUNK_SIZE;
      const maxX = minX + TERRAIN_CHUNK_SIZE;
      const centerX = minX + TERRAIN_CHUNK_SIZE * 0.5;

      const highGeo = buildTerrainChunkGeometry(minX, minZ, TERRAIN_CHUNK_SIZE, TERRAIN_HIGH_SEGS);
      const lowGeo = buildTerrainChunkGeometry(minX, minZ, TERRAIN_CHUNK_SIZE, TERRAIN_LOW_SEGS);

      const mesh = new THREE.Mesh(highGeo, pbrMaterial);
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      group.add(mesh);

      chunks.push({
        mesh,
        highGeo,
        lowGeo,
        minX,
        maxX,
        minZ,
        maxZ,
        cx: centerX,
        cz: centerZ,
        isHigh: true,
      });
    }
  }

  const applyTreeDarkeningGeo = (geo, trees) => {
    const posAttr = geo.attributes.position;
    const treeShadeAttr = geo.attributes.aTreeShade;
    const treeShade = treeShadeAttr.array;
    const vertexCount = posAttr.count;

    for (let t = 0; t < trees.length; t += 1) {
      const tr = trees[t];
      const rad = 4.6 * (tr.sx || 1);
      const radSq = rad * rad;
      const rootRad = 1.2 * (tr.sx || 1);
      for (let i = 0; i < vertexCount; i += 1) {
        const vx = posAttr.getX(i);
        const dx = vx - tr.x;
        if (dx > rad || dx < -rad) continue;
        const vz = posAttr.getZ(i);
        const dz = vz - tr.z;
        if (dz > rad || dz < -rad) continue;
        const dSq = dx * dx + dz * dz;
        if (dSq < radSq) {
          const dist = Math.sqrt(dSq);
          const canopyW = 1 - dist / rad;
          const canopyShade = canopyW * canopyW * 0.55;
          const rootW = dist < rootRad ? 1 - dist / rootRad : 0;
          const rootShade = rootW * 0.35;
          const next = treeShade[i] + canopyShade + rootShade;
          treeShade[i] = next > 0.92 ? 0.92 : next;
        }
      }
    }
    treeShadeAttr.needsUpdate = true;
  };

  const applyTreeDarkening = (trees) => {
    if (!trees || trees.length === 0) return;
    for (let c = 0; c < chunks.length; c += 1) {
      const ch = chunks[c];
      const chunkTrees = [];
      for (let t = 0; t < trees.length; t += 1) {
        const tr = trees[t];
        const rad = 4.6 * (tr.sx || 1);
        if (
          tr.x + rad >= ch.minX &&
          tr.x - rad <= ch.maxX &&
          tr.z + rad >= ch.minZ &&
          tr.z - rad <= ch.maxZ
        ) {
          chunkTrees.push(tr);
        }
      }
      if (chunkTrees.length > 0) {
        applyTreeDarkeningGeo(ch.highGeo, chunkTrees);
        applyTreeDarkeningGeo(ch.lowGeo, chunkTrees);
      }
    }
  };

  const applyBuildingDarkeningGeo = (geo, bldList) => {
    const posAttr = geo.attributes.position;
    const shadeAttr = geo.attributes.aTreeShade;
    const shadeArr = shadeAttr.array;
    const vertexCount = posAttr.count;
    const fadeDist = 1.4;

    for (let b = 0; b < bldList.length; b += 1) {
      const sp = bldList[b];
      const hw = sp.w * 0.5 + 0.14;
      const hd = sp.d * 0.5 + 0.14;
      const cos = Math.cos(-(sp.rotY || 0));
      const sin = Math.sin(-(sp.rotY || 0));
      const maxExtent = Math.hypot(hw + fadeDist, hd + fadeDist);

      for (let i = 0; i < vertexCount; i += 1) {
        const rx = posAttr.getX(i) - sp.x;
        if (rx > maxExtent || rx < -maxExtent) continue;
        const rz = posAttr.getZ(i) - sp.z;
        if (rz > maxExtent || rz < -maxExtent) continue;

        const lx = Math.abs(rx * cos - rz * sin);
        const lz = Math.abs(rx * sin + rz * cos);
        const ex = Math.max(0, lx - hw);
        const ez = Math.max(0, lz - hd);
        if (ex > fadeDist || ez > fadeDist) continue;
        const edgeDist = Math.hypot(ex, ez);
        if (edgeDist < fadeDist) {
          const w = 1 - edgeDist / fadeDist;
          const next = shadeArr[i] + w * w * 0.58;
          shadeArr[i] = next > 0.92 ? 0.92 : next;
        }
      }
    }
    shadeAttr.needsUpdate = true;
  };

  const applyBuildingDarkening = (buildingSpecs) => {
    if (!buildingSpecs || buildingSpecs.length === 0) return;
    for (let c = 0; c < chunks.length; c += 1) {
      const ch = chunks[c];
      const chunkBlds = [];
      for (let b = 0; b < buildingSpecs.length; b += 1) {
        const sp = buildingSpecs[b];
        const rad = Math.hypot(sp.w * 0.5 + 1.55, sp.d * 0.5 + 1.55);
        if (
          sp.x + rad >= ch.minX &&
          sp.x - rad <= ch.maxX &&
          sp.z + rad >= ch.minZ &&
          sp.z - rad <= ch.maxZ
        ) {
          chunkBlds.push(sp);
        }
      }
      if (chunkBlds.length > 0) {
        applyBuildingDarkeningGeo(ch.highGeo, chunkBlds);
        applyBuildingDarkeningGeo(ch.lowGeo, chunkBlds);
      }
    }
  };

  const chunkHalfDiag = TERRAIN_CHUNK_SIZE * 0.72;
  const _chunkSphere = new THREE.Sphere();
  let highDist = 95 + chunkHalfDiag;
  let forceLow = false;
  let lastPx = 0;
  let lastPz = 0;
  let lastAlt = 0;
  /** @type {THREE.Frustum | null} */
  let lastFrustum = null;

  const updateVisibility = (px = 0, pz = 0, altitude = 0, frustum = null) => {
    lastPx = px;
    lastPz = pz;
    lastAlt = altitude;
    lastFrustum = frustum;
    const effDistSq = forceLow
      ? -1
      : (highDist + (altitude > 20 ? 35 : 0)) * (highDist + (altitude > 20 ? 35 : 0));
    const cullRad = chunkHalfDiag + 10;

    for (let i = 0; i < chunks.length; i += 1) {
      const ch = chunks[i];
      const dx = ch.cx - px;
      const dz = ch.cz - pz;
      const wantsHigh = !forceLow && dx * dx + dz * dz < effDistSq;
      if (wantsHigh !== ch.isHigh) {
        ch.isHigh = wantsHigh;
        ch.mesh.geometry = wantsHigh ? ch.highGeo : ch.lowGeo;
      }
      ch.mesh.visible = !frustum || frustum.intersectsSphere(_chunkSphere.set(ch.cx, 1.5, ch.cz, cullRad));
    }
  };

  return {
    mesh: group,
    applyTreeDarkening,
    applyBuildingDarkening,
    setGraphicsPreset(presetId) {
      const isLow = presetId === 'low';
      forceLow = isLow;
      normalStrengthUniform.value = presetId === 'high' ? 1.28 : 0.92;
      const targetMat = isLow ? lowMaterial : pbrMaterial;
      for (let i = 0; i < chunks.length; i += 1) {
        if (chunks[i].mesh.material !== targetMat) {
          chunks[i].mesh.material = targetMat;
        }
      }
      const baseDist = presetId === 'high' ? 135 : presetId === 'medium' ? 95 : 0;
      highDist = baseDist + chunkHalfDiag;
      updateVisibility(lastPx, lastPz, lastAlt, lastFrustum);
    },
    updateVisibility,
    dispose() {
      for (let i = 0; i < chunks.length; i += 1) {
        chunks[i].highGeo.dispose();
        chunks[i].lowGeo.dispose();
      }
      pbrMaterial.dispose();
      lowMaterial.dispose();
    },
  };
}
