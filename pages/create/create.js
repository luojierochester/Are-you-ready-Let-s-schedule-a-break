const app = getApp();
const envConfig = require('../../config/env');
const dateUtils = require('../../utils/date');
const schulze = require('../../utils/schulze');
const amap = require('../../utils/amap');
const ui = require('../../utils/ui');

const MIN_DURATION_HOURS = 1;
const MAX_DURATION_HOURS = 12;

const CALENDAR_WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

function buildDateItemsFromKeys(keys, selectedSet, todayKey) {
  return keys.map((key) => {
    const meta = ui.formatCleanDateMeta(key);
    return {
      key: meta.key,
      mdShort: meta.mdShort,
      weekday: meta.weekday,
      isToday: meta.key === todayKey,
      selected: selectedSet.has(meta.key)
    };
  });
}

function cleanVipName(raw) {
  const cleaned = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return schulze.safeSliceChars(cleaned, envConfig.MAX_NICKNAME_LEN || 12).trim();
}

function normalizeVipKey(name) {
  return String(name || '').replace(/[\s\u3000]+/g, '').toLowerCase();
}

function buildVipToken(name, idx) {
  const pal = ui.getAvatarPalette(name, idx);
  return {
    name,
    char: ui.getAvatarChar(name),
    cls: pal.cls
  };
}

function cloneSpotWithMeta(raw, idx) {
  if (!raw) return null;
  const name = schulze.sanitizeSpotName(
    typeof raw === 'string' ? raw : raw.name,
    envConfig.MAX_SPOT_NAME_LEN
  );
  if (!name) return null;
  const isObj = typeof raw === 'object';
  return {
    id: (isObj && raw.id) ? String(raw.id) : ('sp_' + Date.now() + '_' + idx),
    name,
    tag: isObj ? String(raw.tag || '').trim() : '',
    note: isObj ? String(raw.note || '').trim() : '',
    address: isObj ? String(raw.address || '').trim() : '',
    district: isObj ? String(raw.district || '').trim() : '',
    subAddress: isObj ? String(raw.subAddress || '').trim() : '',
    latitude: (isObj && typeof raw.latitude === 'number' && Number.isFinite(raw.latitude)) ? raw.latitude : null,
    longitude: (isObj && typeof raw.longitude === 'number' && Number.isFinite(raw.longitude)) ? raw.longitude : null,
    category: isObj ? String(raw.category || '').trim() : '',
    createdBy: isObj && raw.createdBy ? String(raw.createdBy) : '',
    createdAt: (isObj && typeof raw.createdAt === 'number') ? raw.createdAt : Date.now()
  };
}

