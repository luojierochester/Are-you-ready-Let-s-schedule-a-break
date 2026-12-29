/**
 * iOS 安全的日期与时间段工具集
 * 严禁使用 new Date('YYYY-MM-DD HH:mm') 字符串构造，全部采用纯数字构造 new Date(y, m - 1, d, hh, mm)
 * 严格 CommonJS，零外部依赖
 */

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_STR_RE = /^(\d{1,2}):(\d{2})$/;

/**
 * 两位零填充
 * @param {number} num
 * @returns {string}
 */
function pad2(num) {
  const n = Math.floor(Number(num));
  return n < 10 && n >= 0 ? '0' + n : String(n);
}

/**
 * 纯数字校验并构造本地日期对象（00:00:00.000）
 * 拒绝非法历法日期（例如 2026-02-30 或非闰年 2026-02-29）
 * @param {number} year
 * @param {number} month 1..12
 * @param {number} day 1..31
 * @param {number} [hour=0]
 * @param {number} [minute=0]
 * @returns {Date|null}
 */
function createLocalDate(year, month, day, hour, minute) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  const hh = hour === undefined ? 0 : Number(hour);
  const mm = minute === undefined ? 0 : Number(minute);

  if (
    !Number.isInteger(y) ||
    !Number.isInteger(m) ||
    !Number.isInteger(d) ||
    !Number.isInteger(hh) ||
    !Number.isInteger(mm)
  ) {
    return null;
  }
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  if (hh < 0 || hh > 24 || mm < 0 || mm > 59) return null;
  if (hh === 24 && mm !== 0) return null;

  // 校验日期本身合法性（先用 00:00 验证历法日期，防止 24:00 跨日导致回读不相等）
  const checkDate = new Date(y, m - 1, d, 0, 0, 0, 0);
  if (
    Number.isNaN(checkDate.getTime()) ||
    checkDate.getFullYear() !== y ||
    checkDate.getMonth() !== m - 1 ||
    checkDate.getDate() !== d
  ) {
    return null;
  }

  return new Date(y, m - 1, d, hh, mm, 0, 0);
}

/**
 * 将 Date 对象或毫秒时间戳格式化为 'YYYY-MM-DD'
 * @param {Date|number|string} input
 * @returns {string}
 */
function formatDateKey(input) {
  let d = null;
  if (input instanceof Date) {
    d = input;
  } else if (typeof input === 'number' && Number.isFinite(input)) {
    d = new Date(input);
  } else if (typeof input === 'string') {
    d = parseDateKey(input);
  } else if (input === undefined || input === null) {
    d = new Date();
  }

  if (!d || Number.isNaN(d.getTime())) {
    throw new Error('formatDateKey: 无效的日期参数');
  }

  return (
    String(d.getFullYear()) +
    '-' +
    pad2(d.getMonth() + 1) +
    '-' +
    pad2(d.getDate())
  );
}

/**
 * 解析 'YYYY-MM-DD' 为本地 00:00:00 Date 对象（纯数字构造，兼容 iOS）
 * @param {string|Date} key
 * @returns {Date|null}
 */
function parseDateKey(key) {
  if (key instanceof Date) {
    if (Number.isNaN(key.getTime())) return null;
    return new Date(key.getFullYear(), key.getMonth(), key.getDate(), 0, 0, 0, 0);
  }
  if (typeof key !== 'string') return null;

  const trimmed = key.trim();
  const match = DATE_KEY_RE.exec(trimmed);
  if (!match) return null;

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);

  return createLocalDate(year, month, day, 0, 0);
}

/**
 * 从基准日期开始生成未来 count 天的日期 key 数组（含基准日当天）
 * 使用纯数字日历加法 new Date(y, m - 1, d + i)，避免夏令时毫秒偏移
 * @param {number} [count=4]
 * @param {Date|string|number} [baseDate]
 * @returns {string[]}
 */
