import * as THREE from 'three';
import { getGraphicsConfig } from '../data/graphicsConfig.js';
import { MAP_CONFIG, MAP_ZONES } from './mapData.js';
import {
  applyHeightAO,
  applyWorldBoxUVs,
  buildColoredPart,
  mergeAndClean,
  mergeSmoothParts,
  prepareSmoothPart,
  sanitizeNormals,
} from './geometryUtils.js';
import { createSeededRng, getMinRoadDistance, getTerrainHeight } from './terrain.js';
import { getProceduralTexture, isMsaaAntialiasSupported } from '../utils/TextureFactory.js';

const CHUNK_COUNT = 4;
const CHUNK_SIZE = MAP_CONFIG.islandSize / CHUNK_COUNT;

function getChunkIndex(x, z) {
  const cx = Math.max(
    0,
    Math.min(CHUNK_COUNT - 1, Math.floor((x + MAP_CONFIG.islandHalfSize) / CHUNK_SIZE))
  );
  const cz = Math.max(
    0,
    Math.min(CHUNK_COUNT - 1, Math.floor((z + MAP_CONFIG.islandHalfSize) / CHUNK_SIZE))
  );
  return cz * CHUNK_COUNT + cx;
}

function getChunkCenter(idx) {
  const cx = idx % CHUNK_COUNT;
  const cz = Math.floor(idx / CHUNK_COUNT);
  return {
    x: -MAP_CONFIG.islandHalfSize + (cx + 0.5) * CHUNK_SIZE,
    z: -MAP_CONFIG.islandHalfSize + (cz + 0.5) * CHUNK_SIZE,
  };
}

/**
 * Builds an arched 2x2 quad bough card (8 triangles) with clean planar UVs [0..1]
 * so alpha-tested foliage textures have natural 3D curvature from both ground and air.
 */
function createArchedBoughCard(width, length, archDrop = 0.22, colorHex = 0xffffff, xform = {}) {
  const segsX = 2;
  const segsZ = 2;
  const geo = new THREE.PlaneGeometry(width, length, segsX, segsZ);
  geo.rotateX(-Math.PI / 2);

  const pos = geo.attributes.position;
  const uv = geo.attributes.uv;
  for (let i = 0; i < pos.count; i += 1) {
    const px = pos.getX(i);
    const pz = pos.getZ(i);
    // Shift pivot to base edge (z = 0 -> length) so boughs radiate outward from branches
    const localZ = pz + length * 0.5;
    const tZ = localZ / Math.max(1e-4, length);
    const tX = Math.abs(px) / Math.max(1e-4, width * 0.5);
    const py = Math.sin(tZ * Math.PI) * 0.14 - tZ * tZ * archDrop - tX * tX * 0.08;
    pos.setXYZ(i, px, py, localZ);
    uv.setXY(i, px / Math.max(1e-4, width) + 0.5, tZ);
  }
  geo.computeVertexNormals();
  sanitizeNormals(geo);

  const mat = new THREE.Matrix4();
  const q = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(xform.rx || 0, xform.ry || 0, xform.rz || 0)
  );
  mat.compose(
    new THREE.Vector3(xform.x || 0, xform.y || 0, xform.z || 0),
    q,
    new THREE.Vector3(xform.sx ?? 1, xform.sy ?? 1, xform.sz ?? 1)
  );
  geo.applyMatrix4(mat);
  sanitizeNormals(geo);

  const c = new THREE.Color(colorHex);
  const colors = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i += 1) {
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geo;
}

/**
 * Blends vertex normals toward an outward-and-upward crown sphere direction so
 * intersecting bough cards shade like a single continuous volumetric canopy.
 */
function blendCanopyNormals(geo, centerY, upBias = 0.30, blend = 0.72) {
  const pos = geo.attributes.position;
  const norm = geo.attributes.normal;
  if (!pos || !norm) return geo;

  const targetOriginY = centerY - upBias;
  for (let i = 0; i < pos.count; i += 1) {
    const dx = pos.getX(i);
    const dy = pos.getY(i) - targetOriginY;
    const dz = pos.getZ(i);
    const len = Math.hypot(dx, dy, dz) || 1;
    const sx = dx / len;
    const sy = dy / len;
    const sz = dz / len;

    const nx = norm.getX(i) * (1 - blend) + sx * blend;
    const ny = norm.getY(i) * (1 - blend) + sy * blend;
    const nz = norm.getZ(i) * (1 - blend) + sz * blend;
    const nLen = Math.hypot(nx, ny, nz) || 1;
    norm.setXYZ(i, nx / nLen, ny / nLen, nz / nLen);
  }
  norm.needsUpdate = true;
  return sanitizeNormals(geo);
}

/**
 * Marks wood/bark geometry with negative UVs (-1, -1) so combined single-draw-call
 * far-LOD shaders can skip foliage alpha-testing on trunks and limbs.
 */
function setUvNegative(geo) {
  const uv = geo.attributes.uv;
  if (!uv) return geo;
  for (let i = 0; i < uv.count; i += 1) {
    uv.setXY(i, -1.0, -1.0);
  }
  uv.needsUpdate = true;
  return geo;
}

/**
 * Adds a volumetric foliage cluster at a branch tip: 1 arched horizontal bough pad +
 * 2 staggered tilted cross-cards so canopies look full without flat X-plane seams.
 */
function addBoughCluster(parts, { x, y, z, ry, width, length, droop, pitch = -0.18, colorHex, fillHex }) {
  parts.push(
    createArchedBoughCard(width, length, droop, colorHex, {
      x,
      y,
      z,
      ry,
      rx: pitch,
    }),
    createArchedBoughCard(width * 0.88, length * 0.90, droop * 0.65, fillHex ?? colorHex, {
      x,
      y: y + 0.08,
      z,
      ry: ry + 0.42,
      rx: pitch + 0.14,
      rz: 0.64,
    }),
    createArchedBoughCard(width * 0.78, length * 0.82, droop * 0.55, colorHex, {
      x,
      y: y - 0.04,
      z,
      ry: ry - 0.48,
      rx: pitch - 0.10,
      rz: -0.58,
    })
  );
}

/**
 * Builds a tapered curved TubeGeometry trunk with flared roots + structural angled limbs/branches.
 */
function buildBranchedTrunkGeometry(points, rBase, rTop, rootAngles, branches, trunkColorHex) {
  const curve = new THREE.CatmullRomCurve3(points);
  const tubularSegs = 6;
  const radialSegs = 6;
  const tube = new THREE.TubeGeometry(curve, tubularSegs, 1.0, radialSegs, false);

  const pos = tube.attributes.position;
  const uv = tube.attributes.uv;
  const ringVerts = radialSegs + 1;

  for (let i = 0; i <= tubularSegs; i += 1) {
    const t = i / tubularSegs;
    const center = curve.getPointAt(t);
    const rootFlare = Math.exp(-t * 7.5) * 0.22;
    const rad = rBase + (rTop - rBase) * Math.pow(t, 0.72) + rootFlare * rBase;
    for (let j = 0; j < ringVerts; j += 1) {
      const idx = i * ringVerts + j;
      const dx = pos.getX(idx) - center.x;
      const dy = pos.getY(idx) - center.y;
      const dz = pos.getZ(idx) - center.z;
      pos.setXYZ(idx, center.x + dx * rad, center.y + dy * rad, center.z + dz * rad);
      if (uv) uv.setXY(idx, (j / radialSegs) * 1.4, t * 3.0);
    }
  }

  const parts = [
    prepareSmoothPart(tube, {}, { weld: false, colorHex: trunkColorHex, uvScale: 0, recomputeNormals: true }),
  ];
  tube.dispose();

  // Exposed surface roots
  for (let r = 0; r < rootAngles.length; r += 1) {
    const ang = rootAngles[r];
    const cos = Math.cos(ang);
    const sin = Math.sin(ang);
    const rCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(cos * rBase * 0.38, 0.36, sin * rBase * 0.38),
      new THREE.Vector3(cos * rBase * 1.25, 0.12, sin * rBase * 1.25),
      new THREE.Vector3(cos * rBase * 1.9, -0.08, sin * rBase * 1.9),
    ]);
    const rTube = new THREE.TubeGeometry(rCurve, 3, 1.0, 5, false);
    const rPos = rTube.attributes.position;
    const rUv = rTube.attributes.uv;
    for (let i = 0; i <= 3; i += 1) {
      const t = i / 3;
      const c = rCurve.getPointAt(t);
      const rad = rBase * (0.44 - t * 0.30);
      for (let j = 0; j <= 5; j += 1) {
        const idx = i * 6 + j;
        rPos.setXYZ(
          idx,
          c.x + (rPos.getX(idx) - c.x) * rad,
          c.y + (rPos.getY(idx) - c.y) * rad,
          c.z + (rPos.getZ(idx) - c.z) * rad
        );
        if (rUv) rUv.setXY(idx, (j / 5) * 0.8, t * 1.2);
      }
    }
    parts.push(
      prepareSmoothPart(rTube, {}, { weld: false, colorHex: trunkColorHex, uvScale: 0, recomputeNormals: true })
    );
    rTube.dispose();
  }

  // Structural wooden branches visible beneath and inside the canopy
  for (let b = 0; b < branches.length; b += 1) {
    const br = branches[b];
    const bCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(br.sx, br.sy, br.sz),
      new THREE.Vector3((br.sx + br.ex) * 0.52, (br.sy + br.ey) * 0.5 + (br.arch ?? 0.12), (br.sz + br.ez) * 0.52),
      new THREE.Vector3(br.ex, br.ey, br.ez),
    ]);
    const bTube = new THREE.TubeGeometry(bCurve, 3, 1.0, 5, false);
    const bPos = bTube.attributes.position;
    const bUv = bTube.attributes.uv;
    for (let i = 0; i <= 3; i += 1) {
      const t = i / 3;
      const c = bCurve.getPointAt(t);
      const rad = br.r0 * (1 - t * 0.62);
      for (let j = 0; j <= 5; j += 1) {
        const idx = i * 6 + j;
        bPos.setXYZ(
          idx,
          c.x + (bPos.getX(idx) - c.x) * rad,
          c.y + (bPos.getY(idx) - c.y) * rad,
          c.z + (bPos.getZ(idx) - c.z) * rad
        );
        if (bUv) bUv.setXY(idx, (j / 5) * 0.8, t * 1.6);
      }
    }
    parts.push(
      prepareSmoothPart(bTube, {}, { weld: false, colorHex: trunkColorHex, uvScale: 0, recomputeNormals: true })
    );
    bTube.dispose();
  }

  return applyHeightAO(mergeSmoothParts(parts), 0, 1.4, 0.78, 1.02);
}

