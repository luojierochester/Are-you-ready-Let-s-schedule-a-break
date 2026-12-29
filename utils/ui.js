/**
 * 《齐了么》UI 视觉与自然人话文案辅助工具（v2.0 通用聚会版）
 * 严格零算法术语（绝不出现“舒尔茨”“共识%”“0排雷”“全胜”等技术黑话）
 * 全场景通用口语（按时段 / 中午·下午·晚上 / 想去 / 没人反对）
 * 严格 CommonJS，零外部依赖
 */

const dateUtils = require('./date');

const AVATAR_PALETTES = [
  { bg: '#EBF2FC', fg: '#2B66B3', swatch: '#C6DDFB', cls: 'avatar--1' },
  { bg: '#EBF7EF', fg: '#277844', swatch: '#C2EBD1', cls: 'avatar--2' },
  { bg: '#FAF2E6', fg: '#996420', swatch: '#F5DCBA', cls: 'avatar--3' },
  { bg: '#F2EEF9', fg: '#66499E', swatch: '#DDD1F5', cls: 'avatar--4' },
  { bg: '#FBEFF2', fg: '#A8445E', swatch: '#F5CCD7', cls: 'avatar--5' },
  { bg: '#EBF5F7', fg: '#2B6F7D', swatch: '#BFE4EB', cls: 'avatar--6' }
];

const CN_PREFIXES = ['小', '老', '阿', '大'];

const LEGACY_SLOT_LABEL_MAP = {
  午饭: '中午',
  下午茶: '下午',
  晚饭: '晚上',
  没人忌口: '没人反对'
};

/**
 * 统一地点副文案（兼容旧云端定档文档中的历史标签）
 * @param {string} rawSub
 * @returns {string}
 */
function normalizeSpotSubLabel(rawSub) {
  const clean = String(rawSub || '').trim();
  if (!clean) return '';
  return LEGACY_SLOT_LABEL_MAP[clean] || clean;
}

/**
 * 统一时段展示词（兼容旧云端文档中可能残留的 午饭/下午茶/晚饭）
 * @param {string} rawLabel
 * @param {string} [slotKey]
 * @returns {string}
 */
function normalizeSlotLabel(rawLabel, slotKey) {
  const clean = String(rawLabel || '').trim();
  if (clean && LEGACY_SLOT_LABEL_MAP[clean]) {
    return LEGACY_SLOT_LABEL_MAP[clean];
  }
  if (clean) return clean;
  if (slotKey === 'lunch') return '中午';
  if (slotKey === 'tea') return '下午';
  if (slotKey === 'dinner') return '晚上';
  return '晚上';
}

/**
 * 提取优雅单字头像字（如：阿杰->杰，小陈->陈，周周->周）
 * 空名字时返回兜底字（默认 '友'，传入 '' 则返回空串供图标兜底）
 * @param {string} nickname
 * @param {string} [fallbackChar='友']
 * @returns {string}
 */
function getAvatarChar(nickname, fallbackChar) {
  const clean = String(nickname || '').trim();
  if (!clean) {
    return fallbackChar !== undefined ? String(fallbackChar) : '友';
  }
  const chars = Array.from(clean);
  if (chars.length === 2 && CN_PREFIXES.indexOf(chars[0]) !== -1) {
    return chars[1];
  }
  const first = chars[0];
  return /[a-z]/.test(first) ? first.toUpperCase() : first;
}

/**
 * 确定性分配 Apple 柔粉彩头像配色（优先匹配用户自选 avatarColor）
 * @param {string} seed
 * @param {number} [indexHint]
 * @param {string} [preferredColor]
 */
function getAvatarPalette(seed, indexHint, preferredColor) {
  const colorStr = String(preferredColor || '').trim().toUpperCase();
  if (colorStr) {
    for (let i = 0; i < AVATAR_PALETTES.length; i++) {
      if (
        AVATAR_PALETTES[i].fg.toUpperCase() === colorStr ||
        AVATAR_PALETTES[i].bg.toUpperCase() === colorStr ||
        AVATAR_PALETTES[i].swatch.toUpperCase() === colorStr
      ) {
        return AVATAR_PALETTES[i];
      }
    }
  }
  if (typeof indexHint === 'number' && indexHint >= 0) {
    return AVATAR_PALETTES[indexHint % AVATAR_PALETTES.length];
  }
  const str = String(seed || '');
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  const idx = Math.abs(hash) % AVATAR_PALETTES.length;
  return AVATAR_PALETTES[idx];
}

/**
 * 构建头像展示数组（自动处理 >6 人防溢出与待填虚线问号圆点）
 * @param {object[]} responses
 * @param {number} [expectedCount=0]
 * @param {number} [maxVisible=6]
 */