Page({
  data: {
    navTotalHeight: 88,
    capsuleTop: 50,
    capsuleHeight: 32,
    safeBottom: 34,

    // 新建 / 修改模式
    isEditMode: false,
    editId: '',
    loadingEdit: false,
    originalTitle: '',

    // Card 1: 主题 + 实时 1 个月动态日历 + 时间粒度
    title: '',
    allDates: [],
    visibleDates: [],
    calendarWeekdays: CALENDAR_WEEKDAYS,
    calendarSections: [],
    dateRangeText: '',
    showAllDays: false,
    selectedDateCount: 4,

    mode: 'meal',
    durationSlots: 2,
    minDurationHours: MIN_DURATION_HOURS,
    maxDurationHours: MAX_DURATION_HOURS,

    // Card 2: 多人「必须到的人」
    vipEnabled: false,
    vipList: [],
    vipInput: '',

    // Card 3: 去哪聚 + 高德搜索
    spots: [],
    maxSpots: envConfig.MAX_SPOTS || 12,
    currentCity: '全国',
    showPlacePicker: false,

    // 首次发起名字温和引导
    showProfileSheet: false,
    profileNickname: '',
    profileAvatarColor: '',
    pendingSubmitAfterProfile: false,

    submitting: false
  },

  onLoad(options) {
    const metrics = app.getNavMetrics();
    const savedCity = amap.getSavedCity();
    const editId = options && options.editId ? decodeURIComponent(String(options.editId)).trim() : '';

    if (editId) {
      this.setData({
        navTotalHeight: metrics.navTotalHeight,
        capsuleTop: metrics.capsuleTop,
        capsuleHeight: metrics.capsuleHeight,
        safeBottom: metrics.safeBottom,
        currentCity: savedCity,
        isEditMode: true,
        editId,
        loadingEdit: true
      });
      this._loadEditGathering(editId);
      return;
    }

    // 新建模式：从当前真实系统日期实时计算未来整 1 个月（绝不写死），零预设默认内容
    const todayKey = dateUtils.formatDateKey(new Date());
    this._loadedTodayKey = todayKey;
    const upcomingMonth = dateUtils.getUpcomingMonthDates();
    const defaultSelected = new Set(upcomingMonth.slice(0, 4));
    const allDates = buildDateItemsFromKeys(upcomingMonth, defaultSelected, todayKey);
    const calendarSections = dateUtils.buildCalendarMonthSections(allDates);
    const dateRangeText = allDates.length > 1
      ? (allDates[0].mdShort + ' - ' + allDates[allDates.length - 1].mdShort)
      : '';

    this.setData({
      navTotalHeight: metrics.navTotalHeight,
      capsuleTop: metrics.capsuleTop,
      capsuleHeight: metrics.capsuleHeight,
      safeBottom: metrics.safeBottom,
      currentCity: savedCity,
      isEditMode: false,
      editId: '',
      title: '',
      allDates,
      visibleDates: allDates.slice(0, 5),
      calendarSections,
      dateRangeText,
      showAllDays: false,
      selectedDateCount: Math.min(4, allDates.length),
      mode: 'meal',
      durationSlots: 2,
      vipEnabled: false,
      vipList: [],
      vipInput: '',
      spots: []
    });
  },

  onShow() {
    const latestCity = amap.getSavedCity();
    if (latestCity && latestCity !== this.data.currentCity) {
      this.setData({ currentCity: latestCity });
    }

    // 跨午夜自动实时同步最新 1 个月日期窗口（保留用户已勾选的未过期日期）
    if (!this.data.isEditMode) {
      const nowTodayKey = dateUtils.formatDateKey(new Date());
      if (this._loadedTodayKey && nowTodayKey !== this._loadedTodayKey) {
        this._loadedTodayKey = nowTodayKey;
        const freshMonth = dateUtils.getUpcomingMonthDates();
        const prevSelected = new Set(
          (this.data.allDates || []).filter((d) => d.selected).map((d) => d.key)
        );
        const keptSelected = new Set(freshMonth.filter((k) => prevSelected.has(k)));
        if (keptSelected.size === 0) {
          freshMonth.slice(0, 4).forEach((k) => keptSelected.add(k));
        }
        const allDates = buildDateItemsFromKeys(freshMonth, keptSelected, nowTodayKey);
        const calendarSections = dateUtils.buildCalendarMonthSections(allDates);
        const dateRangeText = allDates.length > 1
          ? (allDates[0].mdShort + ' - ' + allDates[allDates.length - 1].mdShort)
          : '';
        this.setData({
          allDates,
          visibleDates: allDates.slice(0, 5),
          calendarSections,
          dateRangeText,
          selectedDateCount: keptSelected.size
        });
      }
    }
  },

  async _loadEditGathering(editId) {
    const repo = app.getRepo();
    try {
      const res = await repo.getGatheringById(editId);
      if (!res || !res.gathering) {
        wx.showToast({ title: '没找到这场约局', icon: 'none' });
        setTimeout(() => this.onBack(), 900);
        return;
      }

      const g = res.gathering;
      const existingResponses = Array.isArray(res.responses) ? res.responses : [];
      const origDates = Array.isArray(g.dates) ? g.dates.map((k) => String(k)) : [];
      this._existingResponseCount = existingResponses.length;
      this._originalDates = origDates.slice();
      this._originalDatesSet = new Set(origDates);
      this._originalFirstDate = origDates.length > 0 ? origDates[0] : '';

      const todayKey = dateUtils.formatDateKey(new Date());
      this._loadedTodayKey = todayKey;
      const upcomingMonth = dateUtils.getUpcomingMonthDates();

      // 合并原日期（含已过去日期）与实时未来 1 个月，确保绝不丢失旧日期且可延展至整月
      const dateSet = new Set();
      origDates.forEach((k) => { if (k) dateSet.add(String(k)); });
      upcomingMonth.forEach((k) => { if (k) dateSet.add(String(k)); });

      const mergedKeys = Array.from(dateSet).sort();
      const selectedSet = new Set(origDates.map((k) => String(k)));
      const allDates = buildDateItemsFromKeys(mergedKeys, selectedSet, todayKey);
      const calendarSections = dateUtils.buildCalendarMonthSections(allDates);
      const dateRangeText = allDates.length > 1
        ? (allDates[0].mdShort + ' - ' + allDates[allDates.length - 1].mdShort)
        : '';

      const hasSelectedBeyond5 = allDates.some((d, idx) => d.selected && idx >= 5);
      const showAllDays = hasSelectedBeyond5;
      const selectedDateCount = allDates.filter((d) => d.selected).length;

      const mode = g.mode === 'hour' ? 'hour' : 'meal';
      const durationSlots = (mode === 'hour' && g.durationSlots >= MIN_DURATION_HOURS && g.durationSlots <= MAX_DURATION_HOURS)
        ? g.durationSlots
        : 2;

      const reqList = Array.isArray(g.requiredParticipants) ? g.requiredParticipants : [];
      const vipList = reqList
        .map((name, idx) => {
          const clean = cleanVipName(name);
          return clean ? buildVipToken(clean, idx) : null;
        })
        .filter(Boolean);

      const spots = (Array.isArray(g.spots) ? g.spots : [])
        .map((s, idx) => cloneSpotWithMeta(s, idx))
        .filter(Boolean);

      this.setData({
        loadingEdit: false,
        title: g.title || '',
        originalTitle: g.title || '',
        allDates,
        visibleDates: allDates.slice(0, 5),
        calendarSections,
        dateRangeText,
        showAllDays,
        selectedDateCount,
        mode,
        durationSlots,
        vipEnabled: vipList.length > 0,
        vipList,
        vipInput: '',
        spots
      });
    } catch (err) {
      this.setData({ loadingEdit: false });
      wx.showToast({ title: '加载约局失败，请重试', icon: 'none' });
    }
  },

  onBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) {
      wx.navigateBack();
    } else {
      wx.reLaunch({ url: '/pages/index/index' });
    }
  },

  onTitleInput(e) {
    this.setData({ title: e.detail.value || '' });
  },

  onClearTitle() {
    app.triggerLightHaptic();
    this.setData({ title: '' });
  },

  onToggleMoreDays() {
    app.triggerLightHaptic();
    const showAllDays = !this.data.showAllDays;
    this.setData({
      showAllDays,
      visibleDates: this.data.allDates.slice(0, 5)
    });
  },

  onToggleDate(e) {
    const key = e.currentTarget.dataset.key;
    if (!key) return;

    const allDates = this.data.allDates.map((d) => Object.assign({}, d));
    const target = allDates.find((d) => d.key === key);
    if (!target) return;

    // 已有成员填过时间时，严禁取消原有日期或在最早原日期前插入新日期（防止已有下标时间投票错位）
    if (this.data.isEditMode && this._existingResponseCount > 0) {
      if (target.selected && this._originalDatesSet && this._originalDatesSet.has(key)) {
        wx.showToast({
          title: '已有 ' + this._existingResponseCount + ' 人填过时间，原日期不能取消',
          icon: 'none'
        });
        return;
      }
      if (!target.selected && this._originalFirstDate && key < this._originalFirstDate) {
        wx.showToast({
          title: '已有 ' + this._existingResponseCount + ' 人填过时间，只能在后面追加日期',
          icon: 'none'
        });
        return;
      }
    }

    const currentSelected = allDates.filter((d) => d.selected).length;
    if (target.selected && currentSelected <= 1) {
      wx.showToast({ title: '至少选 1 天', icon: 'none' });
      return;
    }

    target.selected = !target.selected;
    const nextCount = allDates.filter((d) => d.selected).length;
    const calendarSections = dateUtils.buildCalendarMonthSections(allDates);
    app.triggerLightHaptic();

    this.setData({
      allDates,
      visibleDates: allDates.slice(0, 5),
      calendarSections,
      selectedDateCount: nextCount
    });
  },

  onSelectMode(e) {
    const mode = e.currentTarget.dataset.mode === 'hour' ? 'hour' : 'meal';
    if (mode === this.data.mode) return;
    if (this.data.isEditMode && this._existingResponseCount > 0) {
      wx.showToast({
        title: '已有 ' + this._existingResponseCount + ' 人填过时间，不能切换时段方式',
        icon: 'none'
      });
      return;
    }
    app.triggerLightHaptic();
    this.setData({ mode });
  },

  onDecreaseDuration() {
    const cur = Number(this.data.durationSlots) || 2;
    if (cur <= MIN_DURATION_HOURS) {
      wx.showToast({ title: '最少 1 小时', icon: 'none' });
      return;
    }
    app.triggerLightHaptic();
    this.setData({ durationSlots: cur - 1 });
  },

  onIncreaseDuration() {
    const cur = Number(this.data.durationSlots) || 2;
    if (cur >= MAX_DURATION_HOURS) {
      wx.showToast({ title: '最多 12 小时', icon: 'none' });
      return;
    }
    app.triggerLightHaptic();
    this.setData({ durationSlots: cur + 1 });
  },

  // ---------- Card 2: 多人「必须到的人」 ----------

  onToggleVip() {
    app.triggerLightHaptic();
    this.setData({ vipEnabled: !this.data.vipEnabled });
  },

  onVipInput(e) {
    this.setData({ vipInput: e.detail.value || '' });
  },

  _appendVipName(rawName, silent) {
    const clean = cleanVipName(rawName);
    if (!clean) {
      if (!silent) {
        wx.showToast({ title: '先输入名字吧', icon: 'none' });
      }
      return { ok: false, list: this.data.vipList };
    }

    const maxPeople = envConfig.MAX_REQUIRED_PEOPLE || 10;
    const currentList = this.data.vipList.slice();
    if (currentList.length >= maxPeople) {
      if (!silent) {
        wx.showToast({ title: '最多加 ' + maxPeople + ' 位必须到的人', icon: 'none' });
      }
      return { ok: false, list: currentList };
    }

    const norm = normalizeVipKey(clean);
    const exists = currentList.some((item) => normalizeVipKey(item.name) === norm);
    if (exists) {
      if (!silent) {
        wx.showToast({ title: '已经在名单里了', icon: 'none' });
      }
      return { ok: false, list: currentList };
    }

    currentList.push(buildVipToken(clean, currentList.length));
    return { ok: true, list: currentList };
  },

  onAddVip() {
    const res = this._appendVipName(this.data.vipInput, false);
    if (!res.ok) return;
    app.triggerLightHaptic();
    this.setData({
      vipList: res.list,
      vipInput: ''
    });
  },

  onRemoveVip(e) {
    const idx = Number(e.currentTarget.dataset.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.data.vipList.length) return;
    app.triggerLightHaptic();
    const nextList = this.data.vipList.filter((_, i) => i !== idx);
    this.setData({ vipList: nextList });
  },

  // ---------- Card 3: 去哪聚 + 高德搜索面板 ----------

  openPlacePicker() {
    app.triggerLightHaptic(50);
    this.setData({ showPlacePicker: true });
  },

  onClosePlacePicker() {
    this.setData({ showPlacePicker: false });
  },

  onPlacePickerCityChange(e) {
    const city = String((e && e.detail && e.detail.city) || '').trim();
    if (city) {
      this.setData({ currentCity: city });
    }
  },

  onPlacePickerConfirm(e) {
    const detail = (e && e.detail) || {};
    const rawSpots = Array.isArray(detail.spots) ? detail.spots : [];
    const prevMap = {};
    (this.data.spots || []).forEach((s) => {
      if (s && s.id) prevMap['id:' + s.id] = s;
      if (s && s.name) prevMap['name:' + schulze.normalizeSpotKey(s.name)] = s;
    });

    const maxSpots = envConfig.MAX_SPOTS || 12;
    const cleaned = [];
    const seen = new Set();

    for (let i = 0; i < rawSpots.length && cleaned.length < maxSpots; i++) {
      const spot = cloneSpotWithMeta(rawSpots[i], i);
      if (!spot) continue;
      const key = schulze.normalizeSpotKey(spot.name);
      if (!key || seen.has(key)) continue;
      seen.add(key);

      const prev = prevMap['id:' + spot.id] || prevMap['name:' + key];
      if (prev) {
        if (!spot.tag && prev.tag) spot.tag = prev.tag;
        if (!spot.note && prev.note) spot.note = prev.note;
        if (!spot.createdBy && prev.createdBy) spot.createdBy = prev.createdBy;
        if (prev.createdAt) spot.createdAt = prev.createdAt;
      }
      cleaned.push(spot);
    }

    const nextCity = String(detail.city || '').trim() || amap.getSavedCity();
    app.triggerLightHaptic(50);
    this.setData({
      spots: cleaned,
      currentCity: nextCity,
      showPlacePicker: false
    });
  },

  onRemoveSpot(e) {
    const id = e.currentTarget.dataset.id;
    app.triggerLightHaptic();
    this.setData({
      spots: this.data.spots.filter((s) => s.id !== id)
    });
  },

  // ---------- 首次发起名字引导 + 提交 ----------

  onProfileSaved(e) {
    const detail = (e && e.detail) || {};
    const repo = app.getRepo();
    repo.setActiveProfile({
      nickname: detail.nickname,
      avatarColor: detail.avatarColor
    });
    const shouldContinue = this.data.pendingSubmitAfterProfile;
    this.setData({
      showProfileSheet: false,
      pendingSubmitAfterProfile: false
    });
    if (shouldContinue) {
      this._executeSubmit();
    }
  },

  onCloseProfileSheet() {
    this.setData({
      showProfileSheet: false,
      pendingSubmitAfterProfile: false
    });
  },

  onSubmitCreate() {
    if (this.data.submitting || this.data.loadingEdit) return;

    const selectedDates = this.data.allDates
      .filter((d) => d.selected)
      .map((d) => d.key);

    if (selectedDates.length === 0) {
      wx.showToast({ title: '至少选 1 天', icon: 'none' });
      return;
    }

    const repo = app.getRepo();
    const hasNickname = typeof repo.hasUserSetNickname === 'function'
      ? repo.hasUserSetNickname()
      : Boolean(String((repo.getActiveProfile() || {}).nickname || '').trim());

    // 新建约局时若尚未设置名字，先弹出「我的名字」引导，保存完自动完成建局
    if (!this.data.isEditMode && !hasNickname) {
      const profile = repo.getActiveProfile() || {};
      const pal = ui.getAvatarPalette(profile.clientUid, undefined, profile.avatarColor);
      app.triggerLightHaptic(50);
      this.setData({
        profileNickname: '',
        profileAvatarColor: profile.avatarColor || pal.fg,
        showProfileSheet: true,
        pendingSubmitAfterProfile: true
      });
      return;
    }

    this._executeSubmit();
  },

  async _executeSubmit() {
    if (this._submitLock || this.data.submitting) return;

    const selectedDates = this.data.allDates
      .filter((d) => d.selected)
      .map((d) => d.key);

    if (selectedDates.length === 0) {
      wx.showToast({ title: '至少选 1 天', icon: 'none' });
      return;
    }

    // 若用户忘记点 + 但 vipInput 还有未添加的人名，顺手帮他加入名单（不超过 10 人）
    let finalVipList = this.data.vipList.slice();
    if (this.data.vipEnabled && String(this.data.vipInput || '').trim()) {
      const appended = this._appendVipName(this.data.vipInput, true);
      if (appended.ok) {
        finalVipList = appended.list;
        this.setData({ vipList: finalVipList, vipInput: '' });
      }
    }

    const requiredParticipants = this.data.vipEnabled
      ? finalVipList.map((item) => item.name)
      : [];

    const rawTitle = String(this.data.title || '').trim();
    const finalTitle = rawTitle || (this.data.isEditMode ? (this.data.originalTitle || '好友聚会') : '好友聚会');

    const mode = this.data.mode === 'hour' ? 'hour' : 'meal';
    const durationSlots = mode === 'hour' ? this.data.durationSlots : 1;
    const finalSpots = this.data.spots.map((s, idx) => cloneSpotWithMeta(s, idx)).filter(Boolean);

    this._submitLock = true;
    this.setData({ submitting: true });

    try {
      const repo = app.getRepo();
      const profile = repo.getActiveProfile() || {};

      if (this.data.isEditMode && this.data.editId) {
        const modeInfo = app.getModeInfo();
        const opts = modeInfo.isLocal ? {} : { operatorUid: profile.clientUid };
        const updRes = await repo.updateGathering(
          this.data.editId,
          {
            title: finalTitle,
            mode,
            dates: selectedDates,
            durationSlots,
            requiredParticipants,
            spots: finalSpots
          },
          opts
        );

        if (!updRes || !updRes.ok) {
          this._submitLock = false;
          this.setData({ submitting: false });
          wx.showToast({ title: (updRes && updRes.error) || '保存失败，请重试', icon: 'none' });
          return;
        }

        app.triggerLightHaptic(60);
        wx.showToast({ title: '已保存修改', icon: 'success' });
        setTimeout(() => {
          const pages = getCurrentPages();
          if (pages.length > 1) {
            wx.navigateBack();
          } else {
            wx.redirectTo({ url: '/pages/room/room?id=' + encodeURIComponent(this.data.editId) });
          }
        }, 450);
        return;
      }

      // 新建模式（expectedParticipants=0 表示动态人数，按实际填写人数实时变化）
      const created = await repo.createGathering({
        title: finalTitle,
        creatorUid: profile.clientUid,
        creatorName: profile.nickname,
        mode,
        dates: selectedDates,
        durationSlots,
        expectedParticipants: 0,
        requiredParticipants,
        spots: finalSpots
      });

      app.triggerLightHaptic(60);
      wx.redirectTo({
        url: '/pages/room/room?id=' + encodeURIComponent(created.id) + '&justCreated=1'
      });
    } catch (err) {
      this._submitLock = false;
      this.setData({ submitting: false });
      const repo = app.getRepo();
      const diag = (repo && typeof repo.getCloudDiagnostics === 'function')
        ? repo.getCloudDiagnostics()
        : null;
      const errCode = (err && (err.errCode !== undefined ? err.errCode : err.code)) || (diag && diag.lastErrorCode) || '';
      const errMsg = (err && (err.errMsg || err.message)) || (diag && diag.lastErrorMsg) || '';
      const combined = (String(errCode) + ' ' + String(errMsg)).toLowerCase();

      let reasonHint = '暂时没连上服务器，请检查网络后再试。';
      if (combined.indexOf('-502005') !== -1 || combined.indexOf('collection not exist') !== -1 || combined.indexOf('table') !== -1) {
        reasonHint = '后台数据库缺少 gatherings 集合，请检查集合名称是否拼写准确。';
      } else if (combined.indexOf('-601034') !== -1 || combined.indexOf('not enabled') !== -1 || combined.indexOf('no permission') !== -1) {
        reasonHint = '小程序尚未开启开发服务权限，请先在微信开发者工具点一次顶部「云开发」完成授权。';
      } else if (combined.indexOf('-501000') !== -1 || combined.indexOf('env check invalid') !== -1 || combined.indexOf('invalid_env') !== -1) {
        reasonHint = '后台服务 ID 未正确绑定到当前小程序，请核对控制台关联状态。';
      }

      const detailLine = errMsg ? ('\n(' + (errCode ? ('[' + errCode + '] ') : '') + ui.truncateText(errMsg, 140) + ')') : '';
      wx.showModal({
        title: this.data.isEditMode ? '保存没成功' : '创建没成功',
        content: reasonHint + detailLine,
        showCancel: false,
        confirmText: '知道了',
        confirmColor: '#007AFF'
      });
    }
  }
});
