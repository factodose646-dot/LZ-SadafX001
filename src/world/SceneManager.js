import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { getGraphicsConfig } from '../data/graphicsConfig.js';
import { getCloudShadowTexture } from '../utils/TextureFactory.js';
import { getTerrainHeight } from './terrain.js';

/**
 * Builds a unified 3D multi-lobe cumulus cloud cluster geometry normalized roughly to [-1, 1] XZ
 * with baked sunlit top-to-cool-underside vertex colors (single draw call via InstancedMesh).
 * @returns {THREE.BufferGeometry}
 */
function buildCumulusCloudGeometry() {
  const lobes = [
    { x: 0.0, y: 0.14, z: 0.0, sx: 0.44, sy: 0.34, sz: 0.36 },
    { x: -0.34, y: 0.02, z: 0.06, sx: 0.33, sy: 0.25, sz: 0.28 },
    { x: 0.35, y: 0.04, z: -0.04, sx: 0.32, sy: 0.24, sz: 0.27 },
    { x: -0.14, y: 0.18, z: -0.22, sx: 0.28, sy: 0.25, sz: 0.26 },
    { x: 0.18, y: 0.16, z: 0.22, sx: 0.29, sy: 0.24, sz: 0.26 },
    { x: -0.56, y: -0.06, z: -0.04, sx: 0.22, sy: 0.17, sz: 0.20 },
    { x: 0.56, y: -0.05, z: 0.05, sx: 0.23, sy: 0.17, sz: 0.20 },
  ];

  const parts = [];
  const topColor = new THREE.Color(0xfffefb);
  const midColor = new THREE.Color(0xeef6ff);
  const botColor = new THREE.Color(0xc2d8ee);
  const tmpColor = new THREE.Color();

  for (let i = 0; i < lobes.length; i += 1) {
    const l = lobes[i];
    const puff = new THREE.IcosahedronGeometry(1, 1);
    const nonIdx = puff.toNonIndexed();
    puff.dispose();
    nonIdx.deleteAttribute('uv');
    nonIdx.scale(l.sx, l.sy, l.sz);
    nonIdx.translate(l.x, l.y, l.z);

    const pos = nonIdx.attributes.position;
    const cols = new Float32Array(pos.count * 3);
    for (let v = 0; v < pos.count; v += 1) {
      const py = pos.getY(v);
      // Flatten cloud underside subtly like real cumulus bases
      if (py < -0.12) {
        pos.setY(v, -0.12 + (py + 0.12) * 0.35);
      }
      const hNorm = Math.max(0, Math.min(1, (pos.getY(v) + 0.22) / 0.68));
      if (hNorm < 0.45) {
        tmpColor.lerpColors(botColor, midColor, hNorm / 0.45);
      } else {
        tmpColor.lerpColors(midColor, topColor, (hNorm - 0.45) / 0.55);
      }
      cols[v * 3] = tmpColor.r;
      cols[v * 3 + 1] = tmpColor.g;
      cols[v * 3 + 2] = tmpColor.b;
    }
    nonIdx.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    nonIdx.computeVertexNormals();
    parts.push(nonIdx);
  }

  const merged = mergeGeometries(parts, false);
  for (let i = 0; i < parts.length; i += 1) {
    parts[i].dispose();
  }
  return merged;
}

/**
 * Builds a lightweight procedural outdoor hemisphere + horizon + warm sun dome
 * for PMREMGenerator so outdoor metals, glass, and armor reflect sky, horizon haze,
 * sun highlight, and olive earth rather than an indoor white-box studio.
 */