function buildAvatarItems(responses, expectedCount, maxVisible) {
  const list = Array.isArray(responses) ? responses : [];
  const limit = Number.isInteger(maxVisible) && maxVisible > 0 ? maxVisible : 6;
  const items = [];

  const needPendingDot = expectedCount && expectedCount > list.length && list.length < limit;

  if (list.length > limit) {
    const showCount = Math.max(1, limit - 1);
    for (let i = 0; i < showCount; i++) {
      const r = list[i];
      const pal = getAvatarPalette(r.clientUid || r.nickname, i, r.avatarColor);
      items.push({
        key: r.clientUid || r._id || ('a_' + i),
        clientUid: r.clientUid || '',
        nickname: r.nickname || '好友',
        char: getAvatarChar(r.nickname),
        cls: pal.cls,
        bg: pal.bg,
        fg: pal.fg,
        isEmpty: false,
        isOverflow: false
      });
    }
    items.push({
      key: 'overflow_bubble',
      clientUid: '',
      nickname: '等' + list.length + '人',
      char: '+' + (list.length - showCount),
      cls: 'avatar--overflow',
      bg: '#F2F2F7',
      fg: '#6E6E73',
      isEmpty: false,
      isOverflow: true
    });
    return items;
  }

  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    const pal = getAvatarPalette(r.clientUid || r.nickname, i, r.avatarColor);
    items.push({
      key: r.clientUid || r._id || ('a_' + i),
      clientUid: r.clientUid || '',
      nickname: r.nickname || '好友',
      char: getAvatarChar(r.nickname),
      cls: pal.cls,
      bg: pal.bg,
      fg: pal.fg,
      isEmpty: false,
      isOverflow: false
    });
  }

  if (needPendingDot) {
    items.push({
      key: 'pending_slot',
      clientUid: '',
      nickname: '待填',
      char: '?',
      cls: 'avatar--empty',
      bg: '#F5F5F7',
      fg: '#8E8E93',
      isEmpty: true,
      isOverflow: false
    });
  }

  return items;
}

/**
 * 格式化干净的月/日与星期（不带冗余前导零，如 1/2 周六、12/31 周四）
 * 严格走纯数字 dateUtils.parseDateKey，100% iOS 安全
 */
function formatCleanDateMeta(dateKey) {
  const d = dateUtils.parseDateKey(dateKey);
  if (!d) {
    return {
      key: String(dateKey || ''),
      month: 1,
      day: 1,
      monthText: '1月',
      dayText: '1',
      mdShort: '1/1',
      weekday: ''
    };
  }
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const weekday = dateUtils.WEEKDAY_LABELS[d.getDay()];
  return {
    key: dateUtils.formatDateKey(d),
    month,
    day,
    monthText: month + '月',
    dayText: String(day),
    mdShort: month + '/' + day,
    weekday
  };
}

/**
 * 判断候选日期是否跨周或存在重复星期（需要展示具体月/日，如 1/16 周六 晚上）
 * @param {string[]} dates
 * @returns {boolean}
 */
function shouldIncludeDateInTitle(dates) {
  const list = Array.isArray(dates) ? dates : [];
  if (list.length === 0) return false;
  if (list.length > 7) return true;

  const weekdays = new Set();
  let minTs = Infinity;
  let maxTs = -Infinity;
  for (let i = 0; i < list.length; i++) {
    const d = dateUtils.parseDateKey(list[i]);
    if (!d) continue;
    const dow = d.getDay();
    if (weekdays.has(dow)) return true;
    weekdays.add(dow);
    const ts = d.getTime();
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
  }

  return Number.isFinite(minTs) && Number.isFinite(maxTs) && (maxTs - minTs) >= 7 * 86400 * 1000;
}

/**
 * 将调度窗口转成极简人话标题与见面时间
 * - 常规单周局：{ title: '周六 晚上', subTime: '18:30 见' }
 * - 跨周/多周局（includeDate=true）：{ title: '1/16 周六 晚上', subTime: '18:30 见' }
 */
