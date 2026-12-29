/**
 * 现代计算社会选择引擎：排雷分层（Veto Barrier）+ 舒尔茨康多塞（Schulze Condorcet）
 * - G-Set 候选店名归一化归并（去空格转小写、保留最早提名者与原始展示名、超长截断清洗）
 * - Stage 1 Veto Barrier：0 排雷优先分组；若全有雷设 allVetoed=true 并按最少排雷自动降级
 * - Stage 2 Schulze Method：两两偏好矩阵 d[i][j] + O(M^3) Widest-Path Floyd-Warshall 最强路径 p[i][j]
 *   天然满足康多塞胜者准则、破解康多塞环、抗克隆项刷票（Independence of Clones）
 * - Stage 3 确定性平票决胜 + 群体共识度（0-100%）+ 可解释短标签与排雷原因汇总
 * 严格 CommonJS，零外部依赖
 */

const envConfig = require('../config/env');

const DEFAULT_MAX_SPOTS = envConfig.MAX_SPOTS || 12;
const DEFAULT_MAX_NEW_PER_USER = envConfig.MAX_NEW_SPOTS_PER_USER || 2;
const DEFAULT_MAX_NAME_LEN = envConfig.MAX_SPOT_NAME_LEN || 20;

/**
 * 按 Unicode 码点安全截断字符串（避免截断 Emoji 代理对产生乱码）
 * @param {string} str
 * @param {number} maxLen
 * @returns {string}
 */
function safeSliceChars(str, maxLen) {
  const chars = Array.from(String(str || ''));
  if (chars.length <= maxLen) return chars.join('');
  return chars.slice(0, maxLen).join('');
}

/**
 * 将全角 ASCII 字符转换为半角，提升中英文混排店名去重准确度
 * @param {string} str
 * @returns {string}
 */
function toHalfWidthAscii(str) {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x3000) {
      out += ' ';
    } else if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCharCode(code - 0xfee0);
    } else {
      out += str.charAt(i);
    }
  }
  return out;
}

/**
 * 清洗候选店展示名：去首尾空白、合并连续空白、截断超长字符
 * @param {string} name
 * @param {number} [maxLen]
 * @returns {string}
 */
function sanitizeSpotName(name, maxLen) {
  const limit = Number.isInteger(maxLen) && maxLen > 0 ? maxLen : DEFAULT_MAX_NAME_LEN;
  const cleaned = String(name || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\s\u3000]+/g, ' ')
    .trim();
  return safeSliceChars(cleaned, limit).trim();
}

/**
 * 候选店名 G-Set 归一化键（去全部空格 + 半角化 + 小写）
 * @param {string} name
 * @returns {string}
 */
function normalizeSpotKey(name) {
  const half = toHalfWidthAscii(String(name || ''));
  return half.replace(/[\s\u3000]+/g, '').toLowerCase();
}

/**
 * 安全解析单项投票值（限定在 -1, 0, 1, 2）
 * @param {*} val
 * @returns {-1|0|1|2}
 */
function safeVoteValue(val) {
  if (val === -1 || val === 0 || val === 1 || val === 2) return val;
  return 0;
}

/**
 * 清洗地点可选元数据字符串（安全忽略空数组 [] / null / 非字符串对象）
 * @param {*} val
 * @param {number} maxLen
 * @returns {string}
 */
function cleanSpotMetaString(val, maxLen) {
  if (val === null || val === undefined || Array.isArray(val)) return '';
  if (typeof val !== 'string' && typeof val !== 'number') return '';
  const cleaned = String(val)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return safeSliceChars(cleaned, maxLen).trim();
}

/**
 * 清洗单个经度或纬度值，非法返回 null
 * @param {*} val
 * @param {number} min
 * @param {number} max
 * @returns {number|null}
 */
function cleanSpotCoord(val, min, max) {
  if (val === null || val === undefined || val === '' || Array.isArray(val) || typeof val === 'boolean') {
    return null;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num < min || num > max) return null;
  return num;
}

/**
 * 提取成对经纬度（必须同时合法且非 (0,0) 才保留，避免半残坐标）
 * @param {object} raw
 * @returns {{ latitude: number|null, longitude: number|null }}
 */
