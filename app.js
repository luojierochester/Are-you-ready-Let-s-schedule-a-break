/**
 * 《齐了么》小程序全局入口
 * - 使用 2025-2026 细分设备 API（wx.getWindowInfo / wx.getDeviceInfo / wx.getAppBaseInfo）
 * - 严禁使用已废弃的 wx.getSystemInfoSync
 * - 自动初始化双模 CRDT Repository（已配置云环境自动联机，否则平滑进入本地演示模式）
 */

const repoModule = require('./services/repository');
const envConfig = require('./config/env');

function computeNavMetrics() {
  let windowInfo = null;
  let menuRect = null;
  let deviceInfo = null;

  try {
    if (typeof wx.getWindowInfo === 'function') {
      windowInfo = wx.getWindowInfo();
    }
  } catch (e) {
    windowInfo = null;
  }

  try {
    if (typeof wx.getMenuButtonBoundingClientRect === 'function') {
      menuRect = wx.getMenuButtonBoundingClientRect();
    }
  } catch (e) {
    menuRect = null;
  }

  try {
    if (typeof wx.getDeviceInfo === 'function') {
      deviceInfo = wx.getDeviceInfo();
    }
  } catch (e) {
    deviceInfo = null;
  }

  const windowWidth = (windowInfo && windowInfo.windowWidth) || 390;
  const windowHeight = (windowInfo && windowInfo.windowHeight) || 844;
  const screenHeight = (windowInfo && windowInfo.screenHeight) || windowHeight;
  const pixelRatio = (windowInfo && windowInfo.pixelRatio) || 2;
  const statusBarHeight = (windowInfo && typeof windowInfo.statusBarHeight === 'number' && windowInfo.statusBarHeight > 0)
    ? windowInfo.statusBarHeight
    : 44;

  const hasValidMenu = Boolean(
    menuRect &&
    typeof menuRect.top === 'number' &&
    menuRect.top > 0 &&
    typeof menuRect.height === 'number' &&
    menuRect.height > 0
  );

  const capsuleTop = hasValidMenu ? menuRect.top : (statusBarHeight + 6);
  const capsuleHeight = hasValidMenu ? menuRect.height : 32;
  const capsuleWidth = hasValidMenu && menuRect.width > 0 ? menuRect.width : 87;
  const capsuleRight = hasValidMenu && menuRect.right > 0 ? menuRect.right : (windowWidth - 12);
  const capsuleRightGap = Math.max(8, windowWidth - capsuleRight);

  const navBarHeight = hasValidMenu
    ? Math.max(40, (capsuleTop - statusBarHeight) * 2 + capsuleHeight)
    : 44;
  const navTotalHeight = statusBarHeight + navBarHeight;

  let safeBottom = 0;
  if (windowInfo && windowInfo.safeArea && typeof windowInfo.safeArea.bottom === 'number') {
    safeBottom = Math.max(0, screenHeight - windowInfo.safeArea.bottom);
  } else if (statusBarHeight >= 40) {
    safeBottom = 34;
  }

  const platform = (deviceInfo && deviceInfo.platform) ? String(deviceInfo.platform).toLowerCase() : 'ios';

  return {
    windowWidth,
    windowHeight,
    screenHeight,
    pixelRatio,
    statusBarHeight,
    navBarHeight,
    navTotalHeight,
    capsuleTop,
    capsuleHeight,
    capsuleWidth,
    capsuleRightGap,
    safeBottom,
    platform
  };
}

App({
  globalData: {
    navMetrics: null,
    repo: null,
    lastHapticAt: 0
  },

  onLaunch() {
    this.globalData.navMetrics = computeNavMetrics();
    this.globalData.repo = repoModule.getRepository();
  },

  getNavMetrics() {
    if (!this.globalData.navMetrics) {
      this.globalData.navMetrics = computeNavMetrics();
    }
    return this.globalData.navMetrics;
  },

  getRepo() {
    if (!this.globalData.repo) {
      this.globalData.repo = repoModule.getRepository();
    }
    return this.globalData.repo;
  },

  getModeInfo() {
    const repo = this.getRepo();
    const diag = (repo && typeof repo.getCloudDiagnostics === 'function')
      ? repo.getCloudDiagnostics()
      : null;
    const isCloud = Boolean(repo && repo.mode === 'cloud' && !repo.degraded);
    const watchMode = (diag && diag.watchMode) || (isCloud ? 'realtime' : 'local');
    let label = '离线本地';
    if (isCloud) {
      label = watchMode === 'cloud_poll' ? '自动刷新' : '实时同步';
    }
    return {
      mode: isCloud ? 'cloud' : 'local',
      isCloud,
      isLocal: !isCloud,
      watchMode,
      label,
      envId: (diag && diag.envId) || String(envConfig.CLOUD_ENV_ID || '').trim(),
      hasEnvId: Boolean(envConfig.CLOUD_ENV_ID && String(envConfig.CLOUD_ENV_ID).trim()),
      degradeReason: (repo && repo.degradeReason) ? String(repo.degradeReason) : '',
      lastErrorCode: (diag && diag.lastErrorCode) || '',
      lastErrorMsg: (diag && diag.lastErrorMsg) || '',
      lastErrorAt: (diag && diag.lastErrorAt) || 0
    };
  },

  /**
   * 节流轻触反馈（严格 >= 60ms 节流，兼容所有机型不报错）
   */
  triggerLightHaptic(minIntervalMs) {
    const gap = typeof minIntervalMs === 'number' ? minIntervalMs : 65;
    const now = Date.now();
    if (now - this.globalData.lastHapticAt < gap) return;
    this.globalData.lastHapticAt = now;
    try {
      if (typeof wx.vibrateShort === 'function') {
        wx.vibrateShort({ type: 'light' });
      }
    } catch (e) {
      // 忽略模拟器或不支持震动的设备
    }
  }
});
