import * as THREE from 'three';
import { getGraphicsConfig } from '../data/graphicsConfig.js';

const SPARK_POOL_SIZE = 180;
const DUST_POOL_SIZE = 120;

const _upAxis = new THREE.Vector3(0, 1, 0);
const _zAxis = new THREE.Vector3(0, 0, 1);

function createDustMaterial() {
  const mat = new THREE.MeshLambertMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 1,
    depthWrite: false,
  });
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader =
      `attribute float aAlpha;\nvarying float vInstAlpha;\n` +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>\n  vInstAlpha = aAlpha;`
      );
    shader.fragmentShader =
      `varying float vInstAlpha;\n` +
      shader.fragmentShader.replace(
        '#include <color_fragment>',
        `#include <color_fragment>\n  diffuseColor.a *= vInstAlpha;\n  if (diffuseColor.a <= 0.01) discard;`
      );
  };
  return mat;
}

function createParticleBatch(scene, capacity, initialMaxActive, additive) {
  const geo = additive
    ? new THREE.OctahedronGeometry(0.42, 0)
    : new THREE.IcosahedronGeometry(0.46, 0);
  if (additive) {
    geo.scale(0.42, 0.42, 1.35);
  }

  const mat = additive
    ? new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.95,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      })
    : createDustMaterial();

  const mesh = new THREE.InstancedMesh(geo, mat, capacity);
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.count = 0;
  mesh.visible = false;
  mesh.renderOrder = additive ? 16 : 14;

  const alphas = additive ? null : new Float32Array(capacity);
  const alphaAttr = alphas ? new THREE.InstancedBufferAttribute(alphas, 1) : null;
  if (alphaAttr) {
    alphaAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aAlpha', alphaAttr);
  }

  const tmpColor = new THREE.Color(0xffffff);
  const zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
  for (let i = 0; i < capacity; i += 1) {
    mesh.setMatrixAt(i, zeroMat);
    mesh.setColorAt(i, tmpColor);
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;

  scene.add(mesh);

  const items = new Array(capacity);
  for (let i = 0; i < capacity; i += 1) {
    items[i] = {
      x: 0,
      y: 0,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      gravity: 0,
      drag: 0,
      age: 0,
      life: 1,
      startSize: 0.4,
      endSize: 0.1,
      startAlpha: 1,
      spinX: 0,
      spinY: 0,
      r: 1,
      g: 1,
      b: 1,
    };
  }

  return {
    additive,
    capacity,
    maxActive: Math.min(capacity, initialMaxActive),
    geo,
    mat,
    mesh,
    alphas,
    alphaAttr,
    items,
    cursor: 0,
    activeCount: 0,
  };
}

/**
 * Zero-allocation pooled 3D InstancedMesh particle system for muzzle sparks,
 * bullet impacts, grenade fire/smoke explosions, landing dust bursts, and loot sparkles.
 * Uses swap-remove storage + InstancedMesh.count batching (zero 2D point sprites)
 * and distance culling scaled by Graphics tier ('low' | 'medium' | 'high').
 *
 * @param {THREE.Scene} scene
 */