function extractSpotCoords(raw) {
  if (!raw || typeof raw !== 'object') {
    return { latitude: null, longitude: null };
  }
  const lat = cleanSpotCoord(raw.latitude, -90, 90);
  const lng = cleanSpotCoord(raw.longitude, -180, 180);
  if (lat === null || lng === null || (lat === 0 && lng === 0)) {
    return { latitude: null, longitude: null };
  }
  return { latitude: lat, longitude: lng };
}

/**
 * G-Set 归并初始候选店与各成员新提名的候选店
 * - 相同 normalizeSpotKey 自动合并
 * - 保留最早提名者（按 isInitial 优先，再按 createdAt 升序，再按顺序）与原始清洗展示名
 * - 返回规范化候选列表 spots 与 aliasMap（支持将重复店 ID 投票重映射到主 ID）
 * @param {object[]} initialSpots
 * @param {object[]} [responses=[]]
 * @param {object} [options]
 */
function mergeSpots(initialSpots, responses, options) {
  const opts = options || {};
  const maxSpots = Number.isInteger(opts.maxSpots) && opts.maxSpots > 0 ? opts.maxSpots : DEFAULT_MAX_SPOTS;
  const maxNewPerUser = Number.isInteger(opts.maxNewPerUser) && opts.maxNewPerUser >= 0
    ? opts.maxNewPerUser
    : DEFAULT_MAX_NEW_PER_USER;
  const maxNameLen = Number.isInteger(opts.maxNameLen) && opts.maxNameLen > 0
    ? opts.maxNameLen
    : DEFAULT_MAX_NAME_LEN;

  const nominations = [];
  let seq = 0;

  // 1. 收集初始候选店
  const initList = Array.isArray(initialSpots) ? initialSpots : [];
  for (let i = 0; i < initList.length; i++) {
    const raw = initList[i];
    if (!raw) continue;
    const rawName = typeof raw === 'string' ? raw : raw.name;
    const displayName = sanitizeSpotName(rawName, maxNameLen);
    const normKey = normalizeSpotKey(displayName);
    if (!normKey) continue;

    const coords = typeof raw === 'object' ? extractSpotCoords(raw) : { latitude: null, longitude: null };

    nominations.push({
      id: (typeof raw === 'object' && raw.id) ? String(raw.id) : ('spot_init_' + i),
      name: displayName,
      normKey,
      tag: (typeof raw === 'object') ? cleanSpotMetaString(raw.tag, 10) : '',
      note: (typeof raw === 'object') ? cleanSpotMetaString(raw.note, 40) : '',
      address: (typeof raw === 'object') ? cleanSpotMetaString(raw.address, 80) : '',
      district: (typeof raw === 'object') ? cleanSpotMetaString(raw.district, 40) : '',
      subAddress: (typeof raw === 'object') ? cleanSpotMetaString(raw.subAddress, 40) : '',
      latitude: coords.latitude,
      longitude: coords.longitude,
      category: (typeof raw === 'object') ? cleanSpotMetaString(raw.category, 20) : '',
      createdBy: (typeof raw === 'object' && raw.createdBy) ? String(raw.createdBy) : '发起人',
      createdAt: (typeof raw === 'object' && typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt))
        ? raw.createdAt
        : 0,
      isInitial: true,
      seq: seq++
    });
  }

  // 2. 收集各成员响应中的新提名（限制每人最多 maxNewPerUser 条）
  const respList = Array.isArray(responses) ? responses : [];
  for (let r = 0; r < respList.length; r++) {
    const resp = respList[r];
    if (!resp || !Array.isArray(resp.newSpots)) continue;
    const nominator = String(resp.nickname || resp.name || resp.clientUid || ('成员' + (r + 1))).trim();
    const fallbackTs = typeof resp.createdAt === 'number' && Number.isFinite(resp.createdAt)
      ? resp.createdAt
      : (typeof resp.updatedAt === 'number' && Number.isFinite(resp.updatedAt) ? resp.updatedAt : (r + 1));

    let acceptedForUser = 0;
    for (let j = 0; j < resp.newSpots.length; j++) {
      if (acceptedForUser >= maxNewPerUser) break;
      const raw = resp.newSpots[j];
      if (!raw) continue;
      const rawName = typeof raw === 'string' ? raw : raw.name;
      const displayName = sanitizeSpotName(rawName, maxNameLen);
      const normKey = normalizeSpotKey(displayName);
      if (!normKey) continue;

      const ts = (typeof raw === 'object' && typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt))
        ? raw.createdAt
        : fallbackTs;
      const coords = typeof raw === 'object' ? extractSpotCoords(raw) : { latitude: null, longitude: null };

      nominations.push({
        id: (typeof raw === 'object' && raw.id) ? String(raw.id) : ('spot_u_' + r + '_' + j),
        name: displayName,
        normKey,
        tag: (typeof raw === 'object') ? cleanSpotMetaString(raw.tag, 10) : '',
        note: (typeof raw === 'object') ? cleanSpotMetaString(raw.note, 40) : '',
        address: (typeof raw === 'object') ? cleanSpotMetaString(raw.address, 80) : '',
        district: (typeof raw === 'object') ? cleanSpotMetaString(raw.district, 40) : '',
        subAddress: (typeof raw === 'object') ? cleanSpotMetaString(raw.subAddress, 40) : '',
        latitude: coords.latitude,
        longitude: coords.longitude,
        category: (typeof raw === 'object') ? cleanSpotMetaString(raw.category, 20) : '',
        createdBy: (typeof raw === 'object' && raw.createdBy) ? String(raw.createdBy) : nominator,
        createdAt: ts,
        isInitial: false,
        seq: seq++
      });
      acceptedForUser++;
    }
  }

  // 3. 按确定性时间先后排序，确保 CRDT 归并满足交换律（最早提名者固定胜出）
  nominations.sort(function (a, b) {
    if (a.isInitial !== b.isInitial) return a.isInitial ? -1 : 1;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.seq - b.seq;
  });

  const spots = [];
  const keyToSpot = {};
  const aliasMap = {};

  for (let i = 0; i < nominations.length; i++) {
    const nom = nominations[i];
    const existing = keyToSpot[nom.normKey];
    if (existing) {
      aliasMap[nom.id] = existing.id;
      if (existing.aliasIds.indexOf(nom.id) === -1) {
        existing.aliasIds.push(nom.id);
      }
      if (nom.createdBy && existing.nominators.indexOf(nom.createdBy) === -1) {
        existing.nominators.push(nom.createdBy);
      }
      // 若主记录缺少标签/备注/地址/坐标/分类而后续条目携带，自动合并补全
      if (!existing.tag && nom.tag) existing.tag = nom.tag;
      if (!existing.note && nom.note) existing.note = nom.note;
      if (!existing.address && nom.address) existing.address = nom.address;
      if (!existing.district && nom.district) existing.district = nom.district;
      if (!existing.subAddress && nom.subAddress) existing.subAddress = nom.subAddress;
      if (!existing.category && nom.category) existing.category = nom.category;
      if (
        (existing.latitude === null || existing.longitude === null) &&
        nom.latitude !== null &&
        nom.longitude !== null
      ) {
        existing.latitude = nom.latitude;
        existing.longitude = nom.longitude;
      }
    } else {
      if (spots.length >= maxSpots) continue;
      const canonical = {
        id: nom.id,
        name: nom.name,
        normKey: nom.normKey,
        tag: nom.tag,
        note: nom.note,
        address: nom.address,
        district: nom.district,
        subAddress: nom.subAddress,
        latitude: nom.latitude,
        longitude: nom.longitude,
        category: nom.category,
        createdBy: nom.createdBy,
        createdAt: nom.createdAt,
        originalIndex: spots.length,
        aliasIds: [nom.id],
        nominators: nom.createdBy ? [nom.createdBy] : []
      };
      spots.push(canonical);
      keyToSpot[nom.normKey] = canonical;
      aliasMap[nom.id] = canonical.id;
    }
  }

  return {
    spots,
    aliasMap,
    keyToSpot
  };
}