/**
 * Noise-displaced boulder helper with weathered mineral & subtle moss tint.
 */
function createDisplacedBoulder(seedOffset, radius = 1.0, baseColorHex = 0x777b7e, mossColorHex = 0x4c5d3c) {
  const ico = new THREE.IcosahedronGeometry(radius, 1);
  const geo = prepareSmoothPart(ico, {}, { weld: true, weldTolerance: 1e-4, colorHex: baseColorHex, uvScale: 0.48 });
  ico.dispose();

  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i += 1) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const len = Math.hypot(x, y, z) || 1;
    const nx = x / len;
    const ny = y / len;
    const nz = z / len;
    const n1 = Math.sin(nx * 3.1 + seedOffset) * Math.cos(nz * 2.9 - seedOffset * 0.7) * 0.16;
    const n2 = Math.sin(ny * 4.7 + nx * 3.8 + seedOffset * 1.3) * 0.09;
    const disp = 1 + n1 + n2;
    pos.setXYZ(i, x * disp, y * disp, z * disp);
  }
  geo.computeVertexNormals();
  sanitizeNormals(geo);

  const norm = geo.attributes.normal;
  const col = geo.attributes.color;
  const moss = new THREE.Color(mossColorHex);
  for (let i = 0; i < pos.count; i += 1) {
    const ny = norm.getY(i);
    const px = pos.getX(i);
    const pz = pos.getZ(i);
    const patch = 0.5 + 0.5 * Math.sin(px * 2.8 + seedOffset) * Math.cos(pz * 2.6 - seedOffset);
    const mossMix = Math.max(0, (ny - 0.36) * 1.1) * patch * 0.52;
    if (mossMix > 0.02) {
      col.setXYZ(
        i,
        col.getX(i) * (1 - mossMix) + moss.r * mossMix,
        col.getY(i) * (1 - mossMix) + moss.g * mossMix,
        col.getZ(i) * (1 - mossMix) + moss.b * mossMix
      );
    }
  }
  col.needsUpdate = true;
  return applyHeightAO(geo, -0.5, 0.55, 0.72, 1.02);
}

// --- High / Detailed Realistic Trees (Branched Trunks + Organic Alpha-Cutout Bough Clusters) ---

function buildPineTrunkSmoothGeometry() {
  const branches = [];
  const tiers = [
    { y: 2.0, count: 4, len: 1.05, r: 0.085, angOff: 0.2 },
    { y: 2.95, count: 4, len: 0.88, r: 0.072, angOff: 0.85 },
    { y: 3.85, count: 3, len: 0.68, r: 0.058, angOff: 1.5 },
  ];
  for (const tier of tiers) {
    for (let i = 0; i < tier.count; i += 1) {
      const a = (i / tier.count) * Math.PI * 2 + tier.angOff;
      branches.push({
        sx: 0,
        sy: tier.y,
        sz: 0,
        ex: Math.cos(a) * tier.len,
        ey: tier.y - 0.14,
        ez: Math.sin(a) * tier.len,
        r0: tier.r,
        arch: 0.04,
      });
    }
  }
  return buildBranchedTrunkGeometry(
    [
      new THREE.Vector3(0, -0.1, 0),
      new THREE.Vector3(0.05, 1.3, 0.03),
      new THREE.Vector3(-0.04, 2.8, -0.02),
      new THREE.Vector3(0.01, 4.65, 0.01),
    ],
    0.31,
    0.07,
    [0.3, 1.85, 3.4, 4.95],
    branches,
    0x665240
  );
}

function buildPineCanopySmoothGeometry() {
  const parts = [];
  const tiers = [
    { y: 1.94, count: 5, width: 1.56, len: 1.92, droop: 0.28, pitch: 0.16, col: 0x3b4d33, fill: 0x33432c, angOff: 0.15 },
    { y: 2.86, count: 5, width: 1.32, len: 1.62, droop: 0.24, pitch: 0.12, col: 0x455a3b, fill: 0x3b4d32, angOff: 0.72 },
    { y: 3.74, count: 4, width: 1.06, len: 1.32, droop: 0.18, pitch: 0.07, col: 0x4f6643, fill: 0x435739, angOff: 1.35 },
    { y: 4.52, count: 3, width: 0.78, len: 1.00, droop: 0.12, pitch: -0.04, col: 0x59714b, fill: 0x4c6140, angOff: 0.45 },
  ];

  for (const t of tiers) {
    for (let i = 0; i < t.count; i += 1) {
      const a = (i / t.count) * Math.PI * 2 + t.angOff + (i % 2) * 0.14;
      addBoughCluster(parts, {
        x: Math.cos(a) * 0.10,
        y: t.y + (i % 2) * 0.12,
        z: Math.sin(a) * 0.10,
        ry: -a + Math.PI * 0.5,
        width: t.width,
        length: t.len,
        droop: t.droop,
        pitch: t.pitch,
        colorHex: t.col,
        fillHex: t.fill,
      });
    }
  }

  // Crown spire spray (3-way overlapping needle leader)
  parts.push(
    createArchedBoughCard(0.72, 0.96, 0.08, 0x5a734c, { y: 4.86, rx: -1.18, ry: 0.3 }),
    createArchedBoughCard(0.70, 0.94, 0.08, 0x4e6442, { y: 4.86, rx: -1.18, ry: 2.38 }),
    createArchedBoughCard(0.68, 0.90, 0.08, 0x546b47, { y: 4.86, rx: -1.16, ry: 4.42 })
  );

  const merged = applyHeightAO(mergeSmoothParts(parts), 1.6, 3.2, 0.80, 1.06);
  return blendCanopyNormals(merged, 3.15, 0.35, 0.70);
}

function buildRoundTrunkSmoothGeometry() {
  const branches = [
    { sx: 0.03, sy: 1.95, sz: 0.0, ex: 1.15, ey: 2.95, ez: 0.55, r0: 0.14, arch: 0.16 },
    { sx: -0.02, sy: 2.05, sz: 0.02, ex: -1.08, ey: 2.88, ez: -0.62, r0: 0.135, arch: 0.14 },
    { sx: 0.0, sy: 2.25, sz: 0.04, ex: -0.45, ey: 3.35, ez: 1.05, r0: 0.12, arch: 0.18 },
    { sx: 0.02, sy: 2.35, sz: -0.03, ex: 0.55, ey: 3.48, ez: -0.95, r0: 0.115, arch: 0.16 },
    { sx: 0.01, sy: 2.55, sz: 0.01, ex: 0.08, ey: 3.85, ez: 0.12, r0: 0.105, arch: 0.08 },
  ];
  return buildBranchedTrunkGeometry(
    [
      new THREE.Vector3(0, -0.1, 0),
      new THREE.Vector3(-0.07, 0.85, 0.05),
      new THREE.Vector3(0.06, 1.75, -0.04),
      new THREE.Vector3(0.02, 2.75, 0.02),
    ],
    0.34,
    0.15,
    [0.4, 2.2, 4.3],
    branches,
    0x6a5543
  );
}

