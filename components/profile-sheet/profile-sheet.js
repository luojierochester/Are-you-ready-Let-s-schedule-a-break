/**
 * components/profile-sheet
 * Apple 风格个人设置弹层「我的名字」
 * - 严格使用合规 <input type="nickname"> 并同时接管 input / change / blur / confirm
 * - 通过实例字段 _latestDraft 防御 iOS 微信昵称快捷填充不触发 input 的经典坑
 * - 6 套 Apple 柔粉彩头像配色与 utils/ui.js AVATAR_PALETTES 一一对应
 */

const ui = require('../../utils/ui');
const schulze = require('../../utils/schulze');
const envConfig = require('../../config/env');

const MAX_NICK_LEN = envConfig.MAX_NICKNAME_LEN || 12;

const SWATCH_COLORS = [
  '#C6DDFB',
  '#C2EBD1',
  '#F5DCBA',
  '#DDD1F5',
  '#F5CCD7',
  '#BFE4EB'
];

const COLOR_LABELS = ['浅蓝', '浅绿', '暖杏', '浅紫', '玫粉', '浅青'];

const PROFILE_PALETTES = ui.AVATAR_PALETTES.map(function (pal, idx) {
  return {
    color: pal.fg,
    bg: pal.bg,
    fg: pal.fg,
    swatch: SWATCH_COLORS[idx] || pal.bg,
    label: COLOR_LABELS[idx] || ('配色' + (idx + 1))
  };
});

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

function resolvePaletteIndex(avatarColor) {
  const clean = String(avatarColor || '').trim().toUpperCase();
  if (!clean) return 0;
  for (let i = 0; i < PROFILE_PALETTES.length; i++) {
    const p = PROFILE_PALETTES[i];
    if (
      p.color.toUpperCase() === clean ||
      p.bg.toUpperCase() === clean ||
      p.swatch.toUpperCase() === clean
    ) {
      return i;
    }
  }
  return 0;
}

function normalizeNickname(raw) {
  const cleaned = String(raw || '').replace(/[\r\n\t]+/g, ' ').trim();
  return schulze.safeSliceChars(cleaned, MAX_NICK_LEN).trim();
}