/**
 * 纯 Schulze Condorcet 核心矩阵引擎（O(M^3) Widest-Path Floyd-Warshall）
 * @param {number} m 候选数量
 * @param {number[][]} voterRatings 形状为 [voterCount][m] 的评分矩阵
 * @returns {{ d: number[][], p: number[][], wins: number[], losses: number[] }}
 */
function runSchulzeMatrix(m, voterRatings) {
  const d = [];
  const p = [];
  for (let i = 0; i < m; i++) {
    d.push(new Array(m).fill(0));
    p.push(new Array(m).fill(0));
  }

  // Step 1: 构造两两偏好计数矩阵 d[i][j]
  const voters = Array.isArray(voterRatings) ? voterRatings : [];
  for (let v = 0; v < voters.length; v++) {
    const ratings = voters[v];
    for (let i = 0; i < m; i++) {
      const ri = ratings[i];
      for (let j = i + 1; j < m; j++) {
        const rj = ratings[j];
        if (ri > rj) {
          d[i][j] += 1;
        } else if (rj > ri) {
          d[j][i] += 1;
        }
      }
    }
  }

  // Step 2: 初始化最强路径矩阵 p[i][j]（只保留净胜方向）
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < m; j++) {
      if (i !== j && d[i][j] > d[j][i]) {
        p[i][j] = d[i][j];
      }
    }
  }

  // Step 3: Widest-Path Floyd-Warshall 传递闭包 O(M^3)
  for (let k = 0; k < m; k++) {
    for (let i = 0; i < m; i++) {
      if (i === k) continue;
      const pik = p[i][k];
      if (pik === 0) continue;
      for (let j = 0; j < m; j++) {
        if (j === i || j === k) continue;
        const bottleneck = pik < p[k][j] ? pik : p[k][j];
        if (bottleneck > p[i][j]) {
          p[i][j] = bottleneck;
        }
      }
    }
  }

  // Step 4: 统计每个候选的两两最强路径净胜场数
  const wins = new Array(m).fill(0);
  const losses = new Array(m).fill(0);
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < m; j++) {
      if (i === j) continue;
      if (p[i][j] > p[j][i]) {
        wins[i] += 1;
      } else if (p[j][i] > p[i][j]) {
        losses[i] += 1;
      }
    }
  }

  return { d, p, wins, losses };
}

