import * as THREE from 'three';

/**
 * Shared procedural CanvasTexture & Toon GradientMap factory (100% offline, zero external files).
 * Textures are compact (256-512px), seamlessly wrapped, mipmapped, with preset-driven anisotropy
 * (1x Low / 4x Medium / 8x High, clamped to GPU max) so surfaces remain crisp at grazing angles.
 */

const textureCache = new Map();
const externalTextures = new Set();
const toonMaterials = new Set();
const smoothOutlineGeoCache = new WeakMap();

let gradient2Step = null;
let gradient4Step = null;
let activeToonSteps = 4;
let hardwareMaxAnisotropy = 2;
let maxAnisotropyCap = 2;
let msaaAntialiasSupported = false;

let blobShadowTex = null;
let rectAoTex = null;
let cloudShadowTex = null;

function createPrng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Draws a callback at (x, y) plus toroidal wrap offsets so the texture tiles seamlessly.
 */
function drawWrapped(ctx, size, x, y, r, drawFn) {
  for (let ox = -1; ox <= 1; ox += 1) {
    const wx = x + ox * size;
    if (wx + r < 0 || wx - r > size) continue;
    for (let oy = -1; oy <= 1; oy += 1) {
      const wy = y + oy * size;
      if (wy + r < 0 || wy - r > size) continue;
      drawFn(wx, wy);
    }
  }
}

function finalizeTileTexture(canvas) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = maxAnisotropyCap;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function applyAnisotropyToAllTextures(nextCap) {
  maxAnisotropyCap = nextCap;
  for (const tex of textureCache.values()) {
    if (tex.anisotropy !== maxAnisotropyCap) {
      tex.anisotropy = maxAnisotropyCap;
      tex.needsUpdate = true;
    }
  }
  for (const tex of externalTextures) {
    if (tex.anisotropy !== maxAnisotropyCap) {
      tex.anisotropy = maxAnisotropyCap;
      tex.needsUpdate = true;
    }
  }
}

/**
 * Probing WebGL max anisotropy capability once when the renderer initializes.
 * @param {THREE.WebGLRenderer} renderer
 */
export function configureTextureFactory(renderer) {
  const maxAniso = renderer?.capabilities?.getMaxAnisotropy?.() ?? 2;
  hardwareMaxAnisotropy = Math.max(1, maxAniso);
  const gl = renderer?.getContext?.();
  const attrs = gl?.getContextAttributes?.();
  msaaAntialiasSupported = Boolean(attrs?.antialias);
  const clamped = Math.min(hardwareMaxAnisotropy, Math.max(1, maxAnisotropyCap));
  applyAnisotropyToAllTextures(clamped);
}

/**
 * Returns true when the active WebGLRenderer has hardware MSAA antialiasing enabled
 * (required for alphaToCoverage on foliage materials).
 * @returns {boolean}
 */
export function isMsaaAntialiasSupported() {
  return msaaAntialiasSupported;
}

/**
 * Updates anisotropy across all cached procedural & registered GLB textures
 * based on active graphics preset (1x Low, 4x Medium, 8x High, clamped to GPU max).
 * @param {number} requestedAnisotropy
 */
export function setTextureAnisotropy(requestedAnisotropy) {
  const next = Math.max(1, Math.min(hardwareMaxAnisotropy, Math.round(requestedAnisotropy || 1)));
  if (next === maxAnisotropyCap) return;
  applyAnisotropyToAllTextures(next);
}

/**
 * Returns the active texture anisotropy target clamped to device capability.
 * @returns {number}
 */
export function getTargetTextureAnisotropy() {
  return maxAnisotropyCap;
}

/**
 * Registers an external GLB/KTX2 texture so its anisotropy stays synced with graphics presets.
 * @param {THREE.Texture | null | undefined} tex
 */
export function registerExternalTexture(tex) {
  if (!tex || typeof tex !== 'object') return;
  externalTextures.add(tex);
  if (tex.anisotropy !== maxAnisotropyCap) {
    tex.anisotropy = maxAnisotropyCap;
    tex.needsUpdate = true;
  }
}

/**
 * Removes a disposed external texture from the preset anisotropy registry.
 * @param {THREE.Texture | null | undefined} tex
 */
export function unregisterExternalTexture(tex) {
  if (tex) {
    externalTextures.delete(tex);
  }
}

function buildGrassTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rng = createPrng(1011);

  if (ctx) {
    ctx.fillStyle = '#e7ecdf';
    ctx.fillRect(0, 0, size, size);

    // Broad soft low-frequency organic clover/moss patches
    for (let i = 0; i < 64; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const r = 16 + rng() * 30;
      const mode = rng();
      drawWrapped(ctx, size, x, y, r, (wx, wy) => {
        const g = ctx.createRadialGradient(wx, wy, 2, wx, wy, r);
        g.addColorStop(
          0,
          mode > 0.62
            ? 'rgba(255,255,244,0.16)'
            : mode > 0.25
              ? 'rgba(176,196,162,0.18)'
              : 'rgba(205,212,168,0.14)'
        );
        g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(wx, wy, r, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    // Fine organic micro-speckle
    for (let i = 0; i < 220; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const r = 1.0 + rng() * 2.0;
      ctx.fillStyle = rng() > 0.5 ? 'rgba(170,186,154,0.22)' : 'rgba(250,255,242,0.22)';
      drawWrapped(ctx, size, x, y, r + 1, (wx, wy) => {
        ctx.beginPath();
        ctx.arc(wx, wy, r, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    // Subtle soft grass blade clusters (low contrast so tiling stays natural)
    ctx.lineCap = 'round';
    for (let i = 0; i < 300; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const len = 4 + rng() * 6.5;
      const tilt = (rng() - 0.5) * 3.8;
      ctx.strokeStyle =
        rng() > 0.45 ? 'rgba(182,202,168,0.34)' : 'rgba(252,255,246,0.3)';
      ctx.lineWidth = 1.1 + rng() * 0.9;
      drawWrapped(ctx, size, x, y, len + 2, (wx, wy) => {
        ctx.beginPath();
        ctx.moveTo(wx, wy);
        ctx.lineTo(wx + tilt, wy - len);
        ctx.stroke();
      });
    }
  }
  return finalizeTileTexture(canvas);
}

function buildSandTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rng = createPrng(2022);

  if (ctx) {
    ctx.fillStyle = '#f2ede1';
    ctx.fillRect(0, 0, size, size);

    // Gentle wind-blown dune ripples (seamless sinusoidal bands)
    for (let y = 0; y < size; y += 2) {
      const wave = Math.sin((y / size) * Math.PI * 4) * 0.5 + 0.5;
      ctx.fillStyle = `rgba(216, 200, 168, ${(0.04 + wave * 0.09).toFixed(3)})`;
      ctx.fillRect(0, y, size, 2);
    }

    // Soft warm & cool sand patches
    for (let i = 0; i < 38; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const r = 14 + rng() * 20;
      drawWrapped(ctx, size, x, y, r, (wx, wy) => {
        const g = ctx.createRadialGradient(wx, wy, 2, wx, wy, r);
        g.addColorStop(0, rng() > 0.5 ? 'rgba(222,206,174,0.15)' : 'rgba(255,253,246,0.15)');
        g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(wx, wy, r, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    // Soft pebbles & grains
    for (let i = 0; i < 320; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const r = 0.8 + rng() * 1.8;
      ctx.fillStyle = rng() > 0.45 ? 'rgba(198,182,152,0.32)' : 'rgba(255,252,244,0.36)';
      drawWrapped(ctx, size, x, y, r + 1, (wx, wy) => {
        ctx.beginPath();
        ctx.arc(wx, wy, r, 0, Math.PI * 2);
        ctx.fill();
      });
    }
  }
  return finalizeTileTexture(canvas);
}

function buildDirtPathTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rng = createPrng(3033);

  if (ctx) {
    ctx.fillStyle = '#e6ddd0';
    ctx.fillRect(0, 0, size, size);

    for (let i = 0; i < 65; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const r = 12 + rng() * 22;
      drawWrapped(ctx, size, x, y, r, (wx, wy) => {
        const g = ctx.createRadialGradient(wx, wy, 1, wx, wy, r);
        g.addColorStop(0, rng() > 0.45 ? 'rgba(182,160,134,0.18)' : 'rgba(255,248,236,0.14)');
        g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(wx, wy, r, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    // Subtle wheel/foot trail streaks
    for (let i = 0; i < 24; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const len = 18 + rng() * 26;
      const ang = (rng() - 0.5) * 0.4;
      ctx.strokeStyle = 'rgba(166,144,118,0.15)';
      ctx.lineWidth = 2 + rng() * 2;
      drawWrapped(ctx, size, x, y, len, (wx, wy) => {
        ctx.beginPath();
        ctx.moveTo(wx, wy);
        ctx.lineTo(wx + Math.cos(ang) * len, wy + Math.sin(ang) * len);
        ctx.stroke();
      });
    }

    // Small scattered pebbles & path-edge gravel
    for (let i = 0; i < 260; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const r = 0.9 + rng() * 2.8;
      const tone = rng();
      ctx.fillStyle =
        tone < 0.35
          ? 'rgba(134,120,104,0.42)'
          : tone < 0.7
            ? 'rgba(176,162,144,0.36)'
            : 'rgba(232,222,208,0.38)';
      drawWrapped(ctx, size, x, y, r + 1, (wx, wy) => {
        ctx.beginPath();
        ctx.ellipse(wx, wy, r * 1.25, r * 0.82, rng() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
      });
    }
  }
  return finalizeTileTexture(canvas);
}

const archHeightCache = new Map();

function getOrBuildArchField(key, size, builderFn) {
  let cached = archHeightCache.get(key);
  if (!cached) {
    cached = builderFn(size);
    archHeightCache.set(key, cached);
  }
  return cached;
}

function buildNormalTextureFromHeight(height, srcSize, outSize, strength) {
  const step = Math.max(1, Math.floor(srcSize / outSize));
  const data = new Uint8Array(outSize * outSize * 4);
  const srcMask = srcSize - 1;

  for (let y = 0; y < outSize; y += 1) {
    const sy = y * step;
    const sym = (sy - step) & srcMask;
    const syp = (sy + step) & srcMask;
    for (let x = 0; x < outSize; x += 1) {
      const sx = x * step;
      const sxm = (sx - step) & srcMask;
      const sxp = (sx + step) & srcMask;

      const tl = height[sym * srcSize + sxm];
      const tc = height[sym * srcSize + sx];
      const tr = height[sym * srcSize + sxp];
      const ml = height[sy * srcSize + sxm];
      const mr = height[sy * srcSize + sxp];
      const bl = height[syp * srcSize + sxm];
      const bc = height[syp * srcSize + sx];
      const br = height[syp * srcSize + sxp];

      const dx = (tr + 2 * mr + br - (tl + 2 * ml + bl)) * 0.25 * strength;
      const dy = (bl + 2 * bc + br - (tl + 2 * tc + tr)) * 0.25 * strength;

      let nx = -dx;
      let ny = -dy;
      let nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);
      nx *= invLen;
      ny *= invLen;
      nz *= invLen;

      const o = (y * outSize + x) * 4;
      data[o] = Math.max(0, Math.min(255, Math.round((nx * 0.5 + 0.5) * 255)));
      data[o + 1] = Math.max(0, Math.min(255, Math.round((ny * 0.5 + 0.5) * 255)));
      data[o + 2] = Math.max(0, Math.min(255, Math.round((nz * 0.5 + 0.5) * 255)));
      data[o + 3] = 255;
    }
  }
  return finalizeDataTexture(data, outSize, THREE.NoColorSpace);
}

function buildRoughTextureFromField(rough, srcSize, outSize) {
  const step = Math.max(1, Math.floor(srcSize / outSize));
  const data = new Uint8Array(outSize * outSize * 4);
  for (let y = 0; y < outSize; y += 1) {
    const sy = y * step;
    for (let x = 0; x < outSize; x += 1) {
      const sx = x * step;
      const v = Math.max(0, Math.min(255, Math.round(rough[sy * srcSize + sx] * 255)));
      const o = (y * outSize + x) * 4;
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v;
      data[o + 3] = 255;
    }
  }
  return finalizeDataTexture(data, outSize, THREE.NoColorSpace);
}

function getWoodPlanksField() {
  return getOrBuildArchField('woodPlanks', 512, (size) => {
    const rng = createPrng(4044);
    const g16 = buildPeriodicGrid(16, rng);
    const g64 = buildPeriodicGrid(64, rng);
    const g128 = buildPeriodicGrid(128, rng);
    const height = new Float32Array(size * size);
    const rough = new Float32Array(size * size);
    const albedo = new Uint8Array(size * size * 4);

    const plankCount = 4;
    const plankH = size / plankCount;
    const plankTone = [0.96, 1.03, 0.92, 1.01];
    const jointOffsets = [0.28, 0.72, 0.16, 0.58];

    for (let y = 0; y < size; y += 1) {
      const v = y / size;
      const pIdx = Math.min(plankCount - 1, Math.floor(y / plankH));
      const py = y - pIdx * plankH;
      const edgeDist = Math.min(py, plankH - py);
      const horizBevel = Math.min(1, edgeDist / 6.0);
      const jointU = jointOffsets[pIdx];

      for (let x = 0; x < size; x += 1) {
        const u = x / size;
        const idx = y * size + x;
        const n16 = samplePeriodicGrid(g16, 16, u, v);
        const n64 = samplePeriodicGrid(g64, 64, u, v);
        const n128 = samplePeriodicGrid(g128, 128, u, v);

        const jointPx = Math.abs(u - jointU) * size;
        const vertBevel = Math.min(1, jointPx / 4.0);
        const seam = Math.min(horizBevel, vertBevel);

        // Wavy anisotropic wood grain fibers
        const grainPhase = (v * 34 + pIdx * 1.7 + Math.sin(u * Math.PI * 2 + n16 * 3.2) * 1.8 + n64 * 0.9);
        const grain = Math.sin(grainPhase * Math.PI * 2) * 0.5 + 0.5;
        const fineGrain = n128 * 0.35 + grain * 0.65;

        // Subtle nail heads flanking vertical board joints
        const nailDist = Math.hypot((u - (jointU - 0.025)) * size, Math.min(Math.abs(py - 20), Math.abs(py - (plankH - 20))));
        const isNail = nailDist < 3.4 ? 1 - nailDist / 3.4 : 0;

        const h = Math.max(0.04, Math.min(0.98, 0.24 + seam * (0.50 + fineGrain * 0.22) + isNail * 0.14));
        const r = Math.max(0.55, Math.min(0.96, 0.88 - fineGrain * 0.16 + (1 - seam) * 0.12 - isNail * 0.24));

        const shade = (0.68 + seam * 0.28 + fineGrain * 0.10 - isNail * 0.26) * plankTone[pIdx];
        const o = idx * 4;
        albedo[o] = Math.min(255, Math.round(234 * shade));
        albedo[o + 1] = Math.min(255, Math.round(224 * shade));
        albedo[o + 2] = Math.min(255, Math.round(210 * shade));
        albedo[o + 3] = 255;
        height[idx] = h;
        rough[idx] = r;
      }
    }
    return { size, albedo, height, rough };
  });
}

function buildWoodPlanksTexture() {
  const { size, albedo } = getWoodPlanksField();
  return finalizeDataTexture(albedo, size, THREE.SRGBColorSpace);
}

function getRoofTilesField() {
  return getOrBuildArchField('roofTiles', 512, (size) => {
    const rng = createPrng(5055);
    const g16 = buildPeriodicGrid(16, rng);
    const g64 = buildPeriodicGrid(64, rng);
    const g128 = buildPeriodicGrid(128, rng);
    const height = new Float32Array(size * size);
    const rough = new Float32Array(size * size);
    const albedo = new Uint8Array(size * size * 4);

    const rows = 4;
    const cols = 4;
    const rowH = size / rows;
    const colW = size / cols;
    const tileTones = [];
    for (let i = 0; i < rows * (cols + 1); i += 1) {
      tileTones.push(0.91 + rng() * 0.18);
    }

    for (let y = 0; y < size; y += 1) {
      const v = y / size;
      const r = Math.min(rows - 1, Math.floor(y / rowH));
      const ry = (y - r * rowH) / rowH; // 0 = top under overlap, 1 = bottom drip lip
      const offset = (r % 2) * (colW * 0.5);

      for (let x = 0; x < size; x += 1) {
        const u = x / size;
        const idx = y * size + x;
        const n16 = samplePeriodicGrid(g16, 16, u, v);
        const n64 = samplePeriodicGrid(g64, 64, u, v);
        const n128 = samplePeriodicGrid(g128, 128, u, v);

        const shiftedX = ((x - offset) % size + size) % size;
        const c = Math.min(cols - 1, Math.floor(shiftedX / colW));
        const rx = (shiftedX - c * colW) / colW;

        // Overlapping curved tile profile + raised vertical seam rib + bottom lap step
        const arch = Math.sin(rx * Math.PI) * 0.16;
        const sideSeam = Math.min(1, Math.min(rx, 1 - rx) * 16.0);
        const topShadow = Math.min(1, ry * 7.5);
        const dripStep = ry > 0.93 ? Math.max(0.15, 1 - (ry - 0.93) / 0.07) : 1.0;
        const clayGrain = n64 * 0.5 + n128 * 0.5;
        const tone = tileTones[r * cols + c];
        const lichen = n16 > 0.78 && n64 > 0.62 ? 0.10 : 0.0;

        const h = Math.max(0.05, Math.min(0.98, 0.22 + (0.45 * ry + arch) * sideSeam * dripStep + clayGrain * 0.14));
        const rVal = Math.max(0.58, Math.min(0.96, 0.84 - arch * 0.35 + (1 - sideSeam) * 0.10 + (1 - topShadow) * 0.08 + lichen * 0.5));

        const shade = (0.70 + 0.18 * topShadow + 0.12 * sideSeam + arch * 0.22 + clayGrain * 0.08 - lichen * 0.45) * tone;
        const o = idx * 4;
        albedo[o] = Math.min(255, Math.round(230 * shade));
        albedo[o + 1] = Math.min(255, Math.round((226 + lichen * 28) * shade));
        albedo[o + 2] = Math.min(255, Math.round(220 * shade));
        albedo[o + 3] = 255;
        height[idx] = h;
        rough[idx] = rVal;
      }
    }
    return { size, albedo, height, rough };
  });
}

function buildRoofTilesTexture() {
  const { size, albedo } = getRoofTilesField();
  return finalizeDataTexture(albedo, size, THREE.SRGBColorSpace);
}

function getWallPlasterField() {
  return getOrBuildArchField('wallPlaster', 512, (size) => {
    const rng = createPrng(6066);
    const g8 = buildPeriodicGrid(8, rng);
    const g32 = buildPeriodicGrid(32, rng);
    const g64 = buildPeriodicGrid(64, rng);
    const g128 = buildPeriodicGrid(128, rng);
    const g256 = buildPeriodicGrid(256, rng);
    const height = new Float32Array(size * size);
    const rough = new Float32Array(size * size);
    const albedo = new Uint8Array(size * size * 4);

    for (let y = 0; y < size; y += 1) {
      const v = y / size;
      // Subtle horizontal concrete formwork pour seam every 256px
      const formDist = Math.min(y % 256, 256 - (y % 256));
      const formGroove = formDist < 3 ? 1 - formDist / 3 : 0;

      for (let x = 0; x < size; x += 1) {
        const u = x / size;
        const idx = y * size + x;

        const n8 = samplePeriodicGrid(g8, 8, u, v);
        const n32 = samplePeriodicGrid(g32, 32, u, v);
        const n64 = samplePeriodicGrid(g64, 64, u, v);
        const n128 = samplePeriodicGrid(g128, 128, u, v);
        const n256 = samplePeriodicGrid(g256, 256, u, v);

        const stucco = n32 * 0.22 + n64 * 0.28 + n128 * 0.30 + n256 * 0.20;
        const rainStreak = Math.sin((u * 14 + n8 * 1.4) * Math.PI * 2) * 0.5 + 0.5;
        const grime = (1 - n8) * 0.10 + rainStreak * 0.04;

        const h = Math.max(0.06, Math.min(0.96, 0.36 + stucco * 0.48 - formGroove * 0.24));
        const rVal = Math.max(0.70, Math.min(0.96, 0.92 - stucco * 0.16 + formGroove * 0.08));

        const shade = Math.max(0.76, Math.min(1.04, 0.90 + (stucco - 0.5) * 0.18 - grime - formGroove * 0.14));
        const o = idx * 4;
        albedo[o] = Math.min(255, Math.round(240 * shade));
        albedo[o + 1] = Math.min(255, Math.round(237 * shade));
        albedo[o + 2] = Math.min(255, Math.round(230 * shade));
        albedo[o + 3] = 255;
        height[idx] = h;
        rough[idx] = rVal;
      }
    }
    return { size, albedo, height, rough };
  });
}

function buildWallPlasterTexture() {
  const { size, albedo } = getWallPlasterField();
  return finalizeDataTexture(albedo, size, THREE.SRGBColorSpace);
}

function getWallBrickField() {
  return getOrBuildArchField('wallBrick', 512, (size) => {
    const rng = createPrng(6177);
    const g16 = buildPeriodicGrid(16, rng);
    const g64 = buildPeriodicGrid(64, rng);
    const g128 = buildPeriodicGrid(128, rng);
    const g256 = buildPeriodicGrid(256, rng);
    const height = new Float32Array(size * size);
    const rough = new Float32Array(size * size);
    const albedo = new Uint8Array(size * size * 4);

    const rows = 8;
    const cols = 4;
    const rowH = size / rows;
    const colW = size / cols;
    const brickTones = [];
    for (let i = 0; i < rows * cols; i += 1) {
      brickTones.push({
        luma: 0.88 + rng() * 0.20,
        warm: (rng() - 0.35) * 14,
      });
    }

    for (let y = 0; y < size; y += 1) {
      const v = y / size;
      const r = Math.min(rows - 1, Math.floor(y / rowH));
      const py = y - r * rowH;
      const offset = (r % 2) * (colW * 0.5);

      for (let x = 0; x < size; x += 1) {
        const u = x / size;
        const idx = y * size + x;

        const n16 = samplePeriodicGrid(g16, 16, u, v);
        const n64 = samplePeriodicGrid(g64, 64, u, v);
        const n128 = samplePeriodicGrid(g128, 128, u, v);
        const n256 = samplePeriodicGrid(g256, 256, u, v);
        const grit = n64 * 0.32 + n128 * 0.38 + n256 * 0.30;

        const shiftedX = ((x - offset) % size + size) % size;
        const c = Math.min(cols - 1, Math.floor(shiftedX / colW));
        const px = shiftedX - c * colW;

        const dx = Math.min(px, colW - px);
        const dy = Math.min(py, rowH - py);
        const mortarW = 3.2;
        const edgeX = Math.max(0, Math.min(1, (dx - mortarW) / 4.0));
        const edgeY = Math.max(0, Math.min(1, (dy - mortarW) / 4.0));
        const brickMask = Math.min(edgeX, edgeY);

        const tone = brickTones[r * cols + c];
        const grime = (1 - n16) * 0.08;

        const h = Math.max(0.04, Math.min(0.98, 0.14 + brickMask * (0.58 + grit * 0.24) + (1 - brickMask) * grit * 0.08));
        const rVal = Math.max(0.64, Math.min(0.98, 0.96 - brickMask * (0.20 + grit * 0.10)));

        const mortarCol = 196 + grit * 24 - grime * 40;
        const brickBase = (218 + grit * 28 - grime * 65) * tone.luma;
        const topLight = brickMask > 0.1 && py < mortarW + 5 ? 12 : brickMask > 0.1 && py > rowH - mortarW - 5 ? -14 : 0;

        const rCol = mortarCol * (1 - brickMask) + (brickBase + tone.warm + topLight) * brickMask;
        const gCol = mortarCol * (1 - brickMask) + (brickBase - 2 + topLight) * brickMask;
        const bCol = mortarCol * (1 - brickMask) + (brickBase - 9 + topLight) * brickMask;

        const o = idx * 4;
        albedo[o] = Math.max(0, Math.min(255, Math.round(rCol)));
        albedo[o + 1] = Math.max(0, Math.min(255, Math.round(gCol)));
        albedo[o + 2] = Math.max(0, Math.min(255, Math.round(bCol)));
        albedo[o + 3] = 255;
        height[idx] = h;
        rough[idx] = rVal;
      }
    }
    return { size, albedo, height, rough };
  });
}

function buildWallBrickTexture() {
  const { size, albedo } = getWallBrickField();
  return finalizeDataTexture(albedo, size, THREE.SRGBColorSpace);
}

function buildBarkTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rng = createPrng(6288);

  if (ctx) {
    ctx.fillStyle = '#ddd3c8';
    ctx.fillRect(0, 0, size, size);

    // Vertical fibrous bark ridges
    for (let i = 0; i < 42; i += 1) {
      const x = rng() * size;
      const w = 3 + rng() * 7;
      ctx.fillStyle = rng() > 0.45 ? 'rgba(138, 114, 92, 0.26)' : 'rgba(248, 240, 228, 0.22)';
      drawWrapped(ctx, size, x, 0, w + 2, (wx) => {
        ctx.fillRect(wx, 0, w, size);
      });
    }

    // Deep vertical bark fissures (wavy organic lines wrapping vertically)
    ctx.lineCap = 'round';
    for (let i = 0; i < 38; i += 1) {
      const x0 = rng() * size;
      const y0 = rng() * size;
      const len = 36 + rng() * 68;
      const sway = (rng() - 0.5) * 10;
      ctx.strokeStyle = 'rgba(72, 54, 40, 0.34)';
      ctx.lineWidth = 1.4 + rng() * 2.2;
      drawWrapped(ctx, size, x0, y0, len, (wx, wy) => {
        ctx.beginPath();
        ctx.moveTo(wx, wy);
        ctx.quadraticCurveTo(wx + sway, wy + len * 0.5, wx + sway * 0.3, wy + len);
        ctx.stroke();
      });
    }

    // Subtle knots & lichen flecks
    for (let i = 0; i < 18; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const rx = 3 + rng() * 4;
      const ry = 6 + rng() * 8;
      ctx.fillStyle = rng() > 0.28 ? 'rgba(84, 62, 46, 0.28)' : 'rgba(116, 138, 92, 0.22)';
      drawWrapped(ctx, size, x, y, ry + 2, (wx, wy) => {
        ctx.beginPath();
        ctx.ellipse(wx, wy, rx, ry, 0, 0, Math.PI * 2);
        ctx.fill();
      });
    }
  }
  return finalizeTileTexture(canvas);
}

function buildRockTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rng = createPrng(7077);

  if (ctx) {
    ctx.fillStyle = '#e5e7ea';
    ctx.fillRect(0, 0, size, size);

    for (let i = 0; i < 48; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const rx = 14 + rng() * 26;
      const ry = 10 + rng() * 18;
      const shade = rng() > 0.48 ? 'rgba(165,172,180,0.22)' : 'rgba(255,255,255,0.18)';
      ctx.fillStyle = shade;
      drawWrapped(ctx, size, x, y, Math.max(rx, ry), (wx, wy) => {
        ctx.beginPath();
        ctx.ellipse(wx, wy, rx, ry, rng() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    // Fine mineral grit
    for (let i = 0; i < 180; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const r = 1.0 + rng() * 2.2;
      ctx.fillStyle = rng() > 0.5 ? 'rgba(128,136,144,0.22)' : 'rgba(250,252,255,0.2)';
      drawWrapped(ctx, size, x, y, r + 2, (wx, wy) => {
        ctx.fillRect(wx, wy, r, r);
      });
    }

    // Crisp hairline mineral facets
    ctx.strokeStyle = 'rgba(116, 124, 134, 0.26)';
    ctx.lineWidth = 1.6;
    for (let i = 0; i < 22; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const dx = (rng() - 0.5) * 48;
      const dy = (rng() - 0.5) * 38;
      drawWrapped(ctx, size, x, y, 52, (wx, wy) => {
        ctx.beginPath();
        ctx.moveTo(wx, wy);
        ctx.lineTo(wx + dx, wy + dy);
        ctx.stroke();
      });
    }
  }
  return finalizeTileTexture(canvas);
}

function getMetalField() {
  return getOrBuildArchField('metal', 512, (size) => {
    const rng = createPrng(8088);
    const g16 = buildPeriodicGrid(16, rng);
    const g64 = buildPeriodicGrid(64, rng);
    const g128 = buildPeriodicGrid(128, rng);
    const height = new Float32Array(size * size);
    const rough = new Float32Array(size * size);
    const albedo = new Uint8Array(size * size * 4);

    for (let y = 0; y < size; y += 1) {
      const v = y / size;
      const seamY = Math.min(y, size - y);
      const midSeamY = Math.abs(y - 256);

      for (let x = 0; x < size; x += 1) {
        const u = x / size;
        const idx = y * size + x;
        const n16 = samplePeriodicGrid(g16, 16, u, v);
        const n64 = samplePeriodicGrid(g64, 64, u, v);
        const n128 = samplePeriodicGrid(g128, 128, u, v);

        const seamX = Math.min(x, size - x);
        const minSeam = Math.min(seamX, seamY, midSeamY);
        const panelSeam = minSeam < 4 ? 1 - minSeam / 4 : 0;

        // Horizontal brushed steel grain
        const brush = Math.sin((v * 96 + n64 * 0.4) * Math.PI * 2) * 0.5 + 0.5;
        const oxidation = n16 > 0.72 && n64 > 0.54 ? (n16 - 0.72) * 1.4 : 0;

        // Subtle panel corner rivets
        const rx = Math.min(Math.abs(x - 24), Math.abs(x - (size - 24)));
        const ry = Math.min(Math.abs(y - 24), Math.abs(y - (size - 24)), Math.abs(y - 236), Math.abs(y - 276));
        const rDist = Math.hypot(rx, ry);
        const rivet = rDist < 5.0 ? 1 - rDist / 5.0 : 0;

        const h = Math.max(0.06, Math.min(0.98, 0.52 + brush * 0.10 - panelSeam * 0.34 + rivet * 0.34 - oxidation * 0.08));
        const rVal = Math.max(0.32, Math.min(0.90, 0.44 + brush * 0.12 + oxidation * 0.42 + panelSeam * 0.24 - rivet * 0.10));

        const base = 230 + brush * 12 - panelSeam * 48 - rivet * 16;
        const o = idx * 4;
        albedo[o] = Math.min(255, Math.round(base - oxidation * 36));
        albedo[o + 1] = Math.min(255, Math.round(base + 3 - oxidation * 74));
        albedo[o + 2] = Math.min(255, Math.round(base + 8 - oxidation * 102));
        albedo[o + 3] = 255;
        height[idx] = h;
        rough[idx] = rVal;
      }
    }
    return { size, albedo, height, rough };
  });
}

function buildMetalTexture() {
  const { size, albedo } = getMetalField();
  return finalizeDataTexture(albedo, size, THREE.SRGBColorSpace);
}

function buildClothWeaveTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rng = createPrng(9101);

  if (ctx) {
    ctx.fillStyle = '#eceff3';
    ctx.fillRect(0, 0, size, size);

    // Crisp ripstop / twill cross-weave grid
    for (let i = 0; i < size; i += 6) {
      const strong = i % 24 === 0;
      ctx.fillStyle = strong ? 'rgba(130, 140, 156, 0.16)' : 'rgba(165, 175, 190, 0.09)';
      ctx.fillRect(i, 0, 1.5, size);
      ctx.fillRect(0, i, size, 1.5);
    }

    // Soft organic fiber tone variation
    for (let i = 0; i < 140; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const r = 8 + rng() * 18;
      drawWrapped(ctx, size, x, y, r, (wx, wy) => {
        const g = ctx.createRadialGradient(wx, wy, 2, wx, wy, r);
        g.addColorStop(0, rng() > 0.5 ? 'rgba(255,255,255,0.08)' : 'rgba(120,130,148,0.07)');
        g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(wx, wy, r, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    // Double-needle tailoring seam & crisp stitches
    ctx.strokeStyle = 'rgba(95, 106, 122, 0.24)';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([7, 5]);
    ctx.beginPath();
    ctx.moveTo(0, 124);
    ctx.lineTo(size, 124);
    ctx.moveTo(0, 134);
    ctx.lineTo(size, 134);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  return finalizeTileTexture(canvas);
}

function buildClothCamoTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rng = createPrng(9202);

  if (ctx) {
    ctx.fillStyle = '#e5e8e2';
    ctx.fillRect(0, 0, size, size);

    // Organic camo blotches (seamless toroidal wrap)
    const shades = [
      'rgba(122, 132, 118, 0.34)',
      'rgba(164, 170, 156, 0.28)',
      'rgba(96, 106, 94, 0.32)',
      'rgba(255, 255, 248, 0.22)',
    ];
    for (let i = 0; i < 42; i += 1) {
      const x = rng() * size;
      const y = rng() * size;
      const rx = 20 + rng() * 34;
      const ry = 14 + rng() * 24;
      const rot = rng() * Math.PI;
      const col = shades[i % shades.length];
      drawWrapped(ctx, size, x, y, Math.max(rx, ry) + 4, (wx, wy) => {
        ctx.save();
        ctx.translate(wx, wy);
        ctx.rotate(rot);
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      });
    }

    // Ripstop fabric overlay
    for (let i = 0; i < size; i += 6) {
      const strong = i % 24 === 0;
      ctx.fillStyle = strong ? 'rgba(90, 98, 86, 0.16)' : 'rgba(130, 138, 126, 0.09)';
      ctx.fillRect(i, 0, 1.5, size);
      ctx.fillRect(0, i, size, 1.5);
    }

    // Subtle pocket seam stitch
    ctx.strokeStyle = 'rgba(72, 80, 72, 0.26)';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([7, 5]);
    ctx.beginPath();
    ctx.moveTo(0, 128);
    ctx.lineTo(size, 128);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  return finalizeTileTexture(canvas);
}

function buildClothStitchTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    ctx.fillStyle = '#eff2f6';
    ctx.fillRect(0, 0, size, size);

    // Fine diagonal twill weave
    ctx.strokeStyle = 'rgba(145, 156, 174, 0.13)';
    ctx.lineWidth = 1.4;
    for (let i = -size; i < size * 2; i += 8) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i + size, size);
      ctx.stroke();
    }

    // Vertical panel seam + double stitch
    ctx.fillStyle = 'rgba(110, 122, 140, 0.14)';
    ctx.fillRect(124, 0, 8, size);
    ctx.fillRect(0, 124, size, 6);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo(120, 0);
    ctx.lineTo(120, size);
    ctx.moveTo(136, 0);
    ctx.lineTo(136, size);
    ctx.moveTo(0, 118);
    ctx.lineTo(size, 118);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(84, 96, 114, 0.28)';
    ctx.beginPath();
    ctx.moveTo(0, 134);
    ctx.lineTo(size, 134);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  return finalizeTileTexture(canvas);
}

function buildVestPouchTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    ctx.fillStyle = '#e4e7ec';
    ctx.fillRect(0, 0, size, size);

    // Heavy Cordura nylon weave
    for (let y = 0; y < size; y += 5) {
      ctx.fillStyle = y % 10 === 0 ? 'rgba(90, 98, 112, 0.14)' : 'rgba(255, 255, 255, 0.09)';
      ctx.fillRect(0, y, size, 1.5);
    }
    for (let x = 0; x < size; x += 5) {
      ctx.fillStyle = 'rgba(100, 108, 122, 0.09)';
      ctx.fillRect(x, 0, 1.5, size);
    }

    // Horizontal MOLLE webbing straps + bar-tack stitching + pouch flaps
    for (let row = 24; row < size; row += 64) {
      ctx.fillStyle = 'rgba(72, 80, 94, 0.24)';
      ctx.fillRect(0, row, size, 22);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.18)';
      ctx.fillRect(0, row + 2, size, 3);

      ctx.fillStyle = 'rgba(54, 62, 74, 0.36)';
      for (let col = 16; col < size; col += 48) {
        ctx.fillRect(col, row - 2, 5, 26);
      }
    }

    // Pouch divider outline & velcro/stitch edge
    ctx.strokeStyle = 'rgba(60, 68, 82, 0.34)';
    ctx.lineWidth = 2.4;
    ctx.strokeRect(8, 8, 112, 112);
    ctx.strokeRect(136, 8, 112, 112);
    ctx.strokeRect(8, 136, 112, 112);
    ctx.strokeRect(136, 136, 112, 112);
  }
  return finalizeTileTexture(canvas);
}

function finalizeDataTexture(data, size, colorSpace) {
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = maxAnisotropyCap;
  tex.colorSpace = colorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Samples seamless toroidal bilinear value noise on a power-of-two period grid.
 */
function buildPeriodicGrid(period, rng) {
  const grid = new Float32Array(period * period);
  for (let i = 0; i < grid.length; i += 1) {
    grid[i] = rng();
  }
  return grid;
}

function samplePeriodicGrid(grid, period, u, v) {
  const mask = period - 1;
  const x = u * period;
  const y = v * period;
  const x0 = Math.floor(x) & mask;
  const y0 = Math.floor(y) & mask;
  const x1 = (x0 + 1) & mask;
  const y1 = (y0 + 1) & mask;
  const fx = x - Math.floor(x);
  const fy = y - Math.floor(y);
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);

  const n00 = grid[y0 * period + x0];
  const n10 = grid[y0 * period + x1];
  const n01 = grid[y1 * period + x0];
  const n11 = grid[y1 * period + x1];
  const nx0 = n00 + (n10 - n00) * sx;
  const nx1 = n01 + (n11 - n01) * sx;
  return nx0 + (nx1 - nx0) * sy;
}

let cachedPbrHeightFields = null;

/**
 * Lazily builds shared 512x512 toroidal heightfields so grass/soil/rock albedo, roughness,
 * micro-AO, and tangent-space normal maps share physically correlated micro-relief with zero tile seams.
 */
function getSharedTerrainHeightFields() {
  if (cachedPbrHeightFields) return cachedPbrHeightFields;

  const size = 512;
  const mask = size - 1;
  const count = size * size;
  const rng = createPrng(99173);

  const g8 = buildPeriodicGrid(8, rng);
  const g16 = buildPeriodicGrid(16, rng);
  const g32 = buildPeriodicGrid(32, rng);
  const g64 = buildPeriodicGrid(64, rng);
  const g128 = buildPeriodicGrid(128, rng);
  const g256 = buildPeriodicGrid(256, rng);

  // 16x16 periodic Voronoi feature points for crisp fractured rock strata & crevices
  const cellRes = 16;
  const cellMask = cellRes - 1;
  const cellCount = cellRes * cellRes;
  const vorX = new Float32Array(cellCount);
  const vorY = new Float32Array(cellCount);
  for (let i = 0; i < cellCount; i += 1) {
    vorX[i] = 0.15 + rng() * 0.7;
    vorY[i] = 0.15 + rng() * 0.7;
  }

  const grassH = new Float32Array(count);
  const dirtH = new Float32Array(count);
  const rockH = new Float32Array(count);
  const sandH = new Float32Array(count);
  const combinedH = new Float32Array(count);

  const invSize = 1 / size;
  for (let y = 0; y < size; y += 1) {
    const v = y * invSize;
    const row = y * size;
    const cyBase = Math.floor(v * cellRes);
    for (let x = 0; x < size; x += 1) {
      const u = x * invSize;
      const idx = row + x;

      const n8 = samplePeriodicGrid(g8, 8, u, v);
      const n16 = samplePeriodicGrid(g16, 16, u, v);
      const n32 = samplePeriodicGrid(g32, 32, u, v);
      const n64 = samplePeriodicGrid(g64, 64, u, v);
      const n128 = samplePeriodicGrid(g128, 128, u, v);
      const n256 = samplePeriodicGrid(g256, 256, u, v);

      // Toroidal 3x3 cellular distance (F1 & F2) for crisp rock fissures and mineral facets
      const vx = u * cellRes;
      const vy = v * cellRes;
      const cxBase = Math.floor(vx);
      let f1 = 9.0;
      let f2 = 9.0;
      for (let oy = -1; oy <= 1; oy += 1) {
        const cy = (cyBase + oy) & cellMask;
        const cellRow = cy * cellRes;
        for (let ox = -1; ox <= 1; ox += 1) {
          const cx = (cxBase + ox) & cellMask;
          const ci = cellRow + cx;
          const dx = cxBase + ox + vorX[ci] - vx;
          const dy = cyBase + oy + vorY[ci] - vy;
          const dSq = dx * dx + dy * dy;
          if (dSq < f1) {
            f2 = f1;
            f1 = dSq;
          } else if (dSq < f2) {
            f2 = dSq;
          }
        }
      }
      const edgeDist = Math.sqrt(f2) - Math.sqrt(f1);
      const crackMask = Math.min(1, edgeDist * 2.8);

      // Grass base turf: emphasize mid-to-high frequencies so close ground reads fibrous, not cloudy
      const turfSwirl = Math.sin((u * 18 + v * 9 + n16 * 1.4) * Math.PI * 2) * 0.5 + 0.5;
      const gh =
        n16 * 0.14 +
        n32 * 0.20 +
        n64 * 0.24 +
        n128 * 0.22 +
        n256 * 0.12 +
        turfSwirl * 0.08;

      // Dirt base: granular crumb soil with subtle wheel-compacted linear grain
      const grainStreak = Math.sin((u * 12 - v * 6 + n32 * 1.5) * Math.PI * 2) * 0.5 + 0.5;
      const dh =
        n16 * 0.15 +
        n32 * 0.18 +
        n64 * 0.22 +
        n128 * 0.23 +
        n256 * 0.16 +
        grainStreak * 0.06;

      // Fractured stone: sharp crevices (crackMask), stepped sedimentary ledges, and fine granite grain
      const strata = 1 - Math.abs(((u * 6 + v * 10 + n16 * 1.8) % 1) * 2 - 1);
      const rh =
        crackMask * 0.42 +
        strata * 0.18 +
        n32 * 0.12 +
        n64 * 0.12 +
        n128 * 0.10 +
        n256 * 0.06;

      // Asymmetric coastal sand wind ripples + fine silica grain
      const phase = ((v * 14 + u * 3 + n8 * 1.3 + n16 * 0.35) % 1 + 1) % 1;
      const ripple = phase < 0.72 ? phase / 0.72 : (1 - phase) / 0.28;
      const sh = ripple * 0.40 + n32 * 0.14 + n64 * 0.18 + n128 * 0.16 + n256 * 0.12;

      grassH[idx] = Math.max(0.05, Math.min(0.95, gh));
      dirtH[idx] = Math.max(0.05, Math.min(0.95, dh));
      rockH[idx] = Math.max(0.04, Math.min(0.96, rh));
      sandH[idx] = Math.max(0.05, Math.min(0.95, sh));
      combinedH[idx] = 0;
    }
  }

  // Stamp 2,600 crisp toroidal grass blades & clover sprigs into grassH (dark root base -> bright blade edge)
  for (let i = 0; i < 2600; i += 1) {
    const sx = rng() * size;
    const sy = rng() * size;
    const angle = rng() * Math.PI * 2;
    const len = 4.5 + rng() * 6.5;
    const dirX = Math.cos(angle);
    const dirY = Math.sin(angle);
    const steps = Math.ceil(len * 1.4);
    const bladePeak = 0.22 + rng() * 0.22;
    const rootDip = -(0.12 + rng() * 0.10);

    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const curve = Math.sin(t * Math.PI) * 0.9;
      const px = Math.round(sx + dirX * t * len - dirY * curve) & mask;
      const py = Math.round(sy + dirY * t * len + dirX * curve) & mask;
      const delta = t < 0.24 ? rootDip * (1 - t / 0.24) : bladePeak * Math.sin(t * Math.PI * 0.85);
      const idx = py * size + px;
      grassH[idx] = Math.max(0.04, Math.min(1, grassH[idx] + delta));
      // 1px soft side edge for crisp anti-aliased grass strand thickness
      const pxSide = (px + (Math.abs(dirY) > 0.5 ? 1 : 0)) & mask;
      const pySide = (py + (Math.abs(dirY) <= 0.5 ? 1 : 0)) & mask;
      const idxSide = pySide * size + pxSide;
      grassH[idxSide] = Math.max(0.04, Math.min(1, grassH[idxSide] + delta * 0.45));
    }
  }

  // Stamp 1,350 crisp pebbles, gravel chips, and pitted soil cavities into dirtH & rockH
  for (let i = 0; i < 1350; i += 1) {
    const px = Math.floor(rng() * size);
    const py = Math.floor(rng() * size);
    const rad = rng() < 0.72 ? 1 + Math.floor(rng() * 1.8) : 2 + Math.floor(rng() * 2.4);
    const isPebble = rng() > 0.34;
    const boost = isPebble ? 0.18 + rng() * 0.22 : -(0.14 + rng() * 0.16);
    const radSq = rad * rad;
    for (let dy = -rad - 1; dy <= rad + 1; dy += 1) {
      const wy = (py + dy) & mask;
      const row = wy * size;
      for (let dx = -rad - 1; dx <= rad + 1; dx += 1) {
        const dSq = dx * dx + dy * dy;
        const wx = (px + dx) & mask;
        const idx = row + wx;
        if (dSq <= radSq) {
          const dome = Math.sqrt(Math.max(0, 1 - dSq / (radSq + 0.35)));
          dirtH[idx] = Math.max(0.04, Math.min(1, dirtH[idx] + boost * dome));
          rockH[idx] = Math.max(0.04, Math.min(1, rockH[idx] + boost * 0.85 * dome));
        } else if (isPebble && dSq <= (rad + 1) * (rad + 1)) {
          // Subtle recessed rim around embedded gravel
          dirtH[idx] = Math.max(0.03, dirtH[idx] - 0.07);
        }
      }
    }
  }

  // Correlated composite relief preserving high-frequency blades, pebbles, and rock cracks
  for (let i = 0; i < count; i += 1) {
    const g = grassH[i];
    const d = dirtH[i];
    const r = rockH[i];
    const s = sandH[i];
    combinedH[i] = Math.max(0, Math.min(1, g * 0.40 + d * 0.34 + r * 0.18 + s * 0.08));
  }

  cachedPbrHeightFields = { size, grassH, dirtH, rockH, sandH, combinedH };
  return cachedPbrHeightFields;
}

/**
 * Packed 4-biome terrain surface detail map (512x512 RGBA, linear NoColorSpace):
 *   R = Grass blade & turf luma detail
 *   G = Dirt & gravel pebble luma detail
 *   B = Fractured rock & strata luma detail
 *   A = Coastal sand ripple & grain luma detail
 */
function buildTerrainSurfacePackPbrTexture() {
  const { size, grassH, dirtH, rockH, sandH } = getSharedTerrainHeightFields();
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < grassH.length; i += 1) {
    const o = i * 4;
    data[o] = Math.max(0, Math.min(255, Math.round(grassH[i] * 255)));
    data[o + 1] = Math.max(0, Math.min(255, Math.round(dirtH[i] * 255)));
    data[o + 2] = Math.max(0, Math.min(255, Math.round(rockH[i] * 255)));
    data[o + 3] = Math.max(0, Math.min(255, Math.round(sandH[i] * 255)));
  }
  return finalizeDataTexture(data, size, THREE.NoColorSpace);
}

/**
 * Packed terrain normal + micro-AO + roughness map (512x512 RGBA, linear NoColorSpace):
 *   R = Tangent-space normal X (0.5 + 0.5 * nx)
 *   G = Tangent-space normal Y (0.5 + 0.5 * ny)
 *   B = Micro-AO crevice occlusion (0.56..1.0)
 *   A = Per-texel roughness modulation (0.44..0.98)
 */
function buildTerrainNormalRoughPbrTexture() {
  const { size, grassH, dirtH, rockH, combinedH } = getSharedTerrainHeightFields();
  const data = new Uint8Array(size * size * 4);
  const mask = size - 1;
  const strength = 5.4;

  for (let y = 0; y < size; y += 1) {
    const ym = (y - 1) & mask;
    const yp = (y + 1) & mask;
    for (let x = 0; x < size; x += 1) {
      const xm = (x - 1) & mask;
      const xp = (x + 1) & mask;
      const idx = y * size + x;

      // 3x3 Sobel gradient on crisp combined heightfield with toroidal wrap
      const tl = combinedH[ym * size + xm];
      const tc = combinedH[ym * size + x];
      const tr = combinedH[ym * size + xp];
      const ml = combinedH[y * size + xm];
      const mr = combinedH[y * size + xp];
      const bl = combinedH[yp * size + xm];
      const bc = combinedH[yp * size + x];
      const br = combinedH[yp * size + xp];

      const dx = (tr + 2 * mr + br - (tl + 2 * ml + bl)) * 0.25 * strength;
      const dy = (bl + 2 * bc + br - (tl + 2 * tc + tr)) * 0.25 * strength;

      let nx = -dx;
      let ny = -dy;
      let nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);
      nx *= invLen;
      ny *= invLen;
      nz *= invLen;

      // Local high-pass crevice occlusion: pixels lower than 3x3 neighborhood darken naturally
      const localAvg = (tl + tc + tr + ml + mr + bl + bc + br) * 0.125;
      const cavity = combinedH[idx] - localAvg;
      const microAo = Math.max(0.54, Math.min(1.0, 0.84 + cavity * 1.4 + (combinedH[idx] - 0.5) * 0.28));

      // Surface roughness variation: pebble/stone peaks are slightly smoother, crevices/thatch stay rough
      const hardFacets = Math.max(dirtH[idx], rockH[idx]);
      const roughVal = Math.max(
        0.44,
        Math.min(0.98, 0.93 - hardFacets * 0.30 - grassH[idx] * 0.08 + (1 - microAo) * 0.16)
      );

      const o = idx * 4;
      data[o] = Math.max(0, Math.min(255, Math.round((nx * 0.5 + 0.5) * 255)));
      data[o + 1] = Math.max(0, Math.min(255, Math.round((ny * 0.5 + 0.5) * 255)));
      data[o + 2] = Math.max(0, Math.min(255, Math.round(microAo * 255)));
      data[o + 3] = Math.max(0, Math.min(255, Math.round(roughVal * 255)));
    }
  }
  return finalizeDataTexture(data, size, THREE.NoColorSpace);
}

function buildTerrainGrassPbrTexture() {
  const { size, grassH } = getSharedTerrainHeightFields();
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < grassH.length; i += 1) {
    const h = grassH[i];
    const dryMix = Math.max(0, Math.min(1, (h - 0.56) * 2.1));
    const crevice = 0.68 + h * 0.38;
    const r = Math.min(255, Math.round((184 + dryMix * 28) * crevice));
    const g = Math.min(255, Math.round((198 + (0.5 - Math.abs(h - 0.5)) * 18) * crevice));
    const b = Math.min(255, Math.round((158 + dryMix * 12) * crevice));
    const o = i * 4;
    data[o] = r;
    data[o + 1] = g;
    data[o + 2] = b;
    data[o + 3] = 255;
  }
  return finalizeDataTexture(data, size, THREE.SRGBColorSpace);
}

function buildTerrainDirtPbrTexture() {
  const { size, dirtH } = getSharedTerrainHeightFields();
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < dirtH.length; i += 1) {
    const h = dirtH[i];
    const shade = 0.66 + h * 0.42;
    const pebbleHighlight = h > 0.68 ? (h - 0.68) * 52 : 0;
    const o = i * 4;
    data[o] = Math.min(255, Math.round(208 * shade + pebbleHighlight));
    data[o + 1] = Math.min(255, Math.round(188 * shade + pebbleHighlight));
    data[o + 2] = Math.min(255, Math.round(162 * shade + pebbleHighlight));
    data[o + 3] = 255;
  }
  return finalizeDataTexture(data, size, THREE.SRGBColorSpace);
}

function buildTerrainRockPbrTexture() {
  const { size, rockH } = getSharedTerrainHeightFields();
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < rockH.length; i += 1) {
    const h = rockH[i];
    const shade = 0.56 + h * 0.56;
    const o = i * 4;
    data[o] = Math.min(255, Math.round(196 * shade));
    data[o + 1] = Math.min(255, Math.round(198 * shade));
    data[o + 2] = Math.min(255, Math.round(194 * shade));
    data[o + 3] = 255;
  }
  return finalizeDataTexture(data, size, THREE.SRGBColorSpace);
}

function buildTerrainSandPbrTexture() {
  const { size, sandH } = getSharedTerrainHeightFields();
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < sandH.length; i += 1) {
    const h = sandH[i];
    const shade = 0.78 + h * 0.26;
    const o = i * 4;
    data[o] = Math.min(255, Math.round(234 * shade));
    data[o + 1] = Math.min(255, Math.round(224 * shade));
    data[o + 2] = Math.min(255, Math.round(198 * shade));
    data[o + 3] = 255;
  }
  return finalizeDataTexture(data, size, THREE.SRGBColorSpace);
}

function buildTerrainRoughnessPbrTexture() {
  const { size, grassH, dirtH, rockH } = getSharedTerrainHeightFields();
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < grassH.length; i += 1) {
    const gh = grassH[i];
    const dh = dirtH[i];
    const rh = rockH[i];
    const microAo = 0.72 + (gh * 0.55 + dh * 0.45) * 0.28;
    const grassRough = 0.94 - gh * 0.20;
    const soilRockRough = 0.96 - (dh * 0.45 + rh * 0.55) * 0.30;
    const o = i * 4;
    data[o] = Math.max(0, Math.min(255, Math.round(microAo * 255)));
    data[o + 1] = Math.max(0, Math.min(255, Math.round(grassRough * 255)));
    data[o + 2] = Math.max(0, Math.min(255, Math.round(soilRockRough * 255)));
    data[o + 3] = 255;
  }
  return finalizeDataTexture(data, size, THREE.NoColorSpace);
}

function buildTerrainNormalPbrTexture() {
  const { size, combinedH } = getSharedTerrainHeightFields();
  const data = new Uint8Array(size * size * 4);
  const mask = size - 1;
  const strength = 5.4;

  for (let y = 0; y < size; y += 1) {
    const ym = (y - 1) & mask;
    const yp = (y + 1) & mask;
    for (let x = 0; x < size; x += 1) {
      const xm = (x - 1) & mask;
      const xp = (x + 1) & mask;

      const tl = combinedH[ym * size + xm];
      const tc = combinedH[ym * size + x];
      const tr = combinedH[ym * size + xp];
      const ml = combinedH[y * size + xm];
      const mr = combinedH[y * size + xp];
      const bl = combinedH[yp * size + xm];
      const bc = combinedH[yp * size + x];
      const br = combinedH[yp * size + xp];

      const dx = (tr + 2 * mr + br - (tl + 2 * ml + bl)) * 0.25 * strength;
      const dy = (bl + 2 * bc + br - (tl + 2 * tc + tr)) * 0.25 * strength;

      let nx = -dx;
      let ny = -dy;
      let nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);
      nx *= invLen;
      ny *= invLen;
      nz *= invLen;

      const o = (y * size + x) * 4;
      data[o] = Math.max(0, Math.min(255, Math.round((nx * 0.5 + 0.5) * 255)));
      data[o + 1] = Math.max(0, Math.min(255, Math.round((ny * 0.5 + 0.5) * 255)));
      data[o + 2] = Math.max(0, Math.min(255, Math.round((nz * 0.5 + 0.5) * 255)));
      data[o + 3] = 255;
    }
  }
  return finalizeDataTexture(data, size, THREE.NoColorSpace);
}

function getCorrugatedMetalField() {
  return getOrBuildArchField('corrugatedMetal', 512, (size) => {
    const rng = createPrng(8199);
    const g16 = buildPeriodicGrid(16, rng);
    const g64 = buildPeriodicGrid(64, rng);
    const g128 = buildPeriodicGrid(128, rng);
    const height = new Float32Array(size * size);
    const rough = new Float32Array(size * size);
    const albedo = new Uint8Array(size * size * 4);

    for (let y = 0; y < size; y += 1) {
      const v = y / size;
      const overlapDist = Math.abs(y - 256);
      const overlapStep = overlapDist < 5 ? 1 - overlapDist / 5 : 0;

      for (let x = 0; x < size; x += 1) {
        const u = x / size;
        const idx = y * size + x;
        const n16 = samplePeriodicGrid(g16, 16, u, v);
        const n64 = samplePeriodicGrid(g64, 64, u, v);
        const n128 = samplePeriodicGrid(g128, 128, u, v);

        // 12 crisp trapezoidal/sinusoidal steel corrugation ribs across tile width
        const wave = Math.sin(u * 12 * Math.PI * 2) * 0.5 + 0.5;
        const rib = Math.pow(wave, 0.82);
        const rust = n16 > 0.68 && n64 > 0.50 ? Math.min(1, (n16 - 0.68) * 2.2) : 0;

        const h = Math.max(0.04, Math.min(0.98, 0.14 + rib * 0.72 + n128 * 0.06 - overlapStep * 0.24));
        const rVal = Math.max(0.32, Math.min(0.94, 0.42 + (1 - rib) * 0.18 + rust * 0.42 + overlapStep * 0.14));

        const lum = 186 + rib * 44 - overlapStep * 34 + (n128 - 0.5) * 14;
        const o = idx * 4;
        albedo[o] = Math.min(255, Math.round(lum - rust * 34));
        albedo[o + 1] = Math.min(255, Math.round(lum + 3 - rust * 74));
        albedo[o + 2] = Math.min(255, Math.round(lum + 8 - rust * 102));
        albedo[o + 3] = 255;
        height[idx] = h;
        rough[idx] = rVal;
      }
    }
    return { size, albedo, height, rough };
  });
}

function buildCorrugatedMetalTexture() {
  const { size, albedo } = getCorrugatedMetalField();
  return finalizeDataTexture(albedo, size, THREE.SRGBColorSpace);
}

function buildWallPlasterNormalTexture() {
  const f = getWallPlasterField();
  return buildNormalTextureFromHeight(f.height, f.size, 256, 2.6);
}
function buildWallPlasterRoughTexture() {
  const f = getWallPlasterField();
  return buildRoughTextureFromField(f.rough, f.size, 256);
}

function buildWallBrickNormalTexture() {
  const f = getWallBrickField();
  return buildNormalTextureFromHeight(f.height, f.size, 512, 4.4);
}
function buildWallBrickRoughTexture() {
  const f = getWallBrickField();
  return buildRoughTextureFromField(f.rough, f.size, 256);
}

function buildWoodPlanksNormalTexture() {
  const f = getWoodPlanksField();
  return buildNormalTextureFromHeight(f.height, f.size, 512, 3.6);
}
function buildWoodPlanksRoughTexture() {
  const f = getWoodPlanksField();
  return buildRoughTextureFromField(f.rough, f.size, 256);
}

function buildRoofTilesNormalTexture() {
  const f = getRoofTilesField();
  return buildNormalTextureFromHeight(f.height, f.size, 512, 4.2);
}
function buildRoofTilesRoughTexture() {
  const f = getRoofTilesField();
  return buildRoughTextureFromField(f.rough, f.size, 256);
}

function buildCorrugatedMetalNormalTexture() {
  const f = getCorrugatedMetalField();
  return buildNormalTextureFromHeight(f.height, f.size, 512, 4.6);
}
function buildCorrugatedMetalRoughTexture() {
  const f = getCorrugatedMetalField();
  return buildRoughTextureFromField(f.rough, f.size, 256);
}

function buildMetalNormalTexture() {
  const f = getMetalField();
  return buildNormalTextureFromHeight(f.height, f.size, 256, 2.8);
}
function buildMetalRoughTexture() {
  const f = getMetalField();
  return buildRoughTextureFromField(f.rough, f.size, 256);
}

function buildFoliageBoughTexture() {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rng = createPrng(9411);

  if (ctx) {
    ctx.clearRect(0, 0, size, size);

    // Tapered woody branchlet & secondary twigs anchoring the leaf cluster
    ctx.strokeStyle = 'rgba(84, 68, 50, 0.96)';
    ctx.lineCap = 'round';
    ctx.lineWidth = 9.5;
    ctx.beginPath();
    ctx.moveTo(256, 482);
    ctx.quadraticCurveTo(242, 310, 256, 134);
    ctx.stroke();

    ctx.lineWidth = 5.5;
    ctx.beginPath();
    ctx.moveTo(248, 360);
    ctx.quadraticCurveTo(174, 290, 114, 224);
    ctx.moveTo(254, 326);
    ctx.quadraticCurveTo(334, 260, 396, 198);
    ctx.moveTo(252, 236);
    ctx.quadraticCurveTo(192, 180, 148, 128);
    ctx.moveTo(256, 218);
    ctx.quadraticCurveTo(320, 168, 368, 124);
    ctx.stroke();

    // 3 depth passes: inner shaded leaves -> mid canopy leaves -> sunlit outer tips
    const passes = [
      { count: 120, minR: 0, maxR: 138, sMin: 22, sMax: 34, shadeMin: 148, shadeSpan: 34, alpha: 0.98 },
      { count: 165, minR: 32, maxR: 178, sMin: 18, sMax: 30, shadeMin: 184, shadeSpan: 42, alpha: 0.96 },
      { count: 115, minR: 72, maxR: 196, sMin: 14, sMax: 24, shadeMin: 214, shadeSpan: 38, alpha: 0.92 },
    ];

    for (let p = 0; p < passes.length; p += 1) {
      const pass = passes[p];
      for (let i = 0; i < pass.count; i += 1) {
        const ang = rng() * Math.PI * 2;
        const rNorm = Math.pow(rng(), 0.72);
        const dist = pass.minR + rNorm * (pass.maxR - pass.minR);
        const lx = 256 + Math.cos(ang) * dist;
        const ly = 240 + Math.sin(ang) * dist * 0.92;
        const rx = pass.sMin + rng() * (pass.sMax - pass.sMin);
        const ry = rx * (0.48 + rng() * 0.22);
        const rot = ang + (rng() - 0.5) * 0.85;
        const shade = pass.shadeMin + Math.floor(rng() * pass.shadeSpan);
        const warm = Math.floor(rng() * 18);

        ctx.save();
        ctx.translate(lx, ly);
        ctx.rotate(rot);

        // Soft feathered edge alpha + crisp core so alphaToCoverage & mipmaps look smooth
        const cr = Math.min(255, shade + warm);
        const cg = Math.min(255, shade + 12);
        const cb = Math.max(115, shade - 22);
        ctx.fillStyle = `rgba(${cr}, ${cg}, ${cb}, ${pass.alpha})`;
        ctx.beginPath();
        ctx.moveTo(-rx, 0);
        ctx.quadraticCurveTo(-rx * 0.15, -ry * 1.18, rx, 0);
        ctx.quadraticCurveTo(-rx * 0.15, ry * 1.18, -rx, 0);
        ctx.fill();

        // Subtle central leaf midrib vein for close-up botanical detail
        ctx.strokeStyle = `rgba(${Math.min(255, cr + 24)}, ${Math.min(255, cg + 22)}, ${Math.min(255, cb + 14)}, 0.36)`;
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.moveTo(-rx * 0.72, 0);
        ctx.lineTo(rx * 0.78, 0);
        ctx.stroke();

        ctx.restore();
      }
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = maxAnisotropyCap;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function buildPineBoughTexture() {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rng = createPrng(9522);

  if (ctx) {
    ctx.clearRect(0, 0, size, size);

    // Tapered woody pine bough spine + lateral conifer shoots
    ctx.strokeStyle = 'rgba(86, 68, 50, 0.96)';
    ctx.lineCap = 'round';
    ctx.lineWidth = 8.5;
    ctx.beginPath();
    ctx.moveTo(256, 486);
    ctx.lineTo(256, 74);
    ctx.stroke();

    ctx.lineWidth = 5.0;
    ctx.beginPath();
    ctx.moveTo(256, 388);
    ctx.lineTo(94, 248);
    ctx.moveTo(256, 356);
    ctx.lineTo(418, 218);
    ctx.moveTo(256, 266);
    ctx.lineTo(118, 146);
    ctx.moveTo(256, 240);
    ctx.lineTo(392, 128);
    ctx.moveTo(256, 166);
    ctx.lineTo(176, 86);
    ctx.moveTo(256, 152);
    ctx.lineTo(336, 78);
    ctx.stroke();

    // 640 crisp layered evergreen needle fans (inner shaded -> outer sunlit needle tips)
    ctx.lineCap = 'round';
    for (let i = 0; i < 640; i += 1) {
      const layer = i < 240 ? 0 : i < 480 ? 1 : 2;
      const t = rng();
      const spineY = 446 - t * 366;
      const spread = (1 - t * 0.56) * 184;
      const cx = 256 + (rng() - 0.5) * spread * 1.65;
      const cy = spineY + (rng() - 0.5) * 44;
      const len = (layer === 0 ? 28 : layer === 1 ? 26 : 22) + rng() * 24;
      const dir = (cx < 256 ? -1 : 1) * (0.42 + rng() * 0.78) - Math.PI * 0.5;
      const shadeBase = layer === 0 ? 146 : layer === 1 ? 182 : 212;
      const shade = shadeBase + Math.floor(rng() * 38);
      const alpha = layer === 0 ? 0.98 : layer === 1 ? 0.94 : 0.88;

      ctx.strokeStyle = `rgba(${Math.max(122, shade - 18)}, ${Math.min(255, shade + 14)}, ${Math.max(115, shade - 24)}, ${alpha})`;
      ctx.lineWidth = layer === 0 ? 3.4 : layer === 1 ? 2.8 : 2.2;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(dir) * len, cy + Math.sin(dir) * len);
      ctx.stroke();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = maxAnisotropyCap;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

const TEXTURE_BUILDERS = {
  grass: buildGrassTexture,
  sand: buildSandTexture,
  dirtPath: buildDirtPathTexture,
  woodPlanks: buildWoodPlanksTexture,
  woodPlanksNormal: buildWoodPlanksNormalTexture,
  woodPlanksRough: buildWoodPlanksRoughTexture,
  roofTiles: buildRoofTilesTexture,
  roofTilesNormal: buildRoofTilesNormalTexture,
  roofTilesRough: buildRoofTilesRoughTexture,
  wallPlaster: buildWallPlasterTexture,
  wallPlasterNormal: buildWallPlasterNormalTexture,
  wallPlasterRough: buildWallPlasterRoughTexture,
  wallBrick: buildWallBrickTexture,
  wallBrickNormal: buildWallBrickNormalTexture,
  wallBrickRough: buildWallBrickRoughTexture,
  bark: buildBarkTexture,
  rock: buildRockTexture,
  metal: buildMetalTexture,
  metalNormal: buildMetalNormalTexture,
  metalRough: buildMetalRoughTexture,
  corrugatedMetal: buildCorrugatedMetalTexture,
  corrugatedMetalNormal: buildCorrugatedMetalNormalTexture,
  corrugatedMetalRough: buildCorrugatedMetalRoughTexture,
  foliageBough: buildFoliageBoughTexture,
  pineBough: buildPineBoughTexture,
  clothWeave: buildClothWeaveTexture,
  clothCamo: buildClothCamoTexture,
  clothStitch: buildClothStitchTexture,
  vestPouch: buildVestPouchTexture,
  terrainGrassPbr: buildTerrainGrassPbrTexture,
  terrainDirtPbr: buildTerrainDirtPbrTexture,
  terrainRockPbr: buildTerrainRockPbrTexture,
  terrainSandPbr: buildTerrainSandPbrTexture,
  terrainRoughnessPbr: buildTerrainRoughnessPbrTexture,
  terrainNormalPbr: buildTerrainNormalPbrTexture,
  terrainSurfacePackPbr: buildTerrainSurfacePackPbrTexture,
  terrainNormalRoughPbr: buildTerrainNormalRoughPbrTexture,
};

/**
 * Returns a cached procedural tileable texture.
 * @param {'grass'|'sand'|'dirtPath'|'woodPlanks'|'woodPlanksNormal'|'woodPlanksRough'|'roofTiles'|'roofTilesNormal'|'roofTilesRough'|'wallPlaster'|'wallPlasterNormal'|'wallPlasterRough'|'wallBrick'|'wallBrickNormal'|'wallBrickRough'|'bark'|'rock'|'metal'|'metalNormal'|'metalRough'|'corrugatedMetal'|'corrugatedMetalNormal'|'corrugatedMetalRough'|'foliageBough'|'pineBough'|'clothWeave'|'clothCamo'|'clothStitch'|'vestPouch'|'terrainGrassPbr'|'terrainDirtPbr'|'terrainRockPbr'|'terrainSandPbr'|'terrainRoughnessPbr'|'terrainNormalPbr'|'terrainSurfacePackPbr'|'terrainNormalRoughPbr'} kind
 * @returns {THREE.CanvasTexture | THREE.DataTexture}
 */
export function getProceduralTexture(kind) {
  let tex = textureCache.get(kind);
  if (!tex) {
    const builder = TEXTURE_BUILDERS[kind];
    tex = builder ? builder() : buildWallPlasterTexture();
    textureCache.set(kind, tex);
  }
  return tex;
}

/**
 * Returns shared stepped DataTexture gradientMap for MeshToonMaterial (2 steps for Low, 4 steps for Med/High).
 * @param {number} [steps=activeToonSteps]
 * @returns {THREE.DataTexture}
 */
export function getToonGradientMap(steps = activeToonSteps) {
  if (steps <= 2) {
    if (!gradient2Step) {
      const data = new Uint8Array([
        118, 118, 118, 255,
        255, 255, 255, 255,
      ]);
      gradient2Step = new THREE.DataTexture(data, 2, 1, THREE.RGBAFormat);
      gradient2Step.minFilter = THREE.NearestFilter;
      gradient2Step.magFilter = THREE.NearestFilter;
      gradient2Step.generateMipmaps = false;
      gradient2Step.colorSpace = THREE.NoColorSpace;
      gradient2Step.needsUpdate = true;
    }
    return gradient2Step;
  }

  if (!gradient4Step) {
    const data = new Uint8Array([
      104, 104, 104, 255,
      166, 166, 166, 255,
      218, 218, 218, 255,
      255, 255, 255, 255,
    ]);
    gradient4Step = new THREE.DataTexture(data, 4, 1, THREE.RGBAFormat);
    gradient4Step.minFilter = THREE.NearestFilter;
    gradient4Step.magFilter = THREE.NearestFilter;
    gradient4Step.generateMipmaps = false;
    gradient4Step.colorSpace = THREE.NoColorSpace;
    gradient4Step.needsUpdate = true;
  }
  return gradient4Step;
}

/**
 * Creates a registered MeshToonMaterial with the active gradientMap and optional cool shadow tint.
 * @param {THREE.MeshToonMaterialParameters} [params]
 * @returns {THREE.MeshToonMaterial}
 */
export function createToonMaterial(params = {}) {
  const mat = new THREE.MeshToonMaterial({
    gradientMap: getToonGradientMap(activeToonSteps),
    ...params,
  });
  toonMaterials.add(mat);
  return mat;
}

/**
 * Removes a MeshToonMaterial from the active registry and disposes it.
 * @param {THREE.MeshToonMaterial} mat
 */
export function disposeToonMaterial(mat) {
  toonMaterials.delete(mat);
  mat.dispose();
}

/**
 * Switches all active MeshToonMaterials between 2-step (Low) and 4-step (Medium/High) gradient maps.
 * @param {number} steps
 */
export function setActiveToonSteps(steps) {
  const normalized = steps <= 2 ? 2 : 4;
  activeToonSteps = normalized;
  const gMap = getToonGradientMap(normalized);
  for (const mat of toonMaterials) {
    if (mat.gradientMap !== gMap) {
      mat.gradientMap = gMap;
    }
  }
}

/**
 * Creates a watertight smooth-normal geometry clone for inverted-hull outlines so sharp-edged
 * boxes/cylinders extrude evenly at corners without gaps. Cached per source geometry.
 * @param {THREE.BufferGeometry} srcGeo
 * @returns {THREE.BufferGeometry}
 */
export function getSmoothOutlineGeometry(srcGeo) {
  let cached = smoothOutlineGeoCache.get(srcGeo);
  if (cached) return cached;

  const geo = srcGeo.clone();
  const posAttr = geo.attributes.position;
  if (!posAttr) {
    smoothOutlineGeoCache.set(srcGeo, geo);
    return geo;
  }

  if (!geo.attributes.normal) {
    geo.computeVertexNormals();
  }
  const normAttr = geo.attributes.normal;
  const count = posAttr.count;
  const accum = new Map();

  for (let i = 0; i < count; i += 1) {
    const x = Math.round(posAttr.getX(i) * 1000);
    const y = Math.round(posAttr.getY(i) * 1000);
    const z = Math.round(posAttr.getZ(i) * 1000);
    const key = `${x},${y},${z}`;
    let entry = accum.get(key);
    if (!entry) {
      entry = [0, 0, 0];
      accum.set(key, entry);
    }
    entry[0] += normAttr.getX(i);
    entry[1] += normAttr.getY(i);
    entry[2] += normAttr.getZ(i);
  }

  const smoothNormals = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    const x = Math.round(posAttr.getX(i) * 1000);
    const y = Math.round(posAttr.getY(i) * 1000);
    const z = Math.round(posAttr.getZ(i) * 1000);
    const entry = accum.get(`${x},${y},${z}`);
    const nx = entry[0];
    const ny = entry[1];
    const nz = entry[2];
    const len = Math.hypot(nx, ny, nz) || 1;
    smoothNormals[i * 3] = nx / len;
    smoothNormals[i * 3 + 1] = ny / len;
    smoothNormals[i * 3 + 2] = nz / len;
  }

  geo.setAttribute('normal', new THREE.BufferAttribute(smoothNormals, 3));
  // Remove unused vertex colors to save GPU memory on outline hull
  if (geo.attributes.color) geo.deleteAttribute('color');
  if (geo.attributes.uv) geo.deleteAttribute('uv');

  smoothOutlineGeoCache.set(srcGeo, geo);
  return geo;
}

/**
 * Creates a BackSide normal-extruded inverted-hull outline material.
 * @param {object} [options]
 * @param {number} [options.thickness=0.028]
 * @param {number} [options.color=0x0f172a]
 * @returns {THREE.MeshBasicMaterial}
 */
export function createOutlineMaterial({ thickness = 0.028, color = 0x0f172a } = {}) {
  const mat = new THREE.MeshBasicMaterial({
    color,
    side: THREE.BackSide,
  });
  mat.userData.uThickness = { value: thickness };
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uThickness = mat.userData.uThickness;
    shader.vertexShader =
      `uniform float uThickness;\n` +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
         transformed += normalize(normal) * uThickness;`
      );
  };
  return mat;
}

/**
 * Returns a soft dark circular blob contact-shadow texture (shared).
 * @returns {THREE.CanvasTexture}
 */
export function getBlobShadowTexture() {
  if (blobShadowTex) return blobShadowTex;
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const g = ctx.createRadialGradient(32, 32, 4, 32, 32, 30);
    g.addColorStop(0, 'rgba(10, 18, 28, 0.55)');
    g.addColorStop(0.55, 'rgba(10, 18, 28, 0.28)');
    g.addColorStop(1, 'rgba(10, 18, 28, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }
  blobShadowTex = new THREE.CanvasTexture(canvas);
  blobShadowTex.colorSpace = THREE.SRGBColorSpace;
  return blobShadowTex;
}

/**
 * Returns a soft perimeter-feathered warm dark-earth AO contact-shadow texture for building foundations.
 * @returns {THREE.CanvasTexture}
 */
export function getRectAoTexture() {
  if (rectAoTex) return rectAoTex;
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, size, size);
    const pad = 10;
    const inner = size - pad * 2;
    ctx.shadowColor = 'rgba(24, 26, 20, 0.34)';
    ctx.shadowBlur = 9;
    ctx.strokeStyle = 'rgba(24, 26, 20, 0.30)';
    ctx.lineWidth = 7;
    ctx.strokeRect(pad + 3, pad + 3, inner - 6, inner - 6);
    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(24, 26, 20, 0.14)';
    ctx.fillRect(pad + 4, pad + 4, inner - 8, inner - 8);
  }
  rectAoTex = new THREE.CanvasTexture(canvas);
  rectAoTex.colorSpace = THREE.SRGBColorSpace;
  return rectAoTex;
}

/**
 * Returns a soft drifting cloud shadow oval texture (shared).
 * @returns {THREE.CanvasTexture}
 */
export function getCloudShadowTexture() {
  if (cloudShadowTex) return cloudShadowTex;
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, size, size);
    const drawPuff = (cx, cy, r) => {
      const g = ctx.createRadialGradient(cx, cy, 4, cx, cy, r);
      g.addColorStop(0, 'rgba(18, 34, 54, 0.34)');
      g.addColorStop(0.6, 'rgba(18, 34, 54, 0.14)');
      g.addColorStop(1, 'rgba(18, 34, 54, 0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
    };
    drawPuff(64, 64, 42);
    drawPuff(42, 68, 32);
    drawPuff(86, 66, 30);
  }
  cloudShadowTex = new THREE.CanvasTexture(canvas);
  cloudShadowTex.colorSpace = THREE.SRGBColorSpace;
  return cloudShadowTex;
}
