export const GRAPHICS_LEVELS = ['low', 'medium', 'high'];

export const GRAPHICS_PRESETS = {
  low: {
    id: 'low',
    label: 'Low',
    modelDetail: 'low',
    antialias: false,
    textureAnisotropy: 1,
    toonSteps: 2,
    characterOutlines: false,
    propOutlines: false,
    shadows: false,
    shadowMapSize: 0,
    mobileShadowMapSize: 0,
    shadowDistance: 0,
    shadowUpdateInterval: 0,
    shadowType: 'basic',
    shadowRadius: 1.0,
    buildingShadowDist: 0,
    treeShadowDist: 0,
    propShadowDist: 0,
    rockShadows: false,
    botShadows: false,
    maxBotShadows: 0,
    botShadowDist: 0,
    iblEnabled: false,
    envMapIntensity: 0,
    toneMappingExposure: 1.08,
    maxPixelRatio: 0.9,
    mobileMaxPixelRatio: 0.9,
    bloom: false,
    treeSway: false,
    simpleWater: true,
    cloudShadows: false,
    drawDistanceScale: 0.72,
    cameraFar: 240,
    natureCullDist: 56,
    grassCullDist: 20,
    grassDensity: 0.28,
    smallPropCullDist: 28,
    propCullDist: 44,
    lootCullDist: 32,
    botCullDist: 52,
    botAirCullDist: 90,
    characterNearLodDist: 10,
    characterMidLodDist: 18,
    terrainHighDist: 0,
    natureNearDist: 0,
    propNearDist: 0,
    buildingDetail: 'low',
    grassTuftDetail: 'low',
    particleScale: 0.38,
    maxParticlesSparks: 40,
    maxParticlesDust: 24,
  },
  medium: {
    id: 'medium',
    label: 'Medium',
    modelDetail: 'medium',
    antialias: true,
    textureAnisotropy: 4,
    toonSteps: 4,
    characterOutlines: true,
    propOutlines: false,
    shadows: true,
    shadowMapSize: 1024,
    mobileShadowMapSize: 512,
    shadowDistance: 20,
    shadowUpdateInterval: 3,
    shadowType: 'pcf',
    shadowRadius: 1.0,
    buildingShadowDist: 42,
    treeShadowDist: 22,
    propShadowDist: 22,
    rockShadows: false,
    botShadows: true,
    maxBotShadows: 2,
    botShadowDist: 14,
    iblEnabled: true,
    envMapIntensity: 0.44,
    toneMappingExposure: 1.05,
    maxPixelRatio: 1.35,
    mobileMaxPixelRatio: 1.0,
    bloom: false,
    treeSway: true,
    simpleWater: false,
    cloudShadows: true,
    drawDistanceScale: 0.86,
    cameraFar: 330,
    natureCullDist: 78,
    grassCullDist: 34,
    grassDensity: 0.56,
    smallPropCullDist: 40,
    propCullDist: 60,
    lootCullDist: 48,
    botCullDist: 80,
    botAirCullDist: 124,
    characterNearLodDist: 18,
    characterMidLodDist: 32,
    terrainHighDist: 80,
    natureNearDist: 42,
    propNearDist: 36,
    buildingDetail: 'high',
    grassTuftDetail: 'high',
    particleScale: 0.65,
    maxParticlesSparks: 90,
    maxParticlesDust: 56,
  },
  high: {
    id: 'high',
    label: 'High',
    modelDetail: 'high',
    antialias: true,
    textureAnisotropy: 8,
    toonSteps: 4,
    characterOutlines: true,
    propOutlines: false,
    shadows: true,
    shadowMapSize: 2048,
    mobileShadowMapSize: 1024,
    shadowDistance: 28,
    shadowUpdateInterval: 2,
    shadowType: 'pcfSoft',
    shadowRadius: 1.6,
    buildingShadowDist: 62,
    treeShadowDist: 34,
    propShadowDist: 34,
    rockShadows: true,
    botShadows: true,
    maxBotShadows: 3,
    botShadowDist: 18,
    iblEnabled: true,
    envMapIntensity: 0.62,
    toneMappingExposure: 1.04,
    maxPixelRatio: 2.0,
    mobileMaxPixelRatio: 1.25,
    bloom: false,
    treeSway: true,
    simpleWater: false,
    cloudShadows: true,
    drawDistanceScale: 0.98,
    cameraFar: 420,
    natureCullDist: 98,
    grassCullDist: 48,
    grassDensity: 1.0,
    smallPropCullDist: 52,
    propCullDist: 76,
    lootCullDist: 62,
    botCullDist: 98,
    botAirCullDist: 150,
    characterNearLodDist: 22,
    characterMidLodDist: 42,
    terrainHighDist: 110,
    natureNearDist: 58,
    propNearDist: 50,
    buildingDetail: 'high',
    grassTuftDetail: 'high',
    particleScale: 0.9,
    maxParticlesSparks: 140,
    maxParticlesDust: 90,
  },
};

/**
 * Normalizes a graphics preset key safely.
 * @param {string | undefined | null} level
 * @returns {'low' | 'medium' | 'high'}
 */
export function normalizeGraphicsLevel(level) {
  if (level === 'low' || level === 'medium' || level === 'high') {
    return level;
  }
  return 'medium';
}

/**
 * Returns the full preset configuration for a given graphics level.
 * @param {string | undefined | null} level
 */
export function getGraphicsConfig(level) {
  return GRAPHICS_PRESETS[normalizeGraphicsLevel(level)];
}

/**
 * Auto-detects a sensible default graphics preset based on device GPU/memory/pointer traits.
 * @param {{ isSoftwareGl?: boolean, isMobileDevice?: boolean }} [hints]
 * @returns {'low' | 'medium' | 'high'}
 */
export function detectDefaultGraphicsPreset({ isSoftwareGl = false, isMobileDevice = false } = {}) {
  if (isSoftwareGl) return 'low';

  if (typeof navigator !== 'undefined') {
    const cores = navigator.hardwareConcurrency || 4;
    const mem = /** @type {Navigator & { deviceMemory?: number }} */ (navigator).deviceMemory || 4;
    if (mem <= 2 || cores <= 2) {
      return 'low';
    }
    if (isMobileDevice) {
      return mem >= 6 && cores >= 6 ? 'medium' : 'medium';
    }
    if (cores >= 4 && mem >= 4) {
      return 'high';
    }
  }

  return isMobileDevice ? 'medium' : 'high';
}