function getUpcomingDates(count, baseDate) {
  const n = count === undefined ? 4 : Math.floor(Number(count));
  if (!Number.isFinite(n) || n < 1 || n > 60) {
    throw new RangeError('getUpcomingDates: count 必须为 1 到 60 之间的整数');
  }

  let base = null;
  if (baseDate === undefined || baseDate === null) {
    const now = new Date();
    base = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  } else if (baseDate instanceof Date) {
    base = parseDateKey(baseDate);
  } else if (typeof baseDate === 'string') {
    base = parseDateKey(baseDate);
  } else if (typeof baseDate === 'number' && Number.isFinite(baseDate)) {
    base = parseDateKey(new Date(baseDate));
  }

  if (!base) {
    throw new Error('getUpcomingDates: 无效的 baseDate 参数');
  }

  const y = base.getFullYear();
  const m = base.getMonth();
  const d = base.getDate();
  const result = [];

  for (let i = 0; i < n; i++) {
    const target = new Date(y, m, d + i, 0, 0, 0, 0);
    result.push(formatDateKey(target));
  }

  return result;
}

/**
 * 获取某年某月的总天数（纯数字，month 为 1..12）
 * @param {number} year
 * @param {number} month 1..12
 * @returns {number}
 */
function getDaysInMonth(year, month) {
  return new Date(year, month, 0).getDate();
}

/**
 * 从当前日期（或指定基准日）实时计算未来整 1 个自然月的全部日期 key（含起止当天）
 * - 例如 2026-12-30 -> 2027-01-30（自动跨年，共 32 天）
 * - 例如 2026-01-31 -> 2026-02-28（月末自动截齐不跳进 3 月）
 * - 例如 2024-01-31 -> 2024-02-29（闰年精确识别）
 * 全程纯数字日历运算，100% iOS 安全、永不写死
 * @param {Date|string|number} [baseDate]
 * @returns {string[]}
 */
function getUpcomingMonthDates(baseDate) {
  let base = null;
  if (baseDate === undefined || baseDate === null) {
    const now = new Date();
    base = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  } else {
    base = parseDateKey(
      typeof baseDate === 'number' && Number.isFinite(baseDate) ? new Date(baseDate) : baseDate
    );
  }

  if (!base) {
    throw new Error('getUpcomingMonthDates: 无效的 baseDate 参数');
  }

  const startY = base.getFullYear();
  const startM = base.getMonth() + 1; // 1..12
  const startD = base.getDate();

  const endY = startM === 12 ? (startY + 1) : startY;
  const endM = startM === 12 ? 1 : (startM + 1);
  const endD = Math.min(startD, getDaysInMonth(endY, endM));
  const endKey = String(endY) + '-' + pad2(endM) + '-' + pad2(endD);

  const result = [];
  for (let i = 0; i <= 40; i++) {
    const cur = new Date(startY, startM - 1, startD + i, 0, 0, 0, 0);
    const key = formatDateKey(cur);
    result.push(key);
    if (key === endKey) break;
  }

  return result;
}

/**
 * 将已排序的日期对象列表按「自然月 + 周一至周日 7 列网格」分组，供 Apple Calendar 风格日历渲染
 * @param {object[]} dateItems 形如 [{ key, day, mdShort, weekday, selected, isToday }]
 * @returns {object[]} 形如 [{ monthKey, monthLabel, cells: [{ isPad, key, day, ... }] }]
 */
function buildCalendarMonthSections(dateItems) {
  const list = Array.isArray(dateItems) ? dateItems : [];
  const sectionMap = new Map();
  const sections = [];

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || !item.key) continue;
    const d = parseDateKey(item.key);
    if (!d) continue;

    const y = d.getFullYear();
    const m = d.getMonth() + 1;
    const monthKey = String(y) + '-' + pad2(m);
    let sec = sectionMap.get(monthKey);
    if (!sec) {
      // 周一=0 .. 周日=6，用于首行左对齐补空白格
      const monIndex = (d.getDay() + 6) % 7;
      const cells = [];
      for (let p = 0; p < monIndex; p++) {
        cells.push({
          key: 'pad_' + monthKey + '_' + p,
          isPad: true
        });
      }
      const firstYear = sections.length > 0 ? sections[0].year : y;
      sec = {
        monthKey,
        year: y,
        month: m,
        monthLabel: (sections.length > 0 && y !== firstYear) ? (y + '年' + m + '月') : (m + '月'),
        cells
      };
      sectionMap.set(monthKey, sec);
      sections.push(sec);
    }

    sec.cells.push(Object.assign({}, item, {
      isPad: false,
      dayNum: d.getDate()
    }));
  }

  return sections;
}

