const app = getApp();
const dateUtils = require('../../utils/date');
const poster = require('../../utils/poster');
const schulze = require('../../utils/schulze');
const ui = require('../../utils/ui');

function isValidCoordPair(lat, lng) {
  return (
    typeof lat === 'number' &&
    Number.isFinite(lat) &&
    typeof lng === 'number' &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

function normalizeInviteTimeTitle(rawTitle, slotKey, fallbackWeekday) {
  const str = String(rawTitle || '').trim();
  if (!str) {
    return (fallbackWeekday || '') + ' ' + ui.normalizeSlotLabel('', slotKey || 'dinner');
  }
  const parts = str.split(/\s+/);
  if (parts.length >= 2) {
    const last = parts[parts.length - 1];
    const prefix = parts.slice(0, parts.length - 1).join(' ');
    return prefix + ' ' + ui.normalizeSlotLabel(last, slotKey);
  }
  return str;
}

Page({
  data: {
    navTotalHeight: 88,
    capsuleTop: 50,
    capsuleHeight: 32,
    safeBottom: 34,

    gatheringId: '',
    roomCode: '',
    loaded: false,
    title: '',
    monthText: '',
    dayText: '',
    timeTitle: '',
    timeSub: '',
    spotName: '',
    spotAddress: '',
    spotSecondLine: '',
    spotSecondIsGreen: false,
    hasSpotLocation: false,
    attendeeCount: 0,
    attendeeCols: 6,
    attendeeSlots: [],
    canUnlock: false,
    generating: false
  },

  onLoad(options) {
    const metrics = app.getNavMetrics();
    const gatheringId = (options && options.id) ? decodeURIComponent(options.id) : '';
    const code = (options && options.code) ? decodeURIComponent(options.code) : '';
    const scene = (options && options.scene) ? decodeURIComponent(options.scene) : '';

    this._gathering = null;
    this._responses = [];
    this._decision = null;
    this._posterPayload = null;
    this._spotLatitude = null;
    this._spotLongitude = null;

    this.setData({
      navTotalHeight: metrics.navTotalHeight,
      capsuleTop: metrics.capsuleTop,
      capsuleHeight: metrics.capsuleHeight,
      safeBottom: metrics.safeBottom,
      gatheringId
    });

    if (gatheringId || code || scene) {
      this._loadInvite(gatheringId, code, scene);
    } else {
      wx.showToast({ title: '找不到这张邀请卡', icon: 'none' });
      setTimeout(() => this.onBack(), 800);
    }
  },

  async _loadInvite(gatheringId, code, scene) {
    const repo = app.getRepo();
    let res = null;
    if (gatheringId) {
      res = await repo.getGatheringById(gatheringId);
    }
    if (!res && code) {
      res = await repo.getGatheringByCode(code);
    }
    if (!res && scene) {
      const cleanScene = String(scene).trim();
      res = await repo.getGatheringByCode(cleanScene);
      if (!res) {
        res = await repo.getGatheringById(cleanScene);
      }
    }
    if (!res || !res.gathering) {
      wx.showToast({ title: '找不到这张邀请卡', icon: 'none' });
      setTimeout(() => this.onBack(), 800);
      return;
    }

    const g = res.gathering;
    const responses = res.responses || [];
    const decision = g.decision || null;

    if (g.status !== 'locked' || !decision) {
      wx.redirectTo({
        url: '/pages/room/room?id=' + encodeURIComponent(g.id)
      });
      return;
    }

    this._gathering = g;
    this._responses = responses;
    this._decision = decision || {};

    const dateKey = decision.dateKey || (g.dates && g.dates[0]) || dateUtils.getUpcomingDates(1)[0];
    const dateMeta = ui.formatCleanDateMeta(dateKey);

    const timeTitle = normalizeInviteTimeTitle(
      decision.timeTitle || decision.windowLabel,
      decision.slotKey,
      dateMeta.weekday
    );
    const timeSub = decision.timeSub || (
      Number.isInteger(decision.startHour)
        ? (dateUtils.pad2(decision.startHour) + ':' + dateUtils.pad2(decision.startMinute || 0) + ' 见')
        : '18:30 见'
    );

    const spotName = String(decision.spotName || '').trim();

    // 从 gathering.spots 与 responses[].newSpots 归并反查地点元数据（兼容旧拍板数据）
    let matchedSpot = null;
    if (spotName || decision.spotId) {
      const merged = schulze.mergeSpots(g.spots || [], responses);
      const mergedSpots = merged && Array.isArray(merged.spots) ? merged.spots : [];
      if (decision.spotId) {
        matchedSpot = mergedSpots.find((s) => (
          s.id === decision.spotId ||
          (Array.isArray(s.aliasIds) && s.aliasIds.indexOf(decision.spotId) !== -1)
        )) || null;
      }
      if (!matchedSpot && spotName) {
        const normName = schulze.normalizeSpotKey(spotName);
        matchedSpot = mergedSpots.find((s) => s.normKey === normName) || null;
      }
    }

    const spotAddress = String(decision.spotAddress || '').trim() ||
      (matchedSpot ? ui.getSpotSubAddress(matchedSpot) : '');
    const spotSub = ui.normalizeSpotSubLabel(decision.spotSub) || (spotName ? '没人反对' : '');

    // 优先展示精准大致位置，其次回退展示柔和共识副文案
    const spotSecondLine = spotAddress || spotSub;
    const spotSecondIsGreen = !spotAddress && Boolean(spotSub) && spotSub.indexOf('没人反对') !== -1;

    const decisionLat = typeof decision.spotLatitude === 'number' ? decision.spotLatitude : null;
    const decisionLng = typeof decision.spotLongitude === 'number' ? decision.spotLongitude : null;
    const spotLat = isValidCoordPair(decisionLat, decisionLng)
      ? decisionLat
      : (matchedSpot && isValidCoordPair(matchedSpot.latitude, matchedSpot.longitude) ? matchedSpot.latitude : null);
    const spotLng = isValidCoordPair(decisionLat, decisionLng)
      ? decisionLng
      : (matchedSpot && isValidCoordPair(matchedSpot.latitude, matchedSpot.longitude) ? matchedSpot.longitude : null);

    const hasSpotLocation = Boolean(spotName && isValidCoordPair(spotLat, spotLng));
    this._spotLatitude = hasSpotLocation ? spotLat : null;
    this._spotLongitude = hasSpotLocation ? spotLng : null;

    // 构造参与者列表（若 0 人响应则展示发起人本人，并兼容用户自选 avatarColor）
    const attendeeRaw = responses.length > 0
      ? responses
      : [{ clientUid: g.creatorUid || 'host', nickname: g.creatorName || '发起人' }];

    const attendeeCount = attendeeRaw.length;
    const attendeeSlots = [];
    if (attendeeRaw.length > 6) {
      for (let i = 0; i < 5; i++) {
        const p = attendeeRaw[i];
        const pal = ui.getAvatarPalette(p.clientUid || p.nickname, i, p.avatarColor);
        attendeeSlots.push({
          key: p.clientUid || ('att_' + i),
          char: ui.getAvatarChar(p.nickname),
          displayName: ui.truncateText(p.nickname, 3),
          cls: pal.cls,
          isOverflow: false
        });
      }
      attendeeSlots.push({
        key: 'att_overflow',
        char: '+' + (attendeeRaw.length - 5),
        displayName: '等' + attendeeCount + '人',
        cls: 'avatar--overflow',
        isOverflow: true
      });
    } else {
      for (let i = 0; i < attendeeRaw.length; i++) {
        const p = attendeeRaw[i];
        const pal = ui.getAvatarPalette(p.clientUid || p.nickname, i, p.avatarColor);
        attendeeSlots.push({
          key: p.clientUid || ('att_' + i),
          char: ui.getAvatarChar(p.nickname),
          displayName: ui.truncateText(p.nickname, 3),
          cls: pal.cls,
          isOverflow: false
        });
      }
    }

    const attendeeCols = Math.min(6, Math.max(attendeeSlots.length, 4));

    this._posterPayload = {
      title: g.title,
      monthText: dateMeta.monthText,
      dayText: dateMeta.dayText,
      timeTitle,
      timeSub,
      spotName,
      spotAddress,
      spotSub,
      roomCode: g.code,
      attendees: attendeeRaw,
      attendeeCount
    };

    const modeInfo = app.getModeInfo();
    const profile = repo.getActiveProfile() || {};
    const myUid = profile.clientUid || '';
    const isHost = Boolean(
      g.creatorUid && (g.creatorUid === myUid || g._openid === myUid)
    );
    const canUnlock = isHost || modeInfo.isLocal;

    this.setData({
      gatheringId: g.id,
      roomCode: g.code,
      loaded: true,
      title: g.title,
      monthText: dateMeta.monthText,
      dayText: dateMeta.dayText,
      timeTitle,
      timeSub,
      spotName,
      spotAddress,
      spotSecondLine,
      spotSecondIsGreen,
      hasSpotLocation,
      attendeeCount,
      attendeeCols,
      attendeeSlots,
      canUnlock
    });
  },

  /**
   * 一键调用高德/微信内置地图导航（失败或无坐标时平滑降级复制地点名）
   */
  onOpenSpotLocation() {
    const spotName = this.data.spotName;
    if (!spotName) return;
    app.triggerLightHaptic(50);

    if (
      this.data.hasSpotLocation &&
      isValidCoordPair(this._spotLatitude, this._spotLongitude) &&
      typeof wx.openLocation === 'function'
    ) {
      wx.openLocation({
        latitude: this._spotLatitude,
        longitude: this._spotLongitude,
        name: spotName,
        address: this.data.spotAddress || spotName,
        scale: 16,
        fail: (err) => {
          const msg = String((err && err.errMsg) || '').toLowerCase();
          if (msg.indexOf('cancel') !== -1) return;
          this._fallbackCopySpotLocation();
        }
      });
      return;
    }

    this._fallbackCopySpotLocation();
  },

  _fallbackCopySpotLocation() {
    const spotName = this.data.spotName;
    const spotAddress = this.data.spotAddress;
    const text = spotAddress ? (spotName + ' ' + spotAddress) : spotName;
    if (!text) return;
    wx.setClipboardData({
      data: text,
      success: () => {
        wx.showToast({ title: '已复制地点，可粘贴导航', icon: 'none' });
      }
    });
  },

  onCopyRoomCode() {
    if (!this.data.roomCode) return;
    app.triggerLightHaptic(50);
    wx.setClipboardData({
      data: this.data.roomCode,
      success: () => {
        wx.showToast({ title: '口令已复制', icon: 'success' });
      }
    });
  },

  /**
   * 同步计算 10 位秒级 Unix 时间戳并直接调用 wx.addPhoneCalendar（严禁先 await 丢失用户手势上下文）
   */
  onAddToCalendar() {
    if (!this._gathering) return;
    app.triggerLightHaptic(50);
    const g = this._gathering;
    const d = this._decision || {};
    const title = this.data.title || '好友聚会';
    const location = this.data.spotAddress
      ? (this.data.spotName + ' ' + this.data.spotAddress)
      : (this.data.spotName || '');
    const dateKey = d.dateKey || (g && g.dates && g.dates[0]) || dateUtils.getUpcomingDates(1)[0];

    let startTime = Number(d.startTime);
    let endTime = Number(d.endTime);

    const valid10Digit = (ts) => (
      Number.isInteger(ts) && ts >= 1000000000 && ts <= 9999999999
    );

    if (!valid10Digit(startTime) || !valid10Digit(endTime) || endTime <= startTime) {
      const startHour = Number.isInteger(d.startHour) ? d.startHour : 18;
      const startMinute = Number.isInteger(d.startMinute) ? d.startMinute : 0;
      const endHour = Number.isInteger(d.endHour) && d.endHour > startHour ? d.endHour : Math.min(23, startHour + 2);
      const endMinute = Number.isInteger(d.endMinute) ? d.endMinute : 0;
      const unix = dateUtils.slotWindowToUnixSeconds(
        dateKey,
        { startHour, startMinute, endHour, endMinute },
        { startHour, startMinute, endHour, endMinute }
      );
      startTime = unix.startTime;
      endTime = unix.endTime;
    }

    const description = (this.data.timeTitle ? (this.data.timeTitle + ' ') : '') +
      (location ? ('地点：' + location + ' ') : '') +
      (this.data.roomCode ? ('齐了么口令：' + this.data.roomCode) : '');

    if (typeof wx.addPhoneCalendar !== 'function') {
      this._showCalendarFallbackModal(description);
      return;
    }

    wx.addPhoneCalendar({
      title,
      startTime,
      endTime,
      location,
      description,
      alarm: true,
      alarmOffset: 3600,
      success: () => {
        wx.showToast({ title: '已记到系统日历', icon: 'success' });
      },
      fail: (err) => {
        const msg = String((err && err.errMsg) || '').toLowerCase();
        if (msg.indexOf('cancel') !== -1) {
          return;
        }
        if (msg.indexOf('auth') !== -1 || msg.indexOf('deny') !== -1 || msg.indexOf('permission') !== -1) {
          wx.showModal({
            title: '需要日历权限',
            content: '打开系统日历权限后，就能把这场聚会直接记到日历里啦。',
            confirmText: '去打开',
            confirmColor: '#007AFF',
            success: (mRes) => {
              if (mRes.confirm && typeof wx.openSetting === 'function') {
                wx.openSetting();
              }
            }
          });
          return;
        }
        this._showCalendarFallbackModal(description);
      }
    });
  },

  _showCalendarFallbackModal(summaryText) {
    const metrics = app.getNavMetrics();
    const isDesktop = metrics.platform === 'devtools' || metrics.platform === 'windows' || metrics.platform === 'mac';
    wx.showModal({
      title: isDesktop ? '请在手机微信里使用' : '没能写入系统日历',
      content: isDesktop
        ? '电脑或开发工具暂不支持写入系统日历，在手机微信里点一下就能直接记好。'
        : '可以先复制时间地点信息，手动记一下。',
      confirmText: '复制信息',
      confirmColor: '#007AFF',
      success: (mRes) => {
        if (mRes.confirm) {
          wx.setClipboardData({
            data: this.data.title + ' · ' + summaryText,
            success: () => wx.showToast({ title: '已复制', icon: 'success' })
          });
        }
      }
    });
  },

  /**
   * Canvas 2D 实时绘制并经 wx.previewImage 零权限长按存图/转发微信群
   */
  async onSaveAndSharePoster() {
    if (this.data.generating || !this._posterPayload) return;
    app.triggerLightHaptic(55);

    this.setData({ generating: true });
    wx.showLoading({ title: '生成邀请卡…', mask: true });

    try {
      const result = await poster.renderInvitePoster(
        this,
        '#invitePosterCanvas',
        this._posterPayload
      );
      wx.hideLoading();
      this.setData({ generating: false });

      wx.previewImage({
        urls: [result.tempFilePath],
        current: result.tempFilePath
      });
    } catch (err) {
      wx.hideLoading();
      this.setData({ generating: false });
      wx.showToast({ title: '生成失败，请重试', icon: 'none' });
    }
  },

  onUnlockFromInvite() {
    const g = this._gathering;
    if (!g || !this.data.canUnlock || this._unlocking) return;
    app.triggerLightHaptic(50);
    wx.showModal({
      title: '重新调整这场约局？',
      content: '解锁后大家就可以继续改时间和地点了。',
      confirmText: '重新调整',
      confirmColor: '#007AFF',
      success: async (res) => {
        if (!res.confirm || this._unlocking) return;
        this._unlocking = true;
        try {
          const repo = app.getRepo();
          const modeInfo = app.getModeInfo();
          const profile = repo.getActiveProfile() || {};
          const opts = modeInfo.isLocal
            ? { operatorUid: g.creatorUid }
            : { operatorUid: profile.clientUid };
          const unlockRes = await repo.unlockDecision(g.id, opts);
          if (!unlockRes.ok) {
            wx.showToast({ title: unlockRes.error || '解锁失败，请重试', icon: 'none' });
            return;
          }
          app.triggerLightHaptic(60);
          wx.showToast({ title: '已重新开放', icon: 'success' });
          setTimeout(() => {
            wx.redirectTo({
              url: '/pages/room/room?id=' + encodeURIComponent(g.id)
            });
          }, 350);
        } finally {
          this._unlocking = false;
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

  onShareAppMessage() {
    const spotPart = this.data.spotName ? (' · ' + this.data.spotName) : '';
    const query = 'id=' + encodeURIComponent(this.data.gatheringId) +
      (this.data.roomCode ? ('&code=' + encodeURIComponent(this.data.roomCode)) : '');
    return {
      title: '约好了！' + this.data.title + ' · ' + this.data.timeTitle + spotPart,
      path: '/pages/invite/invite?' + query
    };
  }
});
