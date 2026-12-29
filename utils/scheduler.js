/**
 * 现代多目标连续时间窗调度引擎（Per-User Sliding-Window Minimum）
 * - 严格按天分段（绝不跨天拼接），强制校验 1 <= durationSlots <= slotsPerDay
 * - 单人滑窗瓶颈最小值判定：min(states[t..t+L-1])，根除单格求和伪可用漏洞
 * - 必到主角硬约束：仅对已提交主角剪枝；未填主角输出 pendingRequiredNames；
 *   若已提交主角间 0 交集则自动降级 fallbackUsed=true，输出最接近方案绝不空榜
 * - Pareto 字典序排序 + 可解释短标签 + 零除保护热力图矩阵
 * 严格 CommonJS，零外部依赖
 */

const dateUtils = require('./date');

/**
 * 归一化姓名用于必到成员匹配
 * @param {string} name
 * @returns {string}
 */
function normalizePersonName(name) {
  return String(name || '').replace(/[\s\u3000]+/g, '').toLowerCase();
}

/**
 * 读取安全的三态值（非 1/2 统一视为 0）
 * @param {*} val
 * @returns {0|1|2}
 */
function safeTrit(val) {
  if (val === 2) return 2;
  if (val === 1) return 1;
  return 0;
}

/**
 * 将可用率映射到 0..4 热力等级（防除零 NaN）
 * @param {number} fullCount
 * @param {number} maybeCount
 * @param {number} totalCount
 * @returns {{ scoreRatio: number, level: number }}
 */
function computeHeatLevel(fullCount, maybeCount, totalCount) {
  if (!totalCount || totalCount <= 0) {
    return { scoreRatio: 0, level: 0 };
  }
  const ratio = (fullCount + 0.5 * maybeCount) / totalCount;
  const clamped = Math.max(0, Math.min(1, ratio));
  const roundedRatio = Math.round(clamped * 1000) / 1000;

  let level = 0;
  if (clamped <= 0) {
    level = 0;
  } else if (clamped <= 0.25) {
    level = 1;
  } else if (clamped <= 0.5) {
    level = 2;
  } else if (clamped < 0.85) {
    level = 3;
  } else {
    level = 4;
  }

  return { scoreRatio: roundedRatio, level };
}

/**
 * 解析必到成员列表，区分“已提交必到主角”与“尚未填写的必到主角”
 * @param {Array<string|object>} requiredParticipants
 * @param {Array<object>} normalizedResponses
 */
function resolveRequiredParticipants(requiredParticipants, normalizedResponses) {
  const list = Array.isArray(requiredParticipants) ? requiredParticipants : [];
  const submittedRequired = [];
  const pendingRequiredNames = [];
  const seenResponseIdx = new Set();
  const seenPendingNorm = new Set();

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    let targetUid = '';
    let displayName = '';

    if (typeof item === 'string') {
      displayName = item.trim();
    } else if (item && typeof item === 'object') {
      targetUid = String(item.uid || item.clientUid || item.id || '').trim();
      displayName = String(item.nickname || item.name || targetUid || '').trim();
    }

    if (!targetUid && !displayName) continue;
    const normTargetName = normalizePersonName(displayName);

    // 先按 uid 精确匹配，再按归一化昵称匹配
    let matchedIdx = -1;
    if (targetUid) {
      for (let r = 0; r < normalizedResponses.length; r++) {
        const resp = normalizedResponses[r];
        if (resp.uid && resp.uid === targetUid) {
          matchedIdx = r;
          break;
        }
      }
    }
    if (matchedIdx === -1 && normTargetName) {
      for (let r = 0; r < normalizedResponses.length; r++) {
        const resp = normalizedResponses[r];
        if (
          normalizePersonName(resp.nickname) === normTargetName ||
          (resp.uid && normalizePersonName(resp.uid) === normTargetName)
        ) {
          matchedIdx = r;
          break;
        }
      }
    }

    if (matchedIdx !== -1) {
      if (!seenResponseIdx.has(matchedIdx)) {
        seenResponseIdx.add(matchedIdx);
        submittedRequired.push({
          responseIndex: matchedIdx,
          uid: normalizedResponses[matchedIdx].uid,
          nickname: normalizedResponses[matchedIdx].nickname
        });
      }
    } else {
      const pendingKey = normTargetName || targetUid;
      if (!seenPendingNorm.has(pendingKey)) {
        seenPendingNorm.add(pendingKey);
        pendingRequiredNames.push(displayName || targetUid);
      }
    }
  }

  return { submittedRequired, pendingRequiredNames };
}