function buildRoundCanopySmoothGeometry() {
  const parts = [];
  const clusters = [
    { x: 1.05, y: 2.86, z: 0.52, ry: 0.85, w: 1.92, l: 2.02, col: 0x4e6237, fill: 0x42542f },
    { x: -1.02, y: 2.80, z: -0.56, ry: 4.05, w: 1.88, l: 1.96, col: 0x435630, fill: 0x394929 },
    { x: -0.45, y: 3.24, z: 0.96, ry: 2.75, w: 1.78, l: 1.88, col: 0x586d3f, fill: 0x4b5e36 },
    { x: 0.54, y: 3.36, z: -0.90, ry: 5.45, w: 1.78, l: 1.86, col: 0x495c35, fill: 0x3e4f2d },
    { x: 0.85, y: 3.34, z: -0.25, ry: 1.95, w: 1.66, l: 1.74, col: 0x54683c, fill: 0x465832 },
    { x: 0.05, y: 3.74, z: 0.10, ry: 0.30, w: 2.02, l: 2.10, col: 0x5f7545, fill: 0x51653a },
    { x: -0.14, y: 3.66, z: -0.12, ry: 2.45, w: 1.86, l: 1.92, col: 0x52673b, fill: 0x455831 },
  ];

  for (const cl of clusters) {
    addBoughCluster(parts, {
      x: cl.x * 0.42,
      y: cl.y,
      z: cl.z * 0.42,
      ry: cl.ry,
      width: cl.w,
      length: cl.l,
      droop: 0.24,
      pitch: -0.07,
      colorHex: cl.col,
      fillHex: cl.fill,
    });
    // Crown volume dome pad so canopy appears lush from overhead & mid-ground angles
    parts.push(
      createArchedBoughCard(cl.w * 0.88, cl.l * 0.88, 0.16, cl.col, {
        x: cl.x * 0.58,
        y: cl.y + 0.18,
        z: cl.z * 0.58,
        ry: cl.ry + 1.55,
        rx: 0.18,
      })
    );
  }

  const merged = applyHeightAO(mergeSmoothParts(parts), 2.2, 2.2, 0.82, 1.06);
  return blendCanopyNormals(merged, 3.20, 0.32, 0.74);
}

function buildDryTrunkSmoothGeometry() {
  const branches = [
    { sx: 0.02, sy: 1.85, sz: 0.0, ex: 1.18, ey: 2.75, ez: -0.45, r0: 0.125, arch: 0.18 },
    { sx: -0.04, sy: 2.0, sz: 0.04, ex: -1.05, ey: 2.95, ez: 0.52, r0: 0.12, arch: 0.14 },
    { sx: 0.0, sy: 2.25, sz: -0.02, ex: 0.25, ey: 3.45, ez: 0.85, r0: 0.10, arch: 0.15 },
    { sx: -0.02, sy: 2.45, sz: 0.0, ex: -0.35, ey: 3.65, ez: -0.65, r0: 0.095, arch: 0.12 },
  ];
  return buildBranchedTrunkGeometry(
    [
      new THREE.Vector3(0, -0.1, 0),
      new THREE.Vector3(0.11, 0.82, -0.06),
      new THREE.Vector3(-0.08, 1.72, 0.07),
      new THREE.Vector3(-0.02, 2.65, -0.02),
    ],
    0.30,
    0.13,
    [0.6, 2.6, 4.7],
    branches,
    0x7c6a56
  );
}

function buildDryCanopySmoothGeometry() {
  const parts = [];
  const clusters = [
    { x: 1.08, y: 2.66, z: -0.42, ry: 1.1, w: 1.60, l: 1.70, col: 0x7e7242, fill: 0x6c6139 },
    { x: -0.96, y: 2.86, z: 0.48, ry: 3.8, w: 1.54, l: 1.62, col: 0x8d7845, fill: 0x78653b },
    { x: 0.22, y: 3.36, z: 0.78, ry: 2.2, w: 1.46, l: 1.54, col: 0x72683e, fill: 0x625936 },
    { x: -0.30, y: 3.54, z: -0.58, ry: 5.0, w: 1.48, l: 1.56, col: 0x877444, fill: 0x74633a },
    { x: 0.04, y: 3.66, z: 0.06, ry: 0.4, w: 1.44, l: 1.52, col: 0x8d7b47, fill: 0x76663b },
  ];

  for (const cl of clusters) {
    addBoughCluster(parts, {
      x: cl.x * 0.46,
      y: cl.y,
      z: cl.z * 0.46,
      ry: cl.ry,
      width: cl.w,
      length: cl.l,
      droop: 0.20,
      pitch: -0.06,
      colorHex: cl.col,
      fillHex: cl.fill,
    });
  }

  const merged = applyHeightAO(mergeSmoothParts(parts), 2.1, 2.0, 0.82, 1.06);
  return blendCanopyNormals(merged, 3.05, 0.28, 0.70);
}

// --- Smooth Rocks & Wild Scrub Bushes ---

function buildRockSingleSmoothGeometry() {
  const b1 = createDisplacedBoulder(1.2, 1.0, 0x787c7f, 0x4c5d3c);
  const b2 = createDisplacedBoulder(3.7, 1.0, 0x6a6e71, 0x475738);
  const parts = [
    prepareSmoothPart(b1, { y: 0.48, ry: 0.3, sx: 1.12, sy: 0.76, sz: 0.96 }, { uvScale: 0.48, recomputeNormals: false }),
    prepareSmoothPart(b2, { x: 0.56, y: 0.27, z: 0.32, ry: 1.1, sx: 0.52, sy: 0.42, sz: 0.48 }, { uvScale: 0.48, recomputeNormals: false }),
  ];
  b1.dispose();
  b2.dispose();
  return applyHeightAO(applyWorldBoxUVs(mergeSmoothParts(parts), 0.48), 0, 0.95, 0.76, 1.03);
}

function buildRockClusterSmoothGeometry() {
  const b1 = createDisplacedBoulder(2.4, 0.95, 0x73777a, 0x4d5e3d);
  const b2 = createDisplacedBoulder(5.1, 0.95, 0x828688, 0x556643);
  const b3 = createDisplacedBoulder(7.9, 0.95, 0x676b6e, 0x455336);
  const parts = [
    prepareSmoothPart(b1, { x: -0.22, y: 0.55, z: -0.1, rx: 0.12, ry: 0.6, sx: 0.98, sy: 0.86, sz: 0.92 }, { uvScale: 0.48, recomputeNormals: false }),
    prepareSmoothPart(b2, { x: 0.54, y: 0.36, z: 0.34, rx: -0.18, ry: 1.7, sx: 0.64, sy: 0.56, sz: 0.62 }, { uvScale: 0.48, recomputeNormals: false }),
    prepareSmoothPart(b3, { x: -0.56, y: 0.25, z: 0.44, ry: 2.4, sx: 0.48, sy: 0.38, sz: 0.5 }, { uvScale: 0.48, recomputeNormals: false }),
  ];
  b1.dispose();
  b2.dispose();
  b3.dispose();
  return applyHeightAO(applyWorldBoxUVs(mergeSmoothParts(parts), 0.48), 0, 1.05, 0.76, 1.03);
}

function buildRockCragSmoothGeometry() {
  const b1 = createDisplacedBoulder(4.3, 0.92, 0x6f7376, 0x4a5a3b);
  const b2 = createDisplacedBoulder(8.6, 0.92, 0x7e8284, 0x536341);
  const parts = [
    prepareSmoothPart(b1, { y: 0.72, rx: 0.16, rz: -0.12, sx: 0.88, sy: 1.15, sz: 0.82 }, { uvScale: 0.48, recomputeNormals: false }),
    prepareSmoothPart(b2, { x: 0.48, y: 0.38, z: -0.26, rz: 0.26, sx: 0.62, sy: 0.62, sz: 0.58 }, { uvScale: 0.48, recomputeNormals: false }),
  ];
  b1.dispose();
  b2.dispose();
  return applyHeightAO(applyWorldBoxUVs(mergeSmoothParts(parts), 0.48), 0, 1.25, 0.76, 1.03);
}

function buildBushSmoothGeometry() {
  const parts = [];
  const angles = [0.15, 1.20, 2.25, 3.30, 4.35, 5.40];
  const cols = [0x4a5b37, 0x556740, 0x425131, 0x50623c, 0x596b43, 0x465734];
  for (let i = 0; i < angles.length; i += 1) {
    const a = angles[i];
    parts.push(
      createArchedBoughCard(0.88, 0.96, 0.22, cols[i], {
        x: Math.cos(a) * 0.12,
        y: 0.25 + (i % 2) * 0.08,
        z: Math.sin(a) * 0.12,
        ry: a,
        rx: -0.32,
      })
    );
  }
  // Overhead central crown pad for dense aerial silhouette
  parts.push(
    createArchedBoughCard(0.92, 0.92, 0.14, 0x566941, {
      x: 0,
      y: 0.44,
      z: -0.44,
      ry: 0.6,
      rx: 0.06,
    })
  );
  const merged = applyHeightAO(mergeSmoothParts(parts), 0, 0.78, 0.78, 1.05);
  return blendCanopyNormals(merged, 0.30, 0.45, 0.72);
}