/**
 * 获取中文星期标签（周日..周六）
 * @param {string|Date} dateOrKey
 * @returns {string}
 */
function getWeekdayLabel(dateOrKey) {
  const d = parseDateKey(dateOrKey);
  if (!d) return '';
  return WEEKDAY_LABELS[d.getDay()];
}

/**
 * 格式化短日期，例如 '12/31 周四'
 * @param {string|Date} key
 * @returns {string}
 */
function formatDateShort(key) {
  const d = parseDateKey(key);
  if (!d) return '';
  return pad2(d.getMonth() + 1) + '/' + pad2(d.getDate()) + ' ' + WEEKDAY_LABELS[d.getDay()];
}

/**
 * 构造日期展示元数据，便于页面渲染周末高亮 / 今日标签
 * @param {string|Date} key
 * @param {Date|string} [todayRef]
 */
function formatDateMeta(key, todayRef) {
  const d = parseDateKey(key);
  if (!d) return null;
  const dateKey = formatDateKey(d);
  const todayKey = todayRef ? formatDateKey(todayRef) : formatDateKey(new Date());
  const dayOfWeek = d.getDay();

  return {
    key: dateKey,
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    weekday: WEEKDAY_LABELS[dayOfWeek],
    mdLabel: pad2(d.getMonth() + 1) + '/' + pad2(d.getDate()),
    shortLabel: pad2(d.getMonth() + 1) + '/' + pad2(d.getDate()) + ' ' + WEEKDAY_LABELS[dayOfWeek],
    isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
    isToday: dateKey === todayKey
  };
}

/**
 * 按模式构建单日时间槽定义
 * - meal: 中午(12-14)、下午(15-17)、晚上(18-21) 共 3 格
 * - hour: 09:00~21:00 共 12 个 1 小时格
 * @param {'meal'|'hour'} [mode='meal']
 */
function buildSlotsForMode(mode) {
  const normalized = mode === 'hour' ? 'hour' : 'meal';

  if (normalized === 'hour') {
    const slots = [];
    for (let h = 9; h < 21; h++) {
      slots.push({
        key: 'h' + pad2(h),
        label: pad2(h) + ':00',
        shortLabel: h + '点',
        startHour: h,
        startMinute: 0,
        endHour: h + 1,
        endMinute: 0,
        timeRange: pad2(h) + ':00-' + pad2(h + 1) + ':00'
      });
    }
    return slots;
  }

  return [
    {
      key: 'lunch',
      label: '中午',
      shortLabel: '午',
      startHour: 12,
      startMinute: 0,
      endHour: 14,
      endMinute: 0,
      timeRange: '12:00-14:00'
    },
    {
      key: 'tea',
      label: '下午',
      shortLabel: '下',
      startHour: 15,
      startMinute: 0,
      endHour: 17,
      endMinute: 0,
      timeRange: '15:00-17:00'
    },
    {
      key: 'dinner',
      label: '晚上',
      shortLabel: '晚',
      startHour: 18,
      startMinute: 0,
      endHour: 21,
      endMinute: 0,
      timeRange: '18:00-21:00'
    }
  ];
}

/**
 * 解析时间点（支持 slot 对象、整数小时、'HH:mm' 字符串）
 * @param {object|number|string} spec
 * @param {'start'|'end'} boundary
 * @returns {{ hour: number, minute: number }|null}
 */
function parseTimeSpec(spec, boundary) {
  if (spec && typeof spec === 'object') {
    const hour = boundary === 'start' ? spec.startHour : spec.endHour;
    const minute = boundary === 'start' ? (spec.startMinute || 0) : (spec.endMinute || 0);
    if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
    if (hour < 0 || hour > 24 || minute < 0 || minute > 59) return null;
    if (hour === 24 && minute !== 0) return null;
    return { hour, minute };
  }

  if (typeof spec === 'number' && Number.isInteger(spec)) {
    if (spec < 0 || spec > 24) return null;
    return { hour: spec, minute: 0 };
  }

  if (typeof spec === 'string') {
    const m = TIME_STR_RE.exec(spec.trim());
    if (!m) return null;
    const hour = parseInt(m[1], 10);
    const minute = parseInt(m[2], 10);
    if (hour < 0 || hour > 24 || minute < 0 || minute > 59) return null;
    if (hour === 24 && minute !== 0) return null;
    return { hour, minute };
  }

  return null;
}