/**
 * 生成可解释的窗口短标签
 * @param {object} win
 * @param {boolean} fallbackUsed
 * @returns {string}
 */
function buildWindowShortLabel(win, fallbackUsed) {
  const parts = [];

  if (fallbackUsed && win.missingRequiredCount > 0) {
    const names = win.missingRequiredNames.slice(0, 2).join('、');
    const suffix = win.missingRequiredNames.length > 2 ? '等' : '';
    parts.push('仅差' + win.missingRequiredCount + '位必到(' + names + suffix + ')');
  }

  if (win.fullFreeCount > 0) {
    parts.push(win.fullFreeCount + '人全空');
  }
  if (win.maybeCount > 0) {
    parts.push(win.maybeCount + '人勉强');
  }

  if (parts.length === 0) {
    return '暂无人有空';
  }
  return parts.join(' · ');
}

/**
 * Pareto 字典序比较器：
 * requiredMetCount DESC -> fullFreeCount DESC -> maybeCount DESC -> weightedScore DESC -> earlier index ASC
 */
function compareWindowsPareto(a, b) {
  if (b.requiredMetCount !== a.requiredMetCount) {
    return b.requiredMetCount - a.requiredMetCount;
  }
  if (b.fullFreeCount !== a.fullFreeCount) {
    return b.fullFreeCount - a.fullFreeCount;
  }
  if (b.maybeCount !== a.maybeCount) {
    return b.maybeCount - a.maybeCount;
  }
  if (b.weightedScore !== a.weightedScore) {
    return b.weightedScore - a.weightedScore;
  }
  return a.flatStartIndex - b.flatStartIndex;
}

/**
 * 计算最佳聚会时间窗（Top-K）与全量热力图矩阵
 * @param {object} options
 * @param {string[]} options.dates 日期 key 数组 ['YYYY-MM-DD', ...]
 * @param {object[]} [options.slots] 单日时间槽数组（未传则按 options.mode 自动构建）
 * @param {'meal'|'hour'} [options.mode='meal']
 * @param {number} [options.durationSlots=1] 连续时长格数 L，严格校验 1 <= L <= slotsPerDay
 * @param {object[]} [options.responses=[]] 成员响应数组
 * @param {Array<string|object>} [options.requiredParticipants=[]] 必到主角列表
 * @param {number} [options.topK=3] 返回推荐窗口数量
 */
