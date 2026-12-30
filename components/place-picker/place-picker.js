/**
 * components/place-picker
 * Apple Maps / Spotlight 风格高德搜地点弹层
 * - 支持 multi（多选）/ single（单选即回传）两种模式
 * - 400ms 防抖 + 请求序列号 _searchSeq 严格防乱序覆盖
 * - 内联城市切换（热门城市 + 任意县市手输 + 持久化）
 * - 智能手输兜底行（与当前结果及已选列表归一化判重）
 */

const amap = require('../../utils/amap');
const schulze = require('../../utils/schulze');
const envConfig = require('../../config/env');

const SEARCH_DEBOUNCE_MS = 400;

function triggerHaptic() {
  try {
    const app = typeof getApp === 'function' ? getApp() : null;
    if (app && typeof app.triggerLightHaptic === 'function') {
      app.triggerLightHaptic();
      return;
    }
    if (typeof wx !== 'undefined' && typeof wx.vibrateShort === 'function') {
      wx.vibrateShort({ type: 'light' });
    }
  } catch (e) {
    // 忽略不支持震动的环境
  }
}

function resolveIconType(category) {
  if (category === 'mall' || category === 'food' || category === 'fun') {
    return category;
  }
  return 'default';
}

function toSpotPayload(raw, fallbackIdx) {
  if (!raw || typeof raw !== 'object') return null;
  const cleanName = schulze.sanitizeSpotName(raw.name, envConfig.MAX_SPOT_NAME_LEN);
  const normKey = schulze.normalizeSpotKey(cleanName);
  if (!cleanName || !normKey) return null;

  const lat = typeof raw.latitude === 'number' && Number.isFinite(raw.latitude) ? raw.latitude : null;
  const lng = typeof raw.longitude === 'number' && Number.isFinite(raw.longitude) ? raw.longitude : null;
  const hasValidCoord = lat !== null && lng !== null && !(lat === 0 && lng === 0);

  return {
    id: raw.id ? String(raw.id) : ('spot_' + Date.now() + '_' + (fallbackIdx || 0)),
    name: cleanName,
    address: amap.asCleanString(raw.address),
    district: amap.asCleanString(raw.district),
    subAddress: amap.asCleanString(raw.subAddress),
    latitude: hasValidCoord ? lat : null,
    longitude: hasValidCoord ? lng : null,
    category: amap.asCleanString(raw.category)
  };
}

function isRealAmapId(id) {
  if (!id || typeof id !== 'string') return false;
  return id.indexOf('spot_') !== 0 && id.indexOf('amap_') !== 0;
}

function findSpotIndexInList(list, target) {
  const arr = Array.isArray(list) ? list : [];
  if (!target) return -1;
  const maxLen = envConfig.MAX_SPOT_NAME_LEN || 20;
  const targetClean = schulze.sanitizeSpotName(target.name, maxLen);
  const targetNorm = schulze.normalizeSpotKey(targetClean);
  const targetId = target.id ? String(target.id) : '';

  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (!item) continue;
    if (isRealAmapId(targetId) && isRealAmapId(item.id) && item.id === targetId) {
      return i;
    }
    const itemClean = schulze.sanitizeSpotName(item.name, maxLen);
    if (targetNorm && schulze.normalizeSpotKey(itemClean) === targetNorm) {
      return i;
    }
  }
  return -1;
}