// --- Far / Low LOD Textured Multi-Card Tree & Bush Silhouettes (Zero Icosahedron Blobs) ---

function buildPineTreeLowGeometry() {
  const trunkRaw = new THREE.CylinderGeometry(0.11, 0.29, 4.55, 5, 1);
  const trunkPart = setUvNegative(buildColoredPart(trunkRaw, 0x655140, { y: 2.22 }));
  trunkRaw.dispose();

  const parts = [trunkPart];
  const tiers = [
    { y: 2.10, count: 3, width: 1.72, len: 1.95, droop: 0.26, pitch: 0.16, col: 0x3b4d33, angOff: 0.2 },
    { y: 3.12, count: 3, width: 1.42, len: 1.60, droop: 0.20, pitch: 0.11, col: 0x465b3c, angOff: 1.25 },
    { y: 4.08, count: 2, width: 1.05, len: 1.18, droop: 0.14, pitch: 0.04, col: 0x546b47, angOff: 0.7 },
  ];
  for (const t of tiers) {
    for (let i = 0; i < t.count; i += 1) {
      const a = (i / t.count) * Math.PI * 2 + t.angOff;
      parts.push(
        createArchedBoughCard(t.width, t.len, t.droop, t.col, {
          x: Math.cos(a) * 0.06,
          y: t.y,
          z: Math.sin(a) * 0.06,
          ry: -a + Math.PI * 0.5,
          rx: t.pitch,
        })
      );
    }
  }
  // Crossed vertical spire cards so distant pines retain sharp conical silhouette from ground & aircraft
  parts.push(
    createArchedBoughCard(1.12, 1.55, 0.06, 0x4b6040, { y: 4.55, rx: -1.16, ry: 0.4 }),
    createArchedBoughCard(1.08, 1.50, 0.06, 0x546a47, { y: 4.55, rx: -1.16, ry: 2.5 })
  );

  const merged = applyHeightAO(mergeSmoothParts(parts), 0, 4.4, 0.80, 1.04);
  return blendCanopyNormals(merged, 3.0, 0.35, 0.55);
}

function buildRoundTreeLowGeometry() {
  const trunkRaw = new THREE.CylinderGeometry(0.16, 0.33, 2.75, 5, 1);
  const limbRaw = new THREE.CylinderGeometry(0.07, 0.12, 1.35, 4, 1);
  const parts = [
    setUvNegative(buildColoredPart(trunkRaw, 0x6a5543, { y: 1.30 })),
    setUvNegative(buildColoredPart(limbRaw, 0x6a5543, { x: 0.42, y: 2.55, z: 0.22, rz: -0.58, ry: 0.4 })),
    setUvNegative(buildColoredPart(limbRaw, 0x6a5543, { x: -0.40, y: 2.58, z: -0.24, rz: 0.55, ry: -0.3 })),
  ];
  trunkRaw.dispose();
  limbRaw.dispose();

  const cards = [
    { x: 0.15, y: 3.12, z: 0.10, ry: 0.55, rx: 0.12, rz: 0.0, w: 2.35, l: 2.45, col: 0x4f6338 },
    { x: -0.20, y: 3.24, z: -0.14, ry: 2.65, rx: 0.08, rz: 0.48, w: 2.25, l: 2.32, col: 0x465933 },
    { x: 0.10, y: 3.28, z: 0.16, ry: 4.75, rx: -0.06, rz: -0.48, w: 2.20, l: 2.26, col: 0x586d3f },
    { x: 0.0, y: 3.72, z: -0.88, ry: 0.15, rx: 0.04, rz: 0.0, w: 2.30, l: 2.20, col: 0x5e7444 },
  ];
  for (const c of cards) {
    parts.push(
      createArchedBoughCard(c.w, c.l, 0.24, c.col, {
        x: c.x,
        y: c.y,
        z: c.z,
        ry: c.ry,
        rx: c.rx,
        rz: c.rz,
      })
    );
  }

  const merged = applyHeightAO(mergeSmoothParts(parts), 0, 3.8, 0.82, 1.04);
  return blendCanopyNormals(merged, 3.15, 0.32, 0.58);
}

function buildDryTreeLowGeometry() {
  const trunkRaw = new THREE.CylinderGeometry(0.14, 0.29, 2.65, 5, 1);
  const limbRaw = new THREE.CylinderGeometry(0.06, 0.10, 1.30, 4, 1);
  const parts = [
    setUvNegative(buildColoredPart(trunkRaw, 0x7c6a56, { y: 1.24 })),
    setUvNegative(buildColoredPart(limbRaw, 0x7c6a56, { x: 0.42, y: 2.45, z: -0.18, rz: -0.62 })),
    setUvNegative(buildColoredPart(limbRaw, 0x7c6a56, { x: -0.40, y: 2.52, z: 0.22, rz: 0.58 })),
  ];
  trunkRaw.dispose();
  limbRaw.dispose();

  const cards = [
    { x: 0.24, y: 2.95, z: -0.12, ry: 1.05, rx: 0.10, rz: 0.32, w: 1.85, l: 1.95, col: 0x7e7242 },
    { x: -0.22, y: 3.12, z: 0.16, ry: 3.65, rx: -0.05, rz: -0.36, w: 1.78, l: 1.86, col: 0x8d7845 },
    { x: 0.0, y: 3.55, z: -0.78, ry: 0.25, rx: 0.06, rz: 0.0, w: 1.92, l: 1.84, col: 0x877444 },
  ];
  for (const c of cards) {
    parts.push(
      createArchedBoughCard(c.w, c.l, 0.20, c.col, {
        x: c.x,
        y: c.y,
        z: c.z,
        ry: c.ry,
        rx: c.rx,
        rz: c.rz,
      })
    );
  }

  const merged = applyHeightAO(mergeSmoothParts(parts), 0, 3.6, 0.82, 1.04);
  return blendCanopyNormals(merged, 3.0, 0.28, 0.55);
}

function buildRockSingleLowGeometry() {
  const rock = new THREE.DodecahedronGeometry(1.0, 0);
  const parts = [
    buildColoredPart(rock, 0x767a7d, { y: 0.48, ry: 0.3, sx: 1.12, sy: 0.76, sz: 0.96 }),
    buildColoredPart(rock, 0x686c6f, { x: 0.55, y: 0.28, z: 0.32, ry: 1.1, sx: 0.52, sy: 0.42, sz: 0.48 }),
  ];
  rock.dispose();
  const geo = applyWorldBoxUVs(mergeAndClean(parts), 0.48);
  return applyHeightAO(geo, 0, 0.95, 0.76, 1.02);
}

function buildRockClusterLowGeometry() {
  const rock = new THREE.DodecahedronGeometry(0.95, 0);
  const parts = [
    buildColoredPart(rock, 0x727679, { x: -0.22, y: 0.56, z: -0.1, rx: 0.14, ry: 0.6, sx: 0.98, sy: 0.86, sz: 0.92 }),
    buildColoredPart(rock, 0x818588, { x: 0.54, y: 0.36, z: 0.34, rx: -0.2, ry: 1.7, sx: 0.64, sy: 0.56, sz: 0.62 }),
    buildColoredPart(rock, 0x666a6d, { x: -0.56, y: 0.25, z: 0.44, ry: 2.4, sx: 0.48, sy: 0.38, sz: 0.5 }),
  ];
  rock.dispose();
  const geo = applyWorldBoxUVs(mergeAndClean(parts), 0.48);
  return applyHeightAO(geo, 0, 1.05, 0.76, 1.02);
}

function buildRockCragLowGeometry() {
  const rock = new THREE.DodecahedronGeometry(0.92, 0);
  const parts = [
    buildColoredPart(rock, 0x6e7275, { y: 0.72, rx: 0.18, rz: -0.12, sx: 0.88, sy: 1.15, sz: 0.82 }),
    buildColoredPart(rock, 0x7c8083, { x: 0.48, y: 0.38, z: -0.26, rz: 0.28, sx: 0.62, sy: 0.62, sz: 0.58 }),
  ];
  rock.dispose();
  const geo = applyWorldBoxUVs(mergeAndClean(parts), 0.48);
  return applyHeightAO(geo, 0, 1.25, 0.76, 1.02);
}

function buildBushLowGeometry() {
  const parts = [
    createArchedBoughCard(0.95, 1.02, 0.22, 0x4b5c38, { x: 0.08, y: 0.24, z: 0.05, ry: 0.35, rx: -0.32 }),
    createArchedBoughCard(0.92, 0.98, 0.22, 0x556740, { x: -0.08, y: 0.26, z: 0.04, ry: 2.45, rx: -0.30 }),
    createArchedBoughCard(0.90, 0.96, 0.20, 0x435332, { x: 0.0, y: 0.28, z: -0.08, ry: 4.55, rx: -0.28 }),
  ];
  const merged = applyHeightAO(mergeSmoothParts(parts), 0, 0.75, 0.78, 1.04);
  return blendCanopyNormals(merged, 0.30, 0.45, 0.65);
}

