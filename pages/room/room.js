const app = getApp();
const dateUtils = require('../../utils/date');
const scheduler = require('../../utils/scheduler');
const schulze = require('../../utils/schulze');
const ui = require('../../utils/ui');

Page({
  data: {
    navTotalHeight: 88,
    capsuleTop: 50,
    capsuleHeight: 32,
    safeBottom: 34,
    isLocal: false,

    gatheringId: '',
    roomCode: '',
    title: '',
    mode: 'meal',
    status: 'open',
    isHost: false,
    canLock: false,
    hasMyResponse: false,

    avatars: [],
    filledSummary: '0人已填',
    pendingVipText: '',

    selectedWindowId: '',
    selectedTimeTitle: '还没人填',
    selectedTimeBadge: '',
    selectedIsBest: true,
    selectedTimeDetail: '',
    scheduleFallbackNote: '',
    topWindowChips: [],

    hmLabelWidth: '76rpx',
    heatmapCols: [],
    heatmapRows: [],
    showCellDetail: false,
    detailFreeText: '',
    detailMaybeText: '',

    rankedSpots: [],
    allVetoedNote: '',
    selectedSpotId: '',
    dockSummaryText: '',
    locking: false,

    showImportSheet: false,
    importCodeText: '',
    importError: ''
  },

  onLoad(options) {
    const metrics = app.getNavMetrics();
    const modeInfo = app.getModeInfo();

    this._watcher = null;
    this._gathering = null;
    this._responses = [];
    this._schedule = null;
    this._spotRank = null;
    this._userPickedWindowId = '';
    this._userPickedSpotId = '';
    this._lastSyncMode = modeInfo.watchMode || 'idle';

    const gatheringId = (options && options.id) ? decodeURIComponent(options.id) : '';
    const code = (options && options.code) ? decodeURIComponent(options.code) : '';
    const scene = (options && options.scene) ? decodeURIComponent(options.scene) : '';
    const justCreated = Boolean(options && options.justCreated === '1');

    this.setData({
      navTotalHeight: metrics.navTotalHeight,
      capsuleTop: metrics.capsuleTop,
      capsuleHeight: metrics.capsuleHeight,
      safeBottom: metrics.safeBottom,
      isLocal: modeInfo.isLocal,
      gatheringId
    });

    this._pendingCode = code;
    this._pendingScene = scene;
    this._justCreated = justCreated;
    this._notFoundHandled = false;
    this._bootSeq = 0;
  },

  onShow() {
    this._bootRoom();
  },

  onHide() {
    // 递增序号打断尚未返回的异步 _bootRoom，并严格释放实时监听 / 云轮询定时器
    this._bootSeq = (this._bootSeq || 0) + 1;
    this._closeWatcher();
  },

  onUnload() {
    // 递增序号打断尚未返回的异步 _bootRoom，并严格释放实时监听 / 云轮询定时器
    this._bootSeq = (this._bootSeq || 0) + 1;
    this._closeWatcher();
  },

  onPullDownRefresh() {
    const id = this.data.gatheringId;
    if (!id) {
      wx.stopPullDownRefresh();
      return;
    }
    app.getRepo().getGatheringById(id).then((res) => {
      if (res && res.gathering) {
        this._applySnapshot(res.gathering, res.responses || []);
      }
      wx.stopPullDownRefresh();
    }).catch(() => {
      wx.stopPullDownRefresh();
    });
  },

  _closeWatcher() {
    if (this._watcher && typeof this._watcher.close === 'function') {
      try {
        this._watcher.close();
      } catch (e) {
        // ignore
      }
    }
    this._watcher = null;
  },

  async _bootRoom() {
    const seq = (this._bootSeq || 0) + 1;
    this._bootSeq = seq;
    const isStale = () => seq !== this._bootSeq;

    const repo = app.getRepo();
    let targetId = this.data.gatheringId;

    if (!targetId && this._pendingCode) {
      const found = await repo.getGatheringByCode(this._pendingCode);
      if (isStale()) return;
      if (found && found.gathering) {
        targetId = found.gathering.id;
        this.setData({ gatheringId: targetId });
      }
    }

    // 兼容小程序码扫码进入（scene 可能为 6 位房间口令或 gatheringId）
    if (!targetId && this._pendingScene) {
      const rawScene = String(this._pendingScene).trim();
      const byCode = await repo.getGatheringByCode(rawScene);
      if (isStale()) return;
      if (byCode && byCode.gathering) {
        targetId = byCode.gathering.id;
        this.setData({ gatheringId: targetId });
      } else {
        const byId = await repo.getGatheringById(rawScene);
        if (isStale()) return;
        if (byId && byId.gathering) {
          targetId = byId.gathering.id;
          this.setData({ gatheringId: targetId });
        }
      }
    }

    if (isStale()) return;

    if (!targetId) {
      wx.showToast({ title: '找不到这场约局', icon: 'none' });
      setTimeout(() => this.onBack(), 800);
      return;
    }

    // 若携带 code 兜底且按 id 查无此局，再按 code 查一次
    let initialSnapshot = await repo.getGatheringById(targetId);
    if (isStale()) return;
    if (!initialSnapshot && this._pendingCode) {
      const fallbackByCode = await repo.getGatheringByCode(this._pendingCode);
      if (isStale()) return;
      if (fallbackByCode && fallbackByCode.gathering) {
        targetId = fallbackByCode.gathering.id;
        initialSnapshot = fallbackByCode;
        this.setData({ gatheringId: targetId });
      }
    }

    if (isStale()) return;

    // 已拉到最新房间数据时立即首屏渲染，消除 pgdoc 切轮询期间的短暂空白等待
    if (initialSnapshot && initialSnapshot.gathering) {
      this._applySnapshot(
        initialSnapshot.gathering,
        initialSnapshot.responses || [],
        !app.getModeInfo().isLocal
      );
    }

    // 每次 onShow 先关闭旧 watcher 再建立新 watcher，防止重复监听
    this._closeWatcher();
    this._notFoundHandled = false;
    this._watcher = repo.watchGathering(targetId, {
      initialSnapshot,
      onChange: (snap) => {
        if (isStale() || !snap || !snap.gathering) return;
        // 兼容 realtime 与 cloud_poll，绝不把 cloud_poll 误当成本地降级
        const syncMode = snap.syncMode || (snap.mode === 'cloud' ? 'realtime' : 'local');
        const isCloudSync = snap.mode === 'cloud' || syncMode === 'realtime' || syncMode === 'cloud_poll';
        this._lastSyncMode = syncMode;
        this._applySnapshot(snap.gathering, snap.responses || [], isCloudSync);
      },
      onNotFound: () => {
        if (isStale() || this._notFoundHandled) return;
        this._notFoundHandled = true;
        this._closeWatcher();
        wx.showToast({ title: '找不到这场约局', icon: 'none' });
        setTimeout(() => this.onBack(), 800);
      }
    });

    if (this._justCreated) {
      this._justCreated = false;
      wx.showToast({ title: '建好了，先选自己的时间吧', icon: 'none', duration: 2200 });
    }
  },

  _applySnapshot(gathering, responses, isCloudHint) {
    this._gathering = gathering;
    this._responses = responses;

    const repo = app.getRepo();
    const modeInfo = app.getModeInfo();
    const isLocal = isCloudHint === true ? false : modeInfo.isLocal;
    const profile = repo.getActiveProfile();
    const myUid = profile.clientUid;

    const hasMyResponse = responses.some((r) => (
      r.clientUid === myUid || (r._openid && r._openid === myUid)
    ));

    // 云端模式仅发起人可拍板/解锁/修改约局；离线本地模式允许完整操作
    const isHost = Boolean(
      gathering.creatorUid &&
      (gathering.creatorUid === myUid || gathering._openid === myUid)
    );
    const canLock = isHost || isLocal;

    const filled = responses.length;
    const filledSummary = filled + '人已填';

    const avatars = ui.buildAvatarItems(responses, 0, 6);

    // 1. 计算连续时间窗调度与 5 级苹果绿热力图
    const sched = scheduler.computeSchedule({
      dates: gathering.dates,
      slots: gathering.slots,
      mode: gathering.mode,
      durationSlots: gathering.durationSlots || 1,
      requiredParticipants: gathering.requiredParticipants || [],
      responses,
      topK: 3
    });
    this._schedule = sched;

    // 2. 计算地点排雷分层 + 舒尔茨排名（零黑话自然人话）
    const spotRank = schulze.rankSpots({
      spots: gathering.spots || [],
      responses
    });
    this._spotRank = spotRank;

    const pendingVipText = (gathering.status === 'open' && sched.pendingRequiredNames.length > 0)
      ? ('等' + sched.pendingRequiredNames.join('、') + '填完就齐了')
      : '';

    // 3. 确定当前高亮的时间窗口
    const allWindows = sched.allWindows || [];
    let activeWin = null;
    if (this._userPickedWindowId) {
      activeWin = allWindows.find((w) => w.id === this._userPickedWindowId) || null;
    }
    if (!activeWin && sched.topWindows && sched.topWindows.length > 0) {
      activeWin = sched.topWindows[0];
    }

    // 4. 确定当前单选的地点（携带大致位置 subAddress 与原始元数据）
    const rankedRaw = spotRank.rankedSpots || [];
    let selectedSpotId = this._userPickedSpotId;
    if (!selectedSpotId || !rankedRaw.some((s) => s.id === selectedSpotId)) {
      selectedSpotId = rankedRaw.length > 0 ? rankedRaw[0].id : '';
    }

    const rankedSpots = rankedRaw.map((st, idx) => {
      const human = ui.formatSpotHuman(st, idx === 0);
      return {
        id: st.id,
        name: st.name,
        subAddress: ui.getSpotSubAddress(st),
        badgeText: human.badgeText,
        badgeType: human.badgeType,
        posterSub: human.posterSub
      };
    });

    const allVetoedNote = spotRank.allVetoed
      ? '大家各有顾虑，这是最少人反对的'
      : '';

    this.setData({
      isLocal,
      roomCode: gathering.code,
      title: gathering.title,
      mode: gathering.mode,
      hmLabelWidth: gathering.mode === 'hour' ? '92rpx' : '76rpx',
      status: gathering.status,
      isHost,
      canLock,
      hasMyResponse,
      avatars,
      filledSummary,
      pendingVipText,
      rankedSpots,
      allVetoedNote,
      selectedSpotId
    });

    this._renderScheduleSelection(activeWin, selectedSpotId, false);
  },

  _renderScheduleSelection(activeWin, selectedSpotId, showDetail) {
    const g = this._gathering;
    const sched = this._schedule;
    if (!g || !sched) return;

    const topWin = (sched.topWindows && sched.topWindows[0]) || null;
    const selectedWindowId = activeWin ? activeWin.id : '';
    const selectedIsBest = Boolean(activeWin && topWin && activeWin.id === topWin.id && !sched.allBusy);

    let selectedTimeTitle = '还没人填';
    let selectedTimeBadge = '';
    let selectedTimeDetail = '';
    let scheduleFallbackNote = '';

    const includeDate = ui.shouldIncludeDateInTitle(g.dates);
    if (activeWin) {
      const human = ui.formatWindowHuman(activeWin, g.mode, { includeDate });
      selectedTimeTitle = human.title;
      selectedTimeDetail = ui.formatAvailabilityDetail(activeWin.fullFreeCount, activeWin.maybeCount);
      if (sched.allBusy) {
        selectedTimeBadge = '';
        scheduleFallbackNote = '大家时间没凑上，可以群里商量下';
      } else {
        selectedTimeBadge = selectedIsBest ? '最齐' : '已选';
        if (sched.fallbackUsed && activeWin.missingRequiredNames && activeWin.missingRequiredNames.length > 0) {
          scheduleFallbackNote = '差' + activeWin.missingRequiredNames.join('、') + '没凑齐，这是最接近的';
        }
      }
    }

    const selectedFlatSet = new Set();
    let selectedDayIdx = -1;
    if (activeWin) {
      selectedDayIdx = activeWin.dayIndex;
      const dur = activeWin.durationSlots || 1;
      for (let k = 0; k < dur; k++) {
        selectedFlatSet.add(activeWin.flatStartIndex + k);
      }
    }

    const heatmapCols = g.dates.map((dk, idx) => {
      const meta = ui.formatCleanDateMeta(dk);
      return {
        key: meta.key,
        weekday: meta.weekday,
        mdShort: meta.mdShort,
        isSelectedCol: idx === selectedDayIdx
      };
    });

    // 转置为「时间槽为行，日期为列」，行头统一经 ui.normalizeSlotLabel 输出 中午/下午/晚上
    const heatmapRows = g.slots.map((slot, sIdx) => {
      const displayLabel = g.mode === 'hour'
        ? String(slot.label || '')
        : ui.normalizeSlotLabel(slot.label, slot.key);
      const cells = g.dates.map((dk, dIdx) => {
        const cell = (sched.heatmap[dIdx] && sched.heatmap[dIdx][sIdx]) || null;
        const attendable = cell ? (cell.fullCount + cell.maybeCount) : 0;
        const level = cell ? cell.level : 0;
        const flatIndex = cell ? cell.flatIndex : (dIdx * g.slots.length + sIdx);
        return {
          flatIndex,
          dayIndex: dIdx,
          slotIndex: sIdx,
          level,
          displayCount: attendable > 0 ? String(attendable) : '',
          isSelected: selectedFlatSet.has(flatIndex)
        };
      });
      return {
        slotKey: slot.key,
        label: displayLabel,
        cells
      };
    });

    const topWindowChips = (sched.topWindows || []).map((w) => {
      const h = ui.formatWindowHuman(w, g.mode, { includeDate });
      return {
        id: w.id,
        label: h.title
      };
    });

    let detailFreeText = '';
    let detailMaybeText = '';
    if (activeWin) {
      detailFreeText = (activeWin.fullFreeNames || []).join('、');
      detailMaybeText = (activeWin.maybeNames || []).join('、');
    }

    const dockSummaryText = this._buildDockSummary(
      g,
      selectedTimeTitle,
      selectedSpotId,
      this.data.canLock,
      this.data.hasMyResponse
    );

    this.setData({
      selectedWindowId,
      selectedTimeTitle,
      selectedTimeBadge,
      selectedIsBest,
      selectedTimeDetail,
      scheduleFallbackNote,
      topWindowChips,
      heatmapCols,
      heatmapRows,
      showCellDetail: Boolean(showDetail),
      detailFreeText,
      detailMaybeText,
      dockSummaryText
    });
  },

  _buildDockSummary(g, selectedTimeTitle, selectedSpotId, canLock, hasMyResponse) {
    if (g.status === 'locked' && g.decision) {
      const rawTime = g.decision.timeTitle || g.decision.windowLabel || '已定好时间';
      const normalizedTime = this._normalizeDecisionTimeTitle(rawTime, g.decision.slotKey);
      const spotPart = g.decision.spotName ? (' · ' + g.decision.spotName) : '';
      return '已约好 ' + normalizedTime + spotPart;
    }

    if (!this._responses || this._responses.length === 0) {
      return '还没人填，先选你的时间或发到群里';
    }

    const spotObj = (this.data.rankedSpots || []).find((s) => s.id === selectedSpotId)
      || (this._spotRank && this._spotRank.rankedSpots.find((s) => s.id === selectedSpotId));
    const spotPart = spotObj ? (' · ' + spotObj.name) : '';
    const prefix = (!canLock && !hasMyResponse) ? '目前最齐 ' : '已选 ';
    return prefix + selectedTimeTitle + spotPart;
  },

  _normalizeDecisionTimeTitle(rawTitle, slotKey) {
    const str = String(rawTitle || '').trim();
    if (!str) return '';
    const parts = str.split(/\s+/);
    if (parts.length >= 2) {
      const last = parts[parts.length - 1];
      const prefix = parts.slice(0, parts.length - 1).join(' ');
      return prefix + ' ' + ui.normalizeSlotLabel(last, slotKey);
    }
    return str;
  },

  onTapHeatmapCell(e) {
    if (!this._schedule || !this._gathering) return;
    const dayIndex = Number(e.currentTarget.dataset.day);
    const slotIndex = Number(e.currentTarget.dataset.slot);
    const slotsPerDay = this._gathering.slots.length;
    const dur = this._gathering.durationSlots || 1;

    const startSlot = Math.min(slotIndex, Math.max(0, slotsPerDay - dur));
    const flatStart = dayIndex * slotsPerDay + startSlot;
    const targetWin = (this._schedule.allWindows || []).find((w) => w.flatStartIndex === flatStart);

    if (!targetWin) {
      if (this._responses.length === 0 && this.data.status === 'open') {
        this.onTapEditMine();
      }
      return;
    }

    app.triggerLightHaptic(55);
    this._userPickedWindowId = targetWin.id;
    this._renderScheduleSelection(targetWin, this.data.selectedSpotId, true);
  },

  onSelectTopWindow(e) {
    const id = e.currentTarget.dataset.id;
    const win = (this._schedule && this._schedule.allWindows || []).find((w) => w.id === id);
    if (!win) return;
    app.triggerLightHaptic(55);
    this._userPickedWindowId = win.id;
    this._renderScheduleSelection(win, this.data.selectedSpotId, true);
  },

  onSelectSpot(e) {
    const spotId = e.currentTarget.dataset.id;
    if (!spotId || spotId === this.data.selectedSpotId) return;
    app.triggerLightHaptic(55);
    this._userPickedSpotId = spotId;

    const dockSummaryText = this._buildDockSummary(
      this._gathering,
      this.data.selectedTimeTitle,
      spotId,
      this.data.canLock,
      this.data.hasMyResponse
    );
    this.setData({
      selectedSpotId: spotId,
      dockSummaryText
    });
  },

  onTapEditMine() {
    if (!this.data.gatheringId) return;
    app.triggerLightHaptic(50);
    wx.navigateTo({
      url: '/pages/fill/fill?id=' + encodeURIComponent(this.data.gatheringId)
    });
  },

  // ==================== 顶栏 ··· 操作菜单 ====================

  onOpenRoomTools() {
    app.triggerLightHaptic(50);
    const items = [];
    if (this.data.roomCode) {
      items.push('复制房间口令 ' + this.data.roomCode);
    }
    if (this.data.status === 'open' && (this.data.isHost || this.data.isLocal)) {
      items.push('修改约局');
    }
    if (this.data.status === 'open' && this.data.hasMyResponse) {
      items.push('撤回我的填写');
    }
    if (this.data.status === 'open') {
      items.push('复制我的选档码');
      items.push('导入好友选档码');
    }
    if (this.data.canLock) {
      items.push('删除这场约局');
    }

    if (items.length === 0) return;

    wx.showActionSheet({
      itemList: items,
      success: async (res) => {
        const picked = items[res.tapIndex];
        if (!picked) return;

        if (picked.indexOf('复制房间口令') === 0) {
          wx.setClipboardData({
            data: this.data.roomCode,
            success: () => wx.showToast({ title: '口令已复制', icon: 'success' })
          });
          return;
        }

        if (picked === '修改约局') {
          wx.navigateTo({
            url: '/pages/create/create?editId=' + encodeURIComponent(this.data.gatheringId)
          });
          return;
        }

        if (picked === '撤回我的填写') {
          this._confirmWithdrawMyResponse();
          return;
        }

        if (picked === '复制我的选档码') {
          const exp = await app.getRepo().exportResponseCode(this.data.gatheringId);
          if (!exp.ok) {
            wx.showToast({ title: '你还没填呢，先选好再复制', icon: 'none' });
            return;
          }
          wx.setClipboardData({
            data: exp.code,
            success: () => wx.showToast({ title: '选档码已复制，发群里即可', icon: 'none' })
          });
          return;
        }

        if (picked === '导入好友选档码') {
          this.setData({ showImportSheet: true, importCodeText: '', importError: '' });
          return;
        }

        if (picked === '删除这场约局') {
          this._confirmDeleteCurrentRoom();
        }
      }
    });
  },

  _confirmWithdrawMyResponse() {
    const g = this._gathering;
    if (!g) return;
    wx.showModal({
      title: '撤回我的填写？',
      content: '撤回后你的时间和地点选择会从看板移除，随时可以再填。',
      confirmText: '撤回',
      confirmColor: '#FF3B30',
      success: async (res) => {
        if (!res.confirm || this._withdrawInFlight) return;
        this._withdrawInFlight = true;
        try {
          const repo = app.getRepo();
          const profile = repo.getActiveProfile();
          const delRes = await repo.deleteResponse(g.id, profile.clientUid);
          if (!delRes.ok) {
            wx.showToast({ title: delRes.error || '撤回失败，请重试', icon: 'none' });
            return;
          }
          app.triggerLightHaptic(60);
          wx.showToast({ title: '已撤回', icon: 'success' });
          if (delRes.gathering) {
            this._applySnapshot(delRes.gathering, delRes.responses || []);
          }
        } finally {
          this._withdrawInFlight = false;
        }
      }
    });
  },

  _confirmDeleteCurrentRoom() {
    const g = this._gathering;
    if (!g) return;
    wx.showModal({
      title: '删除这场约局？',
      content: '删除「' + (g.title || '这场约局') + '」后将无法恢复。',
      confirmText: '删除',
      confirmColor: '#FF3B30',
      success: async (res) => {
        if (!res.confirm || this._deleteInFlight) return;
        this._deleteInFlight = true;
        try {
          const repo = app.getRepo();
          const profile = repo.getActiveProfile();
          const opts = this.data.isLocal ? {} : { operatorUid: profile.clientUid };
          const delRes = await repo.deleteGathering(g.id, opts);
          if (!delRes.ok) {
            wx.showToast({ title: delRes.error || '删除失败', icon: 'none' });
            return;
          }
          this._notFoundHandled = true;
          this._closeWatcher();
          app.triggerLightHaptic(60);
          wx.showToast({ title: '已删除', icon: 'success' });
          setTimeout(() => this.onBack(), 450);
        } finally {
          this._deleteInFlight = false;
        }
      }
    });
  },

  closeImportSheet() {
    this.setData({ showImportSheet: false, importError: '' });
  },

  onImportTextInput(e) {
    this.setData({ importCodeText: e.detail.value || '', importError: '' });
  },

  async onConfirmImportCode() {
    const raw = String(this.data.importCodeText || '').trim();
    if (!raw) {
      this.setData({ importError: '先粘贴好友的选档码' });
      return;
    }
    const res = await app.getRepo().importResponseCode(this.data.gatheringId, raw);
    if (!res.ok) {
      this.setData({ importError: res.error || '选档码没识别出来，核对后再试' });
      return;
    }
    this.setData({ showImportSheet: false, importCodeText: '', importError: '' });
    wx.showToast({ title: '已合并到看板', icon: 'success' });
    if (res.gathering) {
      this._applySnapshot(res.gathering, res.responses || []);
    }
  },

  // ==================== 拍板定档 & 解锁重开 ====================

  onConfirmLock() {
    if (this.data.locking || !this._gathering) return;
    if (!this._responses || this._responses.length === 0) {
      wx.showModal({
        title: '还没人填时间',
        content: '要按默认时段先定下来吗？定好后也可以随时重新调整。',
        confirmText: '先定下来',
        confirmColor: '#007AFF',
        success: (mRes) => {
          if (mRes.confirm) {
            this._executeLockDecision();
          }
        }
      });
      return;
    }
    this._executeLockDecision();
  },

  async _executeLockDecision() {
    if (this._lockInFlight || this.data.locking || !this._gathering) return;
    this._lockInFlight = true;
    const g = this._gathering;
    const sched = this._schedule;

    let activeWin = null;
    if (sched && Array.isArray(sched.allWindows)) {
      activeWin = sched.allWindows.find((w) => w.id === this.data.selectedWindowId) || sched.topWindows[0] || null;
    }

    let dateKey = g.dates[0];
    let startSlot = g.slots[0];
    let endSlot = g.slots[Math.min((g.durationSlots || 1) - 1, g.slots.length - 1)];
    let timeTitle = '';
    let timeSub = '';
    let startTime = 0;
    let endTime = 0;

    const includeDateForLock = ui.shouldIncludeDateInTitle(g.dates);
    if (activeWin) {
      dateKey = activeWin.dateKey;
      startSlot = activeWin.startSlot;
      endSlot = activeWin.endSlot;
      const humanWin = ui.formatWindowHuman(activeWin, g.mode, { includeDate: includeDateForLock });
      timeTitle = humanWin.title;
      timeSub = humanWin.subTime;
      startTime = activeWin.startTime;
      endTime = activeWin.endTime;
    } else {
      const fallbackWin = { dateKey, startSlot, endSlot, durationSlots: g.durationSlots || 1 };
      const humanWin = ui.formatWindowHuman(fallbackWin, g.mode, { includeDate: includeDateForLock });
      timeTitle = humanWin.title;
      timeSub = humanWin.subTime;
      const unix = dateUtils.slotWindowToUnixSeconds(dateKey, startSlot, endSlot);
      startTime = unix.startTime;
      endTime = unix.endTime;
    }

    const spotItem = this.data.rankedSpots.find((s) => s.id === this.data.selectedSpotId) || null;
    const rawSpot = (this._spotRank && Array.isArray(this._spotRank.rankedSpots))
      ? (this._spotRank.rankedSpots.find((s) => s.id === this.data.selectedSpotId) || null)
      : null;

    const spotAddress = rawSpot
      ? (ui.getSpotSubAddress(rawSpot) || rawSpot.address || rawSpot.district || '')
      : (spotItem ? (spotItem.subAddress || '') : '');
    const hasValidCoords = Boolean(
      rawSpot &&
      typeof rawSpot.latitude === 'number' &&
      Number.isFinite(rawSpot.latitude) &&
      typeof rawSpot.longitude === 'number' &&
      Number.isFinite(rawSpot.longitude) &&
      !(rawSpot.latitude === 0 && rawSpot.longitude === 0)
    );

    const decision = {
      dateKey,
      dateShort: dateUtils.formatDateShort(dateKey),
      weekday: dateUtils.getWeekdayLabel(dateKey),
      slotKey: startSlot.key,
      startHour: startSlot.startHour,
      startMinute: startSlot.startMinute || 0,
      endHour: endSlot.endHour,
      endMinute: endSlot.endMinute || 0,
      timeTitle,
      timeSub,
      windowLabel: timeTitle,
      startTime,
      endTime,
      spotId: spotItem ? spotItem.id : '',
      spotName: spotItem ? spotItem.name : '',
      spotAddress,
      spotLatitude: hasValidCoords ? rawSpot.latitude : null,
      spotLongitude: hasValidCoords ? rawSpot.longitude : null,
      spotSub: spotItem ? (spotItem.posterSub || spotItem.badgeText || '') : ''
    };

    this.setData({ locking: true });
    try {
      const repo = app.getRepo();
      const profile = repo.getActiveProfile();
      const lockOpts = this.data.isLocal
        ? { operatorUid: g.creatorUid, operatorName: profile.nickname }
        : { operatorUid: profile.clientUid, operatorName: profile.nickname };

      const res = await repo.lockDecision(g.id, decision, lockOpts);
      this._lockInFlight = false;
      this.setData({ locking: false });

      if (!res.ok) {
        if (res.code === 'CLOUD_ERROR') {
          const detailLine = res.errorDetail ? ('\n(' + ui.truncateText(res.errorDetail, 120) + ')') : '';
          wx.showModal({
            title: '定下来没保存成功',
            content: (res.error || '暂时没连上服务器，请稍后再试') + detailLine,
            showCancel: false,
            confirmText: '知道了',
            confirmColor: '#007AFF'
          });
        } else {
          wx.showToast({ title: res.error || '只有发起人能拍板', icon: 'none' });
        }
        return;
      }

      if (res.gathering) {
        this._applySnapshot(res.gathering, this._responses);
      }
      app.triggerLightHaptic(60);
      wx.navigateTo({
        url: '/pages/invite/invite?id=' + encodeURIComponent(g.id)
      });
    } catch (err) {
      this._lockInFlight = false;
      this.setData({ locking: false });
      wx.showToast({ title: '拍板失败，请重试', icon: 'none' });
    }
  },

  onGoInvite() {
    wx.navigateTo({
      url: '/pages/invite/invite?id=' + encodeURIComponent(this.data.gatheringId)
    });
  },

  onUnlockRoom() {
    const g = this._gathering;
    if (!g || this._unlockInFlight) return;
    wx.showModal({
      title: '重新调整这场约局？',
      content: '解锁后大家就可以继续改时间和地点了。',
      confirmText: '重新调整',
      confirmColor: '#007AFF',
      success: async (res) => {
        if (!res.confirm || this._unlockInFlight) return;
        this._unlockInFlight = true;
        try {
          const repo = app.getRepo();
          const profile = repo.getActiveProfile();
          const opts = this.data.isLocal
            ? { operatorUid: g.creatorUid }
            : { operatorUid: profile.clientUid };
          const unlockRes = await repo.unlockDecision(g.id, opts);
          if (!unlockRes.ok) {
            wx.showToast({ title: unlockRes.error || '解锁失败', icon: 'none' });
            return;
          }
          wx.showToast({ title: '已重新开放', icon: 'success' });
          if (unlockRes.gathering) {
            this._applySnapshot(unlockRes.gathering, this._responses);
          }
        } finally {
          this._unlockInFlight = false;
        }
      }
    });
  },

  onBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) {
      wx.navigateBack();
    } else {
      wx.reLaunch({ url: '/pages/index/index' });
    }
  },

  noop() {},

  onShareAppMessage() {
    const title = this.data.title || '周末小聚';
    const hasSpots = this.data.rankedSpots && this.data.rankedSpots.length > 0;
    const prefix = hasSpots ? '来选时间和地点：' : '来选时间：';
    const query = 'id=' + encodeURIComponent(this.data.gatheringId) +
      (this.data.roomCode ? ('&code=' + encodeURIComponent(this.data.roomCode)) : '');
    return {
      title: prefix + title,
      path: '/pages/room/room?' + query
    };
  }
});