Component({
  properties: {
    visible: {
      type: Boolean,
      value: false
    },
    mode: {
      type: String,
      value: 'multi'
    },
    selectedSpots: {
      type: Array,
      value: []
    },
    maxSelect: {
      type: Number,
      value: envConfig.MAX_SPOTS || 12
    },
    safeBottom: {
      type: Number,
      value: 34
    }
  },

  data: {
    city: '全国',
    keyword: '',
    trimmedKeyword: '',
    fallbackDisplayName: '',
    activeCategory: 'all',
    categoryTabs: amap.CATEGORY_TABS,
    popularCities: amap.POPULAR_CITIES,
    showCityPanel: false,
    locatingCity: false,
    customCityInput: '',
    inputFocus: false,
    loading: false,
    hasSearched: false,
    errorMsg: '',
    results: [],
    draftSpots: [],
    draftCount: 0,
    showFallbackRow: false,
    dockPadBottom: 34,
    singleBottomSpace: 50
  },

  observers: {
    'visible, selectedSpots'(isVisible, nextSpots) {
      if (isVisible && !this._wasVisible) {
        this._wasVisible = true;
        this._lastPropSpots = nextSpots;
        this._openPanel(nextSpots);
      } else if (!isVisible && this._wasVisible) {
        this._wasVisible = false;
        this._cleanupAsync();
      } else if (isVisible && this._wasVisible && nextSpots !== this._lastPropSpots) {
        this._lastPropSpots = nextSpots;
        this._syncDraftFromProps(nextSpots);
      }
    },
    safeBottom(val) {
      const safe = Math.max(0, Number(val) || 0);
      this.setData({
        dockPadBottom: Math.max(16, safe + 8),
        singleBottomSpace: Math.max(24, safe + 18)
      });
    }
  },

  lifetimes: {
    attached() {
      this._wasVisible = false;
      this._lastPropSpots = undefined;
      this._searchSeq = 0;
      this._debounceTimer = null;
      const safe = Math.max(0, Number(this.properties.safeBottom) || 0);
      this.setData({
        city: amap.getSavedCity(),
        dockPadBottom: Math.max(16, safe + 8),
        singleBottomSpace: Math.max(24, safe + 18)
      });
      if (this.properties.visible) {
        this._wasVisible = true;
        this._lastPropSpots = this.properties.selectedSpots;
        this._openPanel(this.properties.selectedSpots);
      }
    },
    detached() {
      this._cleanupAsync();
    }
  },

  methods: {
    noop() {},

    _cleanupAsync() {
      if (this._debounceTimer) {
        clearTimeout(this._debounceTimer);
        this._debounceTimer = null;
      }
      this._searchSeq = (this._searchSeq || 0) + 1;
    },

    _openPanel(propSpots) {
      this._cleanupAsync();
      const savedCity = amap.getSavedCity();
      const rawSpots = propSpots !== undefined ? propSpots : this.properties.selectedSpots;
      const draftSpots = this._normalizeSpotList(rawSpots);
      const safe = Math.max(0, Number(this.properties.safeBottom) || 0);

      this.setData({
        city: savedCity,
        keyword: '',
        trimmedKeyword: '',
        fallbackDisplayName: '',
        activeCategory: 'all',
        showCityPanel: false,
        locatingCity: false,
        customCityInput: '',
        inputFocus: false,
        loading: false,
        hasSearched: false,
        errorMsg: '',
        results: [],
        draftSpots,
        draftCount: draftSpots.length,
        showFallbackRow: false,
        dockPadBottom: Math.max(16, safe + 8),
        singleBottomSpace: Math.max(24, safe + 18)
      });

      // 首次未选过城市时静默走免权限 IP 城市识别（绝不弹窗打扰）
      if (savedCity === '全国' && !amap.hasSavedCity() && !this._triedAutoCity) {
        this._triedAutoCity = true;
        amap.detectCurrentCity().then((res) => {
          if (!this._wasVisible || !res || !res.ok || !res.city) return;
          if (this.data.city !== '全国') return;
          const autoCity = amap.saveCity(res.city);
          this.setData({ city: autoCity });
          this.triggerEvent('citychange', { city: autoCity });
        });
      }
    },

    _normalizeSpotList(rawList) {
      const arr = Array.isArray(rawList) ? rawList : [];
      const out = [];
      const seenKeys = {};
      for (let i = 0; i < arr.length; i++) {
        const spot = toSpotPayload(arr[i], i);
        if (!spot) continue;
        const nk = schulze.normalizeSpotKey(spot.name);
        if (seenKeys[nk]) continue;
        seenKeys[nk] = true;
        out.push(spot);
      }
      return out;
    },

    _syncDraftFromProps(nextSpots) {
      const draftSpots = this._normalizeSpotList(nextSpots);
      const decorated = this._decorateResults(this.data.results, draftSpots);
      const showFallbackRow = this._shouldShowFallback(
        this.data.fallbackDisplayName,
        decorated,
        draftSpots
      );
      this.setData({
        draftSpots,
        draftCount: draftSpots.length,
        results: decorated,
        showFallbackRow
      });
    },

    _decorateResults(items, draftSpots) {
      const list = Array.isArray(items) ? items : [];
      const selected = Array.isArray(draftSpots) ? draftSpots : [];
      return list.map(function (it) {
        return Object.assign({}, it, {
          iconType: resolveIconType(it.category),
          isSelected: findSpotIndexInList(selected, it) !== -1
        });
      });
    },

    _shouldShowFallback(fallbackDisplayName, results, draftSpots) {
      const clean = schulze.sanitizeSpotName(fallbackDisplayName, envConfig.MAX_SPOT_NAME_LEN);
      const targetKey = schulze.normalizeSpotKey(clean);
      if (!clean || !targetKey) return false;

      const poiList = Array.isArray(results) ? results : [];
      for (let i = 0; i < poiList.length; i++) {
        if (schulze.normalizeSpotKey(poiList[i].name) === targetKey) {
          return false;
        }
      }

      const selectedList = Array.isArray(draftSpots) ? draftSpots : [];
      for (let j = 0; j < selectedList.length; j++) {
        if (schulze.normalizeSpotKey(selectedList[j].name) === targetKey) {
          return false;
        }
      }

      return true;
    },

    onMaskTap() {
      this._cleanupAsync();
      this.triggerEvent('close');
    },

    onCloseTap() {
      triggerHaptic();
      this._cleanupAsync();
      this.triggerEvent('close');
    },

    onKeywordInput(e) {
      const rawVal = (e && e.detail && typeof e.detail.value === 'string') ? e.detail.value : '';
      const trimmed = amap.asCleanString(rawVal);
      const fallbackDisplayName = schulze.sanitizeSpotName(trimmed, envConfig.MAX_SPOT_NAME_LEN);

      if (this._debounceTimer) {
        clearTimeout(this._debounceTimer);
        this._debounceTimer = null;
      }

      if (!trimmed) {
        this._searchSeq = (this._searchSeq || 0) + 1;
        this.setData({
          keyword: rawVal,
          trimmedKeyword: '',
          fallbackDisplayName: '',
          results: [],
          loading: false,
          hasSearched: false,
          errorMsg: '',
          showFallbackRow: false,
          showCityPanel: false
        });
        return;
      }

      const showFallbackRow = this._shouldShowFallback(
        fallbackDisplayName,
        this.data.results,
        this.data.draftSpots
      );

      this.setData({
        keyword: rawVal,
        trimmedKeyword: trimmed,
        fallbackDisplayName,
        showCityPanel: false,
        showFallbackRow
      });

      this._debounceTimer = setTimeout(() => {
        this._debounceTimer = null;
        this._executeSearch(trimmed, this.data.city, this.data.activeCategory);
      }, SEARCH_DEBOUNCE_MS);
    },

    onKeywordConfirm(e) {
      const rawVal = (e && e.detail && typeof e.detail.value === 'string')
        ? e.detail.value
        : this.data.keyword;
      const trimmed = amap.asCleanString(rawVal);
      if (this._debounceTimer) {
        clearTimeout(this._debounceTimer);
        this._debounceTimer = null;
      }
      if (!trimmed) return;

      const fallbackDisplayName = schulze.sanitizeSpotName(trimmed, envConfig.MAX_SPOT_NAME_LEN);
      this.setData({
        keyword: rawVal,
        trimmedKeyword: trimmed,
        fallbackDisplayName,
        showCityPanel: false
      });
      this._executeSearch(trimmed, this.data.city, this.data.activeCategory);
    },

    onClearKeyword() {
      triggerHaptic();
      this._cleanupAsync();
      this.setData({
        keyword: '',
        trimmedKeyword: '',
        fallbackDisplayName: '',
        results: [],
        loading: false,
        hasSearched: false,
        errorMsg: '',
        showFallbackRow: false,
        showCityPanel: false,
        inputFocus: true
      });
    },

    onToggleCityPanel() {
      triggerHaptic();
      if (this._debounceTimer) {
        clearTimeout(this._debounceTimer);
        this._debounceTimer = null;
      }
      const nextShow = !this.data.showCityPanel;
      this.setData({
        showCityPanel: nextShow,
        customCityInput: '',
        inputFocus: false
      });
    },

    onSearchBlur() {
      if (this.data.inputFocus) {
        this.setData({ inputFocus: false });
      }
    },

    onSelectCity(e) {
      const chosen = e && e.currentTarget && e.currentTarget.dataset
        ? e.currentTarget.dataset.city
        : '';
      if (!chosen) return;
      this._applyCity(chosen);
    },

    async onDetectCurrentCity() {
      if (this.data.locatingCity) return;
      triggerHaptic();
      this.setData({ locatingCity: true });
      const res = await amap.detectCurrentCity();
      if (!this._wasVisible) return;
      this.setData({ locatingCity: false });

      if (!res || !res.ok || !res.city) {
        wx.showToast({
          title: (res && res.error) ? res.error : '暂未识别到城市，请手动选择',
          icon: 'none'
        });
        return;
      }

      this._applyCity(res.city);
      wx.showToast({
        title: '已切到 ' + res.city,
        icon: 'none'
      });
    },

    onCustomCityInput(e) {
      const val = (e && e.detail && typeof e.detail.value === 'string') ? e.detail.value : '';
      this.setData({ customCityInput: val });
    },

    onConfirmCustomCity() {
      const clean = amap.asCleanString(this.data.customCityInput);
      if (!clean) {
        wx.showToast({ title: '请输入城市名', icon: 'none' });
        return;
      }
      this._applyCity(clean);
    },

    _applyCity(rawCity) {
      triggerHaptic();
      const savedCity = amap.saveCity(rawCity);
      this.setData({
        city: savedCity,
        showCityPanel: false,
        customCityInput: ''
      });
      this.triggerEvent('citychange', { city: savedCity });

      if (this.data.trimmedKeyword) {
        if (this._debounceTimer) {
          clearTimeout(this._debounceTimer);
          this._debounceTimer = null;
        }
        this._executeSearch(this.data.trimmedKeyword, savedCity, this.data.activeCategory);
      }
    },

    onSelectCategory(e) {
      const key = e && e.currentTarget && e.currentTarget.dataset
        ? e.currentTarget.dataset.key
        : 'all';
      if (!key || key === this.data.activeCategory) return;

      triggerHaptic();
      this.setData({ activeCategory: key });

      if (this.data.trimmedKeyword) {
        if (this._debounceTimer) {
          clearTimeout(this._debounceTimer);
          this._debounceTimer = null;
        }
        this._executeSearch(this.data.trimmedKeyword, this.data.city, key);
      }
    },

    async _executeSearch(keyword, city, category) {
      const cleanKw = amap.asCleanString(keyword);
      if (!cleanKw) return;

      const seq = (this._searchSeq || 0) + 1;
      this._searchSeq = seq;

      this.setData({
        loading: true,
        errorMsg: ''
      });

      const res = await amap.searchPlaces({
        keyword: cleanKw,
        city: city || '全国',
        category: category || 'all'
      });

      // 严格拦截过期请求或已关闭弹层后的迟到响应
      if (seq !== this._searchSeq || !this.data.visible) {
        return;
      }

      const fallbackDisplayName = schulze.sanitizeSpotName(cleanKw, envConfig.MAX_SPOT_NAME_LEN);
      if (!res || !res.ok) {
        const showFallbackRow = this._shouldShowFallback(
          fallbackDisplayName,
          [],
          this.data.draftSpots
        );
        this.setData({
          loading: false,
          hasSearched: true,
          results: [],
          errorMsg: (res && res.error) ? res.error : amap.DEFAULT_ERROR_MSG,
          fallbackDisplayName,
          showFallbackRow
        });
        return;
      }

      const decorated = this._decorateResults(res.items || [], this.data.draftSpots);
      const showFallbackRow = this._shouldShowFallback(
        fallbackDisplayName,
        decorated,
        this.data.draftSpots
      );

      this.setData({
        loading: false,
        hasSearched: true,
        errorMsg: '',
        results: decorated,
        fallbackDisplayName,
        showFallbackRow
      });
    },

    onTogglePoi(e) {
      const idx = e && e.currentTarget && e.currentTarget.dataset
        ? Number(e.currentTarget.dataset.index)
        : -1;
      const item = this.data.results[idx];
      if (!item) return;

      const spot = toSpotPayload(item, idx);
      if (!spot) return;

      if (this.properties.mode === 'single') {
        triggerHaptic();
        this._cleanupAsync();
        this.triggerEvent('confirm', {
          spots: [spot],
          city: this.data.city
        });
        this.triggerEvent('close');
        return;
      }

      const draftSpots = this.data.draftSpots.slice();
      const existIdx = findSpotIndexInList(draftSpots, spot);

      if (existIdx !== -1) {
        draftSpots.splice(existIdx, 1);
        triggerHaptic();
      } else {
        const maxCount = Math.max(1, Number(this.properties.maxSelect) || (envConfig.MAX_SPOTS || 12));
        if (draftSpots.length >= maxCount) {
          wx.showToast({
            title: '最多选 ' + maxCount + ' 个地点',
            icon: 'none'
          });
          return;
        }
        draftSpots.push(spot);
        triggerHaptic();
      }

      const decorated = this._decorateResults(this.data.results, draftSpots);
      const showFallbackRow = this._shouldShowFallback(
        this.data.fallbackDisplayName,
        decorated,
        draftSpots
      );

      this.setData({
        draftSpots,
        draftCount: draftSpots.length,
        results: decorated,
        showFallbackRow
      });
    },

    onAddCustomSpot() {
      const cleanName = schulze.sanitizeSpotName(
        this.data.fallbackDisplayName || this.data.trimmedKeyword,
        envConfig.MAX_SPOT_NAME_LEN
      );
      if (!cleanName) return;

      const customSpot = {
        id: 'spot_custom_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        name: cleanName,
        address: '',
        district: '',
        subAddress: '',
        latitude: null,
        longitude: null,
        category: ''
      };

      if (this.properties.mode === 'single') {
        triggerHaptic();
        this._cleanupAsync();
        this.triggerEvent('confirm', {
          spots: [customSpot],
          city: this.data.city
        });
        this.triggerEvent('close');
        return;
      }

      const draftSpots = this.data.draftSpots.slice();
      if (findSpotIndexInList(draftSpots, customSpot) !== -1) {
        this.setData({ showFallbackRow: false });
        return;
      }

      const maxCount = Math.max(1, Number(this.properties.maxSelect) || (envConfig.MAX_SPOTS || 12));
      if (draftSpots.length >= maxCount) {
        wx.showToast({
          title: '最多选 ' + maxCount + ' 个地点',
          icon: 'none'
        });
        return;
      }

      draftSpots.push(customSpot);
      triggerHaptic();

      const decorated = this._decorateResults(this.data.results, draftSpots);
      const showFallbackRow = this._shouldShowFallback(
        this.data.fallbackDisplayName,
        decorated,
        draftSpots
      );

      this.setData({
        draftSpots,
        draftCount: draftSpots.length,
        results: decorated,
        showFallbackRow
      });

      wx.showToast({
        title: '已添加',
        icon: 'none',
        duration: 900
      });
    },

    onConfirmMulti() {
      triggerHaptic();
      this._cleanupAsync();
      const spots = this.data.draftSpots.map(function (s, idx) {
        return toSpotPayload(s, idx);
      }).filter(Boolean);

      this.triggerEvent('confirm', {
        spots,
        city: this.data.city
      });
      this.triggerEvent('close');
    }
  }
});