function createLodTreeChunks(
  scene,
  trunkGeo,
  canopyGeo,
  lowGeo,
  trunkPbrMat,
  trunkLowMat,
  canopyPbrMat,
  canopyLowMat,
  farPbrMat,
  farLowMat,
  depthMat,
  farDepthMat,
  placements
) {
  const buckets = Array.from({ length: CHUNK_COUNT * CHUNK_COUNT }, () => []);
  for (const item of placements) {
    buckets[getChunkIndex(item.x, item.z)].push(item);
  }

  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  /** @type {Array<{ nearTrunks: THREE.InstancedMesh, nearCanopies: THREE.InstancedMesh, farMesh: THREE.InstancedMesh, trunkPbrMat: THREE.Material, trunkLowMat: THREE.Material, canopyPbrMat: THREE.Material, canopyLowMat: THREE.Material, farPbrMat: THREE.Material, farLowMat: THREE.Material, cx: number, cz: number }>} */
  const lodChunks = [];

  for (let i = 0; i < buckets.length; i += 1) {
    const list = buckets[i];
    if (list.length === 0) continue;

    const trunkInst = new THREE.InstancedMesh(trunkGeo, trunkPbrMat, list.length);
    const canopyInst = new THREE.InstancedMesh(canopyGeo, canopyPbrMat, list.length);
    const farInst = new THREE.InstancedMesh(lowGeo, farPbrMat, list.length);
    canopyInst.customDepthMaterial = depthMat;
    farInst.customDepthMaterial = farDepthMat;
    farInst.visible = false;

    for (const inst of [trunkInst, canopyInst, farInst]) {
      inst.castShadow = true;
      inst.receiveShadow = true;
    }

    for (let j = 0; j < list.length; j += 1) {
      const p = list[j];
      dummy.position.set(p.x, p.y, p.z);
      dummy.rotation.set(p.leanX || 0, p.rotY, p.leanZ || 0);
      dummy.scale.set(p.sx, p.sy, p.sz);
      dummy.updateMatrix();
      trunkInst.setMatrixAt(j, dummy.matrix);
      canopyInst.setMatrixAt(j, dummy.matrix);
      farInst.setMatrixAt(j, dummy.matrix);

      if (p.tint !== undefined) {
        color.setHex(p.tint);
        canopyInst.setColorAt(j, color);
        farInst.setColorAt(j, color);
      }
    }

    trunkInst.instanceMatrix.needsUpdate = true;
    canopyInst.instanceMatrix.needsUpdate = true;
    farInst.instanceMatrix.needsUpdate = true;
    if (canopyInst.instanceColor) canopyInst.instanceColor.needsUpdate = true;
    if (farInst.instanceColor) farInst.instanceColor.needsUpdate = true;

    trunkInst.computeBoundingSphere();
    canopyInst.computeBoundingSphere();
    farInst.computeBoundingSphere();

    scene.add(trunkInst);
    scene.add(canopyInst);
    scene.add(farInst);

    const center = getChunkCenter(i);
    lodChunks.push({
      nearTrunks: trunkInst,
      nearCanopies: canopyInst,
      farMesh: farInst,
      trunkPbrMat,
      trunkLowMat,
      canopyPbrMat,
      canopyLowMat,
      farPbrMat,
      farLowMat,
      cx: center.x,
      cz: center.z,
    });
  }

  return lodChunks;
}

function createLodPairChunks(scene, nearGeo, farGeo, nearPbrMat, nearLowMat, farPbrMat, farLowMat, placements, { castShadow, receiveShadow }) {
  const buckets = Array.from({ length: CHUNK_COUNT * CHUNK_COUNT }, () => []);
  for (const item of placements) {
    buckets[getChunkIndex(item.x, item.z)].push(item);
  }

  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  /** @type {Array<{ nearMesh: THREE.InstancedMesh, farMesh: THREE.InstancedMesh, nearPbrMat: THREE.Material, nearLowMat: THREE.Material, farPbrMat: THREE.Material, farLowMat: THREE.Material, cx: number, cz: number }>} */
  const lodChunks = [];

  for (let i = 0; i < buckets.length; i += 1) {
    const list = buckets[i];
    if (list.length === 0) continue;

    const nearInst = new THREE.InstancedMesh(nearGeo, nearPbrMat, list.length);
    const farInst = new THREE.InstancedMesh(farGeo, farPbrMat, list.length);
    nearInst.castShadow = castShadow;
    nearInst.receiveShadow = receiveShadow;
    farInst.castShadow = castShadow;
    farInst.receiveShadow = receiveShadow;
    farInst.visible = false;

    for (let j = 0; j < list.length; j += 1) {
      const p = list[j];
      dummy.position.set(p.x, p.y, p.z);
      dummy.rotation.set(0, p.rotY, 0);
      dummy.scale.set(p.sx, p.sy, p.sz);
      dummy.updateMatrix();
      nearInst.setMatrixAt(j, dummy.matrix);
      farInst.setMatrixAt(j, dummy.matrix);

      if (p.tint !== undefined) {
        color.setHex(p.tint);
        nearInst.setColorAt(j, color);
        farInst.setColorAt(j, color);
      }
    }

    nearInst.instanceMatrix.needsUpdate = true;
    farInst.instanceMatrix.needsUpdate = true;
    if (nearInst.instanceColor) nearInst.instanceColor.needsUpdate = true;
    if (farInst.instanceColor) farInst.instanceColor.needsUpdate = true;
    nearInst.computeBoundingSphere();
    farInst.computeBoundingSphere();

    scene.add(nearInst);
    scene.add(farInst);
    const center = getChunkCenter(i);
    lodChunks.push({
      nearMesh: nearInst,
      farMesh: farInst,
      nearPbrMat,
      nearLowMat,
      farPbrMat,
      farLowMat,
      cx: center.x,
      cz: center.z,
    });
  }

  return lodChunks;
}

/**
 * Generates seeded realistic PBR trees (branched trunks with visible limbs + volumetric bough sprays
 * across conifer pine, broadleaf oak, and autumn/dry woodland species), weathered boulders, and natural
 * low-profile scrub bushes with 4x4 chunked LOD and GPU instancing.
 *
 * @param {THREE.Scene} scene
 * @param {import('./collision.js').CollisionSystem} collision
 */