/**
 * 计算单家候选店的群体共识度指数（0-100 整数，防除零 NaN）
 * @param {number} loveCount
 * @param {number} okCount
 * @param {number} neutralCount
 * @param {number} vetoCount
 * @param {number} totalVoters
 * @returns {number}
 */
function computeConsensusRate(loveCount, okCount, neutralCount, vetoCount, totalVoters) {
  if (!totalVoters || totalVoters <= 0) return 0;
  const engaged = loveCount + okCount + vetoCount;
  if (engaged === 0) return 0;

  const positiveBase = (loveCount * 1.0 + okCount * 0.7 + neutralCount * 0.35) / totalVoters;
  const vetoFactor = Math.max(0, 1 - vetoCount / totalVoters);
  const score = positiveBase * vetoFactor;
  return Math.max(0, Math.min(100, Math.round(score * 100)));
}

/**
 * 汇总排雷原因（例如 "2人不吃辣 · 1人太远"）
 * @param {Array<{ nickname: string, reason: string }>} vetoDetails
 * @returns {{ vetoReasonList: object[], vetoSummary: string }}
 */
function aggregateVetoReasons(vetoDetails) {
  if (!vetoDetails || vetoDetails.length === 0) {
    return { vetoReasonList: [], vetoSummary: '' };
  }

  const reasonMap = {};
  const reasonOrder = [];
  let unnamedCount = 0;

  for (let i = 0; i < vetoDetails.length; i++) {
    const item = vetoDetails[i];
    const cleanReason = safeSliceChars(String(item.reason || '').trim(), 16);
    if (!cleanReason) {
      unnamedCount++;
      continue;
    }
    const key = cleanReason.toLowerCase();
    if (!reasonMap[key]) {
      reasonMap[key] = { reason: cleanReason, count: 0, voters: [] };
      reasonOrder.push(key);
    }
    reasonMap[key].count += 1;
    reasonMap[key].voters.push(item.nickname);
  }

  const vetoReasonList = reasonOrder
    .map(function (k) { return reasonMap[k]; })
    .sort(function (a, b) { return b.count - a.count; });

  const parts = vetoReasonList.map(function (r) {
    return r.count + '人' + r.reason;
  });

  if (unnamedCount > 0) {
    parts.push(unnamedCount + '人排雷');
  }

  return {
    vetoReasonList,
    vetoSummary: parts.join(' · ')
  };
}