function formatWindowHuman(win, mode, options) {
  if (!win) {
    return { title: '待定时间', subTime: '' };
  }
  const opts = options || {};
  const includeDate = Boolean(opts.includeDate);
  const meta = formatCleanDateMeta(win.dateKey);
  const dayPrefix = includeDate ? (meta.mdShort + ' ' + meta.weekday) : meta.weekday;
  const startSlot = win.startSlot || {};
  const endSlot = win.endSlot || startSlot;

  if (mode === 'hour') {
    const startText = dateUtils.pad2(startSlot.startHour || 18) + ':' + dateUtils.pad2(startSlot.startMinute || 0);
    const endText = dateUtils.pad2(endSlot.endHour || ((startSlot.startHour || 18) + 1)) + ':' + dateUtils.pad2(endSlot.endMinute || 0);
    if (win.durationSlots && win.durationSlots > 1) {
      return {
        title: dayPrefix + ' ' + startText + '-' + endText,
        subTime: startText + ' 见'
      };
    }
    return {
      title: dayPrefix + ' ' + startText,
      subTime: startText + ' 见'
    };
  }

  // 时段模式（中午 / 下午 / 晚上）
  const slotName = normalizeSlotLabel(startSlot.label, startSlot.key);
  let meetStr = dateUtils.pad2(startSlot.startHour || 18) + ':00 见';
  if (startSlot.key === 'dinner') {
    meetStr = '18:30 见';
  } else if (startSlot.key === 'lunch') {
    meetStr = '12:00 见';
  } else if (startSlot.key === 'tea') {
    meetStr = '15:00 见';
  }
  return {
    title: dayPrefix + ' ' + slotName,
    subTime: meetStr
  };
}

/**
 * 格式化时间可用人数人话文案（如：4人有空 · 1人勉强）
 */
function formatAvailabilityDetail(fullCount, maybeCount) {
  const f = Number(fullCount) || 0;
  const m = Number(maybeCount) || 0;
  if (f > 0 && m > 0) return f + '人有空 · ' + m + '人勉强';
  if (f > 0) return f + '人有空';
  if (m > 0) return m + '人勉强';
  return '暂无人有空';
}

/**
 * 将地点投票统计转化为零黑话、全场景通用的自然人话文案
 * 绝不出现“舒尔茨”“共识94%”“0排雷”“全胜”等术语，也绝不局限于“约饭/忌口”
 */
function formatSpotHuman(spotStat, isTop) {
  if (!spotStat) {
    return { subText: '', badgeText: '', badgeType: 'gray', posterSub: '' };
  }

  const love = Number(spotStat.loveCount) || 0;
  const ok = Number(spotStat.okCount) || 0;
  const veto = Number(spotStat.vetoCount) || 0;
  const totalVoters = Number(spotStat.totalVoters) || 0;
  const canGo = love + ok;

  if (totalVoters === 0) {
    return {
      subText: '',
      badgeText: '还没人选',
      badgeType: 'gray',
      posterSub: ''
    };
  }

  if (veto === 0) {
    if (isTop) {
      return {
        subText: love > 0 ? (love + '人想去') : (canGo > 0 ? (canGo + '人可去') : ''),
        badgeText: '没人反对',
        badgeType: 'green',
        posterSub: '没人反对'
      };
    }
    return {
      subText: love > 0 ? (love + '人想去') : '',
      badgeText: love > 0 ? (love + '人想去') : (canGo > 0 ? (canGo + '人可去') : '没人反对'),
      badgeType: 'gray',
      posterSub: '没人反对'
    };
  }

  const rawSummary = spotStat.vetoSummary
    ? String(spotStat.vetoSummary).replace(/排雷/g, '不去')
    : (veto + '人不去');
  const primaryVeto = rawSummary.split(' · ')[0];

  return {
    subText: love > 0 ? (love + '人想去') : '',
    badgeText: primaryVeto,
    badgeType: 'red',
    posterSub: primaryVeto
  };
}

/**
 * 提取地点的精简大致位置展示文本（优先 subAddress，其次 district/address）
 * @param {object} spot
 * @returns {string}
 */
function getSpotSubAddress(spot) {
  if (!spot || typeof spot !== 'object') return '';
  const sub = String(spot.subAddress || '').trim();
  if (sub) return sub;
  const dist = String(spot.district || '').trim();
  const addr = String(spot.address || '').trim();
  if (dist && addr && addr.indexOf(dist) !== 0) {
    return dist + ' · ' + addr;
  }
  return addr || dist;
}

/**
 * 截断过长昵称或标题用于单行展示
 */
function truncateText(text, maxChars) {
  const chars = Array.from(String(text || '').trim());
  if (chars.length <= maxChars) return chars.join('');
  return chars.slice(0, maxChars).join('') + '…';
}

module.exports = {
  AVATAR_PALETTES,
  normalizeSlotLabel,
  normalizeSpotSubLabel,
  getAvatarChar,
  getAvatarPalette,
  buildAvatarItems,
  formatCleanDateMeta,
  shouldIncludeDateInTitle,
  formatWindowHuman,
  formatAvailabilityDetail,
  formatSpotHuman,
  getSpotSubAddress,
  truncateText
};