export function createParticleSystem(scene) {
  const defaultCfg = getGraphicsConfig('medium');
  const sparks = createParticleBatch(
    scene,
    SPARK_POOL_SIZE,
    defaultCfg.maxParticlesSparks,
    true
  );
  const dust = createParticleBatch(
    scene,
    DUST_POOL_SIZE,
    defaultCfg.maxParticlesDust,
    false
  );

  const _color = new THREE.Color();
  const _pos = new THREE.Vector3();
  const _dir = new THREE.Vector3();
  const _quat = new THREE.Quaternion();
  const _euler = new THREE.Euler();
  const _scale = new THREE.Vector3();
  const _mat4 = new THREE.Matrix4();

  let densityScale = defaultCfg.particleScale;
  let focusX = 0;
  let focusZ = 0;
  let hasFocus = false;
  let cullDistSq = 64 * 64;
  let explosionCullDistSq = 92 * 92;

  const isInRange = (x, z, maxSq = cullDistSq) => {
    if (!hasFocus) return true;
    const dx = x - focusX;
    const dz = z - focusZ;
    return dx * dx + dz * dz <= maxSq;
  };

  const spawnInBatch = (
    batch,
    x,
    y,
    z,
    vx,
    vy,
    vz,
    life,
    startSize,
    endSize,
    startAlpha,
    colorHex,
    gravity = 0,
    drag = 2.0
  ) => {
    const limit = batch.maxActive;
    if (limit <= 0) return;

    let idx;
    if (batch.activeCount < limit) {
      idx = batch.activeCount;
      batch.activeCount += 1;
    } else {
      idx = batch.cursor % limit;
      batch.cursor = (batch.cursor + 1) % limit;
    }

    const p = batch.items[idx];
    _color.setHex(colorHex);

    p.x = x;
    p.y = y;
    p.z = z;
    p.vx = vx;
    p.vy = vy;
    p.vz = vz;
    p.life = life;
    p.age = 0;
    p.startSize = startSize;
    p.endSize = endSize;
    p.startAlpha = startAlpha;
    p.gravity = gravity;
    p.drag = drag;
    p.spinX = (Math.random() - 0.5) * 4.5;
    p.spinY = (Math.random() - 0.5) * 4.5;
    p.r = _color.r;
    p.g = _color.g;
    p.b = _color.b;
  };

  const scaledCount = (base) => Math.max(1, Math.round(base * densityScale));

  const updateBatch = (batch, dt) => {
    if (batch.activeCount <= 0) {
      if (batch.mesh.visible) {
        batch.mesh.visible = false;
        batch.mesh.count = 0;
      }
      return;
    }

    let i = 0;
    while (i < batch.activeCount) {
      const p = batch.items[i];
      p.age += dt;
      if (p.age >= p.life) {
        const last = batch.activeCount - 1;
        batch.activeCount = last;
        if (i < last) {
          const lastItem = batch.items[last];
          batch.items[last] = p;
          batch.items[i] = lastItem;
        }
        continue;
      }

      const dampFactor = Math.exp(-p.drag * dt);
      p.vx *= dampFactor;
      p.vy = (p.vy - p.gravity * dt) * dampFactor;
      p.vz *= dampFactor;

      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;

      const t = p.age / p.life;
      const size = p.startSize + (p.endSize - p.startSize) * t;
      const alpha = p.startAlpha * (1 - t * t);

      _pos.set(p.x, p.y, p.z);
      if (batch.additive) {
        const vSq = p.vx * p.vx + p.vy * p.vy + p.vz * p.vz;
        if (vSq > 0.01) {
          _dir.set(p.vx, p.vy, p.vz).normalize();
          _quat.setFromUnitVectors(_zAxis, _dir);
        } else {
          _quat.identity();
        }
        _scale.setScalar(size);
        _mat4.compose(_pos, _quat, _scale);
        batch.mesh.setMatrixAt(i, _mat4);
        _color.setRGB(p.r * alpha, p.g * alpha, p.b * alpha);
        batch.mesh.setColorAt(i, _color);
      } else {
        _euler.set(p.age * p.spinX, p.age * p.spinY, 0);
        _quat.setFromEuler(_euler);
        _scale.set(size * 1.12, size * 0.88, size * 1.05);
        _mat4.compose(_pos, _quat, _scale);
        batch.mesh.setMatrixAt(i, _mat4);
        _color.setRGB(p.r, p.g, p.b);
        batch.mesh.setColorAt(i, _color);
        if (batch.alphas) {
          batch.alphas[i] = alpha;
        }
      }

      i += 1;
    }

    batch.mesh.count = batch.activeCount;
    if (batch.activeCount <= 0) {
      batch.mesh.visible = false;
      return;
    }

    batch.mesh.visible = true;
    batch.mesh.instanceMatrix.needsUpdate = true;
    if (batch.mesh.instanceColor) batch.mesh.instanceColor.needsUpdate = true;
    if (batch.alphaAttr) batch.alphaAttr.needsUpdate = true;
  };

  return {
    setFocus(px, pz) {
      focusX = px;
      focusZ = pz;
      hasFocus = true;
    },

    setGraphicsPreset(presetId) {
      const cfg = getGraphicsConfig(presetId);
      densityScale = cfg.particleScale;
      sparks.maxActive = Math.min(sparks.capacity, cfg.maxParticlesSparks);
      dust.maxActive = Math.min(dust.capacity, cfg.maxParticlesDust);
      if (sparks.activeCount > sparks.maxActive) {
        sparks.activeCount = sparks.maxActive;
        sparks.mesh.count = sparks.activeCount;
      }
      if (dust.activeCount > dust.maxActive) {
        dust.activeCount = dust.maxActive;
        dust.mesh.count = dust.activeCount;
      }
      const dist = cfg.id === 'low' ? 46 : cfg.id === 'high' ? 84 : 64;
      cullDistSq = dist * dist;
      const expDist = dist * 1.4;
      explosionCullDistSq = expDist * expDist;
    },

    emitMuzzleSparks(x, y, z, yaw, colorHex = 0xfef08a) {
      if (!isInRange(x, z)) return;
      const count = scaledCount(5);
      const dirX = Math.sin(yaw);
      const dirZ = Math.cos(yaw);
      for (let i = 0; i < count; i += 1) {
        const spd = 6 + Math.random() * 7;
        const spread = (Math.random() - 0.5) * 0.8;
        const syaw = yaw + spread;
        spawnInBatch(
          sparks,
          x + dirX * 0.1,
          y,
          z + dirZ * 0.1,
          Math.sin(syaw) * spd,
          (Math.random() - 0.3) * 2.5,
          Math.cos(syaw) * spd,
          0.14 + Math.random() * 0.08,
          0.32,
          0.08,
          0.95,
          colorHex,
          4.0,
          7.0
        );
      }
    },

    emitImpactSparks(x, y, z, isActorHit = false, colorHex = 0xfde047) {
      if (!isInRange(x, z)) return;
      const count = scaledCount(isActorHit ? 8 : 6);
      for (let i = 0; i < count; i += 1) {
        const ang = Math.random() * Math.PI * 2;
        const spd = 3.2 + Math.random() * 5.2;
        spawnInBatch(
          sparks,
          x,
          y,
          z,
          Math.cos(ang) * spd,
          2.2 + Math.random() * 4.0,
          Math.sin(ang) * spd,
          0.22 + Math.random() * 0.14,
          isActorHit ? 0.36 : 0.28,
          0.06,
          0.95,
          isActorHit ? 0xfca5a5 : colorHex,
          12.0,
          4.0
        );
      }
      if (!isActorHit) {
        const dustCount = scaledCount(3);
        for (let i = 0; i < dustCount; i += 1) {
          const ang = Math.random() * Math.PI * 2;
          const spd = 1.2 + Math.random() * 2.4;
          spawnInBatch(
            dust,
            x,
            y,
            z,
            Math.cos(ang) * spd,
            1.4 + Math.random() * 1.8,
            Math.sin(ang) * spd,
            0.34 + Math.random() * 0.14,
            0.42,
            0.98,
            0.52,
            0xd6d3d1,
            2.0,
            4.5
          );
        }
      }
    },

    emitExplosion(x, y, z) {
      if (!isInRange(x, z, explosionCullDistSq)) return;
      const fireCount = scaledCount(26);
      for (let i = 0; i < fireCount; i += 1) {
        const ang = Math.random() * Math.PI * 2;
        const spd = 5.0 + Math.random() * 11.0;
        const col = i % 3 === 0 ? 0xfef08a : i % 3 === 1 ? 0xfb923c : 0xef4444;
        spawnInBatch(
          sparks,
          x + (Math.random() - 0.5) * 0.8,
          y + 0.45,
          z + (Math.random() - 0.5) * 0.8,
          Math.cos(ang) * spd,
          4.5 + Math.random() * 7.5,
          Math.sin(ang) * spd,
          0.38 + Math.random() * 0.22,
          0.88,
          0.18,
          1.0,
          col,
          14.0,
          3.2
        );
      }

      const smokeCount = scaledCount(16);
      for (let i = 0; i < smokeCount; i += 1) {
        const ang = Math.random() * Math.PI * 2;
        const spd = 2.0 + Math.random() * 5.0;
        const col = i % 2 === 0 ? 0x64748b : 0x94a3b8;
        spawnInBatch(
          dust,
          x + (Math.random() - 0.5) * 1.1,
          y + 0.5,
          z + (Math.random() - 0.5) * 1.1,
          Math.cos(ang) * spd,
          2.6 + Math.random() * 3.8,
          Math.sin(ang) * spd,
          0.7 + Math.random() * 0.35,
          0.95,
          2.25,
          0.66,
          col,
          -0.6,
          2.6
        );
      }
    },

    emitLandingDust(x, y, z) {
      if (!isInRange(x, z)) return;
      const count = scaledCount(12);
      for (let i = 0; i < count; i += 1) {
        const ang = (i / count) * Math.PI * 2 + Math.random() * 0.4;
        const spd = 2.8 + Math.random() * 2.4;
        spawnInBatch(
          dust,
          x + Math.cos(ang) * 0.35,
          y + 0.25,
          z + Math.sin(ang) * 0.35,
          Math.cos(ang) * spd,
          0.9 + Math.random() * 1.1,
          Math.sin(ang) * spd,
          0.45 + Math.random() * 0.2,
          0.56,
          1.25,
          0.56,
          0xd6d3c4,
          1.2,
          4.2
        );
      }
    },

    emitLootSparkle(x, y, z, colorHex = 0x38bdf8) {
      if (!isInRange(x, z)) return;
      const count = scaledCount(10);
      for (let i = 0; i < count; i += 1) {
        const ang = (i / count) * Math.PI * 2;
        const spd = 1.6 + Math.random() * 2.0;
        spawnInBatch(
          sparks,
          x + Math.cos(ang) * 0.25,
          y + 0.45,
          z + Math.sin(ang) * 0.25,
          Math.cos(ang) * spd,
          2.4 + Math.random() * 2.2,
          Math.sin(ang) * spd,
          0.38 + Math.random() * 0.14,
          0.42,
          0.1,
          0.95,
          colorHex,
          2.5,
          3.4
        );
      }
    },

    update(dt) {
      updateBatch(sparks, dt);
      updateBatch(dust, dt);
    },

    dispose() {
      scene.remove(sparks.mesh);
      scene.remove(dust.mesh);
      sparks.mesh.dispose();
      sparks.geo.dispose();
      sparks.mat.dispose();
      dust.mesh.dispose();
      dust.geo.dispose();
      dust.mat.dispose();
    },
  };
}