/**
 * 生成单店极简可解释短标签
 * 例如："0 排雷 · 全胜 · 共识 94%" 或 "2人不吃辣 · 共识 40%"
 * @param {object} stat
 * @returns {string}
 */
function buildSpotShortTag(stat) {
  if (stat.vetoCount === 0) {
    const parts = ['0 排雷'];
    if (stat.peerCount > 0 && stat.schulzeWins === stat.peerCount) {
      parts.push('全胜');
    } else if (stat.peerCount > 0 && stat.schulzeWins > 0) {
      parts.push('胜 ' + stat.schulzeWins + '/' + stat.peerCount);
    } else if (stat.peerCount === 0 && stat.totalVoters > 0) {
      parts.push('唯一无雷');
    }
    parts.push('共识 ' + stat.consensusRate + '%');
    return parts.join(' · ');
  }

  const vetoLabel = stat.vetoSummary || (stat.vetoCount + '人排雷');
  return vetoLabel + ' · 共识 ' + stat.consensusRate + '%';
}

/**
 * 从成员响应中解析对每个规范候选店的最终投票与排雷理由（支持 aliasMap 重映射）
 * 若同一人对同店多个别名都投过票：-1（排雷）最高优先级，否则取最大支持度
 */
function extractVoterBallot(resp, spots, aliasMap, keyToSpot) {
  const votesByCanonical = {};
  const reasonByCanonical = {};
  const rawVotes = resp && resp.spotVotes && typeof resp.spotVotes === 'object' ? resp.spotVotes : {};
  const rawReasons = resp && resp.vetoReasons && typeof resp.vetoReasons === 'object' ? resp.vetoReasons : {};

  const voteKeys = Object.keys(rawVotes);
  for (let i = 0; i < voteKeys.length; i++) {
    const rawId = voteKeys[i];
    const val = safeVoteValue(rawVotes[rawId]);
    let canonicalId = aliasMap[rawId];
    if (!canonicalId) {
      const byNorm = keyToSpot[normalizeSpotKey(rawId)];
      if (byNorm) canonicalId = byNorm.id;
    }
    if (!canonicalId) continue;

    if (votesByCanonical[canonicalId] === undefined) {
      votesByCanonical[canonicalId] = val;
    } else {
      const prev = votesByCanonical[canonicalId];
      if (prev === -1 || val === -1) {
        votesByCanonical[canonicalId] = -1;
      } else if (val > prev) {
        votesByCanonical[canonicalId] = val;
      }
    }

    if (typeof rawReasons[rawId] === 'string' && rawReasons[rawId].trim() && !reasonByCanonical[canonicalId]) {
      reasonByCanonical[canonicalId] = rawReasons[rawId].trim();
    }
  }

  // 也扫描 vetoReasons 中可能未出现在 rawVotes 里的条目
  const reasonKeys = Object.keys(rawReasons);
  for (let i = 0; i < reasonKeys.length; i++) {
    const rawId = reasonKeys[i];
    const canonicalId = aliasMap[rawId] || (keyToSpot[normalizeSpotKey(rawId)] && keyToSpot[normalizeSpotKey(rawId)].id);
    if (canonicalId && typeof rawReasons[rawId] === 'string' && rawReasons[rawId].trim() && !reasonByCanonical[canonicalId]) {
      reasonByCanonical[canonicalId] = rawReasons[rawId].trim();
    }
  }

  const ratings = new Array(spots.length);
  for (let s = 0; s < spots.length; s++) {
    const sid = spots[s].id;
    ratings[s] = votesByCanonical[sid] !== undefined ? votesByCanonical[sid] : 0;
  }

  return {
    ratings,
    reasonByCanonical
  };
}