function computeSchedule(options) {
  const opts = options || {};
  const dates = Array.isArray(opts.dates) ? opts.dates.slice() : [];
  const slots = Array.isArray(opts.slots) && opts.slots.length > 0
    ? opts.slots.slice()
    : dateUtils.buildSlotsForMode(opts.mode || 'meal');

  const slotsPerDay = slots.length;
  if (slotsPerDay < 1) {
    throw new RangeError('computeSchedule: slotsPerDay 必须至少为 1');
  }

  const durationSlots = opts.durationSlots === undefined ? 1 : opts.durationSlots;
  if (!Number.isInteger(durationSlots) || durationSlots < 1 || durationSlots > slotsPerDay) {
    throw new RangeError(
      'computeSchedule: durationSlots 必须为满足 1 <= L <= ' + slotsPerDay + ' 的整数，实际收到 ' + String(durationSlots)
    );
  }

  const topK = Number.isInteger(opts.topK) && opts.topK > 0 ? opts.topK : 3;
  const totalSlots = dates.length * slotsPerDay;

  // 归一化响应数据
  const rawResponses = Array.isArray(opts.responses) ? opts.responses : [];
  const normalizedResponses = [];
  for (let i = 0; i < rawResponses.length; i++) {
    const r = rawResponses[i];
    if (!r || typeof r !== 'object') continue;
    const uid = String(r._openid || r.clientUid || r.uid || r.id || ('member_' + i));
    const nickname = String(r.nickname || r.name || ('成员' + (i + 1))).trim() || ('成员' + (i + 1));
    const rawAvail = Array.isArray(r.availability) ? r.availability : [];
    const availability = new Array(totalSlots);
    for (let t = 0; t < totalSlots; t++) {
      availability[t] = safeTrit(rawAvail[t]);
    }
    normalizedResponses.push({ uid, nickname, availability });
  }

  const participantCount = normalizedResponses.length;

  // 解析必到主角（已填 vs 未填）
  const { submittedRequired, pendingRequiredNames } = resolveRequiredParticipants(
    opts.requiredParticipants,
    normalizedResponses
  );
  const submittedRequiredSet = new Set();
  for (let i = 0; i < submittedRequired.length; i++) {
    submittedRequiredSet.add(submittedRequired[i].responseIndex);
  }

  // 1. 构造全量热力图矩阵（严格防除零 NaN）
  const heatmap = [];
  const heatmapRows = [];
  const heatmapFlat = [];

  for (let d = 0; d < dates.length; d++) {
    const dateKey = dates[d];
    const dateShort = dateUtils.formatDateShort(dateKey);
    const dayCells = [];
    const dayBase = d * slotsPerDay;

    for (let s = 0; s < slotsPerDay; s++) {
      const flatIndex = dayBase + s;
      const fullNames = [];
      const maybeNames = [];
      const busyNames = [];

      for (let p = 0; p < participantCount; p++) {
        const resp = normalizedResponses[p];
        const st = resp.availability[flatIndex];
        if (st === 2) {
          fullNames.push(resp.nickname);
        } else if (st === 1) {
          maybeNames.push(resp.nickname);
        } else {
          busyNames.push(resp.nickname);
        }
      }

      const fullCount = fullNames.length;
      const maybeCount = maybeNames.length;
      const busyCount = busyNames.length;
      const { scoreRatio, level } = computeHeatLevel(fullCount, maybeCount, participantCount);

      const cell = {
        flatIndex,
        dayIndex: d,
        slotIndex: s,
        dateKey,
        dateShort,
        slotKey: slots[s].key,
        slotLabel: slots[s].label,
        timeRange: slots[s].timeRange || '',
        participantCount,
        fullCount,
        maybeCount,
        busyCount,
        scoreRatio,
        level,
        fullNames,
        maybeNames,
        busyNames
      };

      dayCells.push(cell);
      heatmapFlat.push(cell);
    }

    heatmap.push(dayCells);
    heatmapRows.push({
      dayIndex: d,
      dateKey,
      dateShort,
      cells: dayCells
    });
  }

  const pendingHint = pendingRequiredNames.length > 0
    ? '等待必到成员填写：' + pendingRequiredNames.join('、')
    : '';

  // 无日期或无人提交时安全返回（零 NaN）
  if (dates.length === 0 || participantCount === 0) {
    return {
      participantCount,
      durationSlots,
      slotsPerDay,
      hasSubmissions: participantCount > 0,
      allBusy: false,
      fallbackUsed: false,
      fallbackReason: '',
      submittedRequiredNames: submittedRequired.map(function (x) { return x.nickname; }),
      pendingRequiredNames,
      pendingHint,
      topWindows: [],
      allWindows: [],
      heatmap,
      heatmapRows,
      heatmapFlat
    };
  }

  // 2. 严格按天分段生成连续窗口候选，逐人执行 Sliding-Window Minimum 瓶颈判定
  const candidates = [];

  for (let d = 0; d < dates.length; d++) {
    const dateKey = dates[d];
    const dayBase = d * slotsPerDay;
    // 严格保证 startSlot + durationSlots - 1 <= slotsPerDay - 1，绝不跨天拼接！
    const maxStartSlot = slotsPerDay - durationSlots;

    for (let s = 0; s <= maxStartSlot; s++) {
      const endSlotIdx = s + durationSlots - 1;
      const startSlot = slots[s];
      const endSlot = slots[endSlotIdx];
      const flatStartIndex = dayBase + s;

      const fullFreeNames = [];
      const maybeNames = [];
      const busyNames = [];
      const missingRequiredNames = [];
      let requiredMetCount = 0;
      let requiredFullCount = 0;
      let partialQualityBonus = 0;

      for (let p = 0; p < participantCount; p++) {
        const resp = normalizedResponses[p];
        let minState = 2;
        let stateSum = 0;

        for (let k = 0; k < durationSlots; k++) {
          const v = resp.availability[flatStartIndex + k];
          if (v < minState) minState = v;
          stateSum += v;
        }

        if (minState === 2) {
          fullFreeNames.push(resp.nickname);
        } else if (minState === 1) {
          maybeNames.push(resp.nickname);
          // 连续多格时，[2, 1] 比 [1, 1] 略优（均不影响核心人数排序）
          if (durationSlots > 1) {
            const avg = stateSum / durationSlots;
            partialQualityBonus += (avg - 1) * 0.1;
          }
        } else {
          busyNames.push(resp.nickname);
        }

        if (submittedRequiredSet.has(p)) {
          if (minState >= 1) {
            requiredMetCount += 1;
            if (minState === 2) {
              requiredFullCount += 1;
            }
          } else {
            missingRequiredNames.push(resp.nickname);
          }
        }
      }

      const fullFreeCount = fullFreeNames.length;
      const maybeCount = maybeNames.length;
      const busyCount = busyNames.length;
      const attendableCount = fullFreeCount + maybeCount;
      const baseScore = fullFreeCount * 2 + maybeCount * 1;
      const weightedScore =
        Math.round((baseScore + requiredFullCount * 0.5 + partialQualityBonus) * 100) / 100;
      const consensusRate = Math.round(((fullFreeCount + 0.5 * maybeCount) / participantCount) * 100);

      const labelInfo = dateUtils.formatWindowLabel(dateKey, startSlot, endSlot);
      let unixTimes = { startTime: 0, endTime: 0 };
      try {
        unixTimes = dateUtils.slotWindowToUnixSeconds(dateKey, startSlot, endSlot);
      } catch (e) {
        unixTimes = { startTime: 0, endTime: 0 };
      }

      candidates.push({
        id: dateKey + '_' + startSlot.key + '_' + endSlot.key,
        dayIndex: d,
        dateKey,
        dateShort: labelInfo.dateShort,
        startSlotIndex: s,
        endSlotIndex: endSlotIdx,
        flatStartIndex,
        durationSlots,
        startSlot,
        endSlot,
        timeRange: labelInfo.timeRange,
        timeLabel: labelInfo.timeLabel,
        fullLabel: labelInfo.fullLabel,
        startTime: unixTimes.startTime,
        endTime: unixTimes.endTime,
        participantCount,
        fullFreeCount,
        maybeCount,
        busyCount,
        attendableCount,
        fullFreeNames,
        maybeNames,
        busyNames,
        requiredSubmittedCount: submittedRequired.length,
        requiredMetCount,
        requiredFullCount,
        missingRequiredCount: missingRequiredNames.length,
        missingRequiredNames,
        weightedScore,
        consensusRate,
        isAllFree: participantCount > 0 && fullFreeCount === participantCount,
        fallbackUsed: false,
        shortLabel: ''
      });
    }
  }

  // 3. 必到主角硬剪枝 & 自动降级（绝不空榜）
  let workingSet = candidates;
  let fallbackUsed = false;
  let fallbackReason = '';

  if (submittedRequired.length > 0) {
    const feasible = candidates.filter(function (w) {
      return w.requiredMetCount === submittedRequired.length;
    });

    if (feasible.length > 0) {
      workingSet = feasible;
    } else {
      fallbackUsed = true;
      fallbackReason = '已填写的必到成员暂无共同空闲时段，已自动推荐最接近方案';
      workingSet = candidates;
    }
  }

  // 4. Pareto 字典序排序
  const sorted = workingSet.slice().sort(compareWindowsPareto);

  for (let i = 0; i < sorted.length; i++) {
    const win = sorted[i];
    win.rank = i + 1;
    win.fallbackUsed = fallbackUsed;
    win.shortLabel = buildWindowShortLabel(win, fallbackUsed);
  }

  const topWindows = sorted.slice(0, topK);
  const bestAttendable = sorted.length > 0 ? sorted[0].attendableCount : 0;

  return {
    participantCount,
    durationSlots,
    slotsPerDay,
    hasSubmissions: true,
    allBusy: bestAttendable === 0,
    fallbackUsed,
    fallbackReason,
    submittedRequiredNames: submittedRequired.map(function (x) { return x.nickname; }),
    pendingRequiredNames,
    pendingHint,
    topWindows,
    allWindows: sorted,
    heatmap,
    heatmapRows,
    heatmapFlat
  };
}

module.exports = {
  normalizePersonName,
  computeHeatLevel,
  computeSchedule
};
