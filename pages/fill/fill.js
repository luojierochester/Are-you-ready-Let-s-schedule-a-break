const app = getApp();
const envConfig = require('../../config/env');
const schulze = require('../../utils/schulze');
const ui = require('../../utils/ui');

const VETO_REASONS = ['太远', '忌口', '预算高', '去过了'];

Page({
  data: {
    navTotalHeight: 88,
    capsuleTop: 50,
    capsuleHeight: 32,
    safeBottom: 34,

    gatheringId: '',
    mode: 'meal',
    labelColWidth: '86rpx',
    paintMode: true,
    brush: 2, // 2=有空, 1=勉强, 0=没空

    profileUid: '',
    profileName: '',
    profileChar: '',
    profileAvatarColor: '',
    profilePaletteCls: 'avatar--1',
    hasSetNickname: false,

    dateColumns: [],
    matrixRows: [],

    spotItems: [],
    canAddMoreSpots: true,
    vetoReasons: VETO_REASONS,

    hasSubmittedBefore: false,
    submitting: false,

    // 个人资料弹窗状态
    showProfileSheet: false,
    profileSheetAllowClose: true,
    profileSheetHintTitle: '我的名字',

    // 高德地点搜索推荐弹窗状态
    showPlacePicker: false,
    pickerSelectedSpots: [],
    pickerMaxSelect: 1
  },

  onLoad(options) {
    const metrics = app.getNavMetrics();
    const gatheringId = (options && options.id) ? decodeURIComponent(options.id) : '';

    // 内部非视图状态（避免 setData 冗余传输）
    this._gathering = null;
    this._responses = [];
    this._availability = [];
    this._userNewSpots = [];
    this._painting = false;
    this._strokeTarget = 2;
    this._paintedInStroke = new Set();
    this._pendingTouchPoints = [];
    this._cellRects = [];
    this._measureSeq = 0;
    this._scrollTop = 0;
    this._matrixScrollLeft = 0;
    this._measuredScrollTop = 0;
    this._measuredScrollLeft = 0;
    this._pendingSubmitAfterProfile = false;

    this.setData({
      navTotalHeight: metrics.navTotalHeight,
      capsuleTop: metrics.capsuleTop,
      capsuleHeight: metrics.capsuleHeight,
      safeBottom: metrics.safeBottom,
      gatheringId
    });

    if (gatheringId) {
      this.loadRoomData(gatheringId);
    } else {
      wx.showToast({ title: '找不到这场约局', icon: 'none' });
      setTimeout(() => this.onBack(), 800);
    }
  },

  onReady() {
    setTimeout(() => {
      this._measureCellRects();
    }, 180);
  },

  onPageScroll(e) {
    // 实时同步记录页面纵向滚动偏移，保证触屏瞬间零延迟坐标校正
    this._scrollTop = (e && typeof e.scrollTop === 'number') ? e.scrollTop : 0;
  },

  onMatrixScroll(e) {
    // 实时同步记录横向滚动偏移，多日宽表不漂移
    this._matrixScrollLeft = (e && e.detail && typeof e.detail.scrollLeft === 'number')
      ? e.detail.scrollLeft
      : 0;
  },

  async loadRoomData(gatheringId) {
    const repo = app.getRepo();
    const res = await repo.getGatheringById(gatheringId);
    if (!res || !res.gathering) {
      wx.showToast({ title: '找不到这场约局', icon: 'none' });
      setTimeout(() => this.onBack(), 800);
      return;
    }

    if (res.gathering.status === 'locked') {
      wx.showModal({
        title: '已经约好啦',
        content: '发起人已经定下时间和地点，去看看邀请卡吧。',
        showCancel: false,
        confirmText: '去看邀请卡',
        success: () => {
          wx.redirectTo({
            url: '/pages/invite/invite?id=' + encodeURIComponent(res.gathering.id)
          });
        }
      });
      return;
    }

    this._gathering = res.gathering;
    this._responses = res.responses || [];
    this._hydrateForCurrentProfile();
  },

  _syncProfileViewState() {
    const repo = app.getRepo();
    const profile = repo.getActiveProfile();
    const hasSet = repo.hasUserSetNickname();
    const nickname = hasSet ? String(profile.nickname || '').trim() : '';
    const pal = ui.getAvatarPalette(profile.clientUid || nickname, undefined, profile.avatarColor);

    return {
      profile,
      profileUid: profile.clientUid || '',
      profileName: nickname,
      profileChar: hasSet ? ui.getAvatarChar(nickname, '') : '',
      profileAvatarColor: profile.avatarColor || pal.fg,
      profilePaletteCls: pal.cls,
      hasSetNickname: hasSet
    };
  },

  _hydrateForCurrentProfile() {
    const g = this._gathering;
    if (!g) return;

    const pState = this._syncProfileViewState();
    const profile = pState.profile;

    const existing = this._responses.find((r) => (
      r.clientUid === profile.clientUid || (r._openid && r._openid === profile.clientUid)
    ));

    const totalSlots = g.dates.length * g.slots.length;
    const avail = new Array(totalSlots).fill(0);
    if (existing && Array.isArray(existing.availability)) {
      for (let i = 0; i < totalSlots; i++) {
        const v = existing.availability[i];
        avail[i] = (v === 2 || v === 1) ? v : 0;
      }
    }
    this._availability = avail;

    // 构造列头
    const dateColumns = g.dates.map((dk) => ui.formatCleanDateMeta(dk));

    // 构造行视图矩阵（slots 为行，dates 为列，行头经 ui.normalizeSlotLabel 统一为 中午/下午/晚上）
    const slotsPerDay = g.slots.length;
    const matrixRows = g.slots.map((slot, sIdx) => {
      const displayLabel = g.mode === 'hour'
        ? String(slot.label || '')
        : ui.normalizeSlotLabel(slot.label, slot.key);
      const cells = g.dates.map((dk, dIdx) => {
        const flatIndex = dIdx * slotsPerDay + sIdx;
        return {
          flatIndex,
          row: sIdx,
          col: dIdx,
          state: avail[flatIndex]
        };
      });
      return {
        slotKey: slot.key,
        label: displayLabel,
        isCompactLabel: displayLabel.length >= 4,
        cells
      };
    });

    // 合并候选地点并还原当前用户的投票与完整位置元数据
    const merged = schulze.mergeSpots(g.spots || [], this._responses);
    const existingVotes = (existing && existing.spotVotes) || {};
    const existingReasons = (existing && existing.vetoReasons) || {};
    this._userNewSpots = (existing && Array.isArray(existing.newSpots))
      ? existing.newSpots.map((x) => Object.assign({}, x))
      : [];

    const userNewNorms = new Set(this._userNewSpots.map((s) => schulze.normalizeSpotKey(s.name)));

    const spotItems = merged.spots.map((sp) => {
      let vote = 0;
      let reason = '';
      // 兼容 aliasIds 重映射读取已有投票（-1 排雷最高优先，否则取最大支持度）
      for (let k = 0; k < sp.aliasIds.length; k++) {
        const aid = sp.aliasIds[k];
        if (existingVotes[aid] !== undefined && existingVotes[aid] !== 0) {
          const v = existingVotes[aid];
          if (vote === -1 || v === -1) {
            vote = -1;
          } else if (v > vote) {
            vote = v;
          }
        }
        if (existingReasons[aid] && !reason) {
          reason = existingReasons[aid];
        }
      }
      return {
        id: sp.id,
        name: sp.name,
        subAddress: ui.getSpotSubAddress(sp),
        vote,
        vetoReason: reason,
        isUserNew: userNewNorms.has(sp.normKey),
        isUnsavedNew: false
      };
    });

    const canAddMoreSpots =
      this._userNewSpots.length < envConfig.MAX_NEW_SPOTS_PER_USER &&
      spotItems.length < envConfig.MAX_SPOTS;

    this.setData(
      {
        mode: g.mode,
        labelColWidth: g.mode === 'hour' ? '96rpx' : '86rpx',
        paintMode: true,
        profileUid: pState.profileUid,
        profileName: pState.profileName,
        profileChar: pState.profileChar,
        profileAvatarColor: pState.profileAvatarColor,
        profilePaletteCls: pState.profilePaletteCls,
        hasSetNickname: pState.hasSetNickname,
        dateColumns,
        matrixRows,
        spotItems,
        canAddMoreSpots,
        hasSubmittedBefore: Boolean(existing)
      },
      () => {
        this._measureCellRects();
      }
    );
  },

  onBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) {
      wx.navigateBack();
    } else if (this.data.gatheringId) {
      wx.redirectTo({ url: '/pages/room/room?id=' + encodeURIComponent(this.data.gatheringId) });
    } else {
      wx.reLaunch({ url: '/pages/index/index' });
    }
  },

  // ==================== 三态笔刷与单指滑动连涂引擎 ====================

  onSelectBrush(e) {
    const brush = Number(e.currentTarget.dataset.brush);
    if (brush !== 0 && brush !== 1 && brush !== 2) return;
    app.triggerLightHaptic(50);
    this.setData({ brush });
  },

  onTogglePaintMode() {
    app.triggerLightHaptic(50);
    const next = !this.data.paintMode;
    this.setData({ paintMode: next }, () => {
      if (next) {
        this._measureCellRects();
      }
    });
  },

  /**
   * 原子级同帧测量：在同一 SelectorQuery 中联合采集格子屏幕坐标 + 视口纵向滚动 + 矩阵横向滚动
   * 配合 onPageScroll/onMatrixScroll 实时差值校正，彻底根除页面滚动后滑动涂抹错格漂移
   */
  _measureCellRects() {
    if (!this.data.paintMode) return;
    const seq = ++this._measureSeq;
    const query = wx.createSelectorQuery().in(this);
    query.selectAll('.js-slot-cell').boundingClientRect();
    query.selectViewport().scrollOffset();
    query.select('.matrix-scroll').scrollOffset();
    query.exec((res) => {
      if (seq !== this._measureSeq) return;
      const rects = res && Array.isArray(res[0]) ? res[0] : [];
      if (rects.length === 0) return;

      const vpScroll = res && res[1] ? res[1] : null;
      const mxScroll = res && res[2] ? res[2] : null;
      const measuredScrollTop = (vpScroll && typeof vpScroll.scrollTop === 'number')
        ? vpScroll.scrollTop
        : this._scrollTop;
      const measuredScrollLeft = (mxScroll && typeof mxScroll.scrollLeft === 'number')
        ? mxScroll.scrollLeft
        : this._matrixScrollLeft;

      const cols = this.data.dateColumns.length;
      const slotsPerDay = this.data.matrixRows.length;
      if (cols <= 0 || slotsPerDay <= 0) return;

      const parsed = [];
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        const row = Math.floor(i / cols);
        const col = i % cols;
        const flatIndex = col * slotsPerDay + row;
        parsed.push({
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          row,
          col,
          flatIndex
        });
      }
      this._cellRects = parsed;
      this._measuredScrollTop = measuredScrollTop;
      this._measuredScrollLeft = measuredScrollLeft;

      if (this._painting && this._pendingTouchPoints.length > 0) {
        const points = this._pendingTouchPoints.slice();
        this._pendingTouchPoints = [];
        for (let p = 0; p < points.length; p++) {
          this._hitTestAndApply(points[p].x, points[p].y);
        }
      }
    });
  },

  _hitTestAndApply(x, y) {
    const rects = this._cellRects;
    if (!rects || rects.length === 0) return false;

    const dx = this._matrixScrollLeft - this._measuredScrollLeft;
    const dy = this._scrollTop - this._measuredScrollTop;
    const pad = 4;

    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      const effLeft = r.left - dx;
      const effRight = r.right - dx;
      const effTop = r.top - dy;
      const effBottom = r.bottom - dy;
      if (x >= effLeft - pad && x <= effRight + pad && y >= effTop - pad && y <= effBottom + pad) {
        this._applyCellState(r.row, r.col, r.flatIndex, this._strokeTarget);
        return true;
      }
    }
    return false;
  },

  _applyCellState(row, col, flatIndex, targetState) {
    if (this._paintedInStroke.has(flatIndex)) return;
    this._paintedInStroke.add(flatIndex);

    if (this._availability[flatIndex] === targetState) return;
    this._availability[flatIndex] = targetState;
    app.triggerLightHaptic(65);
    this.setData({
      ['matrixRows[' + row + '].cells[' + col + '].state']: targetState
    });
  },

  onCellTouchStart(e) {
    const ds = e.currentTarget.dataset;
    const row = Number(ds.row);
    const col = Number(ds.col);
    const flatIndex = Number(ds.index);
    if (!Number.isInteger(flatIndex)) return;

    // 智能反选擦除：起手落在与当前笔刷同态的格上时，本次滑动自动切为擦除(0)
    const curState = this._availability[flatIndex];
    const brush = this.data.brush;
    this._strokeTarget = (curState === brush && brush !== 0) ? 0 : brush;
    this._painting = true;
    this._paintedInStroke = new Set();
    this._pendingTouchPoints = [];

    this._applyCellState(row, col, flatIndex, this._strokeTarget);
    this._measureCellRects();
  },

  onGridTouchMove(e) {
    if (!this._painting || !e.touches || e.touches.length === 0) return;
    const touch = e.touches[0];
    const x = touch.clientX;
    const y = touch.clientY;

    if (!this._cellRects || this._cellRects.length === 0) {
      if (this._pendingTouchPoints.length < 30) {
        this._pendingTouchPoints.push({ x, y });
      }
      return;
    }

    this._hitTestAndApply(x, y);
  },

  onGridTouchEnd() {
    this._painting = false;
    this._paintedInStroke = new Set();
    this._pendingTouchPoints = [];
  },

  onCellTapScrollMode(e) {
    const ds = e.currentTarget.dataset;
    const row = Number(ds.row);
    const col = Number(ds.col);
    const flatIndex = Number(ds.index);
    if (!Number.isInteger(flatIndex)) return;

    const curState = this._availability[flatIndex];
    const brush = this.data.brush;
    const nextState = (curState === brush && brush !== 0) ? 0 : brush;
    this._availability[flatIndex] = nextState;
    app.triggerLightHaptic(60);
    this.setData({
      ['matrixRows[' + row + '].cells[' + col + '].state']: nextState
    });
  },

  // ==================== 地点三态投票与高德搜索推荐 ====================

  onVoteSpot(e) {
    const id = e.currentTarget.dataset.id;
    const voteVal = Number(e.currentTarget.dataset.vote);
    const list = this.data.spotItems;
    const idx = list.findIndex((s) => s.id === id);
    if (idx === -1) return;

    const current = list[idx];
    const nextVote = current.vote === voteVal ? 0 : voteVal;
    const nextReason = nextVote === -1 ? (current.vetoReason || '') : '';

    app.triggerLightHaptic(60);
    this.setData({
      ['spotItems[' + idx + '].vote']: nextVote,
      ['spotItems[' + idx + '].vetoReason']: nextReason
    });
  },

  onPickVetoReason(e) {
    const id = e.currentTarget.dataset.id;
    const reason = e.currentTarget.dataset.reason;
    const list = this.data.spotItems;
    const idx = list.findIndex((s) => s.id === id);
    if (idx === -1) return;

    const current = list[idx];
    const nextReason = current.vetoReason === reason ? '' : reason;
    app.triggerLightHaptic(50);
    this.setData({
      ['spotItems[' + idx + '].vetoReason']: nextReason
    });
  },

  onOpenPlacePicker() {
    if (!this.data.canAddMoreSpots) {
      const reachedUserLimit = this._userNewSpots.length >= envConfig.MAX_NEW_SPOTS_PER_USER;
      wx.showToast({
        title: reachedUserLimit
          ? ('每人最多推荐 ' + envConfig.MAX_NEW_SPOTS_PER_USER + ' 个地点')
          : ('候选地点满 ' + envConfig.MAX_SPOTS + ' 个啦'),
        icon: 'none'
      });
      return;
    }

    app.triggerLightHaptic(50);
    const existingSpots = this.data.spotItems.map((s) => ({
      id: s.id,
      name: s.name,
      subAddress: s.subAddress || ''
    }));
    this.setData({
      showPlacePicker: true,
      pickerSelectedSpots: existingSpots,
      pickerMaxSelect: 1
    });
  },

  onPlacePickerClose() {
    this.setData({ showPlacePicker: false });
  },

  onPlacePickerCityChange() {
    // 城市状态已由 place-picker 与 amap 服务自行持久化
  },

  onPlacePickerConfirm(e) {
    const detail = (e && e.detail) || {};
    const picked = Array.isArray(detail.spots) ? detail.spots : [];
    this.setData({ showPlacePicker: false });

    if (picked.length === 0) return;

    let nextItems = this.data.spotItems.slice();
    let toastMsg = '';

    for (let i = 0; i < picked.length; i++) {
      const raw = picked[i];
      if (!raw) continue;
      const cleanName = schulze.sanitizeSpotName(
        typeof raw === 'string' ? raw : raw.name,
        envConfig.MAX_SPOT_NAME_LEN
      );
      if (!cleanName) continue;

      const norm = schulze.normalizeSpotKey(cleanName);
      const existingIdx = nextItems.findIndex((s) => schulze.normalizeSpotKey(s.name) === norm);

      if (existingIdx !== -1) {
        const subAddr = nextItems[existingIdx].subAddress || ui.getSpotSubAddress(raw);
        nextItems[existingIdx] = Object.assign({}, nextItems[existingIdx], {
          subAddress: subAddr,
          vote: 2,
          vetoReason: ''
        });
        toastMsg = '已在列表里，已帮你选「想去」';
        continue;
      }

      if (
        this._userNewSpots.length >= envConfig.MAX_NEW_SPOTS_PER_USER ||
        nextItems.length >= envConfig.MAX_SPOTS
      ) {
        toastMsg = '已达到推荐上限';
        break;
      }

      const newId = 'spot_u_' + Date.now() + '_' + Math.floor(Math.random() * 10000);
      const subAddress = ui.getSpotSubAddress(raw);
      const hasValidLat = typeof raw.latitude === 'number' && Number.isFinite(raw.latitude);
      const hasValidLng = typeof raw.longitude === 'number' && Number.isFinite(raw.longitude);
      const coordsValid = hasValidLat && hasValidLng && !(raw.latitude === 0 && raw.longitude === 0);

      const spotObj = {
        id: newId,
        name: cleanName,
        tag: (raw && raw.tag) ? String(raw.tag) : '',
        note: (raw && raw.note) ? String(raw.note) : '',
        address: (raw && raw.address) ? String(raw.address) : '',
        district: (raw && raw.district) ? String(raw.district) : '',
        subAddress,
        latitude: coordsValid ? raw.latitude : null,
        longitude: coordsValid ? raw.longitude : null,
        category: (raw && raw.category) ? String(raw.category) : '',
        createdBy: this.data.profileName || '好友',
        createdAt: Date.now()
      };

      this._userNewSpots.push(spotObj);
      nextItems.push({
        id: newId,
        name: cleanName,
        subAddress,
        vote: 2,
        vetoReason: '',
        isUserNew: true,
        isUnsavedNew: true
      });
    }

    const canAddMoreSpots =
      this._userNewSpots.length < envConfig.MAX_NEW_SPOTS_PER_USER &&
      nextItems.length < envConfig.MAX_SPOTS;

    app.triggerLightHaptic(60);
    this.setData({
      spotItems: nextItems,
      canAddMoreSpots
    });

    if (toastMsg) {
      wx.showToast({ title: toastMsg, icon: 'none' });
    }
  },

  onRemoveNewSpot(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;

    this._userNewSpots = this._userNewSpots.filter((s) => s.id !== id);
    const nextItems = this.data.spotItems.filter((s) => s.id !== id);
    const canAddMoreSpots =
      this._userNewSpots.length < envConfig.MAX_NEW_SPOTS_PER_USER &&
      nextItems.length < envConfig.MAX_SPOTS;

    app.triggerLightHaptic(50);
    this.setData({
      spotItems: nextItems,
      canAddMoreSpots
    });
  },

  // ==================== 个人资料弹层（profile-sheet） ====================

  onOpenProfileSheet() {
    app.triggerLightHaptic(50);
    this._pendingSubmitAfterProfile = false;
    this.setData({
      showProfileSheet: true,
      profileSheetAllowClose: true,
      profileSheetHintTitle: '我的名字'
    });
  },

  onProfileClose() {
    this._pendingSubmitAfterProfile = false;
    this.setData({ showProfileSheet: false });
  },

  onProfileSave(e) {
    const detail = (e && e.detail) || {};
    const cleanName = String(detail.nickname || '').trim();
    const avatarColor = String(detail.avatarColor || '').trim();

    if (!cleanName) {
      wx.showToast({ title: '先写个大家认识你的名字', icon: 'none' });
      return;
    }

    const repo = app.getRepo();
    repo.setActiveProfile({
      nickname: cleanName,
      avatarColor
    });

    // 同步补全本次新推荐地点的推荐人名
    this._userNewSpots = this._userNewSpots.map((s) => (
      Object.assign({}, s, { createdBy: cleanName })
    ));

    const pState = this._syncProfileViewState();
    const shouldResumeSubmit = this._pendingSubmitAfterProfile;
    this._pendingSubmitAfterProfile = false;

    app.triggerLightHaptic(55);
    this.setData(
      {
        profileUid: pState.profileUid,
        profileName: pState.profileName,
        profileChar: pState.profileChar,
        profileAvatarColor: pState.profileAvatarColor,
        profilePaletteCls: pState.profilePaletteCls,
        hasSetNickname: pState.hasSetNickname,
        showProfileSheet: false
      },
      () => {
        if (shouldResumeSubmit) {
          this.onSubmitFill();
        }
      }
    );
  },

  // ==================== 提交填档 & 撤回填写 ====================

  async onSubmitFill() {
    if (this._submitLock || this.data.submitting || !this._gathering) return;

    const repo = app.getRepo();
    const hasAnyAvail = this._availability.some((v) => v > 0);
    const latestSpots = this.data.spotItems;
    const spotVotes = {};
    const vetoReasons = {};
    let hasAnySpotVote = false;

    for (let i = 0; i < latestSpots.length; i++) {
      const sp = latestSpots[i];
      if (sp.vote !== 0) {
        spotVotes[sp.id] = sp.vote;
        hasAnySpotVote = true;
      }
      if (sp.vote === -1 && sp.vetoReason) {
        vetoReasons[sp.id] = sp.vetoReason;
      }
    }

    if (!hasAnyAvail && !hasAnySpotVote) {
      wx.showToast({ title: '先涂几个有空的时间吧', icon: 'none' });
      return;
    }

    // 未设名字时弹出 profile-sheet 引导填一次名字，保存后自动继续提交，绝不以空名提交
    if (!repo.hasUserSetNickname() || !String(this.data.profileName || '').trim()) {
      app.triggerLightHaptic(50);
      this._pendingSubmitAfterProfile = true;
      this.setData({
        showProfileSheet: true,
        profileSheetAllowClose: true,
        profileSheetHintTitle: '怎么称呼你'
      });
      return;
    }

    this._submitLock = true;
    this.setData({ submitting: true });

    try {
      const profile = repo.getActiveProfile();
      const submitName = String(profile.nickname || this.data.profileName || '').trim();
      const res = await repo.submitResponse(this._gathering.id, {
        clientUid: profile.clientUid,
        nickname: submitName,
        avatarColor: profile.avatarColor || this.data.profileAvatarColor,
        availability: this._availability.slice(),
        spotVotes,
        vetoReasons,
        newSpots: this._userNewSpots.slice(0, envConfig.MAX_NEW_SPOTS_PER_USER)
      });

      if (!res.ok) {
        this._submitLock = false;
        this.setData({ submitting: false });
        if (res.code === 'ROOM_LOCKED') {
          wx.showModal({
            title: '已经约好啦',
            content: '这场聚会已经定下来了，去看看邀请卡吧。',
            showCancel: false,
            confirmText: '看邀请卡',
            success: () => {
              wx.redirectTo({
                url: '/pages/invite/invite?id=' + encodeURIComponent(this._gathering.id)
              });
            }
          });
          return;
        }
        wx.showToast({ title: res.error || '提交没成功，重试一下', icon: 'none' });
        return;
      }

      app.triggerLightHaptic(60);
      wx.showToast({ title: '选好了', icon: 'success', duration: 900 });

      setTimeout(() => {
        const pages = getCurrentPages();
        if (pages.length > 1) {
          wx.navigateBack();
        } else {
          wx.redirectTo({
            url: '/pages/room/room?id=' + encodeURIComponent(this._gathering.id)
          });
        }
      }, 450);
    } catch (err) {
      this._submitLock = false;
      this.setData({ submitting: false });
      wx.showToast({ title: '保存失败，再试一次', icon: 'none' });
    }
  },

  onWithdrawFill() {
    if (!this._gathering || this._submitLock || this.data.submitting) return;
    app.triggerLightHaptic(50);

    wx.showModal({
      title: '撤回我的填写？',
      content: '撤回后你的时间和地点选择会从看板移除，随时可以再回来填。',
      confirmText: '撤回',
      confirmColor: '#FF3B30',
      success: async (res) => {
        if (!res.confirm || this._submitLock) return;
        this._submitLock = true;
        this.setData({ submitting: true });
        try {
          const repo = app.getRepo();
          const profile = repo.getActiveProfile();
          const delRes = await repo.deleteResponse(this._gathering.id, profile.clientUid);
          if (!delRes.ok) {
            this._submitLock = false;
            this.setData({ submitting: false });
            wx.showToast({ title: delRes.error || '撤回失败，请重试', icon: 'none' });
            return;
          }
          app.triggerLightHaptic(60);
          wx.showToast({ title: '已撤回', icon: 'success', duration: 900 });
          setTimeout(() => {
            const pages = getCurrentPages();
            if (pages.length > 1) {
              wx.navigateBack();
            } else {
              wx.redirectTo({
                url: '/pages/room/room?id=' + encodeURIComponent(this._gathering.id)
              });
            }
          }, 450);
        } catch (err) {
          this._submitLock = false;
          this.setData({ submitting: false });
          wx.showToast({ title: '撤回失败，请重试', icon: 'none' });
        }
      }
    });
  }
});