export function createNature(scene, collision) {
  const rng = createSeededRng(MAP_CONFIG.seed + 701);

  const forestZone = MAP_ZONES.find((z) => z.id === 'forest');
  const rockyZone = MAP_ZONES.find((z) => z.id === 'rocky_hills');
  const farmZone = MAP_ZONES.find((z) => z.id === 'farm');
  const spawn = MAP_CONFIG.playerSpawn;

  const isAreaClear = (x, z, extraMargin = 0) => {
    if (Math.hypot(x - spawn.x, z - spawn.z) < 7.5) return false;

    const road = getMinRoadDistance(x, z);
    if (road.distance < road.width * 1.15 + extraMargin) return false;

    for (const zone of MAP_ZONES) {
      const d = Math.hypot(x - zone.x, z - zone.z);
      if (zone.id === 'forest') {
        if (d < 13) return false;
      } else if (zone.id === 'rocky_hills') {
        if (d < 15) return false;
      } else if (d < zone.radius * 0.72) {
        return false;
      }
    }
    return true;
  };

  const placedSolids = [];
  const canPlaceSolid = (x, z, r) => {
    for (let i = 0; i < placedSolids.length; i += 1) {
      const s = placedSolids[i];
      const minD = r + s.r + 1.1;
      const dx = x - s.x;
      const dz = z - s.z;
      if (dx * dx + dz * dz < minD * minD) return false;
    }
    return true;
  };

  const pines = [];
  const roundTrees = [];
  const dryTrees = [];
  const treePlacements = [];
  const rocksSingle = [];
  const rocksCluster = [];
  const rocksCrag = [];
  const bushes = [];

  const treeTints = [0xffffff, 0xe8edd9, 0xdce4d2, 0xf2f0e0];
  const autumnTints = [0xffffff, 0xf3e5c2, 0xe8d5a8, 0xead0b0];

  // 1. Conifer Pine, Broadleaf Woodland, and Dry Trees (~78 total, controlled density & tactical trunk cover)
  for (
    let attempt = 0;
    attempt < 520 && pines.length + roundTrees.length + dryTrees.length < 78;
    attempt += 1
  ) {
    const x = (rng() * 2 - 1) * 168;
    const z = (rng() * 2 - 1) * 168;
    const h = getTerrainHeight(x, z);
    if (h < 1.65 || !isAreaClear(x, z, 1.5)) continue;

    const dForest = forestZone ? Math.hypot(x - forestZone.x, z - forestZone.z) : 999;
    const dRocky = rockyZone ? Math.hypot(x - rockyZone.x, z - rockyZone.z) : 999;
    const dFarm = farmZone ? Math.hypot(x - farmZone.x, z - farmZone.z) : 999;
    if (dForest > 55 && rng() < 0.35) continue;

    const scale = 0.85 + rng() * 0.50;
    const trunkRadius = 0.46 * scale;
    if (!canPlaceSolid(x, z, trunkRadius)) continue;

    const dryChance = dRocky < 54 || dFarm < 46 ? 0.30 : dForest < 50 ? 0.12 : 0.2;
    const roll = rng();

    const item = {
      x,
      y: h - 0.12,
      z,
      rotY: rng() * Math.PI * 2,
      leanX: (rng() - 0.5) * 0.075,
      leanZ: (rng() - 0.5) * 0.075,
      sx: scale,
      sy: scale * (0.94 + rng() * 0.22),
      sz: scale,
      tint: roll < dryChance
        ? autumnTints[Math.floor(rng() * autumnTints.length)]
        : treeTints[Math.floor(rng() * treeTints.length)],
    };

    if (roll < dryChance) {
      dryTrees.push(item);
    } else {
      const pineChance = dForest < 50 ? 0.62 : z < 0 ? 0.68 : 0.42;
      if (rng() < pineChance) pines.push(item);
      else roundTrees.push(item);
    }

    treePlacements.push({ x, z, sx: scale });
    placedSolids.push({ x, z, r: trunkRadius });
    collision.addCircle(x, z, trunkRadius, 'wood');
  }

  // 2. Tactical Rocks & Boulder Clusters (~46 total)
  for (
    let attempt = 0;
    attempt < 380 && rocksSingle.length + rocksCluster.length + rocksCrag.length < 46;
    attempt += 1
  ) {
    const x = (rng() * 2 - 1) * 174;
    const z = (rng() * 2 - 1) * 174;
    const h = getTerrainHeight(x, z);
    if (h < 0.8 || !isAreaClear(x, z, 0.8)) continue;

    const dRocky = rockyZone ? Math.hypot(x - rockyZone.x, z - rockyZone.z) : 999;
    if (dRocky > 45 && h > 1.8 && rng() < 0.5) continue;

    const sx = 0.8 + rng() * 1.25;
    const sy = 0.72 + rng() * 1.05;
    const sz = 0.8 + rng() * 1.25;
    const colRadius = Math.max(sx, sz) * 0.82;
    if (!canPlaceSolid(x, z, colRadius)) continue;

    const rockItem = {
      x,
      y: h - 0.14,
      z,
      rotY: rng() * Math.PI * 2,
      sx,
      sy,
      sz,
      tint: rng() > 0.45 ? 0xffffff : rng() > 0.5 ? 0xd8ddd8 : 0xe4dfd6,
    };

    const kindRoll = rng();
    if (kindRoll < 0.36) rocksSingle.push(rockItem);
    else if (kindRoll < 0.72) rocksCluster.push(rockItem);
    else rocksCrag.push(rockItem);

    placedSolids.push({ x, z, r: colRadius });
    collision.addCircle(x, z, colRadius);
    if (colRadius >= 0.95 || sy >= 1.15) {
      collision.addCameraBlockerCylinder(x, h - 0.3, h + sy * 1.35, z, colRadius);
    }
  }

  // 3. Natural Scrub Bushes (~68 total)
  for (let attempt = 0; attempt < 360 && bushes.length < 68; attempt += 1) {
    const x = (rng() * 2 - 1) * 166;
    const z = (rng() * 2 - 1) * 166;
    const h = getTerrainHeight(x, z);
    if (h < 1.65 || !isAreaClear(x, z, 0.4)) continue;

    const scale = 0.75 + rng() * 0.55;
    bushes.push({
      x,
      y: h - 0.08,
      z,
      rotY: rng() * Math.PI * 2,
      sx: scale,
      sy: scale * (0.85 + rng() * 0.28),
      sz: scale,
      tint: treeTints[Math.floor(rng() * treeTints.length)],
    });
  }

  // Build Near (Detailed) + Far (Lightweight) Geometries
  const pineTrunkGeo = buildPineTrunkSmoothGeometry();
  const pineCanopyGeo = buildPineCanopySmoothGeometry();
  const roundTrunkGeo = buildRoundTrunkSmoothGeometry();
  const roundCanopyGeo = buildRoundCanopySmoothGeometry();
  const dryTrunkGeo = buildDryTrunkSmoothGeometry();
  const dryCanopyGeo = buildDryCanopySmoothGeometry();

  const pineLowGeo = buildPineTreeLowGeometry();
  const roundLowGeo = buildRoundTreeLowGeometry();
  const dryLowGeo = buildDryTreeLowGeometry();

  const rockSingleSmoothGeo = buildRockSingleSmoothGeometry();
  const rockClusterSmoothGeo = buildRockClusterSmoothGeometry();
  const rockCragSmoothGeo = buildRockCragSmoothGeometry();
  const rockSingleLowGeo = buildRockSingleLowGeometry();
  const rockClusterLowGeo = buildRockClusterLowGeometry();
  const rockCragLowGeo = buildRockCragLowGeometry();

  const bushSmoothGeo = buildBushSmoothGeometry();
  const bushLowGeo = buildBushLowGeometry();

  const windUniforms = {
    uTime: { value: 0 },
    uWindStrength: { value: 1 },
    uSunDir: { value: new THREE.Vector3(24, 34, 18).normalize() },
    uTranslucency: { value: 1.0 },
  };

  const WIND_VERTEX_INJECT = `#include <begin_vertex>
   if (uWindStrength > 0.01) {
     float swayMask = smoothstep(1.2, 4.6, position.y);
     #ifdef USE_INSTANCING
       vec3 instOrigin = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
       float phase = instOrigin.x * 0.17 + instOrigin.z * 0.13;
     #else
       float phase = 0.0;
     #endif
     float gust = sin(uTime * 1.95 + phase) + sin(uTime * 3.1 + phase * 1.7) * 0.35;
     transformed.x += gust * 0.10 * swayMask * uWindStrength;
     transformed.z += cos(uTime * 1.6 + phase * 0.8) * 0.065 * swayMask * uWindStrength;
   }`;

  const applyWindShader = (mat, cacheKey = 'lz-wind') => {
    mat.customProgramCacheKey = () => cacheKey;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = windUniforms.uTime;
      shader.uniforms.uWindStrength = windUniforms.uWindStrength;
      shader.vertexShader =
        `uniform float uTime;\nuniform float uWindStrength;\n` +
        shader.vertexShader.replace('#include <begin_vertex>', WIND_VERTEX_INJECT);
    };
  };

  /**
   * Injects wind sway + lightweight sun-facing subsurface foliage translucency + soft sky fill
   * on MeshStandardMaterial canopies and bushes. Optionally skips map/alphaTest on bark (vMapUv.x < -0.25).
   */
  const applyFoliageShading = (mat, { withWind = true, barkBypass = false, maxHeight = 4.6, cacheKey }) => {
    mat.customProgramCacheKey = () => cacheKey;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = windUniforms.uTime;
      shader.uniforms.uWindStrength = windUniforms.uWindStrength;
      shader.uniforms.uSunDir = windUniforms.uSunDir;
      shader.uniforms.uTranslucency = windUniforms.uTranslucency;

      const vBeginHook = (withWind ? WIND_VERTEX_INJECT : '#include <begin_vertex>') +
        `\n   vec4 _foliageLocal = vec4(transformed, 1.0);
   #ifdef USE_INSTANCING
     _foliageLocal = instanceMatrix * _foliageLocal;
   #endif
   vFoliageWorldPos = (modelMatrix * _foliageLocal).xyz;
   vCanopyTop = clamp((position.y - ${maxHeight > 2.0 ? '1.1' : '0.05'}) / ${maxHeight.toFixed(2)}, 0.0, 1.0);`;

      shader.vertexShader =
        `${withWind ? 'uniform float uTime;\nuniform float uWindStrength;\n' : ''}varying vec3 vFoliageWorldPos;\nvarying float vCanopyTop;\n` +
        shader.vertexShader.replace('#include <begin_vertex>', vBeginHook);

      let frag =
        `uniform vec3 uSunDir;\nuniform float uTranslucency;\nvarying vec3 vFoliageWorldPos;\nvarying float vCanopyTop;\n` +
        shader.fragmentShader.replace(
          '#include <lights_fragment_end>',
          `#include <lights_fragment_end>
           vec3 _fViewDir = normalize(cameraPosition - vFoliageWorldPos);
           float _sunBack = pow(clamp(dot(_fViewDir, -uSunDir), 0.0, 1.0), 2.4);
           float _sunWrap = 0.25 + 0.35 * clamp(dot(normal, uSunDir) * 0.5 + 0.5, 0.0, 1.0);
           float _leafMask = ${barkBypass ? 'step(-0.25, vMapUv.x)' : '1.0'};
           reflectedLight.directDiffuse += diffuseColor.rgb * vec3(0.76, 0.94, 0.34) * (_sunBack * 0.48 + 0.14 * vCanopyTop) * uTranslucency * _leafMask;
           reflectedLight.indirectDiffuse += diffuseColor.rgb * (0.10 + 0.10 * vCanopyTop + 0.05 * _sunWrap) * _leafMask;`
        );

      if (barkBypass) {
        frag = frag
          .replace(
            '#include <map_fragment>',
            `#ifdef USE_MAP
             if (vMapUv.x >= -0.25) {
               vec4 sampledDiffuseColor = texture2D( map, vMapUv );
               diffuseColor *= sampledDiffuseColor;
             }
             #endif`
          )
          .replace(
            '#include <alphatest_fragment>',
            `if (vMapUv.x >= -0.25) {
               #include <alphatest_fragment>
             }`
          );
      }

      shader.fragmentShader = frag;
    };
  };

  /**
   * Configures far-LOD Low Lambert & Depth materials to share wind sway and skip map/alphaTest on bark.
   */
  const applyFarBarkBypass = (mat, { withWind = true, cacheKey }) => {
    mat.customProgramCacheKey = () => cacheKey;
    mat.onBeforeCompile = (shader) => {
      if (withWind) {
        shader.uniforms.uTime = windUniforms.uTime;
        shader.uniforms.uWindStrength = windUniforms.uWindStrength;
        shader.vertexShader =
          `uniform float uTime;\nuniform float uWindStrength;\n` +
          shader.vertexShader.replace('#include <begin_vertex>', WIND_VERTEX_INJECT);
      }
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <map_fragment>',
          `#ifdef USE_MAP
           if (vMapUv.x >= -0.25) {
             vec4 sampledDiffuseColor = texture2D( map, vMapUv );
             diffuseColor *= sampledDiffuseColor;
           }
           #endif`
        )
        .replace(
          '#include <alphatest_fragment>',
          `if (vMapUv.x >= -0.25) {
             #include <alphatest_fragment>
           }`
        );
    };
  };

  const barkTex = getProceduralTexture('bark');
  const rockTex = getProceduralTexture('rock');
  const foliageTex = getProceduralTexture('foliageBough');
  const pineTex = getProceduralTexture('pineBough');

  // Shared PBR (Med/High) and Lambert (Low) materials
  const barkPbrMat = new THREE.MeshStandardMaterial({
    map: barkTex,
    vertexColors: true,
    roughness: 0.92,
    metalness: 0.0,
  });
  applyWindShader(barkPbrMat, 'lz-bark-wind');
  const barkLowMat = new THREE.MeshLambertMaterial({
    map: barkTex,
    vertexColors: true,
  });

  const makeFoliageMats = (tex, tag) => {
    const pbr = new THREE.MeshStandardMaterial({
      map: tex,
      alphaTest: 0.38,
      side: THREE.DoubleSide,
      vertexColors: true,
      roughness: 0.84,
      metalness: 0.0,
    });
    applyFoliageShading(pbr, {
      withWind: true,
      barkBypass: false,
      maxHeight: 3.6,
      cacheKey: `lz-canopy-pbr-${tag}`,
    });

    const low = new THREE.MeshLambertMaterial({
      map: tex,
      alphaTest: 0.38,
      side: THREE.DoubleSide,
      vertexColors: true,
    });

    const depth = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
      map: tex,
      alphaTest: 0.38,
      side: THREE.DoubleSide,
    });

    const farPbr = new THREE.MeshStandardMaterial({
      map: tex,
      alphaTest: 0.38,
      side: THREE.DoubleSide,
      vertexColors: true,
      roughness: 0.86,
      metalness: 0.0,
    });
    applyFoliageShading(farPbr, {
      withWind: true,
      barkBypass: true,
      maxHeight: 3.6,
      cacheKey: `lz-far-pbr-${tag}`,
    });

    const farLow = new THREE.MeshLambertMaterial({
      map: tex,
      alphaTest: 0.38,
      side: THREE.DoubleSide,
      vertexColors: true,
    });
    applyFarBarkBypass(farLow, { withWind: false, cacheKey: `lz-far-low-${tag}` });

    const farDepth = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
      map: tex,
      alphaTest: 0.38,
      side: THREE.DoubleSide,
    });
    applyFarBarkBypass(farDepth, { withWind: false, cacheKey: `lz-far-depth-${tag}` });

    return { pbr, low, depth, farPbr, farLow, farDepth };
  };

  const pineCanopyMats = makeFoliageMats(pineTex, 'pine');
  const leafCanopyMats = makeFoliageMats(foliageTex, 'leaf');

  const bushPbrMat = new THREE.MeshStandardMaterial({
    map: foliageTex,
    alphaTest: 0.38,
    side: THREE.DoubleSide,
    vertexColors: true,
    roughness: 0.86,
    metalness: 0.0,
  });
  applyFoliageShading(bushPbrMat, {
    withWind: false,
    barkBypass: false,
    maxHeight: 0.85,
    cacheKey: 'lz-bush-pbr',
  });
  const bushLowMat = new THREE.MeshLambertMaterial({
    map: foliageTex,
    alphaTest: 0.38,
    side: THREE.DoubleSide,
    vertexColors: true,
  });

  const rockPbrMat = new THREE.MeshStandardMaterial({
    map: rockTex,
    vertexColors: true,
    roughness: 0.91,
    metalness: 0.02,
  });
  const rockLowMat = new THREE.MeshLambertMaterial({
    map: rockTex,
    vertexColors: true,
  });

  const alphaCoverageMats = [
    pineCanopyMats.pbr,
    leafCanopyMats.pbr,
    pineCanopyMats.farPbr,
    leafCanopyMats.farPbr,
    bushPbrMat,
  ];
  let currentAlphaToCov = false;

  const treeLodChunks = [
    ...createLodTreeChunks(
      scene,
      pineTrunkGeo,
      pineCanopyGeo,
      pineLowGeo,
      barkPbrMat,
      barkLowMat,
      pineCanopyMats.pbr,
      pineCanopyMats.low,
      pineCanopyMats.farPbr,
      pineCanopyMats.farLow,
      pineCanopyMats.depth,
      pineCanopyMats.farDepth,
      pines
    ),
    ...createLodTreeChunks(
      scene,
      roundTrunkGeo,
      roundCanopyGeo,
      roundLowGeo,
      barkPbrMat,
      barkLowMat,
      leafCanopyMats.pbr,
      leafCanopyMats.low,
      leafCanopyMats.farPbr,
      leafCanopyMats.farLow,
      leafCanopyMats.depth,
      leafCanopyMats.farDepth,
      roundTrees
    ),
    ...createLodTreeChunks(
      scene,
      dryTrunkGeo,
      dryCanopyGeo,
      dryLowGeo,
      barkPbrMat,
      barkLowMat,
      leafCanopyMats.pbr,
      leafCanopyMats.low,
      leafCanopyMats.farPbr,
      leafCanopyMats.farLow,
      leafCanopyMats.depth,
      leafCanopyMats.farDepth,
      dryTrees
    ),
  ];

  const rockSingleChunks = createLodPairChunks(scene, rockSingleSmoothGeo, rockSingleLowGeo, rockPbrMat, rockLowMat, rockPbrMat, rockLowMat, rocksSingle, { castShadow: false, receiveShadow: true });
  const rockClusterChunks = createLodPairChunks(scene, rockClusterSmoothGeo, rockClusterLowGeo, rockPbrMat, rockLowMat, rockPbrMat, rockLowMat, rocksCluster, { castShadow: false, receiveShadow: true });
  const rockCragChunks = createLodPairChunks(scene, rockCragSmoothGeo, rockCragLowGeo, rockPbrMat, rockLowMat, rockPbrMat, rockLowMat, rocksCrag, { castShadow: false, receiveShadow: true });
  for (let i = 0; i < rockClusterChunks.length; i += 1) rockClusterChunks[i].isLargeRock = true;
  for (let i = 0; i < rockCragChunks.length; i += 1) rockCragChunks[i].isLargeRock = true;

  const rockLodChunks = [
    ...rockSingleChunks,
    ...rockClusterChunks,
    ...rockCragChunks,
  ];

  const bushLodChunks = createLodPairChunks(
    scene,
    bushSmoothGeo,
    bushLowGeo,
    bushPbrMat,
    bushLowMat,
    bushPbrMat,
    bushLowMat,
    bushes,
    { castShadow: false, receiveShadow: false }
  );

  const chunkHalfDiag = CHUNK_SIZE * 0.72;
  const chunkHalf = CHUNK_SIZE * 0.5;
  const _cullSphere = new THREE.Sphere();
  let treeShadowDist = 24;
  let rockShadowsEnabled = false;
  let treeCullDist = 98 + chunkHalfDiag;
  let nearLodDist = 58 + chunkHalfDiag * 0.85;
  let smallPropCullDist = 52 + chunkHalfDiag;
  let shadowsEnabled = true;
  let forceLow = false;
  let nearAltitudeCap = 46;
  let lastPx = 0;
  let lastPz = 0;
  let lastAlt = 0;
  /** @type {THREE.Frustum | null} */
  let lastFrustum = null;

  return {
    treePlacements,

    setSunDirection(dir) {
      if (dir) {
        windUniforms.uSunDir.value.copy(dir).normalize();
      }
    },

    setWindEnabled(enabled) {
      windUniforms.uWindStrength.value = enabled ? 1.0 : 0.0;
    },

    setGraphicsPreset(presetId) {
      const cfg = getGraphicsConfig(presetId);
      shadowsEnabled = Boolean(cfg.shadows);
      forceLow = cfg.id === 'low';
      treeShadowDist = cfg.treeShadowDist ?? 24;
      rockShadowsEnabled = Boolean(cfg.rockShadows);
      windUniforms.uWindStrength.value = cfg.treeSway ? 1.0 : 0.0;
      windUniforms.uTranslucency.value = cfg.id === 'high' ? 1.0 : cfg.id === 'medium' ? 0.72 : 0.0;
      treeCullDist = cfg.natureCullDist + chunkHalfDiag;
      nearLodDist = (cfg.natureNearDist ?? 52) + chunkHalfDiag * 0.85;
      smallPropCullDist = cfg.smallPropCullDist + chunkHalfDiag;
      nearAltitudeCap = cfg.id === 'high' ? 46 : 32;

      // Enable alphaToCoverage ONLY when active WebGL MSAA matches the preset
      const wantAlphaToCov = isMsaaAntialiasSupported() && Boolean(cfg.antialias) && !forceLow;
      if (wantAlphaToCov !== currentAlphaToCov) {
        currentAlphaToCov = wantAlphaToCov;
        const alphaCutoff = wantAlphaToCov ? 0.22 : 0.38;
        for (let i = 0; i < alphaCoverageMats.length; i += 1) {
          alphaCoverageMats[i].alphaToCoverage = wantAlphaToCov;
          alphaCoverageMats[i].alphaTest = alphaCutoff;
          alphaCoverageMats[i].needsUpdate = true;
        }
      }

      for (let i = 0; i < treeLodChunks.length; i += 1) {
        const c = treeLodChunks[i];
        c.nearTrunks.material = forceLow ? c.trunkLowMat : c.trunkPbrMat;
        c.nearCanopies.material = forceLow ? c.canopyLowMat : c.canopyPbrMat;
        c.farMesh.material = forceLow ? c.farLowMat : c.farPbrMat;
      }
      for (let i = 0; i < rockLodChunks.length; i += 1) {
        const c = rockLodChunks[i];
        c.nearMesh.material = forceLow ? c.nearLowMat : c.nearPbrMat;
        c.farMesh.material = forceLow ? c.farLowMat : c.farPbrMat;
      }
      for (let i = 0; i < bushLodChunks.length; i += 1) {
        const c = bushLodChunks[i];
        c.nearMesh.material = forceLow ? c.nearLowMat : c.nearPbrMat;
        c.farMesh.material = forceLow ? c.farLowMat : c.farPbrMat;
      }

      this.updateVisibility(lastPx, lastPz, lastAlt, lastFrustum);
    },

    update(elapsedTime) {
      windUniforms.uTime.value = elapsedTime;
    },

    /**
     * Updates distance + camera frustum culling, near/far LOD switching, and nearby tree/rock shadows.
     * @param {number} px
     * @param {number} pz
     * @param {number} [altitude=0]
     * @param {THREE.Frustum | null} [frustum=null]
     */
    updateVisibility(px, pz, altitude = 0, frustum = null) {
      lastPx = px;
      lastPz = pz;
      lastAlt = altitude;
      lastFrustum = frustum;

      const airBoost = altitude > 15 ? altitude * 1.4 : 0;
      const treeDist = treeCullDist + airBoost;
      const smallDist = smallPropCullDist + (altitude > 15 ? 25 : 0);
      const allowShadows = shadowsEnabled && altitude < 18 && treeShadowDist > 0;
      const treeShadowBound = chunkHalf + treeShadowDist;
      const rockShadowBound = chunkHalf + 28;
      const allowNearLod = !forceLow && altitude < nearAltitudeCap;
      const cullRad = chunkHalfDiag + 8;

      for (let i = 0; i < treeLodChunks.length; i += 1) {
        const c = treeLodChunks[i];
        const dx = Math.abs(c.cx - px);
        const dz = Math.abs(c.cz - pz);
        const d = Math.hypot(dx, dz);
        const vis =
          d < treeDist &&
          (!frustum || frustum.intersectsSphere(_cullSphere.set(c.cx, 3, c.cz, cullRad)));
        const useNear = vis && allowNearLod && d < nearLodDist;
        const cast = vis && allowShadows && Math.max(dx, dz) < treeShadowBound;

        c.nearTrunks.visible = useNear;
        c.nearTrunks.castShadow = cast;
        c.nearCanopies.visible = useNear;
        c.nearCanopies.castShadow = cast;
        c.farMesh.visible = vis && !useNear;
        c.farMesh.castShadow = cast;
      }

      for (let i = 0; i < rockLodChunks.length; i += 1) {
        const c = rockLodChunks[i];
        const dx = Math.abs(c.cx - px);
        const dz = Math.abs(c.cz - pz);
        const d = Math.hypot(dx, dz);
        const vis =
          d < treeDist &&
          (!frustum || frustum.intersectsSphere(_cullSphere.set(c.cx, 2, c.cz, cullRad)));
        const useNear = vis && allowNearLod && d < nearLodDist;
        const castRock =
          vis &&
          allowShadows &&
          rockShadowsEnabled &&
          Boolean(c.isLargeRock) &&
          Math.max(dx, dz) < rockShadowBound;
        c.nearMesh.visible = useNear;
        c.nearMesh.castShadow = castRock;
        c.farMesh.visible = vis && !useNear;
        c.farMesh.castShadow = castRock;
      }

      for (let i = 0; i < bushLodChunks.length; i += 1) {
        const c = bushLodChunks[i];
        const d = Math.hypot(c.cx - px, c.cz - pz);
        const vis =
          d < smallDist &&
          (!frustum || frustum.intersectsSphere(_cullSphere.set(c.cx, 2, c.cz, cullRad)));
        const useNear = vis && allowNearLod && d < nearLodDist;
        c.nearMesh.visible = useNear;
        c.farMesh.visible = vis && !useNear;
      }
    },

    dispose() {
      pineTrunkGeo.dispose();
      pineCanopyGeo.dispose();
      roundTrunkGeo.dispose();
      roundCanopyGeo.dispose();
      dryTrunkGeo.dispose();
      dryCanopyGeo.dispose();
      pineLowGeo.dispose();
      roundLowGeo.dispose();
      dryLowGeo.dispose();
      rockSingleSmoothGeo.dispose();
      rockClusterSmoothGeo.dispose();
      rockCragSmoothGeo.dispose();
      rockSingleLowGeo.dispose();
      rockClusterLowGeo.dispose();
      rockCragLowGeo.dispose();
      bushSmoothGeo.dispose();
      bushLowGeo.dispose();

      barkPbrMat.dispose();
      barkLowMat.dispose();
      pineCanopyMats.pbr.dispose();
      pineCanopyMats.low.dispose();
      pineCanopyMats.depth.dispose();
      pineCanopyMats.farPbr.dispose();
      pineCanopyMats.farLow.dispose();
      pineCanopyMats.farDepth.dispose();
      leafCanopyMats.pbr.dispose();
      leafCanopyMats.low.dispose();
      leafCanopyMats.depth.dispose();
      leafCanopyMats.farPbr.dispose();
      leafCanopyMats.farLow.dispose();
      leafCanopyMats.farDepth.dispose();
      bushPbrMat.dispose();
      bushLowMat.dispose();
      rockPbrMat.dispose();
      rockLowMat.dispose();

      for (const item of treeLodChunks) {
        scene.remove(item.nearTrunks);
        scene.remove(item.nearCanopies);
        scene.remove(item.farMesh);
        item.nearTrunks.dispose();
        item.nearCanopies.dispose();
        item.farMesh.dispose();
      }
      for (const list of [rockLodChunks, bushLodChunks]) {
        for (const item of list) {
          scene.remove(item.nearMesh);
          scene.remove(item.farMesh);
          item.nearMesh.dispose();
          item.farMesh.dispose();
        }
      }
    },
  };
}