/**
 * 将日期与起止时间槽转换为严格 10 位秒级 Unix 时间戳（供 wx.addPhoneCalendar 使用）
 * @param {string|Date} dateKey 例如 '2026-12-31'
 * @param {object|number|string} slotStart 起始槽对象/小时/'HH:mm'
 * @param {object|number|string} [slotEnd] 结束槽对象/小时/'HH:mm'，缺省时取 slotStart 结束时刻
 * @returns {{ startTime: number, endTime: number }}
 */
function slotWindowToUnixSeconds(dateKey, slotStart, slotEnd) {
  const baseDate = parseDateKey(dateKey);
  if (!baseDate) {
    throw new Error('slotWindowToUnixSeconds: 无效的 dateKey (' + String(dateKey) + ')');
  }

  const startSpec = parseTimeSpec(slotStart, 'start');
  const endSource = slotEnd !== undefined && slotEnd !== null ? slotEnd : slotStart;
  const endSpec = parseTimeSpec(endSource, 'end');

  if (!startSpec || !endSpec) {
    throw new Error('slotWindowToUnixSeconds: 无效的起止时间槽定义');
  }

  const y = baseDate.getFullYear();
  const m = baseDate.getMonth() + 1;
  const d = baseDate.getDate();

  const startDate = createLocalDate(y, m, d, startSpec.hour, startSpec.minute);
  const endDate = createLocalDate(y, m, d, endSpec.hour, endSpec.minute);

  if (!startDate || !endDate) {
    throw new Error('slotWindowToUnixSeconds: 构造时间窗口失败');
  }

  const startTime = Math.floor(startDate.getTime() / 1000);
  const endTime = Math.floor(endDate.getTime() / 1000);

  if (endTime <= startTime) {
    throw new RangeError('slotWindowToUnixSeconds: 结束时间必须晚于开始时间');
  }

  if (startTime < 1000000000 || startTime > 9999999999 || endTime < 1000000000 || endTime > 9999999999) {
    throw new RangeError('slotWindowToUnixSeconds: 时间戳超出 10 位秒级范围');
  }

  return { startTime, endTime };
}

/**
 * 格式化时间窗口的人类可读标签
 * @param {string} dateKey
 * @param {object} slotStart
 * @param {object} [slotEnd]
 * @returns {{ dateShort: string, timeRange: string, timeLabel: string, fullLabel: string }}
 */
function formatWindowLabel(dateKey, slotStart, slotEnd) {
  const end = slotEnd || slotStart;
  const dateShort = formatDateShort(dateKey);
  const startStr = pad2(slotStart.startHour) + ':' + pad2(slotStart.startMinute || 0);
  const endStr = pad2(end.endHour) + ':' + pad2(end.endMinute || 0);
  const timeRange = startStr + '-' + endStr;

  let timeLabel = timeRange;
  if (slotStart === end || slotStart.key === end.key) {
    // 单格：若为餐段（如 午饭/晚饭），同时展示名称与时段
    if (slotStart.label && slotStart.label !== startStr) {
      timeLabel = slotStart.label + ' ' + timeRange;
    }
  } else if (slotStart.label && end.label && slotStart.label !== startStr) {
    timeLabel = slotStart.label + '~' + end.label + ' ' + timeRange;
  }

  return {
    dateShort,
    timeRange,
    timeLabel,
    fullLabel: dateShort + ' ' + timeLabel
  };
}

module.exports = {
  WEEKDAY_LABELS,
  pad2,
  createLocalDate,
  formatDateKey,
  parseDateKey,
  getUpcomingDates,
  getDaysInMonth,
  getUpcomingMonthDates,
  buildCalendarMonthSections,
  getWeekdayLabel,
  formatDateShort,
  formatDateMeta,
  buildSlotsForMode,
  slotWindowToUnixSeconds,
  formatWindowLabel
};
