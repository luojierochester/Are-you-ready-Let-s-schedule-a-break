const app = getApp();
const scheduler = require('../../utils/scheduler');
const schulze = require('../../utils/schulze');
const codec = require('../../utils/codec');
const ui = require('../../utils/ui');

function formatEnvShort(envId) {
  const clean = String(envId || '').trim();
  if (!clean) return '未配置';
  if (clean.length <= 16) return clean;
  return clean.slice(0, 8) + '…' + clean.slice(-6);
}

Page({
  data: {
    navTotalHeight: 88,
    safeBottom: 34,
    isCloud: false,
    loading: true,
    openList: [],
    lockedList: [],
    hasAnyRoom: false,
    editingList: false,

    // 个人头像与名字设置
    hasSetNickname: false,
    profileNickname: '',
    profileAvatarColor: '',
    profileAvatarChar: '',
    profileAvatarBg: '#EBF2FC',
    profileAvatarFg: '#2B66B3',
    showProfileSheet: false,

    // 口令加入弹层
    showJoinSheet: false,
    joinCodeInput: '',
    joinError: '',
    joining: false,

    // 云端同步诊断轻弹层
    showModeSheet: false,
    diagStatusLabel: '离线本地',
    diagTone: 'gray',
    diagEnvShort: '未配置',
    diagDesc: '',
    diagLastError: ''
  },

  onLoad() {
    const metrics = app.getNavMetrics();
    const modeInfo = app.getModeInfo();
    this.setData({
      navTotalHeight: metrics.navTotalHeight,
      safeBottom: metrics.safeBottom,
      isCloud: modeInfo.isCloud
    });
    this._syncProfileState();
  },

  onShow() {
    this._syncProfileState();
    this.refreshList();
  },

  onPullDownRefresh() {
    this._syncProfileState();
    this.refreshList().then(() => {
      wx.stopPullDownRefresh();
    });
  },

  _syncProfileState() {
    const repo = app.getRepo();
    const profile = repo.getActiveProfile() || {};
    const hasSet = typeof repo.hasUserSetNickname === 'function'
      ? repo.hasUserSetNickname()
      : Boolean(String(profile.nickname || '').trim());
    const pal = ui.getAvatarPalette(profile.clientUid || profile.nickname, undefined, profile.avatarColor);

    this.setData({
      hasSetNickname: hasSet,
      profileNickname: hasSet ? String(profile.nickname || '').trim() : '',
      profileAvatarColor: profile.avatarColor || pal.fg,
      profileAvatarChar: hasSet ? ui.getAvatarChar(profile.nickname, '') : '',
      profileAvatarBg: pal.bg,
      profileAvatarFg: pal.fg
    });
  },

  async refreshList() {
    const seq = (this._refreshSeq || 0) + 1;
    this._refreshSeq = seq;
    const repo = app.getRepo();
    try {
      const list = await repo.listMyGatherings();
      if (seq !== this._refreshSeq) return;
      const modeInfo = app.getModeInfo();
      const openList = [];
      const lockedList = [];

      for (let i = 0; i < list.length; i++) {
        const g = list[i];
        let responses = Array.isArray(g.responses) ? g.responses : null;
        if (!responses) {
          const full = await repo.getGatheringById(g.id);
          if (seq !== this._refreshSeq) return;
          responses = full && Array.isArray(full.responses) ? full.responses : [];
        }

        if (g.status === 'locked') {
          lockedList.push(this._buildLockedCard(g, responses));
        } else {
          openList.push(this._buildOpenCard(g, responses));
        }
      }

      if (seq !== this._refreshSeq) return;
      const hasAnyRoom = (openList.length + lockedList.length) > 0;
      this.setData({
        loading: false,
        isCloud: modeInfo.isCloud,
        openList,
        lockedList,
        hasAnyRoom,
        editingList: hasAnyRoom ? this.data.editingList : false
      });
    } catch (err) {
      if (seq !== this._refreshSeq) return;
      this.setData({ loading: false });
      wx.showToast({ title: '加载失败，下拉重试', icon: 'none' });
    }
  },

  _buildOpenCard(g, responses) {
    const filled = responses.length;
    const progressText = filled + '人已填';

    const avatars = ui.buildAvatarItems(responses, 0, 6);

    const sched = scheduler.computeSchedule({
      dates: g.dates,
      slots: g.slots,
      mode: g.mode,
      durationSlots: g.durationSlots || 1,
      requiredParticipants: g.requiredParticipants || [],
      responses,
      topK: 1
    });

    const includeDate = ui.shouldIncludeDateInTitle(g.dates);
    let bestTimeTitle = '等你来选';
    let bestTimeHint = '还没人填';
    if (sched.topWindows.length > 0 && !sched.allBusy) {
      const topWin = sched.topWindows[0];
      const humanWin = ui.formatWindowHuman(topWin, g.mode, { includeDate });
      bestTimeTitle = humanWin.title;
      bestTimeHint = sched.fallbackUsed ? '最接近的时段' : '最多人有空';
    } else if (filled > 0) {
      bestTimeTitle = '时间还没凑上';
      bestTimeHint = '点开商量';
    }

    const spotRank = schulze.rankSpots({
      spots: g.spots || [],
      responses
    });
    const hasSpots = spotRank.totalSpots > 0;
    let bestSpotName = '';
    let bestSpotSubAddress = '';
    let bestSpotHint = '';
    let bestSpotTone = 'gray';

    if (hasSpots && spotRank.winner) {
      bestSpotName = spotRank.winner.name;
      bestSpotSubAddress = ui.getSpotSubAddress(spotRank.winner);
      const spotMeta = ui.formatSpotHuman(spotRank.winner, true);
      bestSpotHint = spotMeta.badgeText || '候选地点';
      bestSpotTone = spotMeta.badgeType;
    }

    return {
      id: g.id,
      title: g.title,
      progressText,
      avatars,
      bestTimeTitle,
      bestTimeHint,
      hasSpots,
      bestSpotName,
      bestSpotSubAddress,
      bestSpotHint,
      bestSpotTone
    };
  },

  _buildLockedCard(g, responses) {
    const decision = g.decision || {};
    const rawTime = String(decision.timeTitle || decision.windowLabel || '已定好时间').trim();
    const timeParts = rawTime.split(/\s+/);
    const summaryTime = timeParts.length >= 2
      ? (timeParts.slice(0, timeParts.length - 1).join(' ') + ' ' + ui.normalizeSlotLabel(timeParts[timeParts.length - 1], decision.slotKey))
      : rawTime;
    const summarySpot = String(decision.spotName || '').trim();
    const avatars = ui.buildAvatarItems(responses, 0, 5);

    return {
      id: g.id,
      title: g.title,
      summaryTime,
      summarySpot,
      avatars
    };
  },

  openProfileSheet() {
    app.triggerLightHaptic(50);
    this._syncProfileState();
    this.setData({ showProfileSheet: true });
  },

  onCloseProfileSheet() {
    this.setData({ showProfileSheet: false });
  },

  onSaveProfile(e) {
    const detail = (e && e.detail) || {};
    const repo = app.getRepo();
    repo.setActiveProfile({
      nickname: detail.nickname,
      avatarColor: detail.avatarColor
    });
    this._syncProfileState();
    this.setData({ showProfileSheet: false });
    app.triggerLightHaptic(60);
    wx.showToast({ title: '已保存', icon: 'success' });
  },

  onTapOpenCard(e) {
    if (this.data.editingList) return;
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/room/room?id=' + encodeURIComponent(id) });
  },

  onTapLockedCard(e) {
    if (this.data.editingList) return;
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/invite/invite?id=' + encodeURIComponent(id) });
  },

  onToggleEditList() {
    app.triggerLightHaptic(50);
    this.setData({ editingList: !this.data.editingList });
  },

  onTapDeleteCard(e) {
    const id = e.currentTarget.dataset.id;
    const title = e.currentTarget.dataset.title || '这场约局';
    if (!id) return;
    this._confirmDeleteGathering(id, title);
  },

  onLongPressCard(e) {
    const id = e.currentTarget.dataset.id;
    const title = e.currentTarget.dataset.title || '这场约局';
    if (!id) return;
    app.triggerLightHaptic(60);
    wx.showActionSheet({
      itemList: ['删除这场约局'],
      itemColor: '#FF3B30',
      success: (res) => {
        if (res.tapIndex === 0) {
          this._confirmDeleteGathering(id, title);
        }
      }
    });
  },

  _confirmDeleteGathering(id, title) {
    wx.showModal({
      title: '删除这场约局？',
      content: '删除「' + title + '」后将无法恢复。',
      confirmText: '删除',
      confirmColor: '#FF3B30',
      success: async (res) => {
        if (!res.confirm || this._deleteInFlight) return;
        this._deleteInFlight = true;
        try {
          const repo = app.getRepo();
          const modeInfo = app.getModeInfo();
          const profile = repo.getActiveProfile();
          const opts = modeInfo.isLocal ? {} : { operatorUid: profile.clientUid };
          const delRes = await repo.deleteGathering(id, opts);
          if (!delRes.ok) {
            wx.showToast({ title: delRes.error || '删除失败', icon: 'none' });
            return;
          }
          app.triggerLightHaptic(60);
          wx.showToast({ title: '已删除', icon: 'success' });
          this.refreshList();
        } finally {
          this._deleteInFlight = false;
        }
      }
    });
  },

  onTapCreate() {
    app.triggerLightHaptic();
    wx.navigateTo({ url: '/pages/create/create' });
  },

  openJoinSheet() {
    app.triggerLightHaptic();
    this.setData({
      showJoinSheet: true,
      joinCodeInput: '',
      joinError: '',
      joining: false
    });
  },

  closeJoinSheet() {
    this.setData({ showJoinSheet: false, joinError: '', joining: false });
  },

  onJoinInput(e) {
    this.setData({
      joinCodeInput: e.detail.value || '',
      joinError: ''
    });
  },

  onPasteClipboard() {
    wx.getClipboardData({
      success: (res) => {
        const text = String(res.data || '').trim();
        if (!text) {
          wx.showToast({ title: '剪贴板是空的', icon: 'none' });
          return;
        }
        this.setData({ joinCodeInput: text, joinError: '' });
      },
      fail: () => {
        wx.showToast({ title: '没读到剪贴板内容', icon: 'none' });
      }
    });
  },

  async onConfirmJoin() {
    if (this._joinInFlight || this.data.joining) return;

    const raw = String(this.data.joinCodeInput || '').trim();
    if (!raw) {
      this.setData({ joinError: '先输个口令或粘贴选档码吧' });
      return;
    }

    const repo = app.getRepo();
    this._joinInFlight = true;
    this.setData({ joining: true, joinError: '' });

    try {
      // 自动识别离线同步短口令 YJ1.
      if (raw.indexOf(codec.CODE_PREFIX) !== -1) {
        const decoded = codec.decodeResponseCode(raw);
        if (!decoded.ok) {
          this.setData({
            joining: false,
            joinError: '这段选档码不太完整，麻烦重新复制一下'
          });
          return;
        }

        const payload = decoded.data;
        const queryStart = Date.now();
        let target = null;
        if (payload.gatheringId) {
          target = await repo.getGatheringById(payload.gatheringId);
        }
        if (!target && payload.roomCode) {
          target = await repo.getGatheringByCode(payload.roomCode);
        }
        if (!target || !target.gathering) {
          const modeInfo = app.getModeInfo();
          const hasCloudErr = Boolean(modeInfo.lastErrorAt && modeInfo.lastErrorAt >= queryStart);
          this.setData({
            joining: false,
            joinError: hasCloudErr
              ? '没连上云端，请检查网络后重试'
              : '没找到这场约局，请让发起人先发口令'
          });
          return;
        }

        const importRes = await repo.importResponseCode(target.gathering.id, raw);
        if (!importRes.ok) {
          this.setData({
            joining: false,
            joinError: importRes.code === 'ROOM_LOCKED'
              ? '这场已经约好定下来啦，不能再改了'
              : (importRes.error || '没能加进去，请核对口令')
          });
          return;
        }

        this.setData({ showJoinSheet: false, joinCodeInput: '', joinError: '', joining: false });
        wx.showToast({
          title: '已加入 ' + (payload.nickname || '好友') + ' 的选择',
          icon: 'success'
        });
        wx.navigateTo({ url: '/pages/room/room?id=' + encodeURIComponent(target.gathering.id) });
        return;
      }

      // 6 位房间口令直达（精确区分云端网络异常 vs 口令不存在）
      const cleanCode = raw.replace(/\s+/g, '').toUpperCase();
      const queryStart = Date.now();
      const found = await repo.getGatheringByCode(cleanCode);
      if (!found || !found.gathering) {
        const modeInfo = app.getModeInfo();
        const hasCloudErr = Boolean(modeInfo.lastErrorAt && modeInfo.lastErrorAt >= queryStart);
        this.setData({
          joining: false,
          joinError: hasCloudErr
            ? '没连上云端，请检查网络后重试'
            : '没找到这个口令，检查一下是不是输错了'
        });
        return;
      }

      this.setData({ showJoinSheet: false, joinCodeInput: '', joinError: '', joining: false });
      const targetUrl = found.gathering.status === 'locked'
        ? ('/pages/invite/invite?id=' + encodeURIComponent(found.gathering.id))
        : ('/pages/room/room?id=' + encodeURIComponent(found.gathering.id));
      wx.navigateTo({ url: targetUrl });
    } catch (err) {
      this.setData({
        joining: false,
        joinError: '没连上云端，请检查网络后重试'
      });
    } finally {
      this._joinInFlight = false;
    }
  },

  openModeSheet() {
    app.triggerLightHaptic(50);
    const repo = app.getRepo();
    const modeInfo = app.getModeInfo();
    const diag = (repo && typeof repo.getCloudDiagnostics === 'function')
      ? repo.getCloudDiagnostics()
      : null;

    const isCloud = modeInfo.isCloud;
    const watchMode = (diag && diag.watchMode) || modeInfo.watchMode || (isCloud ? 'realtime' : 'local');
    let diagStatusLabel = '离线本地';
    let diagTone = 'gray';
    let diagDesc = '当前约局保存在本机，未开启多人实时同步；可通过口令加入或导出选档码手动合并。';

    if (isCloud) {
      if (watchMode === 'cloud_poll') {
        diagStatusLabel = '自动刷新';
        diagTone = 'blue';
        diagDesc = '已开启多人同步，看板每几秒自动刷新大家的最新选择，下拉也可随时更新。';
      } else {
        diagStatusLabel = '实时同步';
        diagTone = 'green';
        diagDesc = '已开启多人同步，大家选完时间和地点后，聚会看板会自动同步刷新。';
      }
    }

    const envId = (diag && diag.envId) || modeInfo.envId || '';
    const errCode = (diag && diag.lastErrorCode) || modeInfo.lastErrorCode || '';
    const errMsg = (diag && diag.lastErrorMsg) || modeInfo.lastErrorMsg || modeInfo.degradeReason || '';
    let diagLastError = '';
    if (errMsg) {
      const compact = ui.truncateText(errMsg, 72);
      diagLastError = errCode ? ('[' + errCode + '] ' + compact) : compact;
    }

    this.setData({
      showModeSheet: true,
      isCloud,
      diagStatusLabel,
      diagTone,
      diagEnvShort: formatEnvShort(envId),
      diagDesc,
      diagLastError
    });
  },

  closeModeSheet() {
    this.setData({ showModeSheet: false });
  },

  noop() {},

  onShareAppMessage() {
    return {
      title: '齐了么 · 约聚会凑时间选地点，一分钟搞定',
      path: '/pages/index/index'
    };
  }
});