Component({
  properties: {
    visible: {
      type: Boolean,
      value: false
    },
    nickname: {
      type: String,
      value: ''
    },
    avatarColor: {
      type: String,
      value: ''
    },
    allowClose: {
      type: Boolean,
      value: true
    },
    hintTitle: {
      type: String,
      value: '我的名字'
    },
    safeBottom: {
      type: Number,
      value: 34
    }
  },

  data: {
    palettes: PROFILE_PALETTES,
    activeIndex: 0,
    activeColor: PROFILE_PALETTES[0].color,
    activeBg: PROFILE_PALETTES[0].bg,
    activeFg: PROFILE_PALETTES[0].fg,
    draftNickname: '',
    avatarChar: '',
    hasRawText: false,
    canSave: false,
    sheetPadBottom: 34
  },

  observers: {
    'visible, nickname, avatarColor'(isVisible, nextNick, nextColor) {
      if (isVisible && !this._wasVisible) {
        this._wasVisible = true;
        this._lastPropNick = nextNick;
        this._lastPropColor = nextColor;
        this._openSheet(nextNick, nextColor);
      } else if (!isVisible && this._wasVisible) {
        this._wasVisible = false;
        this._clearPendingTimer();
      } else if (isVisible && this._wasVisible) {
        const nickChanged = nextNick !== this._lastPropNick;
        const colorChanged = nextColor !== this._lastPropColor;
        if (nickChanged || colorChanged) {
          this._lastPropNick = nextNick;
          this._lastPropColor = nextColor;
          this._openSheet(nextNick, nextColor);
        }
      }
    },
    safeBottom(val) {
      const safe = Math.max(0, Number(val) || 0);
      this.setData({
        sheetPadBottom: Math.max(24, safe + 16)
      });
    }
  },

  lifetimes: {
    attached() {
      this._wasVisible = false;
      this._lastPropNick = undefined;
      this._lastPropColor = undefined;
      this._latestDraft = '';
      this._isFocused = false;
      this._pendingSaveTimer = null;

      const safe = Math.max(0, Number(this.properties.safeBottom) || 0);
      this.setData({
        sheetPadBottom: Math.max(24, safe + 16)
      });

      if (this.properties.visible) {
        this._wasVisible = true;
        this._lastPropNick = this.properties.nickname;
        this._lastPropColor = this.properties.avatarColor;
        this._openSheet(this.properties.nickname, this.properties.avatarColor);
      }
    },
    detached() {
      this._clearPendingTimer();
    }
  },

  methods: {
    noop() {},

    _clearPendingTimer() {
      if (this._pendingSaveTimer) {
        clearTimeout(this._pendingSaveTimer);
        this._pendingSaveTimer = null;
      }
    },

    _openSheet(propNickname, propAvatarColor) {
      this._clearPendingTimer();
      this._isFocused = false;

      const rawNick = propNickname !== undefined ? propNickname : this.properties.nickname;
      const rawColor = propAvatarColor !== undefined ? propAvatarColor : this.properties.avatarColor;
      const initNick = normalizeNickname(rawNick);
      const palIdx = resolvePaletteIndex(rawColor);
      const pal = PROFILE_PALETTES[palIdx];
      const safe = Math.max(0, Number(this.properties.safeBottom) || 0);

      this._latestDraft = initNick;

      this.setData({
        activeIndex: palIdx,
        activeColor: pal.color,
        activeBg: pal.bg,
        activeFg: pal.fg,
        draftNickname: initNick,
        avatarChar: initNick ? ui.getAvatarChar(initNick) : '',
        hasRawText: initNick.length > 0,
        canSave: initNick.length > 0,
        sheetPadBottom: Math.max(24, safe + 16)
      });
    },

    _syncDraft(rawValue, writeBackInput) {
      const str = typeof rawValue === 'string' ? rawValue : '';
      this._latestDraft = str;
      const trimmed = normalizeNickname(str);
      const patch = {
        hasRawText: str.length > 0,
        canSave: trimmed.length > 0,
        avatarChar: trimmed ? ui.getAvatarChar(trimmed) : ''
      };
      if (writeBackInput) {
        patch.draftNickname = str;
      }
      this.setData(patch);
    },

    onMaskTap() {
      if (!this.properties.allowClose) return;
      this._clearPendingTimer();
      this.triggerEvent('close');
    },

    onCloseTap() {
      if (!this.properties.allowClose) return;
      triggerHaptic();
      this._clearPendingTimer();
      this.triggerEvent('close');
    },

    onNicknameFocus() {
      this._isFocused = true;
    },

    onNicknameInput(e) {
      const val = (e && e.detail && typeof e.detail.value === 'string') ? e.detail.value : '';
      // 不在 input 阶段强写 draftNickname，防止打断中文输入法组合态
      this._syncDraft(val, false);
    },

    onNicknameChange(e) {
      const val = (e && e.detail && typeof e.detail.value === 'string') ? e.detail.value : '';
      this._syncDraft(val, true);
    },

    onNicknameBlur(e) {
      this._isFocused = false;
      const val = (e && e.detail && typeof e.detail.value === 'string')
        ? e.detail.value
        : this._latestDraft;
      this._syncDraft(val, true);
    },

    onNicknameConfirm(e) {
      this._isFocused = false;
      const val = (e && e.detail && typeof e.detail.value === 'string')
        ? e.detail.value
        : this._latestDraft;
      this._syncDraft(val, true);
    },

    onNicknameReview(e) {
      const pass = e && e.detail ? e.detail.pass : true;
      if (pass === false) {
        this._syncDraft('', true);
        wx.showToast({
          title: '换个名字试试吧',
          icon: 'none'
        });
      }
    },

    onClearNickname() {
      triggerHaptic();
      this._latestDraft = '';
      this.setData({
        draftNickname: '',
        avatarChar: '',
        hasRawText: false,
        canSave: false
      });
    },

    onSelectColor(e) {
      const idx = e && e.currentTarget && e.currentTarget.dataset
        ? Number(e.currentTarget.dataset.index)
        : 0;
      if (!Number.isInteger(idx) || idx < 0 || idx >= PROFILE_PALETTES.length) return;
      if (idx === this.data.activeIndex) return;

      triggerHaptic();
      const pal = PROFILE_PALETTES[idx];
      this.setData({
        activeIndex: idx,
        activeColor: pal.color,
        activeBg: pal.bg,
        activeFg: pal.fg
      });
    },

    _commitSave() {
      const raw = typeof this._latestDraft === 'string'
        ? this._latestDraft
        : this.data.draftNickname;
      const finalName = normalizeNickname(raw);

      if (!finalName) {
        triggerHaptic();
        wx.showToast({
          title: '先写个名字吧',
          icon: 'none'
        });
        return;
      }

      triggerHaptic();
      this._latestDraft = finalName;
      this.setData({
        draftNickname: finalName,
        avatarChar: ui.getAvatarChar(finalName),
        hasRawText: true,
        canSave: true
      });

      this.triggerEvent('save', {
        nickname: finalName,
        avatarColor: this.data.activeColor || PROFILE_PALETTES[0].color
      });
    },

    onSaveTap() {
      this._clearPendingTimer();
      const currentTrimmed = normalizeNickname(
        typeof this._latestDraft === 'string'
          ? this._latestDraft
          : this.data.draftNickname
      );

      // 兜底防御：iOS 点击微信原生昵称条后立刻点保存时，blur 可能晚数十毫秒到达
      if (!currentTrimmed && this._isFocused) {
        this._pendingSaveTimer = setTimeout(() => {
          this._pendingSaveTimer = null;
          this._commitSave();
        }, 80);
        return;
      }

      this._commitSave();
    }
  }
});