/**
 * 完整执行：G-Set 店名归并 -> Stage 1 排雷分层 -> Stage 2 Schulze 最强路径 -> Stage 3 平票决胜与共识计算
 * @param {object} options
 * @param {object[]} [options.spots=[]] 初始候选店列表
 * @param {object[]} [options.responses=[]] 成员响应列表
 * @param {number} [options.maxSpots]
 * @param {number} [options.maxNewPerUser]
 * @param {number} [options.maxNameLen]
 */
function rankSpots(options) {
  const opts = options || {};
  const rawResponses = Array.isArray(opts.responses) ? opts.responses : [];
  const merged = mergeSpots(opts.spots || [], rawResponses, {
    maxSpots: opts.maxSpots,
    maxNewPerUser: opts.maxNewPerUser,
    maxNameLen: opts.maxNameLen
  });

  const spots = merged.spots;
  const totalVoters = rawResponses.length;

  if (spots.length === 0) {
    return {
      totalVoters,
      totalSpots: 0,
      allVetoed: false,
      safeCount: 0,
      vetoedCount: 0,
      winner: null,
      rankedSpots: [],
      spots: [],
      aliasMap: merged.aliasMap
    };
  }

  // 解析所有选民对规范候选店的评分矩阵
  const voterRatings = [];
  const spotStats = spots.map(function (spot) {
    return {
      id: spot.id,
      name: spot.name,
      normKey: spot.normKey,
      tag: spot.tag,
      note: spot.note,
      address: spot.address || '',
      district: spot.district || '',
      subAddress: spot.subAddress || '',
      latitude: spot.latitude !== undefined ? spot.latitude : null,
      longitude: spot.longitude !== undefined ? spot.longitude : null,
      category: spot.category || '',
      createdBy: spot.createdBy,
      createdAt: spot.createdAt,
      originalIndex: spot.originalIndex,
      aliasIds: spot.aliasIds,
      nominators: spot.nominators,
      totalVoters,
      tier: 0,
      loveCount: 0,
      okCount: 0,
      neutralCount: 0,
      vetoCount: 0,
      totalScore: 0,
      schulzeWins: 0,
      schulzeLosses: 0,
      peerCount: 0,
      consensusRate: 0,
      loveNames: [],
      okNames: [],
      neutralNames: [],
      vetoNames: [],
      vetoDetails: [],
      vetoReasonList: [],
      vetoSummary: '',
      shortTag: '',
      isUndefeated: false,
      rank: 0
    };
  });

  for (let r = 0; r < rawResponses.length; r++) {
    const resp = rawResponses[r];
    if (!resp || typeof resp !== 'object') continue;
    const nickname = String(resp.nickname || resp.name || ('成员' + (r + 1))).trim() || ('成员' + (r + 1));
    const ballot = extractVoterBallot(resp, spots, merged.aliasMap, merged.keyToSpot);
    voterRatings.push(ballot.ratings);

    for (let s = 0; s < spots.length; s++) {
      const val = ballot.ratings[s];
      const stat = spotStats[s];
      if (val === 2) {
        stat.loveCount += 1;
        stat.loveNames.push(nickname);
      } else if (val === 1) {
        stat.okCount += 1;
        stat.okNames.push(nickname);
      } else if (val === -1) {
        stat.vetoCount += 1;
        stat.vetoNames.push(nickname);
        stat.vetoDetails.push({
          nickname,
          reason: ballot.reasonByCanonical[spots[s].id] || ''
        });
      } else {
        stat.neutralCount += 1;
        stat.neutralNames.push(nickname);
      }
    }
  }

  // Stage 1: Veto Barrier（排雷分层与指标聚合）
  const safeIndices = [];
  const vetoedIndices = [];

  for (let s = 0; s < spotStats.length; s++) {
    const stat = spotStats[s];
    stat.totalScore = stat.loveCount * 2 + stat.okCount * 1 - stat.vetoCount;
    stat.consensusRate = computeConsensusRate(
      stat.loveCount,
      stat.okCount,
      stat.neutralCount,
      stat.vetoCount,
      voterRatings.length
    );

    const vetoAgg = aggregateVetoReasons(stat.vetoDetails);
    stat.vetoReasonList = vetoAgg.vetoReasonList;
    stat.vetoSummary = vetoAgg.vetoSummary;

    if (stat.vetoCount === 0) {
      stat.tier = 0;
      safeIndices.push(s);
    } else {
      stat.tier = 1;
      vetoedIndices.push(s);
    }
  }

  const allVetoed = safeIndices.length === 0;

  // Stage 2: 在各竞争分组内执行 Schulze Widest-Path 排名（淘汰项不污染存活组内路径）
  function applySchulzeToGroup(groupIndices) {
    const m = groupIndices.length;
    if (m === 0) return null;
    if (m === 1) {
      const idx = groupIndices[0];
      spotStats[idx].schulzeWins = 0;
      spotStats[idx].schulzeLosses = 0;
      spotStats[idx].peerCount = 0;
      spotStats[idx].isUndefeated = spotStats[idx].vetoCount === 0;
      return { d: [[0]], p: [[0]], wins: [0], losses: [0] };
    }

    const subRatings = voterRatings.map(function (row) {
      const sub = new Array(m);
      for (let i = 0; i < m; i++) {
        sub[i] = row[groupIndices[i]];
      }
      return sub;
    });

    const matrix = runSchulzeMatrix(m, subRatings);
    for (let i = 0; i < m; i++) {
      const idx = groupIndices[i];
      spotStats[idx].schulzeWins = matrix.wins[i];
      spotStats[idx].schulzeLosses = matrix.losses[i];
      spotStats[idx].peerCount = m - 1;
      spotStats[idx].isUndefeated = matrix.wins[i] === m - 1;
    }
    return matrix;
  }

  let primarySchulze = null;
  if (safeIndices.length > 0) {
    primarySchulze = applySchulzeToGroup(safeIndices);
  }

  // 对有雷组按相同 vetoCount 分桶分别跑 Schulze（全员有雷降级时最少排雷桶内部公平对决）
  if (vetoedIndices.length > 0) {
    const buckets = {};
    const bucketKeys = [];
    for (let i = 0; i < vetoedIndices.length; i++) {
      const idx = vetoedIndices[i];
      const vc = spotStats[idx].vetoCount;
      if (!buckets[vc]) {
        buckets[vc] = [];
        bucketKeys.push(vc);
      }
      buckets[vc].push(idx);
    }
    bucketKeys.sort(function (a, b) { return a - b; });
    for (let b = 0; b < bucketKeys.length; b++) {
      const res = applySchulzeToGroup(buckets[bucketKeys[b]]);
      if (allVetoed && b === 0) {
        primarySchulze = res;
      }
    }
  }

  // Stage 3: 确定性 4 级平票决胜排序
  // tier(无雷优先) -> vetoCount ASC -> schulzeWins DESC -> loveCount(2) DESC -> totalScore DESC -> originalIndex ASC
  const rankedSpots = spotStats.slice().sort(function (a, b) {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.vetoCount !== b.vetoCount) return a.vetoCount - b.vetoCount;
    if (b.schulzeWins !== a.schulzeWins) return b.schulzeWins - a.schulzeWins;
    if (b.loveCount !== a.loveCount) return b.loveCount - a.loveCount;
    if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
    return a.originalIndex - b.originalIndex;
  });

  for (let i = 0; i < rankedSpots.length; i++) {
    rankedSpots[i].rank = i + 1;
    rankedSpots[i].shortTag = buildSpotShortTag(rankedSpots[i]);
  }

  return {
    totalVoters: voterRatings.length,
    totalSpots: rankedSpots.length,
    allVetoed,
    safeCount: safeIndices.length,
    vetoedCount: vetoedIndices.length,
    fallbackNote: allVetoed ? '所有候选店均有成员排雷，已按最少排雷自动降级排序' : '',
    winner: rankedSpots.length > 0 ? rankedSpots[0] : null,
    rankedSpots,
    spots,
    aliasMap: merged.aliasMap,
    primarySchulze
  };
}

module.exports = {
  safeSliceChars,
  sanitizeSpotName,
  normalizeSpotKey,
  mergeSpots,
  runSchulzeMatrix,
  computeConsensusRate,
  aggregateVetoReasons,
  rankSpots
};