function buildOutdoorEnvScene({ skyTop, skyBottom, horizonColor, groundColor, sunDir }) {
  const envScene = new THREE.Scene();
  const geo = new THREE.SphereGeometry(12, 16, 10);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uSkyTop: { value: skyTop.clone() },
      uSkyMid: { value: skyBottom.clone() },
      uHorizon: { value: horizonColor.clone() },
      uGround: { value: groundColor.clone() },
      uSunDir: { value: sunDir.clone() },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSkyTop;
      uniform vec3 uSkyMid;
      uniform vec3 uHorizon;
      uniform vec3 uGround;
      uniform vec3 uSunDir;
      varying vec3 vDir;

      void main() {
        vec3 d = normalize(vDir);
        float y = d.y;
        vec3 sky = mix(uHorizon, uSkyMid, smoothstep(0.0, 0.30, max(y, 0.0)));
        sky = mix(sky, uSkyTop, smoothstep(0.28, 0.88, max(y, 0.0)));
        vec3 col = mix(uGround, sky, smoothstep(-0.14, 0.05, y));

        float sDot = max(dot(d, uSunDir), 0.0001);
        float sunGlow = pow(sDot, 22.0) * 0.55 + smoothstep(0.985, 0.996, sDot) * 2.4;
        col += vec3(1.0, 0.93, 0.78) * sunGlow * smoothstep(-0.05, 0.05, y);

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const dome = new THREE.Mesh(geo, mat);
  envScene.add(dome);
  return {
    envScene,
    dispose() {
      envScene.clear();
      geo.dispose();
      mat.dispose();
    },
  };
}

/**
 * Sets up the realistic military outdoor Scene, procedural outdoor sky/ground IBL environment,
 * natural daylight gradient sky dome with atmospheric horizon & sun disc/glow,
 * soft drifting cumulus sprite clouds + optional cloud shadows (Med/High),
 * linear fog matched to sky & water, cool HemisphereLight bounce, and warm directional sunlight.
 *
 * @param {THREE.WebGLRenderer} renderer
 * @param {boolean} isSoftwareGl
 * @param {boolean} [isMobileDevice=false]
 */
export function createSceneManager(renderer, isSoftwareGl, isMobileDevice = false) {
  const scene = new THREE.Scene();

  // Shared horizon color across background, linear fog, water, and sky dome base
  const horizonColor = new THREE.Color(0xb2d7ec);
  scene.background = horizonColor;
  scene.fog = new THREE.Fog(horizonColor, 92, 242);

  // Lazy-initialized procedural outdoor PMREM reflections (built only on Medium/High presets)
  /** @type {THREE.WebGLRenderTarget | null} */
  let envTarget = null;
  scene.environment = null;
  scene.environmentIntensity = 0;

  const activeSkyTop = new THREE.Color(0x1e60b8);
  const activeSkyMid = new THREE.Color(0x5ca6dc);
  const activeGroundColor = new THREE.Color(0x4d593c);

  const sunOffset = new THREE.Vector3(24, 34, 18);
  const sunLength = 48;
  sunOffset.normalize().multiplyScalar(sunLength);
  const sunDir = sunOffset.clone().normalize();

  const rebuildOutdoorEnvTarget = () => {
    if (envTarget) {
      envTarget.dispose();
      envTarget = null;
    }
    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const outdoor = buildOutdoorEnvScene({
      skyTop: activeSkyTop,
      skyBottom: activeSkyMid,
      horizonColor,
      groundColor: activeGroundColor,
      sunDir,
    });
    envTarget = pmremGenerator.fromScene(outdoor.envScene, 0.03);
    outdoor.dispose();
    pmremGenerator.dispose();
  };

  // Sky dome radius 180 stays safely inside minimum cameraFar (240 on Low) and draws first with depth disabled
  const skyGeo = new THREE.SphereGeometry(180, 16, 12);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthTest: false,
    depthWrite: false,
    fog: false,
    uniforms: {
      uTopColor: { value: activeSkyTop.clone() },
      uMidColor: { value: activeSkyMid.clone() },
      uHorizonColor: { value: horizonColor.clone() },
      uWarmHorizon: { value: new THREE.Color(0xffe9c8) },
      uSunDir: { value: sunDir.clone() },
    },
    vertexShader: /* glsl */ `
      varying vec3 vLocalDir;
      void main() {
        vLocalDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uTopColor;
      uniform vec3 uMidColor;
      uniform vec3 uHorizonColor;
      uniform vec3 uWarmHorizon;
      uniform vec3 uSunDir;
      varying vec3 vLocalDir;

      void main() {
        vec3 dir = normalize(vLocalDir);
        float h = clamp(dir.y, 0.0, 1.0);

        // Zenith sky -> clear mid blue -> atmospheric horizon haze
        vec3 col = mix(uHorizonColor, uMidColor, smoothstep(0.0, 0.28, h));
        col = mix(col, uTopColor, smoothstep(0.24, 0.84, h));
        col = mix(uHorizonColor, col, smoothstep(0.0, 0.12, h));

        // Clamp dot away from 0.0 so GLSL pow(0.0, y) never produces NaN/white wedges
        float sunDot = max(dot(dir, uSunDir), 0.0001);
        float horizonMask = (1.0 - smoothstep(0.0, 0.42, h)) * smoothstep(-0.18, 0.04, dir.y);
        float horizonGlow = horizonMask * (sunDot * sunDot);
        col = mix(col, uWarmHorizon, horizonGlow * 0.42);

        float upperMask = smoothstep(-0.04, 0.04, dir.y);
        float sunHalo = (pow(sunDot, 12.0) * 0.30 + pow(sunDot, 72.0) * 0.48) * upperMask;
        float sunDisc = smoothstep(0.9966, 0.9989, sunDot) * upperMask;
        col += vec3(1.0, 0.91, 0.72) * sunHalo + vec3(1.14, 1.06, 0.88) * sunDisc;

        // Below horizon seamlessly blends into fog/horizon color behind distant water
        col = mix(uHorizonColor, col, smoothstep(-0.12, 0.02, dir.y));

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const skyDome = new THREE.Mesh(skyGeo, skyMat);
  skyDome.frustumCulled = false;
  skyDome.renderOrder = -100;
  scene.add(skyDome);

  // Sky-to-earth bounce fill + directional sunlight (single shadow map)
  const hemiLight = new THREE.HemisphereLight(0x8cc8f2, 0x4d593c, 0.88);
  hemiLight.position.set(0, 50, 0);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xfff0d2, 2.15);
  sunLight.position.copy(sunOffset);
  sunLight.castShadow = true;

  let currentShadowMapSize = isSoftwareGl || isMobileDevice ? 512 : 1024;
  sunLight.shadow.mapSize.set(currentShadowMapSize, currentShadowMapSize);

  let shadowExtent = 20;
  sunLight.shadow.camera.left = -shadowExtent;
  sunLight.shadow.camera.right = shadowExtent;
  sunLight.shadow.camera.top = shadowExtent;
  sunLight.shadow.camera.bottom = -shadowExtent;
  sunLight.shadow.camera.near = 4;
  sunLight.shadow.camera.far = 84;
  sunLight.shadow.bias = -0.00035;
  sunLight.shadow.normalBias = 0.024;
  sunLight.shadow.radius = 1.4;

  scene.add(sunLight);
  scene.add(sunLight.target);

  let shadowTexelSize = (shadowExtent * 2) / currentShadowMapSize;
  let prevSnappedX = Infinity;
  let prevSnappedZ = Infinity;
  let shadowDirty = true;

  // True 3D volumetric cumulus cloud clusters (single InstancedMesh draw call)
  const cloudGeo = buildCumulusCloudGeometry();
  const cloudMat = new THREE.MeshLambertMaterial({
    color: 0xffffff,
    vertexColors: true,
    fog: true,
    transparent: true,
    opacity: 0.94,
  });

  const cloudShadowGeo = new THREE.PlaneGeometry(34, 24);
  cloudShadowGeo.rotateX(-Math.PI / 2);
  const cloudShadowMat = new THREE.MeshBasicMaterial({
    map: getCloudShadowTexture(),
    transparent: true,
    opacity: 0.40,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });

  const cloudShadowGroup = new THREE.Group();

  const cloudSpecs = [
    { x: -135, y: 74, z: -105, sx: 42, sy: 16, sz: 28, rotY: 0.25, speed: 1.6 },
    { x: -45, y: 80, z: -150, sx: 48, sy: 18, sz: 32, rotY: -0.45, speed: 1.35 },
    { x: 60, y: 72, z: -85, sx: 40, sy: 15, sz: 26, rotY: 0.72, speed: 1.85 },
    { x: 145, y: 82, z: -20, sx: 46, sy: 17, sz: 30, rotY: -0.18, speed: 1.45 },
    { x: -105, y: 76, z: 40, sx: 44, sy: 16, sz: 29, rotY: 1.05, speed: 1.75 },
    { x: 18, y: 84, z: 28, sx: 50, sy: 19, sz: 34, rotY: -0.82, speed: 1.25 },
    { x: 118, y: 74, z: 105, sx: 42, sy: 15, sz: 28, rotY: 0.44, speed: 1.65 },
    { x: -60, y: 79, z: 138, sx: 46, sy: 17, sz: 31, rotY: -1.15, speed: 1.4 },
  ];

  const cloudInstMesh = new THREE.InstancedMesh(cloudGeo, cloudMat, cloudSpecs.length);
  cloudInstMesh.frustumCulled = false;
  cloudInstMesh.castShadow = false;
  cloudInstMesh.receiveShadow = false;
  cloudInstMesh.renderOrder = -40;
  scene.add(cloudInstMesh, cloudShadowGroup);

  const cloudDummy = new THREE.Object3D();
  const zeroCloudMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  const clouds = [];
  for (let i = 0; i < cloudSpecs.length; i += 1) {
    const spec = cloudSpecs[i];
    cloudDummy.position.set(spec.x, spec.y, spec.z);
    cloudDummy.rotation.set(0, spec.rotY, 0);
    cloudDummy.scale.set(spec.sx * 0.5, spec.sy * 0.5, spec.sz * 0.5);
    cloudDummy.updateMatrix();
    cloudInstMesh.setMatrixAt(i, cloudDummy.matrix);

    const sMesh = new THREE.Mesh(cloudShadowGeo, cloudShadowMat);
    sMesh.scale.set(spec.sx / 42, 1, spec.sz / 26);
    sMesh.renderOrder = 2;
    cloudShadowGroup.add(sMesh);

    clouds.push({
      index: i,
      shadowMesh: sMesh,
      baseX: spec.x,
      y: spec.y,
      z: spec.z,
      sx: spec.sx * 0.5,
      sy: spec.sy * 0.5,
      sz: spec.sz * 0.5,
      rotY: spec.rotY,
      scaleMul: 1,
      visible: true,
      speed: spec.speed,
      lowKeep: i < 4,
    });
  }
  cloudInstMesh.instanceMatrix.needsUpdate = true;

  let cloudShadowsEnabled = true;
  let drawDistanceScale = 1.0;
  let appliedPresetId = null;

  let baseHemiIntensity = 0.88;
  let baseSunIntensity = 2.15;
  let fogBaseNear = 92;
  let fogBaseFar = 242;
  let cloudWrapSpan = 490;
  let cloudWrapHalf = 245;
  let cloudSpreadScale = 1.0;
  let cloudAltBase = 92;
  let hasWaterFloor = true;

  return {
    scene,
    sunLight,
    hemiLight,
    horizonColor,
    sunDir,

    /**
     * Returns true when the shadow frustum moved by >= 1 shadow texel since last consume.
     * Used to refresh throttled shadow maps cleanly right on frustum shifts.
     * @returns {boolean}
     */
    consumeShadowDirty() {
      const dirty = shadowDirty;
      shadowDirty = false;
      return dirty;
    },

    /**
     * Applies sky gradient, fog colors/distances, lighting palette, and cloud spread from active map config.
     * @param {object} mapConfig
     */
    applyMapEnvironment(mapConfig) {
      const env = mapConfig?.environment;
      if (!env) return;

      hasWaterFloor = mapConfig.hasWater !== false;

      horizonColor.setHex(env.fogColor ?? env.skyHorizon ?? 0xb2d7ec);
      scene.background = horizonColor;
      scene.fog.color.copy(horizonColor);

      activeSkyTop.setHex(env.skyTop ?? 0x1e60b8);
      activeSkyMid.setHex(env.skyBottom ?? env.skyTop ?? 0x5ca6dc);
      activeGroundColor.setHex(env.hemiGround ?? 0x4d593c);

      skyMat.uniforms.uTopColor.value.copy(activeSkyTop);
      skyMat.uniforms.uMidColor.value.copy(activeSkyMid);
      skyMat.uniforms.uHorizonColor.value.copy(horizonColor);
      skyMat.uniforms.uWarmHorizon.value.setHex(env.warmHorizon ?? 0xffe9c8);

      if (Array.isArray(env.sunPos) && env.sunPos.length === 3) {
        const sLen = Math.hypot(env.sunPos[0], env.sunPos[1], env.sunPos[2]) || 1;
        const scale = sunLength / sLen;
        sunOffset.set(env.sunPos[0] * scale, env.sunPos[1] * scale, env.sunPos[2] * scale);
        sunDir.copy(sunOffset).normalize();
        skyMat.uniforms.uSunDir.value.copy(sunDir);
      }

      hemiLight.color.setHex(env.hemiSky ?? 0x8cc8f2);
      hemiLight.groundColor.copy(activeGroundColor);
      baseHemiIntensity = env.hemiIntensity ?? 0.88;

      sunLight.color.setHex(env.sunColor ?? 0xfff0d2);
      baseSunIntensity = env.sunIntensity ?? 2.15;

      fogBaseNear = env.fogNear ?? 92;
      fogBaseFar = env.fogFar ?? 242;

      const targetSpread = env.cloudSpread ?? 220;
      cloudSpreadScale = targetSpread / 220;
      cloudAltBase = env.cloudAlt ?? 92;
      cloudWrapHalf = env.cloudWrap ?? 245;
      cloudWrapSpan = cloudWrapHalf * 2;

      for (let i = 0; i < clouds.length; i += 1) {
        const spec = cloudSpecs[i];
        clouds[i].baseX = spec.x * cloudSpreadScale;
        clouds[i].y = cloudAltBase + (spec.y - 78) * 0.6;
        clouds[i].z = spec.z * cloudSpreadScale;
        clouds[i].scaleMul = Math.max(0.65, cloudSpreadScale);
      }

      const isLow = appliedPresetId === 'low';
      hemiLight.intensity = isLow ? baseHemiIntensity * 1.18 : baseHemiIntensity;
      sunLight.intensity = isLow ? baseSunIntensity * 1.05 : baseSunIntensity;

      if (envTarget) {
        rebuildOutdoorEnvTarget();
        const cfg = getGraphicsConfig(appliedPresetId || 'medium');
        const useIbl = Boolean(cfg.iblEnabled !== false && !isSoftwareGl);
        scene.environment = useIbl && envTarget ? envTarget.texture : null;
      }
      shadowDirty = true;
    },

    /**
     * Applies Low / Medium / High shadow casting, shadow frustum & resolution,
     * outdoor IBL, draw distance, and cloud count/shadows.
     * @param {'low'|'medium'|'high'} presetId
     */
    applyGraphicsPreset(presetId) {
      const cfg = getGraphicsConfig(presetId);
      if (cfg.id === appliedPresetId) return;
      appliedPresetId = cfg.id;

      const isLow = cfg.id === 'low';
      const shadowsOn = Boolean(cfg.shadows && !isSoftwareGl);
      sunLight.castShadow = shadowsOn;
      drawDistanceScale = cfg.drawDistanceScale || 1.0;

      // Lazy-build procedural outdoor PMREM environment only when IBL is enabled
      const useIbl = Boolean(cfg.iblEnabled !== false && !isSoftwareGl);
      if (useIbl && !envTarget) {
        rebuildOutdoorEnvTarget();
      }
      scene.environment = useIbl && envTarget ? envTarget.texture : null;
      scene.environmentIntensity = useIbl ? (cfg.envMapIntensity ?? 0.5) : 0;
      hemiLight.intensity = isLow ? baseHemiIntensity * 1.18 : baseHemiIntensity;
      sunLight.intensity = isLow ? baseSunIntensity * 1.05 : baseSunIntensity;

      if (!shadowsOn) {
        if (sunLight.shadow.map) {
          sunLight.shadow.map.dispose();
          sunLight.shadow.map = null;
        }
        shadowExtent = 0;
      } else {
        shadowExtent = cfg.shadowDistance || 20;
        sunLight.shadow.camera.left = -shadowExtent;
        sunLight.shadow.camera.right = shadowExtent;
        sunLight.shadow.camera.top = shadowExtent;
        sunLight.shadow.camera.bottom = -shadowExtent;
        sunLight.shadow.camera.near = 4;
        sunLight.shadow.camera.far = 84;
        sunLight.shadow.camera.updateProjectionMatrix();

        sunLight.shadow.radius = cfg.shadowRadius ?? 1.4;
        sunLight.shadow.bias = -0.00035;
        sunLight.shadow.normalBias = cfg.id === 'high' ? 0.020 : 0.024;

        const targetSize = isMobileDevice
          ? (cfg.mobileShadowMapSize || cfg.shadowMapSize || 512)
          : (cfg.shadowMapSize || 1024);

        if (targetSize !== currentShadowMapSize || !sunLight.shadow.map) {
          currentShadowMapSize = targetSize;
          sunLight.shadow.mapSize.set(targetSize, targetSize);
          if (sunLight.shadow.map) {
            sunLight.shadow.map.dispose();
            sunLight.shadow.map = null;
          }
        }
        sunLight.shadow.needsUpdate = true;
        shadowTexelSize = (shadowExtent * 2) / Math.max(1, currentShadowMapSize);
      }

      prevSnappedX = Infinity;
      prevSnappedZ = Infinity;
      shadowDirty = true;

      for (let i = 0; i < clouds.length; i += 1) {
        const vis = !isLow || clouds[i].lowKeep;
        clouds[i].visible = vis;
        if (!vis) {
          cloudInstMesh.setMatrixAt(clouds[i].index, zeroCloudMatrix);
        }
        clouds[i].shadowMesh.visible = vis && Boolean(cfg.cloudShadows);
      }
      cloudInstMesh.instanceMatrix.needsUpdate = true;

      cloudShadowsEnabled = Boolean(cfg.cloudShadows);
      cloudShadowGroup.visible = cloudShadowsEnabled;
    },

    /**
     * Keeps texel-snapped directional shadow frustum & sky dome centered cleanly on camera/target,
     * animates drifting soft sprite clouds and cloud shadows, and clamps linear fog inside cameraFar.
     * @param {THREE.Vector3} targetPosition
     * @param {number} [elapsedTime=0]
     * @param {{ isGrounded?: boolean, yaw?: number, cameraPosition?: THREE.Vector3 | null, cameraFar?: number }} [cameraInfo]
     */
    updateTarget(targetPosition, elapsedTime = 0, cameraInfo = null) {
      const isGrounded = cameraInfo?.isGrounded ?? true;
      const camYaw = cameraInfo?.yaw ?? Math.PI;
      const camPos = cameraInfo?.cameraPosition || targetPosition;
      const activeCameraFar = cameraInfo?.cameraFar || 520;

      if (sunLight.castShadow && shadowTexelSize > 0) {
        const forwardLead = isGrounded ? (shadowExtent >= 24 ? 6.5 : 5.0) : 0;
        const focusX = targetPosition.x + Math.sin(camYaw) * forwardLead;
        const focusZ = targetPosition.z + Math.cos(camYaw) * forwardLead;

        const snappedX = Math.round(focusX / shadowTexelSize) * shadowTexelSize;
        const snappedZ = Math.round(focusZ / shadowTexelSize) * shadowTexelSize;

        if (
          Math.abs(snappedX - prevSnappedX) > 1e-4 ||
          Math.abs(snappedZ - prevSnappedZ) > 1e-4
        ) {
          prevSnappedX = snappedX;
          prevSnappedZ = snappedZ;
          shadowDirty = true;
        }

        const focusY = isGrounded ? Math.max(0, targetPosition.y - 1.0) : 0;
        sunLight.target.position.set(snappedX, focusY, snappedZ);
        sunLight.position.set(
          snappedX + sunOffset.x,
          focusY + sunOffset.y,
          snappedZ + sunOffset.z
        );
        sunLight.target.updateMatrixWorld();
      }

      // Center sky dome directly on camera.position so horizon & zenith never clip or skew
      skyDome.position.copy(camPos);

      const alt = Math.max(0, targetPosition.y - 4);
      const rawNear = (fogBaseNear + alt * 1.25) * drawDistanceScale;
      const rawFar = (fogBaseFar + alt * 1.85) * drawDistanceScale;
      const clampedFar = Math.min(rawFar, activeCameraFar * 0.94);
      const clampedNear = Math.min(rawNear, clampedFar * 0.52);
      scene.fog.near = clampedNear;
      scene.fog.far = clampedFar;

      // Drift 3D cumulus cloud clusters gently eastward and wrap seamlessly across active wrap range
      let cloudsUpdated = false;
      for (let i = 0; i < clouds.length; i += 1) {
        const c = clouds[i];
        if (!c.visible) continue;
        const rawX = c.baseX + elapsedTime * c.speed * cloudSpreadScale;
        const wrappedX = ((((rawX + cloudWrapHalf) % cloudWrapSpan) + cloudWrapSpan) % cloudWrapSpan) - cloudWrapHalf;
        const cz = c.z + Math.sin(elapsedTime * 0.12 + i) * 3.5;

        cloudDummy.position.set(wrappedX, c.y, cz);
        cloudDummy.rotation.set(0, c.rotY, 0);
        cloudDummy.scale.set(c.sx * c.scaleMul, c.sy * c.scaleMul, c.sz * c.scaleMul);
        cloudDummy.updateMatrix();
        cloudInstMesh.setMatrixAt(c.index, cloudDummy.matrix);
        cloudsUpdated = true;

        if (cloudShadowsEnabled) {
          const sx = wrappedX - 18 * cloudSpreadScale;
          const sz = cz - 14 * cloudSpreadScale;
          const rawH = getTerrainHeight(sx, sz);
          const groundH = hasWaterFloor ? Math.max(0.05, rawH) : rawH;
          c.shadowMesh.position.set(sx, groundH + 0.35, sz);
        }
      }
      if (cloudsUpdated) {
        cloudInstMesh.instanceMatrix.needsUpdate = true;
      }
    },

    dispose() {
      scene.clear();
      skyGeo.dispose();
      skyMat.dispose();
      cloudInstMesh.dispose();
      cloudGeo.dispose();
      cloudMat.dispose();
      cloudShadowGeo.dispose();
      cloudShadowMat.dispose();
      if (sunLight.shadow.map) {
        sunLight.shadow.map.dispose();
        sunLight.shadow.map = null;
      }
      if (envTarget) {
        envTarget.dispose();
        envTarget = null;
      }
    },
  };
}
