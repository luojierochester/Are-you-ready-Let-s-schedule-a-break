/**
 * 双模 CRDT Repository 数据层适配器（v2.0 生产版）
 * - CloudWatchRepository：基于微信云开发双集合（gatherings + gathering_responses），
 *   完美适配 CloudBase PG + pgdoc：
 *   1) watchGathering 优先尝试 db.watch()，遇 pgdoc/变更流报错绝不降级到本地，
 *      自动无缝切换为 2500ms 云端轻量轮询（快照签名去重、syncMode='cloud_poll'）；
 *   2) 云端运行期间遇单次网络抖动、orderBy 报错、-502003 权限错误绝不永久销毁 this.db；
 *   3) listMyGatherings 遇 orderBy 异常自动回退无 orderBy 查询 + 客户端排序；
 *   4) 完整支持 CRUD：createGathering / getGatheringById / getGatheringByCode /
 *      listMyGatherings / updateGathering / deleteGathering / submitResponse /
 *      deleteResponse / lockDecision / unlockDecision / watchGathering。
 * - LocalDemoRepository：基于 wx.getStorageSync（Node 自动回退内存 Map），
 *   默认 seedDemo=false 零预设假数据，自动清理遗留旧演示局与旧演示身份，支持离线短口令合并。
 * 严格 CommonJS，零外部依赖
 */

const envConfig = require('../config/env');
const dateUtils = require('../utils/date');
const codec = require('../utils/codec');
const schulze = require('../utils/schulze');
const demoData = require('./demoData');

const ROOM_CODE_CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CLOUD_PAGE_SIZE = 20;
const DEFAULT_CLOUD_POLL_INTERVAL_MS = 2500;

// -------------------- 存储适配与工具函数 --------------------

/**
 * 创建内存存储（用于 Node.js 单元测试或无 wx 环境）
 */
function createMemoryStorage() {
  const store = new Map();
  return {
    get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    set(key, val) {
      store.set(key, val);
    },
    remove(key) {
      store.delete(key);
    }
  };
}

/**
 * 自动创建存储适配器（优先 wx.getStorageSync，否则回退内存 Map）
 * @param {object} [wxRef]
 */
function createStorageAdapter(wxRef) {
  const wxObj = wxRef || (typeof wx !== 'undefined' ? wx : null);
  if (
    wxObj &&
    typeof wxObj.getStorageSync === 'function' &&
    typeof wxObj.setStorageSync === 'function'
  ) {
    return {
      get(key) {
        try {
          const val = wxObj.getStorageSync(key);
          return val === '' || val === undefined ? null : val;
        } catch (e) {
          return null;
        }
      },
      set(key, val) {
        try {
          wxObj.setStorageSync(key, val);
        } catch (e) {
          // 忽略配额或临时存储异常
        }
      },
      remove(key) {
        try {
          if (typeof wxObj.removeStorageSync === 'function') {
            wxObj.removeStorageSync(key);
          }
        } catch (e) {
          // 忽略
        }
      }
    };
  }
  return createMemoryStorage();
}

function deepClone(obj) {
  if (obj === null || obj === undefined) return obj;
  return JSON.parse(JSON.stringify(obj));
}

function randomId(prefix) {
  const ts = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 1e9).toString(36);
  return (prefix || 'id') + '_' + ts + '_' + rand;
}

function generateRoomCode(len) {
  const length = len || envConfig.ROOM_CODE_LEN || 6;
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ROOM_CODE_CHARSET.charAt(Math.floor(Math.random() * ROOM_CODE_CHARSET.length));
  }
  return out;
}

function pickAvatarColor(seed) {
  const str = String(seed || '');
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  const palette = demoData.AVATAR_COLORS || ['#2B66B3'];
  return palette[Math.abs(hash) % palette.length];
}

/**
 * 清洗昵称：支持允许空串（用于用户资料清空重填），或提供非空兜底名
 * @param {*} name
 * @param {string} [fallback='']
 * @returns {string}
 */
function cleanNicknameRaw(name) {
  const cleaned = String(name === null || name === undefined ? '' : name)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return schulze.safeSliceChars(cleaned, envConfig.MAX_NICKNAME_LEN || 12).trim();
}

function sanitizeNickname(name, fallback) {
  const sliced = cleanNicknameRaw(name);
  if (sliced) return sliced;
  return fallback !== undefined ? fallback : '匿名好友';
}

function cleanMetaString(val, maxLen) {
  if (val === null || val === undefined || Array.isArray(val)) return '';
  if (typeof val !== 'string' && typeof val !== 'number') return '';
  const cleaned = String(val)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return schulze.safeSliceChars(cleaned, maxLen).trim();
}

function cleanCoordValue(val, min, max) {
  if (val === null || val === undefined || val === '' || Array.isArray(val) || typeof val === 'boolean') {
    return null;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num < min || num > max) return null;
  return num;
}

function extractValidCoords(raw) {
  if (!raw || typeof raw !== 'object') {
    return { latitude: null, longitude: null };
  }
  const lat = cleanCoordValue(raw.latitude, -90, 90);
  const lng = cleanCoordValue(raw.longitude, -180, 180);
  if (lat === null || lng === null || (lat === 0 && lng === 0)) {
    return { latitude: null, longitude: null };
  }
  return { latitude: lat, longitude: lng };
}

/**
 * 清洗并去重「必须到的人」名单（上限 MAX_REQUIRED_PEOPLE = 10）
 * @param {Array} list
 * @returns {string[]}
 */
function sanitizeRequiredParticipants(list) {
  const maxPeople = envConfig.MAX_REQUIRED_PEOPLE || 10;
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();

  for (let i = 0; i < list.length && out.length < maxPeople; i++) {
    const item = list[i];
    let rawName = '';
    if (typeof item === 'string') {
      rawName = item;
    } else if (item && typeof item === 'object') {
      rawName = item.nickname || item.name || '';
    }
    const clean = cleanNicknameRaw(rawName);
    if (!clean) continue;
    const norm = clean.replace(/[\s\u3000]+/g, '').toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(clean);
  }

  return out;
}

/**
 * 清洗单条地点对象，完整保留地址、区县、精简大致位置、经纬度与分类
 */
function normalizeSpotRecord(raw, fallbackCreator, fallbackTs, idx) {
  if (!raw) return null;
  const rawName = typeof raw === 'string' ? raw : raw.name;
  const name = schulze.sanitizeSpotName(rawName, envConfig.MAX_SPOT_NAME_LEN);
  if (!name) return null;

  const isObj = typeof raw === 'object';
  const coords = isObj ? extractValidCoords(raw) : { latitude: null, longitude: null };
  const ts = (isObj && typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt))
    ? raw.createdAt
    : (fallbackTs || Date.now());

  return {
    id: (isObj && raw.id) ? String(raw.id) : ('spot_' + (idx || 0) + '_' + ts),
    name,
    tag: isObj ? cleanMetaString(raw.tag, 10) : '',
    note: isObj ? cleanMetaString(raw.note, 40) : '',
    address: isObj ? cleanMetaString(raw.address, 80) : '',
    district: isObj ? cleanMetaString(raw.district, 40) : '',
    subAddress: isObj ? cleanMetaString(raw.subAddress, 40) : '',
    latitude: coords.latitude,
    longitude: coords.longitude,
    category: isObj ? cleanMetaString(raw.category, 20) : '',
    createdBy: (isObj && raw.createdBy) ? String(raw.createdBy) : (fallbackCreator || '发起人'),
    createdAt: ts
  };
}

/**
 * 归并清洗候选地点数组（去重、补全缺失元数据、上限 MAX_SPOTS = 12）
 */
function sanitizeSpotList(rawSpots, creatorName, now) {
  const list = Array.isArray(rawSpots) ? rawSpots : [];
  if (list.length === 0) return [];
  const merged = schulze.mergeSpots(list, [], {
    maxSpots: envConfig.MAX_SPOTS,
    maxNameLen: envConfig.MAX_SPOT_NAME_LEN
  });
  return merged.spots.map(function (s, idx) {
    return normalizeSpotRecord(s, creatorName, now, idx);
  }).filter(Boolean);
}

/**
 * 清洗日期 key 数组（保持顺序、去重、过滤空串）
 */
function sanitizeDatesList(rawDates) {
  if (!Array.isArray(rawDates)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawDates.length; i++) {
    const key = String(rawDates[i] || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/**
 * 统一的设备级个人资料读写工具（彻底消除 `小林` 残留，全应用共享 USER_PROFILE）
 */
function loadOrInitUserProfile(storage) {
  let deviceUid = storage.get(envConfig.STORAGE_KEYS.CLIENT_UID);
  if (!deviceUid || typeof deviceUid !== 'string' || /^(demo_u_|u_demo_)/.test(deviceUid)) {
    deviceUid = randomId('u');
    storage.set(envConfig.STORAGE_KEYS.CLIENT_UID, deviceUid);
  }

  const profileKey = envConfig.STORAGE_KEYS.USER_PROFILE;
  const saved = storage.get(profileKey);
  if (saved && typeof saved === 'object' && saved.clientUid && !/^(demo_u_|u_demo_)/.test(String(saved.clientUid))) {
    const cleanName = cleanNicknameRaw(saved.nickname);
    const hasSet = Boolean(saved.hasSetNickname && cleanName);
    const normalized = {
      clientUid: String(saved.clientUid),
      nickname: hasSet ? cleanName : '',
      hasSetNickname: hasSet,
      avatarColor: String(saved.avatarColor || pickAvatarColor(saved.clientUid))
    };
    return { deviceUid, profile: normalized };
  }

  const fresh = {
    clientUid: deviceUid,
    nickname: '',
    hasSetNickname: false,
    avatarColor: pickAvatarColor(deviceUid)
  };
  storage.set(profileKey, fresh);
  return { deviceUid, profile: fresh };
}

function saveUserProfilePatch(storage, currentProfile, deviceUid, patch, options) {
  const opts = options || {};
  const allowClientUidOverride = Boolean(opts.allowClientUidOverride);
  const current = currentProfile || {
    clientUid: deviceUid || randomId('u'),
    nickname: '',
    hasSetNickname: false,
    avatarColor: pickAvatarColor(deviceUid)
  };

  if (!patch || typeof patch !== 'object') {
    return deepClone(current);
  }

  let nextUid = current.clientUid || deviceUid || randomId('u');
  if (allowClientUidOverride && patch.clientUid && typeof patch.clientUid === 'string') {
    const candidateUid = patch.clientUid.trim();
    if (candidateUid) {
      nextUid = candidateUid;
    }
  }

  const hasNameField =
    Object.prototype.hasOwnProperty.call(patch, 'cleanNickname') ||
    Object.prototype.hasOwnProperty.call(patch, 'nickname');

  let nextNickname = current.nickname || '';
  let nextHasSet = Boolean(current.hasSetNickname && nextNickname);

  if (hasNameField) {
    const rawName = Object.prototype.hasOwnProperty.call(patch, 'cleanNickname')
      ? patch.cleanNickname
      : patch.nickname;
    const cleaned = cleanNicknameRaw(rawName);
    nextNickname = cleaned;
    nextHasSet = cleaned.length > 0;
  }

  const nextColor = (typeof patch.avatarColor === 'string' && patch.avatarColor.trim())
    ? patch.avatarColor.trim()
    : (current.avatarColor || pickAvatarColor(nextUid));

  const next = {
    clientUid: nextUid,
    nickname: nextNickname,
    hasSetNickname: nextHasSet,
    avatarColor: nextColor
  };

  storage.set(envConfig.STORAGE_KEYS.USER_PROFILE, next);
  return deepClone(next);
}

/**
 * 提取响应文档的 CRDT 幂等身份键：优先 _openid，其次 clientUid
 * @param {object} resp
 * @returns {string}
 */
function getResponseIdentityKey(resp) {
  if (!resp || typeof resp !== 'object') return '';
  return String(resp._openid || resp.clientUid || resp.uid || resp._id || '').trim();
}

/**
 * CRDT LWW 响应去重：同一 (_openid || clientUid) 仅保留 updatedAt 最新记录
 * @param {object[]} list
 * @returns {object[]}
 */
function deduplicateResponses(list) {
  const arr = Array.isArray(list) ? list : [];
  const map = new Map();

  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (!item || typeof item !== 'object') continue;
    const key = getResponseIdentityKey(item);
    if (!key) continue;

    const existing = map.get(key);
    if (!existing) {
      map.set(key, item);
      continue;
    }

    const prevTs = typeof existing.updatedAt === 'number' && Number.isFinite(existing.updatedAt) ? existing.updatedAt : 0;
    const nextTs = typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : 0;

    if (nextTs > prevTs) {
      map.set(key, item);
    } else if (nextTs === prevTs) {
      const prevId = String(existing._id || '');
      const nextId = String(item._id || '');
      if (nextId >= prevId) {
        map.set(key, item);
      }
    }
  }

  return Array.from(map.values()).sort(function (a, b) {
    const ca = typeof a.createdAt === 'number' ? a.createdAt : 0;
    const cb = typeof b.createdAt === 'number' ? b.createdAt : 0;
    if (ca !== cb) return ca - cb;
    const ka = getResponseIdentityKey(a);
    const kb = getResponseIdentityKey(b);
    return ka < kb ? -1 : (ka > kb ? 1 : 0);
  });
}

/**
 * 规范化聚会文档字段（兼容云端 _id 与本地 id，完整保留地点元数据与多人必到）
 * @param {object} raw
 */
function normalizeGathering(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw._id || '');
  const mode = raw.mode === 'hour' ? 'hour' : 'meal';
  const slots = Array.isArray(raw.slots) && raw.slots.length > 0
    ? raw.slots
    : dateUtils.buildSlotsForMode(mode);
  const dates = Array.isArray(raw.dates) && raw.dates.length > 0
    ? sanitizeDatesList(raw.dates)
    : dateUtils.getUpcomingDates(4);
  const durationSlots = Number.isInteger(raw.durationSlots) &&
    raw.durationSlots >= 1 &&
    raw.durationSlots <= slots.length
    ? raw.durationSlots
    : 1;

  const creatorName = sanitizeNickname(raw.creatorName, '发起人');
  const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : Date.now();
  const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : createdAt;

  const rawSpots = Array.isArray(raw.spots) ? raw.spots.slice(0, envConfig.MAX_SPOTS) : [];
  const spots = rawSpots
    .map(function (s, idx) {
      return normalizeSpotRecord(s, creatorName, createdAt, idx);
    })
    .filter(Boolean);

  return {
    id,
    _id: id,
    _openid: raw._openid || '',
    code: String(raw.code || '').toUpperCase(),
    title: schulze.safeSliceChars(String(raw.title || '未命名聚会').trim(), 30) || '未命名聚会',
    description: schulze.safeSliceChars(String(raw.description || '').trim(), 120),
    creatorUid: String(raw.creatorUid || raw._openid || ''),
    creatorName,
    mode,
    dates: dates.length > 0 ? dates : dateUtils.getUpcomingDates(4),
    slots,
    durationSlots,
    expectedParticipants: Number.isInteger(raw.expectedParticipants) && raw.expectedParticipants > 0
      ? raw.expectedParticipants
      : 0,
    requiredParticipants: sanitizeRequiredParticipants(raw.requiredParticipants),
    spots,
    status: raw.status === 'locked' ? 'locked' : 'open',
    decision: raw.status === 'locked' && raw.decision ? deepClone(raw.decision) : null,
    isDemo: Boolean(raw.isDemo),
    createdAt,
    updatedAt
  };
}

/**
 * 清洗并规范化成员提交载荷（完整保留 newSpots 的地点地址/坐标/分类元数据）
 */
function buildNormalizedResponse(gathering, payload, defaultUid, existingResp, options) {
  const opts = options || {};
  const totalSlots = gathering.dates.length * gathering.slots.length;
  const rawAvail = Array.isArray(payload.availability) ? payload.availability : [];
  const availability = new Array(totalSlots);
  for (let i = 0; i < totalSlots; i++) {
    const v = rawAvail[i];
    availability[i] = (v === 2 || v === 1) ? v : 0;
  }

  const spotVotes = {};
  if (payload.spotVotes && typeof payload.spotVotes === 'object') {
    const keys = Object.keys(payload.spotVotes);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = payload.spotVotes[k];
      if (v === -1 || v === 0 || v === 1 || v === 2) {
        spotVotes[k] = v;
      }
    }
  }

  const vetoReasons = {};
  if (payload.vetoReasons && typeof payload.vetoReasons === 'object') {
    const keys = Object.keys(payload.vetoReasons);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (typeof payload.vetoReasons[k] === 'string' && payload.vetoReasons[k].trim()) {
        vetoReasons[k] = schulze.safeSliceChars(payload.vetoReasons[k].trim(), 20);
      }
    }
  }

  const memberName = sanitizeNickname(payload.nickname || (existingResp && existingResp.nickname), '好友');
  const maxNew = envConfig.MAX_NEW_SPOTS_PER_USER || 2;
  const newSpots = [];
  if (Array.isArray(payload.newSpots)) {
    const nowTs = Date.now();
    for (let i = 0; i < payload.newSpots.length && newSpots.length < maxNew; i++) {
      const item = payload.newSpots[i];
      const normSpot = normalizeSpotRecord(item, memberName, nowTs, i);
      if (!normSpot) continue;
      if (!(typeof item === 'object' && item && item.id)) {
        normSpot.id = randomId('spot');
      }
      normSpot.createdBy = (typeof item === 'object' && item && item.createdBy)
        ? sanitizeNickname(item.createdBy, memberName)
        : memberName;
      newSpots.push(normSpot);
    }
  }

  const now = Date.now();
  const prevUpdated = existingResp && typeof existingResp.updatedAt === 'number' ? existingResp.updatedAt : 0;
  let updatedAt;
  if (opts.respectTimestamp && typeof payload.updatedAt === 'number' && Number.isFinite(payload.updatedAt)) {
    updatedAt = payload.updatedAt;
  } else {
    updatedAt = Math.max(now, prevUpdated + 1);
  }

  const clientUid = String(payload.clientUid || defaultUid || randomId('u'));
  const createdAt = existingResp && typeof existingResp.createdAt === 'number'
    ? existingResp.createdAt
    : (typeof payload.createdAt === 'number' ? payload.createdAt : updatedAt);

  const doc = {
    _id: (existingResp && existingResp._id) || payload._id || randomId('resp'),
    gatheringId: gathering.id,
    clientUid,
    nickname: memberName,
    avatarColor: String(payload.avatarColor || (existingResp && existingResp.avatarColor) || pickAvatarColor(clientUid)),
    availability,
    spotVotes,
    vetoReasons,
    newSpots,
    createdAt,
    updatedAt
  };

  if (payload._openid) {
    doc._openid = String(payload._openid);
  } else if (existingResp && existingResp._openid) {
    doc._openid = String(existingResp._openid);
  }

  return doc;
}

/**
 * 计算房间编辑 patch 应用后的完整字段，供本地与云端 updateGathering 共用
 */
function buildUpdatedGatheringFields(currentGathering, patch) {
  const data = patch && typeof patch === 'object' ? patch : {};
  const now = Math.max(Date.now(), (currentGathering.updatedAt || 0) + 1);

  const nextMode = data.mode !== undefined
    ? (data.mode === 'hour' ? 'hour' : 'meal')
    : currentGathering.mode;

  let nextSlots;
  if (Array.isArray(data.slots) && data.slots.length > 0) {
    nextSlots = data.slots.slice();
  } else if (nextMode !== currentGathering.mode) {
    nextSlots = dateUtils.buildSlotsForMode(nextMode);
  } else {
    nextSlots = Array.isArray(currentGathering.slots) && currentGathering.slots.length > 0
      ? currentGathering.slots.slice()
      : dateUtils.buildSlotsForMode(nextMode);
  }

  let nextDurationSlots;
  if (data.durationSlots !== undefined) {
    const parsedDur = Number(data.durationSlots);
    if (!Number.isInteger(parsedDur) || parsedDur < 1 || parsedDur > nextSlots.length) {
      throw new RangeError('updateGathering: durationSlots 超出合法范围 1..' + nextSlots.length);
    }
    nextDurationSlots = parsedDur;
  } else if (nextMode !== currentGathering.mode) {
    nextDurationSlots = Math.min(Math.max(1, currentGathering.durationSlots || 1), nextSlots.length);
  } else {
    nextDurationSlots = currentGathering.durationSlots;
  }

  let nextDates = currentGathering.dates.slice();
  if (data.dates !== undefined) {
    const cleanedDates = sanitizeDatesList(data.dates);
    if (cleanedDates.length === 0) {
      throw new RangeError('updateGathering: dates 至少需要包含 1 个日期');
    }
    nextDates = cleanedDates;
  }

  let nextTitle = currentGathering.title;
  if (data.title !== undefined) {
    const cleanedTitle = schulze.safeSliceChars(String(data.title || '').trim(), 30).trim();
    if (cleanedTitle) {
      nextTitle = cleanedTitle;
    }
  }

  const nextDescription = data.description !== undefined
    ? schulze.safeSliceChars(String(data.description || '').trim(), 120)
    : (currentGathering.description || '');

  const nextExpected = (Number.isInteger(data.expectedParticipants) && data.expectedParticipants >= 0)
    ? data.expectedParticipants
    : currentGathering.expectedParticipants;

  const nextRequired = data.requiredParticipants !== undefined
    ? sanitizeRequiredParticipants(data.requiredParticipants)
    : currentGathering.requiredParticipants.slice();

  const nextSpots = data.spots !== undefined
    ? sanitizeSpotList(data.spots, currentGathering.creatorName, now)
    : currentGathering.spots.slice();

  const patchData = {
    title: nextTitle,
    description: nextDescription,
    mode: nextMode,
    dates: nextDates,
    slots: nextSlots,
    durationSlots: nextDurationSlots,
    expectedParticipants: nextExpected,
    requiredParticipants: nextRequired,
    spots: nextSpots,
    updatedAt: now
  };

  const mergedGathering = normalizeGathering(Object.assign({}, currentGathering, patchData));
  return { patchData, mergedGathering };
}

/**
 * 计算快照稳定签名，用于在云端轮询模式下仅当数据真变化时才触发 onChange
 */
function computeSnapshotSignature(gathering, responses) {
  const gPart = gathering
    ? {
      id: gathering.id,
      status: gathering.status,
      updatedAt: gathering.updatedAt,
      title: gathering.title,
      mode: gathering.mode,
      durationSlots: gathering.durationSlots,
      dates: gathering.dates,
      requiredParticipants: gathering.requiredParticipants,
      spots: gathering.spots,
      decision: gathering.decision
    }
    : null;

  const rPart = (Array.isArray(responses) ? responses : []).map(function (r) {
    return {
      _id: r._id || '',
      k: getResponseIdentityKey(r),
      n: r.nickname || '',
      c: r.avatarColor || '',
      u: r.updatedAt || 0,
      a: r.availability || [],
      v: r.spotVotes || {},
      vr: r.vetoReasons || {},
      ns: r.newSpots || []
    };
  });

  return JSON.stringify({ g: gPart, r: rPart });
}

/**
 * 提取错误码与可读错误信息（供诊断面板查看）
 */
function extractErrorMeta(err) {
  if (!err) return { code: '', message: '' };
  const rawCode = err.errCode !== undefined ? err.errCode : (err.code !== undefined ? err.code : '');
  const code = rawCode !== '' && rawCode !== null && rawCode !== undefined ? String(rawCode) : '';
  const message = String(err.errMsg || err.message || err || '').trim();
  return { code, message };
}

/**
 * 判断错误是否属于云端数据库写权限拒绝（例如非创建者尝试更新/删除）
 * @param {*} err
 * @returns {boolean}
 */
function isCloudPermissionError(err) {
  if (!err) return false;
  const code = err.errCode !== undefined ? err.errCode : err.code;
  if (
    code === -502003 ||
    code === '-502003' ||
    code === 'DATABASE_PERMISSION_DENIED'
  ) {
    return true;
  }
  const msg = String(err.errMsg || err.message || err || '');
  return (
    msg.indexOf('-502003') !== -1 ||
    /permission\s+denied/i.test(msg) ||
    /DATABASE_PERMISSION_DENIED/i.test(msg)
  );
}

/**
 * 判断错误是否属于云环境未找到/无效环境错误（-501000 / INVALID_ENV）
 * @param {*} err
 * @returns {boolean}
 */
function isCloudInvalidEnvError(err) {
  if (!err) return false;
  const code = err.errCode !== undefined ? err.errCode : err.code;
  if (
    code === -501000 ||
    code === '-501000' ||
    code === 'INVALID_ENV'
  ) {
    return true;
  }
  const msg = String(err.errMsg || err.message || err || '');
  return (
    msg.indexOf('-501000') !== -1 ||
    /Environment\s+not\s+found/i.test(msg) ||
    /INVALID_ENV/i.test(msg) ||
    /env\s+check\s+invalid/i.test(msg)
  );
}

/**
 * 判断错误是否属于云集合/环境缺失类错误（保留向后兼容导出）
 * @param {*} err
 * @returns {boolean}
 */
function isCloudDegradableError(err) {
  if (!err) return false;
  const code = err.errCode !== undefined ? err.errCode : err.code;
  if (
    code === -502005 ||
    code === '-502005' ||
    code === -501001 ||
    code === -502001 ||
    code === -601002 ||
    code === 'DATABASE_COLLECTION_NOT_EXIST'
  ) {
    return true;
  }
  const msg = String(err.errMsg || err.message || err || '');
  return (
    msg.indexOf('-502005') !== -1 ||
    /collection\s+not\s+exist/i.test(msg) ||
    /DATABASE_COLLECTION_NOT_EXIST/i.test(msg) ||
    /env.*not\s+exist/i.test(msg) ||
    /cloud\.init/i.test(msg) ||
    /cloud\s+env/i.test(msg) ||
    /未开通云开发/.test(msg)
  );
}

// ==================== LocalDemoRepository ====================

class LocalDemoRepository {
  /**
   * @param {object} [options]
   * @param {object} [options.storage] 自定义存储适配器
   * @param {object} [options.wxRef] 可选 wx 引用
   * @param {boolean} [options.seedDemo=false] 无数据时是否自动注入演示局（默认 false 生产干净态）
   * @param {Date|string} [options.baseDate] 演示局动态日期基准（便于测试）
   */
  constructor(options) {
    const opts = options || {};
    this.mode = 'local';
    this.watchMode = 'local';
    this.degraded = false;
    this.storage = opts.storage || createStorageAdapter(opts.wxRef);
    this.seedDemo = opts.seedDemo === true;
    this.baseDate = opts.baseDate;
    this._watchers = new Map(); // gatheringId -> Set<entry>

    this._ensureClientIdentity();
    if (this.seedDemo) {
      this._ensureDemoSeeded();
    } else {
      this._purgeDemoGatherings();
    }
  }

  _purgeDemoGatherings() {
    const gatherings = this._loadGatheringsMap();
    const responsesMap = this._loadResponsesMap();
    const demoIds = [
      demoData.DEMO_GATHERING_ID,
      demoData.DEMO_LOCKED_GATHERING_ID,
      'demo_gathering_weekend_6',
      'demo_gathering_friday_drinks'
    ];
    let gChanged = false;
    let rChanged = false;

    Object.keys(gatherings).forEach(function (id) {
      const item = gatherings[id];
      if ((item && item.isDemo) || demoIds.indexOf(id) !== -1) {
        delete gatherings[id];
        gChanged = true;
      }
    });
    demoIds.forEach(function (id) {
      if (responsesMap[id]) {
        delete responsesMap[id];
        rChanged = true;
      }
    });

    if (gChanged) this._saveGatheringsMap(gatherings);
    if (rChanged) this._saveResponsesMap(responsesMap);
  }

  _ensureClientIdentity() {
    const loaded = loadOrInitUserProfile(this.storage);
    this._defaultClientUid = loaded.deviceUid;
    this._activeProfile = loaded.profile;
  }

  getClientUid() {
    return (this._activeProfile && this._activeProfile.clientUid) || this._defaultClientUid;
  }

  getActiveProfile() {
    return deepClone(this._activeProfile);
  }

  hasUserSetNickname() {
    return Boolean(
      this._activeProfile &&
      this._activeProfile.hasSetNickname &&
      String(this._activeProfile.nickname || '').trim().length > 0
    );
  }

  /**
   * 更新设备级全局用户资料（支持仅改颜色、设非空昵称自动标 hasSetNickname=true、传空串清空重填）
   */
  setActiveProfile(profile) {
    this._activeProfile = saveUserProfilePatch(
      this.storage,
      this._activeProfile,
      this._defaultClientUid,
      profile,
      { allowClientUidOverride: true }
    );
    return deepClone(this._activeProfile);
  }

  switchPersona(persona) {
    return this.setActiveProfile(persona);
  }

  getCloudDiagnostics() {
    return {
      mode: 'local',
      watchMode: 'local',
      envId: '',
      degraded: false,
      lastErrorCode: '',
      lastErrorMsg: '',
      lastErrorAt: 0
    };
  }

  _loadGatheringsMap() {
    const map = this.storage.get(envConfig.STORAGE_KEYS.LOCAL_GATHERINGS);
    return (map && typeof map === 'object') ? deepClone(map) : {};
  }

  _saveGatheringsMap(map) {
    this.storage.set(envConfig.STORAGE_KEYS.LOCAL_GATHERINGS, map);
  }

  _loadResponsesMap() {
    const map = this.storage.get(envConfig.STORAGE_KEYS.LOCAL_RESPONSES);
    return (map && typeof map === 'object') ? deepClone(map) : {};
  }

  _saveResponsesMap(map) {
    this.storage.set(envConfig.STORAGE_KEYS.LOCAL_RESPONSES, map);
  }

  _ensureDemoSeeded() {
    const already = this.storage.get(envConfig.STORAGE_KEYS.DEMO_SEEDED);
    if (already) return;
    const gatherings = this._loadGatheringsMap();
    if (Object.keys(gatherings).length > 0) {
      this.storage.set(envConfig.STORAGE_KEYS.DEMO_SEEDED, true);
      return;
    }

    const seed = demoData.buildDemoSeed(this.baseDate);
    const lockedSeed = typeof demoData.buildLockedDemoSeed === 'function'
      ? demoData.buildLockedDemoSeed(this.baseDate)
      : null;

    gatherings[seed.gathering.id] = seed.gathering;
    if (lockedSeed && lockedSeed.gathering) {
      gatherings[lockedSeed.gathering.id] = lockedSeed.gathering;
    }
    this._saveGatheringsMap(gatherings);

    const responsesMap = this._loadResponsesMap();
    responsesMap[seed.gathering.id] = seed.responses;
    if (lockedSeed && lockedSeed.gathering) {
      responsesMap[lockedSeed.gathering.id] = lockedSeed.responses;
    }
    this._saveResponsesMap(responsesMap);

    this.storage.set(envConfig.STORAGE_KEYS.DEMO_SEEDED, true);
  }

  /**
   * 重置演示局到初始状态（刷新未来动态日期）
   */
  resetDemoData(baseDate) {
    const seed = demoData.buildDemoSeed(baseDate || this.baseDate);
    const lockedSeed = typeof demoData.buildLockedDemoSeed === 'function'
      ? demoData.buildLockedDemoSeed(baseDate || this.baseDate)
      : null;

    const gatherings = this._loadGatheringsMap();
    gatherings[seed.gathering.id] = seed.gathering;
    if (lockedSeed && lockedSeed.gathering) {
      gatherings[lockedSeed.gathering.id] = lockedSeed.gathering;
    }
    this._saveGatheringsMap(gatherings);

    const responsesMap = this._loadResponsesMap();
    responsesMap[seed.gathering.id] = seed.responses;
    if (lockedSeed && lockedSeed.gathering) {
      responsesMap[lockedSeed.gathering.id] = lockedSeed.responses;
    }
    this._saveResponsesMap(responsesMap);

    this.storage.set(envConfig.STORAGE_KEYS.DEMO_SEEDED, true);
    this._emitChange(seed.gathering.id);
    if (lockedSeed && lockedSeed.gathering) {
      this._emitChange(lockedSeed.gathering.id);
    }
    return deepClone(seed);
  }

  _emitChange(gatheringId) {
    const listeners = this._watchers.get(gatheringId);
    if (!listeners || listeners.size === 0) return;
    const gMap = this._loadGatheringsMap();
    const gathering = normalizeGathering(gMap[gatheringId]);
    if (!gathering) return;
    const rMap = this._loadResponsesMap();
    const responses = deduplicateResponses(rMap[gatheringId] || []);

    listeners.forEach(function (entry) {
      const cb = typeof entry === 'function' ? entry : (entry && entry.onChange);
      if (typeof cb !== 'function') return;
      try {
        cb({
          gathering: deepClone(gathering),
          responses: deepClone(responses),
          mode: 'local',
          syncMode: 'local'
        });
      } catch (e) {
        // 隔离单订阅方异常
      }
    });
  }

  async createGathering(input) {
    const data = input || {};
    const gatherings = this._loadGatheringsMap();
    const mode = data.mode === 'hour' ? 'hour' : 'meal';
    const slots = Array.isArray(data.slots) && data.slots.length > 0
      ? data.slots
      : dateUtils.buildSlotsForMode(mode);
    const dates = Array.isArray(data.dates) && data.dates.length > 0
      ? sanitizeDatesList(data.dates)
      : dateUtils.getUpcomingDates(4);

    const durationSlots = data.durationSlots === undefined ? 1 : Number(data.durationSlots);
    if (!Number.isInteger(durationSlots) || durationSlots < 1 || durationSlots > slots.length) {
      throw new RangeError('createGathering: durationSlots 超出合法范围 1..' + slots.length);
    }

    const existingCodes = new Set(
      Object.keys(gatherings).map(function (k) { return String(gatherings[k].code || '').toUpperCase(); })
    );
    let code = data.code ? String(data.code).trim().toUpperCase() : generateRoomCode();
    let guard = 0;
    while (existingCodes.has(code) && guard < 20) {
      code = generateRoomCode();
      guard++;
    }

    const now = Date.now();
    const id = data.id || randomId('g');
    const creatorUid = String(data.creatorUid || this.getClientUid());
    const creatorName = sanitizeNickname(data.creatorName || this._activeProfile.nickname, '发起人');
    const cleanSpots = sanitizeSpotList(data.spots, creatorName, now);
    const cleanRequired = sanitizeRequiredParticipants(data.requiredParticipants);

    const gathering = normalizeGathering({
      id,
      _id: id,
      code,
      title: data.title || '未命名聚会',
      description: data.description || '',
      creatorUid,
      creatorName,
      mode,
      dates,
      slots,
      durationSlots,
      expectedParticipants: Number.isInteger(data.expectedParticipants) && data.expectedParticipants > 0
        ? data.expectedParticipants
        : 0,
      requiredParticipants: cleanRequired,
      spots: cleanSpots,
      status: 'open',
      decision: null,
      isDemo: false,
      createdAt: now,
      updatedAt: now
    });

    gatherings[id] = gathering;
    this._saveGatheringsMap(gatherings);

    const responsesMap = this._loadResponsesMap();
    if (!responsesMap[id]) {
      responsesMap[id] = [];
      this._saveResponsesMap(responsesMap);
    }

    return deepClone(gathering);
  }

  async getGatheringById(id) {
    if (!id) return null;
    const gMap = this._loadGatheringsMap();
    const raw = gMap[id];
    if (!raw) return null;
    const gathering = normalizeGathering(raw);
    const rMap = this._loadResponsesMap();
    const responses = deduplicateResponses(rMap[id] || []);
    return {
      gathering: deepClone(gathering),
      responses: deepClone(responses)
    };
  }

  async getGatheringByCode(code) {
    const target = String(code || '').trim().toUpperCase();
    if (!target) return null;
    const gMap = this._loadGatheringsMap();
    const ids = Object.keys(gMap);
    for (let i = 0; i < ids.length; i++) {
      const g = gMap[ids[i]];
      if (g && String(g.code || '').toUpperCase() === target) {
        return this.getGatheringById(ids[i]);
      }
    }
    return null;
  }

  async listMyGatherings() {
    const gMap = this._loadGatheringsMap();
    const rMap = this._loadResponsesMap();
    const myUid = this.getClientUid();

    return Object.keys(gMap)
      .map(function (id) {
        const g = normalizeGathering(gMap[id]);
        if (!g) return null;
        const responses = deduplicateResponses(rMap[id] || []);
        return Object.assign({}, g, {
          responseCount: responses.length,
          responses: deepClone(responses),
          isHost: g.creatorUid === myUid
        });
      })
      .filter(Boolean)
      .sort(function (a, b) {
        return b.updatedAt - a.updatedAt;
      });
  }

  async updateGathering(gatheringId, patch, options) {
    const opts = options || {};
    const gMap = this._loadGatheringsMap();
    const current = normalizeGathering(gMap[gatheringId]);
    if (!current) {
      return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
    }
    if (current.status === 'locked') {
      return { ok: false, code: 'ROOM_LOCKED', error: '这场已经约好定下来了，解锁后才能修改' };
    }

    const operator = opts.operatorUid || '';
    if (operator && current.creatorUid && operator !== current.creatorUid) {
      return { ok: false, code: 'FORBIDDEN', error: '只有发起人可以修改这场约局' };
    }

    const built = buildUpdatedGatheringFields(current, patch);
    gMap[gatheringId] = built.mergedGathering;
    this._saveGatheringsMap(gMap);
    this._emitChange(gatheringId);

    return { ok: true, gathering: deepClone(built.mergedGathering) };
  }

  async submitResponse(gatheringId, payload, options) {
    const opts = options || {};
    const gMap = this._loadGatheringsMap();
    const gathering = normalizeGathering(gMap[gatheringId]);
    if (!gathering) {
      return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
    }
    if (gathering.status === 'locked') {
      return { ok: false, code: 'ROOM_LOCKED', error: '该聚会已拍板锁定，暂不可提交或修改填写' };
    }

    const rMap = this._loadResponsesMap();
    const currentList = deduplicateResponses(rMap[gatheringId] || []);

    const incomingUid = (payload && (payload._openid || payload.clientUid)) || this.getClientUid();
    const identityKey = String(incomingUid);

    let existingIdx = -1;
    for (let i = 0; i < currentList.length; i++) {
      if (getResponseIdentityKey(currentList[i]) === identityKey || currentList[i].clientUid === identityKey) {
        existingIdx = i;
        break;
      }
    }

    if (existingIdx === -1 && currentList.length >= envConfig.MAX_PARTICIPANTS) {
      return {
        ok: false,
        code: 'ROOM_FULL',
        error: '该聚会已达到 ' + envConfig.MAX_PARTICIPANTS + ' 人上限'
      };
    }

    const existingResp = existingIdx !== -1 ? currentList[existingIdx] : null;
    const normalized = buildNormalizedResponse(
      gathering,
      payload || {},
      this.getClientUid(),
      existingResp,
      opts
    );

    if (opts.respectTimestamp && existingResp && existingResp.updatedAt > normalized.updatedAt) {
      return {
        ok: true,
        skippedStale: true,
        response: deepClone(existingResp),
        responses: deepClone(currentList),
        gathering: deepClone(gathering)
      };
    }

    const nextRawList = currentList.slice();
    nextRawList.push(normalized);
    const deduped = deduplicateResponses(nextRawList);

    rMap[gatheringId] = deduped;
    this._saveResponsesMap(rMap);

    gathering.updatedAt = Math.max(Date.now(), gathering.updatedAt + 1);
    gMap[gatheringId] = gathering;
    this._saveGatheringsMap(gMap);

    this._emitChange(gatheringId);

    return {
      ok: true,
      response: deepClone(normalized),
      responses: deepClone(deduped),
      gathering: deepClone(gathering)
    };
  }

  async deleteResponse(gatheringId, targetClientUid) {
    const gMap = this._loadGatheringsMap();
    const gathering = normalizeGathering(gMap[gatheringId]);
    if (!gathering) {
      return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
    }
    if (gathering.status === 'locked') {
      return { ok: false, code: 'ROOM_LOCKED', error: '该聚会已拍板锁定，暂不可撤回填写' };
    }

    const uid = String(targetClientUid || this.getClientUid() || '').trim();
    const rMap = this._loadResponsesMap();
    const currentList = deduplicateResponses(rMap[gatheringId] || []);

    const nextList = currentList.filter(function (r) {
      return getResponseIdentityKey(r) !== uid && r.clientUid !== uid;
    });

    if (nextList.length === currentList.length) {
      return { ok: false, code: 'RESPONSE_NOT_FOUND', error: '还没有找到你的填写记录' };
    }

    rMap[gatheringId] = nextList;
    this._saveResponsesMap(rMap);

    gathering.updatedAt = Math.max(Date.now(), gathering.updatedAt + 1);
    gMap[gatheringId] = gathering;
    this._saveGatheringsMap(gMap);

    this._emitChange(gatheringId);

    return {
      ok: true,
      gathering: deepClone(gathering),
      responses: deepClone(nextList)
    };
  }

  async lockDecision(gatheringId, decision, options) {
    const opts = options || {};
    const gMap = this._loadGatheringsMap();
    const gathering = normalizeGathering(gMap[gatheringId]);
    if (!gathering) {
      return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
    }

    const operator = opts.operatorUid || '';
    if (operator && gathering.creatorUid && operator !== gathering.creatorUid) {
      return { ok: false, code: 'FORBIDDEN', error: '仅发起人可以拍板锁定方案' };
    }

    const now = Date.now();
    gathering.status = 'locked';
    gathering.decision = Object.assign({}, deepClone(decision || {}), {
      lockedAt: now,
      lockedBy: opts.operatorName || this._activeProfile.nickname || gathering.creatorName
    });
    gathering.updatedAt = now;

    gMap[gatheringId] = gathering;
    this._saveGatheringsMap(gMap);
    this._emitChange(gatheringId);

    return { ok: true, gathering: deepClone(gathering) };
  }

  async unlockDecision(gatheringId, options) {
    const opts = options || {};
    const gMap = this._loadGatheringsMap();
    const gathering = normalizeGathering(gMap[gatheringId]);
    if (!gathering) {
      return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
    }

    const operator = opts.operatorUid || '';
    if (operator && gathering.creatorUid && operator !== gathering.creatorUid) {
      return { ok: false, code: 'FORBIDDEN', error: '仅发起人可以解锁重开' };
    }

    gathering.status = 'open';
    gathering.decision = null;
    gathering.updatedAt = Date.now();

    gMap[gatheringId] = gathering;
    this._saveGatheringsMap(gMap);
    this._emitChange(gatheringId);

    return { ok: true, gathering: deepClone(gathering) };
  }

  async deleteGathering(gatheringId, options) {
    const opts = options || {};
    const gMap = this._loadGatheringsMap();
    const gathering = normalizeGathering(gMap[gatheringId]);
    if (!gathering) {
      return { ok: false, code: 'NOT_FOUND', error: '这场约局已经不在了' };
    }

    const operator = opts.operatorUid || '';
    if (operator && gathering.creatorUid && operator !== gathering.creatorUid) {
      return { ok: false, code: 'FORBIDDEN', error: '只有发起人可以删除这场约局' };
    }

    delete gMap[gatheringId];
    this._saveGatheringsMap(gMap);

    const rMap = this._loadResponsesMap();
    if (rMap[gatheringId]) {
      delete rMap[gatheringId];
      this._saveResponsesMap(rMap);
    }

    const listeners = this._watchers.get(gatheringId);
    if (listeners && listeners.size > 0) {
      listeners.forEach(function (entry) {
        if (entry && typeof entry.onNotFound === 'function') {
          try { entry.onNotFound(gatheringId); } catch (e) { /* ignore */ }
        }
      });
    }

    return { ok: true, id: gatheringId };
  }

  async exportResponseCode(gatheringId, targetClientUid) {
    const data = await this.getGatheringById(gatheringId);
    if (!data) {
      return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
    }
    const uid = targetClientUid || this.getClientUid();
    const target = data.responses.find(function (r) {
      return getResponseIdentityKey(r) === uid || r.clientUid === uid;
    });
    if (!target) {
      return { ok: false, code: 'RESPONSE_NOT_FOUND', error: '尚未提交填写，无法生成离线口令' };
    }
    const code = codec.encodeResponseCode({
      gatheringId: data.gathering.id,
      roomCode: data.gathering.code,
      clientUid: target.clientUid,
      nickname: target.nickname,
      avatarColor: target.avatarColor,
      availability: target.availability,
      spotVotes: target.spotVotes,
      vetoReasons: target.vetoReasons,
      newSpots: target.newSpots,
      updatedAt: target.updatedAt
    });
    return { ok: true, code };
  }

  async importResponseCode(gatheringId, rawCode) {
    const decoded = codec.decodeResponseCode(rawCode);
    if (!decoded.ok) {
      return { ok: false, code: 'INVALID_CODE', error: decoded.error };
    }

    const current = await this.getGatheringById(gatheringId);
    if (!current) {
      return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
    }
    if (current.gathering.status === 'locked') {
      return { ok: false, code: 'ROOM_LOCKED', error: '聚会已锁定最终方案，暂不可导入新口令' };
    }

    const payload = decoded.data;
    const matchesId = !payload.gatheringId || payload.gatheringId === current.gathering.id;
    const matchesCode = !payload.roomCode || payload.roomCode === current.gathering.code;
    if (!matchesId && !matchesCode) {
      return { ok: false, code: 'ROOM_MISMATCH', error: '该口令不属于当前聚会房间，请核对后再导入' };
    }

    const submitRes = await this.submitResponse(
      gatheringId,
      {
        clientUid: payload.clientUid || randomId('offline_u'),
        nickname: payload.nickname || '离线好友',
        avatarColor: payload.avatarColor || demoData.AVATAR_COLORS[2],
        availability: payload.availability,
        spotVotes: payload.spotVotes,
        vetoReasons: payload.vetoReasons,
        newSpots: payload.newSpots,
        updatedAt: payload.updatedAt
      },
      { respectTimestamp: true }
    );

    if (!submitRes.ok) return submitRes;
    return Object.assign({}, submitRes, { merged: true });
  }

  watchGathering(gatheringId, callbacks) {
    const cbs = callbacks || {};
    const onChange = typeof cbs.onChange === 'function' ? cbs.onChange : null;
    const onNotFound = typeof cbs.onNotFound === 'function' ? cbs.onNotFound : null;

    if (!this._watchers.has(gatheringId)) {
      this._watchers.set(gatheringId, new Set());
    }
    const listenerSet = this._watchers.get(gatheringId);
    const entry = { onChange, onNotFound };
    if (onChange || onNotFound) {
      listenerSet.add(entry);
    }

    let closed = false;
    Promise.resolve().then(() => {
      if (closed) return;
      this.getGatheringById(gatheringId).then((res) => {
        if (closed) return;
        if (!res) {
          if (onNotFound) {
            try { onNotFound(gatheringId); } catch (e) { /* ignore */ }
          }
          return;
        }
        if (!onChange) return;
        try {
          onChange({
            gathering: res.gathering,
            responses: res.responses,
            mode: 'local',
            syncMode: 'local'
          });
        } catch (e) {
          // 忽略回调异常
        }
      });
    });

    return {
      close: () => {
        if (closed) return;
        closed = true;
        listenerSet.delete(entry);
      }
    };
  }
}

// ==================== CloudWatchRepository ====================

class CloudWatchRepository {
  /**
   * @param {object} [options]
   * @param {string} [options.envId] 默认取 config/env.js 中 CLOUD_ENV_ID
   * @param {object} [options.wxRef] 可注入 mock wx 对象用于单元测试
   * @param {LocalDemoRepository} [options.fallbackRepo] 仅在未开通/无 wx.cloud 时使用的本地仓储
   * @param {object} [options.storage] 自定义存储适配器
   * @param {number} [options.pollIntervalMs=2500] pgdoc 云端轮询间隔（ms）
   * @param {function} [options.onDegrade] 仅初始化无云环境时的回调
   */
  constructor(options) {
    const opts = options || {};
    this.envId = opts.envId !== undefined ? String(opts.envId).trim() : String(envConfig.CLOUD_ENV_ID || '').trim();
    this.wxRef = opts.wxRef || (typeof wx !== 'undefined' ? wx : null);
    this.storage = opts.storage || createStorageAdapter(this.wxRef);
    this.onDegrade = typeof opts.onDegrade === 'function' ? opts.onDegrade : null;
    this.pollIntervalMs = Number.isInteger(opts.pollIntervalMs) && opts.pollIntervalMs > 0
      ? opts.pollIntervalMs
      : DEFAULT_CLOUD_POLL_INTERVAL_MS;

    this.fallbackRepo = opts.fallbackRepo || new LocalDemoRepository({
      storage: this.storage,
      wxRef: this.wxRef,
      seedDemo: opts.seedDemo === true,
      baseDate: opts.baseDate
    });

    this.db = null;
    this.degraded = false;
    this.mode = 'cloud';
    this.watchMode = 'idle'; // 'idle' | 'realtime' | 'cloud_poll' | 'local'
    this.degradeReason = '';
    this.lastCloudError = null;
    this.lastCloudErrorCode = '';
    this.lastCloudErrorMsg = '';
    this.lastCloudErrorAt = 0;
    this._envRecoveryStage = 0; // 0: 显式 env；1: wx.cloud.database() 无参；2: 默认绑定环境
    this._watchUnsupported = false;

    this._ensureUserProfile();
    this._initCloud();
  }

  _ensureUserProfile() {
    const loaded = loadOrInitUserProfile(this.storage);
    this._defaultClientUid = loaded.deviceUid;
    this._userProfile = loaded.profile;
  }

  _recordCloudError(err) {
    const meta = extractErrorMeta(err);
    this.lastCloudError = err || null;
    this.lastCloudErrorCode = meta.code;
    this.lastCloudErrorMsg = meta.message;
    this.lastCloudErrorAt = Date.now();
  }

  _formatCloudErrorDetail(err) {
    const meta = extractErrorMeta(err);
    if (!meta.code && !meta.message) return '';
    return meta.code ? ('[' + meta.code + '] ' + meta.message) : meta.message;
  }

  /**
   * 微信云开发 .update() 传入普通嵌套对象时会自动拆成点路径局部合并，
   * 若原字段为 null（如 decision: null）会直接报 Cannot create field ... in element {decision: null}，
   * 若为 Map 对象（如 spotVotes / vetoReasons）则无法删掉被取消的旧键。
   * 统一通过 db.command.set(val) 执行字段级原子整值替换（兼容无 command 的轻量测试 mock）。
   */
  _wrapReplaceValue(val) {
    if (this.db && this.db.command && typeof this.db.command.set === 'function') {
      return this.db.command.set(val);
    }
    return val;
  }

  /**
   * 构造不含保留字段（_id / _openid）的纯 JSON 聚会文档，用于 doc.set() 兜底写入
   */
  _buildCleanGatheringWritePayload(g) {
    return {
      code: g.code,
      title: g.title,
      description: g.description || '',
      creatorUid: g.creatorUid || '',
      creatorName: g.creatorName || '发起人',
      mode: g.mode === 'hour' ? 'hour' : 'meal',
      dates: Array.isArray(g.dates) ? g.dates.slice() : [],
      slots: Array.isArray(g.slots) ? deepClone(g.slots) : [],
      durationSlots: g.durationSlots || 1,
      expectedParticipants: Number.isInteger(g.expectedParticipants) && g.expectedParticipants > 0
        ? g.expectedParticipants
        : 0,
      requiredParticipants: Array.isArray(g.requiredParticipants) ? g.requiredParticipants.slice() : [],
      spots: Array.isArray(g.spots) ? deepClone(g.spots) : [],
      status: g.status === 'locked' ? 'locked' : 'open',
      decision: g.status === 'locked' && g.decision ? deepClone(g.decision) : null,
      createdAt: g.createdAt || Date.now(),
      updatedAt: g.updatedAt || Date.now()
    };
  }

  _initCloud() {
    if (!this.envId) {
      this._degradeAtInit(new Error('未配置 CLOUD_ENV_ID，进入本地模式'));
      return;
    }
    if (!this.wxRef || !this.wxRef.cloud || typeof this.wxRef.cloud.init !== 'function') {
      this._degradeAtInit(new Error('当前运行环境不支持 wx.cloud，进入本地模式'));
      return;
    }

    try {
      this.wxRef.cloud.init({
        env: this.envId,
        traceUser: true
      });
      this.db = this.wxRef.cloud.database({ env: this.envId });
      if (!this.db || typeof this.db.collection !== 'function') {
        throw new Error('wx.cloud.database() 初始化返回异常');
      }
      this.mode = 'cloud';
      this.degraded = false;
      this.watchMode = 'idle';
    } catch (err) {
      this._degradeAtInit(err);
    }
  }

  /**
   * 仅允许在初始化阶段（未配置 envId 或无 wx.cloud 或 init 崩溃）切本地模式；
   * 云端运行期间绝不再调用此方法永久销毁 this.db！
   */
  _degradeAtInit(err) {
    const firstDegrade = !this.degraded;
    this.degraded = true;
    this.mode = 'local';
    this.watchMode = 'local';
    this.db = null;
    this._recordCloudError(err);
    this.degradeReason = this.lastCloudErrorMsg || '云服务不可用';

    if (firstDegrade && this.onDegrade) {
      try {
        this.onDegrade(err, this.degradeReason);
      } catch (e) {
        // 忽略外部监听异常
      }
    }
  }

  _isCloudAvailable() {
    return Boolean(this.envId && this.db && !this.degraded);
  }

  getClientUid() {
    return (this._userProfile && this._userProfile.clientUid) || this._defaultClientUid;
  }

  getActiveProfile() {
    return deepClone(this._userProfile);
  }

  hasUserSetNickname() {
    return Boolean(
      this._userProfile &&
      this._userProfile.hasSetNickname &&
      String(this._userProfile.nickname || '').trim().length > 0
    );
  }

  setActiveProfile(profile) {
    this._userProfile = saveUserProfilePatch(
      this.storage,
      this._userProfile,
      this._defaultClientUid,
      profile,
      { allowClientUidOverride: !this._isCloudAvailable() }
    );
    // 同步内存中的 fallbackRepo 视图，避免两份状态分叉
    if (this.fallbackRepo) {
      this.fallbackRepo._activeProfile = deepClone(this._userProfile);
    }
    return deepClone(this._userProfile);
  }

  switchPersona(persona) {
    if (!this._isCloudAvailable()) {
      return this.setActiveProfile(persona);
    }
    return this.getActiveProfile();
  }

  resetDemoData(baseDate) {
    return this.fallbackRepo.resetDemoData(baseDate);
  }

  getCloudDiagnostics() {
    return {
      mode: this.mode,
      watchMode: this.watchMode,
      envId: this.envId,
      degraded: this.degraded,
      lastErrorCode: this.lastCloudErrorCode,
      lastErrorMsg: this.lastCloudErrorMsg,
      lastErrorAt: this.lastCloudErrorAt
    };
  }

  _getDocMap() {
    const map = this.storage.get(envConfig.STORAGE_KEYS.CLOUD_DOC_MAP);
    return (map && typeof map === 'object') ? map : {};
  }

  _saveDocId(gatheringId, clientUid, docId) {
    if (!gatheringId || !clientUid || !docId) return;
    const map = this._getDocMap();
    map[gatheringId + ':' + clientUid] = docId;
    this.storage.set(envConfig.STORAGE_KEYS.CLOUD_DOC_MAP, map);
  }

  _getCachedDocId(gatheringId, clientUid) {
    const map = this._getDocMap();
    return map[gatheringId + ':' + clientUid] || '';
  }

  _removeCachedDocId(gatheringId, clientUid) {
    if (!gatheringId || !clientUid) return;
    const map = this._getDocMap();
    const key = gatheringId + ':' + clientUid;
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      delete map[key];
      this.storage.set(envConfig.STORAGE_KEYS.CLOUD_DOC_MAP, map);
    }
  }

  _getRememberedGatheringIds() {
    const key = envConfig.STORAGE_KEYS.MY_GATHERINGS || 'yj_my_gatherings_v1';
    const raw = this.storage.get(key);
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < raw.length; i++) {
      const id = String(raw[i] || '').trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  }

  _rememberGatheringId(gatheringId) {
    const id = String(gatheringId || '').trim();
    if (!id) return;
    const key = envConfig.STORAGE_KEYS.MY_GATHERINGS || 'yj_my_gatherings_v1';
    const prev = this._getRememberedGatheringIds().filter(function (x) { return x !== id; });
    prev.unshift(id);
    this.storage.set(key, prev.slice(0, 40));
  }

  _forgetGatheringId(gatheringId) {
    const id = String(gatheringId || '').trim();
    if (!id) return;
    const key = envConfig.STORAGE_KEYS.MY_GATHERINGS || 'yj_my_gatherings_v1';
    const prev = this._getRememberedGatheringIds();
    const next = prev.filter(function (x) { return x !== id; });
    if (next.length !== prev.length) {
      this.storage.set(key, next);
    }
  }

  _tryAdvanceEnvRecovery() {
    if (!this.wxRef || !this.wxRef.cloud || typeof this.wxRef.cloud.database !== 'function') {
      return false;
    }
    if (this._envRecoveryStage === 0) {
      this._envRecoveryStage = 1;
      try {
        const nextDb = this.wxRef.cloud.database();
        if (nextDb && typeof nextDb.collection === 'function') {
          this.db = nextDb;
          return true;
        }
      } catch (e) {
        // 继续尝试默认环境
      }
    }
    if (this._envRecoveryStage === 1) {
      this._envRecoveryStage = 2;
      try {
        if (typeof this.wxRef.cloud.init === 'function') {
          this.wxRef.cloud.init({ traceUser: true });
        }
        const defaultDb = this.wxRef.cloud.database();
        if (defaultDb && typeof defaultDb.collection === 'function') {
          this.db = defaultDb;
          return true;
        }
      } catch (e) {
        return false;
      }
    }
    return false;
  }

  /**
   * 仅当未配置 envId 或无 wx.cloud 时走本地；
   * 云端就绪后遇到单次错误绝不永久降级或销毁 this.db；
   * 若遇 -501000 / INVALID_ENV，自动依次尝试无参 database() 与小程序默认绑定环境重连一次。
   */
  async _runWithFallback(cloudFn, fallbackFn, onCloudError) {
    if (!this._isCloudAvailable()) {
      return fallbackFn();
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await cloudFn();
        if (this.lastCloudErrorCode && attempt > 0) {
          this.lastCloudError = null;
          this.lastCloudErrorCode = '';
          this.lastCloudErrorMsg = '';
          this.lastCloudErrorAt = 0;
        }
        return res;
      } catch (err) {
        if (err instanceof RangeError || err instanceof TypeError) {
          throw err;
        }
        lastErr = err;
        this._recordCloudError(err);
        if (isCloudInvalidEnvError(err) && this._tryAdvanceEnvRecovery()) {
          continue;
        }
        break;
      }
    }
    if (typeof onCloudError === 'function') {
      return onCloudError(lastErr);
    }
    throw lastErr;
  }

  /**
   * 分页拉取全部成员响应，突破微信云开发小程序端单次 20 条上限
   * @param {string} gatheringId
   * @returns {Promise<object[]>}
   */
  async fetchAllResponses(gatheringId) {
    if (!this._isCloudAvailable()) {
      const local = await this.fallbackRepo.getGatheringById(gatheringId);
      return local ? local.responses : [];
    }

    const col = this.db.collection(envConfig.COLLECTIONS.RESPONSES);
    let all = [];
    let offset = 0;
    const maxSafeRows = Math.max(envConfig.MAX_PARTICIPANTS * 4, 120);

    while (offset < maxSafeRows) {
      const query = col.where({ gatheringId });
      const paged = (offset > 0 && typeof query.skip === 'function')
        ? query.skip(offset).limit(CLOUD_PAGE_SIZE)
        : (typeof query.limit === 'function' ? query.limit(CLOUD_PAGE_SIZE) : query);

      const res = await paged.get();
      const batch = res && Array.isArray(res.data) ? res.data : [];
      all = all.concat(batch);

      if (batch.length < CLOUD_PAGE_SIZE) {
        break;
      }
      offset += batch.length;
    }

    return deduplicateResponses(all);
  }

  /**
   * 内部云端精准查单局（区分“真的不存在”与“网络/云异常抛错”）
   */
  async _fetchGatheringDocCloud(id) {
    if (!id) return null;
    const gCol = this.db.collection(envConfig.COLLECTIONS.GATHERINGS);
    try {
      const res = await gCol.doc(id).get();
      return res && res.data ? res.data : null;
    } catch (docErr) {
      // 微信云文档不存在时 doc().get() 会抛错；使用 where 再核实一次
      // 若网络断开/集合故障，where().get() 也会抛出真实错误供外层捕获
      const listRes = await gCol.where({ _id: id }).limit(1).get();
      return listRes && Array.isArray(listRes.data) && listRes.data.length > 0
        ? listRes.data[0]
        : null;
    }
  }

  async createGathering(input) {
    return this._runWithFallback(
      async () => {
        const data = input || {};
        const mode = data.mode === 'hour' ? 'hour' : 'meal';
        const slots = Array.isArray(data.slots) && data.slots.length > 0
          ? data.slots
          : dateUtils.buildSlotsForMode(mode);
        const dates = Array.isArray(data.dates) && data.dates.length > 0
          ? sanitizeDatesList(data.dates)
          : dateUtils.getUpcomingDates(4);
        const durationSlots = data.durationSlots === undefined ? 1 : Number(data.durationSlots);
        if (!Number.isInteger(durationSlots) || durationSlots < 1 || durationSlots > slots.length) {
          throw new RangeError('createGathering: durationSlots 超出合法范围 1..' + slots.length);
        }

        const now = Date.now();
        const code = data.code ? String(data.code).trim().toUpperCase() : generateRoomCode();
        const creatorUid = String(data.creatorUid || this.getClientUid());
        const creatorName = sanitizeNickname(data.creatorName || this.getActiveProfile().nickname, '发起人');
        const cleanSpots = sanitizeSpotList(data.spots, creatorName, now);
        const cleanRequired = sanitizeRequiredParticipants(data.requiredParticipants);

        const payload = {
          code,
          title: schulze.safeSliceChars(String(data.title || '未命名聚会').trim(), 30) || '未命名聚会',
          description: schulze.safeSliceChars(String(data.description || '').trim(), 120),
          creatorUid,
          creatorName,
          mode,
          dates,
          slots,
          durationSlots,
          expectedParticipants: Number.isInteger(data.expectedParticipants) && data.expectedParticipants > 0
            ? data.expectedParticipants
            : 0,
          requiredParticipants: cleanRequired,
          spots: cleanSpots,
          status: 'open',
          decision: null,
          createdAt: now,
          updatedAt: now
        };

        const addRes = await this.db.collection(envConfig.COLLECTIONS.GATHERINGS).add({ data: payload });
        const id = (addRes && addRes._id) || randomId('g');
        this._rememberGatheringId(id);
        return normalizeGathering(Object.assign({ _id: id, id }, payload));
      },
      () => this.fallbackRepo.createGathering(input)
    );
  }

  async getGatheringById(id) {
    return this._runWithFallback(
      async () => {
        if (!id) return null;
        const rawDoc = await this._fetchGatheringDocCloud(id);
        if (!rawDoc) return null;
        const gathering = normalizeGathering(rawDoc);
        this._rememberGatheringId(gathering.id);
        const responses = await this.fetchAllResponses(gathering.id);
        return { gathering, responses };
      },
      () => this.fallbackRepo.getGatheringById(id),
      () => null
    );
  }

  async getGatheringByCode(code) {
    return this._runWithFallback(
      async () => {
        const target = String(code || '').trim().toUpperCase();
        if (!target) return null;
        const res = await this.db
          .collection(envConfig.COLLECTIONS.GATHERINGS)
          .where({ code: target })
          .limit(1)
          .get();
        const rawDoc = res && Array.isArray(res.data) && res.data.length > 0 ? res.data[0] : null;
        if (!rawDoc) return null;
        const gathering = normalizeGathering(rawDoc);
        this._rememberGatheringId(gathering.id);
        const responses = await this.fetchAllResponses(gathering.id);
        return { gathering, responses };
      },
      () => this.fallbackRepo.getGatheringByCode(code),
      () => null
    );
  }

  async listMyGatherings() {
    return this._runWithFallback(
      async () => {
        const gCol = this.db.collection(envConfig.COLLECTIONS.GATHERINGS);
        const rCol = this.db.collection(envConfig.COLLECTIONS.RESPONSES);
        const myUid = this.getClientUid();

        const docMap = new Map();

        // 1) 查询本人发起的约局（支持 orderBy 异常静默回退客户端排序，且不污染全局网络错误时间戳）
        let createdDocs = [];
        try {
          const baseCreated = typeof gCol.where === 'function'
            ? gCol.where({ creatorUid: myUid })
            : gCol;
          if (typeof baseCreated.orderBy === 'function') {
            try {
              let q = baseCreated.orderBy('updatedAt', 'desc');
              if (typeof q.limit === 'function') q = q.limit(CLOUD_PAGE_SIZE);
              const res = await q.get();
              createdDocs = res && Array.isArray(res.data) ? res.data : [];
            } catch (orderErr) {
              const fb = typeof baseCreated.limit === 'function'
                ? baseCreated.limit(CLOUD_PAGE_SIZE)
                : baseCreated;
              const res = await fb.get();
              createdDocs = res && Array.isArray(res.data) ? res.data : [];
            }
          } else {
            const fb = typeof baseCreated.limit === 'function'
              ? baseCreated.limit(CLOUD_PAGE_SIZE)
              : baseCreated;
            const res = await fb.get();
            createdDocs = res && Array.isArray(res.data) ? res.data : [];
          }
        } catch (err) {
          if (isCloudInvalidEnvError(err) && this._envRecoveryStage < 2) {
            throw err;
          }
          this._recordCloudError(err);
        }

        for (let i = 0; i < createdDocs.length; i++) {
          const g = normalizeGathering(createdDocs[i]);
          if (g && g.id) {
            docMap.set(g.id, g);
            this._rememberGatheringId(g.id);
          }
        }

        // 2) 查询本人提交过填写的约局 ID，与本机曾加入/访问过的约局 ID 合并
        const extraIds = new Set(this._getRememberedGatheringIds());
        try {
          if (typeof rCol.where === 'function') {
            let rq = rCol.where({ clientUid: myUid });
            if (typeof rq.limit === 'function') rq = rq.limit(CLOUD_PAGE_SIZE);
            const rRes = await rq.get();
            const myResps = rRes && Array.isArray(rRes.data) ? rRes.data : [];
            for (let i = 0; i < myResps.length; i++) {
              const gid = myResps[i] && myResps[i].gatheringId ? String(myResps[i].gatheringId).trim() : '';
              if (gid) extraIds.add(gid);
            }
          }
        } catch (err) {
          this._recordCloudError(err);
        }

        const pendingIds = Array.from(extraIds).filter(function (id) { return !docMap.has(id); }).slice(0, CLOUD_PAGE_SIZE);
        for (let i = 0; i < pendingIds.length; i++) {
          const gid = pendingIds[i];
          try {
            const rawDoc = await this._fetchGatheringDocCloud(gid);
            if (!rawDoc) {
              // 房间已被发起人删除，自动从本机记录中移除
              this._forgetGatheringId(gid);
              continue;
            }
            const g = normalizeGathering(rawDoc);
            if (g && g.id) {
              docMap.set(g.id, g);
            }
          } catch (fetchErr) {
            this._recordCloudError(fetchErr);
          }
        }

        const docs = Array.from(docMap.values());
        const list = [];
        for (let i = 0; i < docs.length; i++) {
          const g = docs[i];
          let responses = [];
          try {
            responses = await this.fetchAllResponses(g.id);
          } catch (respErr) {
            this._recordCloudError(respErr);
            responses = [];
          }
          list.push(Object.assign({}, g, {
            responseCount: responses.length,
            responses: deepClone(responses),
            isHost: g.creatorUid === myUid
          }));
        }
        return list.sort(function (a, b) { return b.updatedAt - a.updatedAt; });
      },
      () => this.fallbackRepo.listMyGatherings()
    );
  }

  async updateGathering(gatheringId, patch, options) {
    return this._runWithFallback(
      async () => {
        const opts = options || {};
        const rawDoc = await this._fetchGatheringDocCloud(gatheringId);
        if (!rawDoc) {
          return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
        }
        const current = normalizeGathering(rawDoc);
        if (current.status === 'locked') {
          return { ok: false, code: 'ROOM_LOCKED', error: '这场已经约好定下来了，解锁后才能修改' };
        }
        const operator = opts.operatorUid || '';
        if (operator && current.creatorUid && operator !== current.creatorUid && operator !== current._openid) {
          return { ok: false, code: 'FORBIDDEN', error: '只有发起人可以修改这场约局' };
        }

        const built = buildUpdatedGatheringFields(current, patch);

        try {
          await this.db.collection(envConfig.COLLECTIONS.GATHERINGS).doc(gatheringId).update({
            data: built.patchData
          });
        } catch (err) {
          if (isCloudPermissionError(err)) {
            this._recordCloudError(err);
            return { ok: false, code: 'FORBIDDEN', error: '只有发起人可以修改这场约局' };
          }
          throw err;
        }

        return { ok: true, gathering: deepClone(built.mergedGathering) };
      },
      () => this.fallbackRepo.updateGathering(gatheringId, patch, options),
      (err) => ({ ok: false, code: 'CLOUD_ERROR', error: '云端保存失败，请稍后重试', errorDetail: this._formatCloudErrorDetail(err) })
    );
  }

  async submitResponse(gatheringId, payload, options) {
    return this._runWithFallback(
      async () => {
        const opts = options || {};
        const rawDoc = await this._fetchGatheringDocCloud(gatheringId);
        if (!rawDoc) {
          return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
        }
        const gathering = normalizeGathering(rawDoc);
        if (gathering.status === 'locked') {
          return { ok: false, code: 'ROOM_LOCKED', error: '该聚会已拍板锁定，暂不可提交或修改填写' };
        }

        const existingResponses = await this.fetchAllResponses(gathering.id);
        const clientUid = String((payload && payload.clientUid) || this.getClientUid());
        const identityKey = String((payload && payload._openid) || clientUid);
        const existingResp = existingResponses.find(function (r) {
          return getResponseIdentityKey(r) === identityKey || r.clientUid === clientUid;
        });

        if (!existingResp && existingResponses.length >= envConfig.MAX_PARTICIPANTS) {
          return {
            ok: false,
            code: 'ROOM_FULL',
            error: '该聚会已达到 ' + envConfig.MAX_PARTICIPANTS + ' 人上限'
          };
        }

        const normalized = buildNormalizedResponse(
          gathering,
          Object.assign({}, payload || {}, { clientUid }),
          clientUid,
          existingResp,
          opts
        );

        if (opts.respectTimestamp && existingResp && existingResp.updatedAt > normalized.updatedAt) {
          return {
            ok: true,
            skippedStale: true,
            response: existingResp,
            responses: existingResponses,
            gathering
          };
        }

        const rCol = this.db.collection(envConfig.COLLECTIONS.RESPONSES);
        let targetDocId = this._getCachedDocId(gatheringId, clientUid) || (existingResp && existingResp._id) || '';
        if (!targetDocId) {
          const existQuery = await rCol.where({ gatheringId, clientUid }).limit(1).get();
          if (existQuery && Array.isArray(existQuery.data) && existQuery.data.length > 0) {
            targetDocId = existQuery.data[0]._id;
          }
        }

        // 禁止客户端手工写入 _openid 保留字段
        const dataToSave = {
          gatheringId: normalized.gatheringId,
          clientUid: normalized.clientUid,
          nickname: normalized.nickname,
          avatarColor: normalized.avatarColor,
          availability: normalized.availability,
          spotVotes: normalized.spotVotes,
          vetoReasons: normalized.vetoReasons,
          newSpots: normalized.newSpots,
          createdAt: normalized.createdAt,
          updatedAt: normalized.updatedAt
        };

        if (targetDocId) {
          // update 使用 db.command.set() 原子替换 spotVotes 与 vetoReasons，彻底清除被取消的旧投票和旧排雷理由
          const updateData = Object.assign({}, dataToSave, {
            spotVotes: this._wrapReplaceValue(normalized.spotVotes),
            vetoReasons: this._wrapReplaceValue(normalized.vetoReasons)
          });
          try {
            await rCol.doc(targetDocId).update({ data: updateData });
            normalized._id = targetDocId;
            this._saveDocId(gatheringId, clientUid, targetDocId);
          } catch (updErr) {
            // 遇他人旧文档 _id 权限冲突 -502003 时，自动 add() 创建本人新文档且绝不降级
            if (isCloudPermissionError(updErr)) {
              this._recordCloudError(updErr);
              const addFallback = await rCol.add({ data: dataToSave });
              const fallbackId = (addFallback && addFallback._id) || normalized._id;
              normalized._id = fallbackId;
              this._saveDocId(gatheringId, clientUid, fallbackId);
            } else {
              throw updErr;
            }
          }
        } else {
          const addRes = await rCol.add({ data: dataToSave });
          const newDocId = (addRes && addRes._id) || normalized._id;
          normalized._id = newDocId;
          this._saveDocId(gatheringId, clientUid, newDocId);
        }

        this._rememberGatheringId(gatheringId);
        const refreshedResponses = await this.fetchAllResponses(gatheringId);
        return {
          ok: true,
          response: normalized,
          responses: refreshedResponses,
          gathering
        };
      },
      () => this.fallbackRepo.submitResponse(gatheringId, payload, options),
      (err) => ({ ok: false, code: 'CLOUD_ERROR', error: '云端提交失败，请稍后重试', errorDetail: this._formatCloudErrorDetail(err) })
    );
  }

  async deleteResponse(gatheringId, targetClientUid) {
    return this._runWithFallback(
      async () => {
        const rawDoc = await this._fetchGatheringDocCloud(gatheringId);
        if (!rawDoc) {
          return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
        }
        const gathering = normalizeGathering(rawDoc);
        if (gathering.status === 'locked') {
          return { ok: false, code: 'ROOM_LOCKED', error: '该聚会已拍板锁定，暂不可撤回填写' };
        }

        const uid = String(targetClientUid || this.getClientUid() || '').trim();
        const rCol = this.db.collection(envConfig.COLLECTIONS.RESPONSES);

        let targetDocId = this._getCachedDocId(gatheringId, uid);
        if (!targetDocId) {
          const currentResponses = await this.fetchAllResponses(gatheringId);
          const matched = currentResponses.find(function (r) {
            return r.clientUid === uid || getResponseIdentityKey(r) === uid;
          });
          if (matched && matched._id) {
            targetDocId = matched._id;
          }
        }
        if (!targetDocId) {
          const existQuery = await rCol.where({ gatheringId, clientUid: uid }).limit(1).get();
          if (existQuery && Array.isArray(existQuery.data) && existQuery.data.length > 0) {
            targetDocId = existQuery.data[0]._id;
          }
        }

        if (!targetDocId) {
          return { ok: false, code: 'RESPONSE_NOT_FOUND', error: '还没有找到你的填写记录' };
        }

        try {
          await rCol.doc(targetDocId).remove();
        } catch (err) {
          if (isCloudPermissionError(err)) {
            this._recordCloudError(err);
            return { ok: false, code: 'FORBIDDEN', error: '只能撤回自己的填写' };
          }
          throw err;
        }

        this._removeCachedDocId(gatheringId, uid);
        const refreshedResponses = await this.fetchAllResponses(gatheringId);
        return {
          ok: true,
          gathering,
          responses: refreshedResponses
        };
      },
      () => this.fallbackRepo.deleteResponse(gatheringId, targetClientUid),
      (err) => ({ ok: false, code: 'CLOUD_ERROR', error: '撤回失败，请稍后重试', errorDetail: this._formatCloudErrorDetail(err) })
    );
  }

  async lockDecision(gatheringId, decision, options) {
    return this._runWithFallback(
      async () => {
        const opts = options || {};
        const rawDoc = await this._fetchGatheringDocCloud(gatheringId);
        if (!rawDoc) {
          return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
        }
        const gathering = normalizeGathering(rawDoc);
        const operator = opts.operatorUid || '';
        if (operator && gathering.creatorUid && operator !== gathering.creatorUid && operator !== gathering._openid) {
          return { ok: false, code: 'FORBIDDEN', error: '仅发起人可以拍板锁定方案' };
        }

        const now = Date.now();
        const decisionObj = Object.assign({}, deepClone(decision || {}), {
          lockedAt: now,
          lockedBy: opts.operatorName || this.getActiveProfile().nickname || gathering.creatorName
        });

        const nextGathering = Object.assign({}, gathering, {
          status: 'locked',
          decision: decisionObj,
          updatedAt: now
        });

        const docRef = this.db.collection(envConfig.COLLECTIONS.GATHERINGS).doc(gatheringId);
        let updateRes = null;
        try {
          // 必须通过 _wrapReplaceValue (_.set) 整值替换原 decision: null，避免点路径写入报错
          updateRes = await docRef.update({
            data: {
              status: 'locked',
              decision: this._wrapReplaceValue(decisionObj),
              updatedAt: now
            }
          });
        } catch (err) {
          if (isCloudPermissionError(err)) {
            this._recordCloudError(err);
            return { ok: false, code: 'FORBIDDEN', error: '只有发起人可以拍板定下来' };
          }
          if (isCloudInvalidEnvError(err)) {
            throw err;
          }
          // pgdoc 极端场景兜底：若 update 仍被嵌套对象结构拦截，回退 doc.set() 整文档安全覆写
          if (typeof docRef.set === 'function') {
            try {
              updateRes = await docRef.set({
                data: this._buildCleanGatheringWritePayload(nextGathering)
              });
            } catch (setErr) {
              if (isCloudPermissionError(setErr)) {
                this._recordCloudError(setErr);
                return { ok: false, code: 'FORBIDDEN', error: '只有发起人可以拍板定下来' };
              }
              throw setErr;
            }
          } else {
            throw err;
          }
        }

        if (updateRes && updateRes.stats && updateRes.stats.updated === 0 && rawDoc.status !== 'locked') {
          return { ok: false, code: 'FORBIDDEN', error: '只有发起人可以拍板定下来' };
        }

        gathering.status = 'locked';
        gathering.decision = decisionObj;
        gathering.updatedAt = now;
        return { ok: true, gathering };
      },
      () => this.fallbackRepo.lockDecision(gatheringId, decision, options),
      (err) => ({ ok: false, code: 'CLOUD_ERROR', error: '云端保存失败，请稍后重试', errorDetail: this._formatCloudErrorDetail(err) })
    );
  }

  async unlockDecision(gatheringId, options) {
    return this._runWithFallback(
      async () => {
        const opts = options || {};
        const rawDoc = await this._fetchGatheringDocCloud(gatheringId);
        if (!rawDoc) {
          return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
        }
        const gathering = normalizeGathering(rawDoc);
        const operator = opts.operatorUid || '';
        if (operator && gathering.creatorUid && operator !== gathering.creatorUid && operator !== gathering._openid) {
          return { ok: false, code: 'FORBIDDEN', error: '仅发起人可以解锁重开' };
        }

        const now = Date.now();
        const nextGathering = Object.assign({}, gathering, {
          status: 'open',
          decision: null,
          updatedAt: now
        });

        const docRef = this.db.collection(envConfig.COLLECTIONS.GATHERINGS).doc(gatheringId);
        let updateRes = null;
        try {
          updateRes = await docRef.update({
            data: {
              status: 'open',
              decision: this._wrapReplaceValue(null),
              updatedAt: now
            }
          });
        } catch (err) {
          if (isCloudPermissionError(err)) {
            this._recordCloudError(err);
            return { ok: false, code: 'FORBIDDEN', error: '只有发起人可以重新调整' };
          }
          if (isCloudInvalidEnvError(err)) {
            throw err;
          }
          if (typeof docRef.set === 'function') {
            try {
              updateRes = await docRef.set({
                data: this._buildCleanGatheringWritePayload(nextGathering)
              });
            } catch (setErr) {
              if (isCloudPermissionError(setErr)) {
                this._recordCloudError(setErr);
                return { ok: false, code: 'FORBIDDEN', error: '只有发起人可以重新调整' };
              }
              throw setErr;
            }
          } else {
            throw err;
          }
        }

        if (updateRes && updateRes.stats && updateRes.stats.updated === 0 && rawDoc.status === 'locked') {
          return { ok: false, code: 'FORBIDDEN', error: '只有发起人可以重新调整' };
        }

        gathering.status = 'open';
        gathering.decision = null;
        gathering.updatedAt = now;
        return { ok: true, gathering };
      },
      () => this.fallbackRepo.unlockDecision(gatheringId, options),
      (err) => ({ ok: false, code: 'CLOUD_ERROR', error: '云端保存失败，请稍后重试', errorDetail: this._formatCloudErrorDetail(err) })
    );
  }

  async deleteGathering(gatheringId, options) {
    return this._runWithFallback(
      async () => {
        const opts = options || {};
        const rawDoc = await this._fetchGatheringDocCloud(gatheringId);
        if (!rawDoc) {
          return { ok: false, code: 'NOT_FOUND', error: '这场约局已经不在了' };
        }
        const gathering = normalizeGathering(rawDoc);
        const operator = opts.operatorUid || '';
        if (operator && gathering.creatorUid && operator !== gathering.creatorUid && operator !== gathering._openid) {
          return { ok: false, code: 'FORBIDDEN', error: '只有发起人可以删除这场约局' };
        }

        try {
          await this.db.collection(envConfig.COLLECTIONS.GATHERINGS).doc(gatheringId).remove();
        } catch (err) {
          if (isCloudPermissionError(err)) {
            this._recordCloudError(err);
            return { ok: false, code: 'FORBIDDEN', error: '只有发起人可以删除这场约局' };
          }
          throw err;
        }

        const docMap = this._getDocMap();
        const prefix = gatheringId + ':';
        let changed = false;
        Object.keys(docMap).forEach(function (k) {
          if (k.indexOf(prefix) === 0) {
            delete docMap[k];
            changed = true;
          }
        });
        if (changed) {
          this.storage.set(envConfig.STORAGE_KEYS.CLOUD_DOC_MAP, docMap);
        }
        this._forgetGatheringId(gatheringId);

        return { ok: true, id: gatheringId };
      },
      () => this.fallbackRepo.deleteGathering(gatheringId, options),
      (err) => ({ ok: false, code: 'CLOUD_ERROR', error: '删除失败，请稍后重试', errorDetail: this._formatCloudErrorDetail(err) })
    );
  }

  async exportResponseCode(gatheringId, targetClientUid) {
    const data = await this.getGatheringById(gatheringId);
    if (!data) {
      return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
    }
    const uid = targetClientUid || this.getClientUid();
    const target = data.responses.find(function (r) {
      return getResponseIdentityKey(r) === uid || r.clientUid === uid;
    });
    if (!target) {
      return { ok: false, code: 'RESPONSE_NOT_FOUND', error: '尚未提交填写，无法生成离线口令' };
    }
    const code = codec.encodeResponseCode({
      gatheringId: data.gathering.id,
      roomCode: data.gathering.code,
      clientUid: target.clientUid,
      nickname: target.nickname,
      avatarColor: target.avatarColor,
      availability: target.availability,
      spotVotes: target.spotVotes,
      vetoReasons: target.vetoReasons,
      newSpots: target.newSpots,
      updatedAt: target.updatedAt
    });
    return { ok: true, code };
  }

  async importResponseCode(gatheringId, rawCode) {
    const decoded = codec.decodeResponseCode(rawCode);
    if (!decoded.ok) {
      return { ok: false, code: 'INVALID_CODE', error: decoded.error };
    }
    const current = await this.getGatheringById(gatheringId);
    if (!current || !current.gathering) {
      return { ok: false, code: 'NOT_FOUND', error: '聚会房间不存在' };
    }
    if (current.gathering.status === 'locked') {
      return { ok: false, code: 'ROOM_LOCKED', error: '聚会已锁定最终方案，暂不可导入新口令' };
    }
    const payload = decoded.data;
    const matchesId = !payload.gatheringId || payload.gatheringId === current.gathering.id;
    const matchesCode = !payload.roomCode || payload.roomCode === current.gathering.code;
    if (!matchesId && !matchesCode) {
      return { ok: false, code: 'ROOM_MISMATCH', error: '该口令不属于当前聚会房间' };
    }

    const res = await this.submitResponse(
      gatheringId,
      {
        clientUid: payload.clientUid || randomId('offline_u'),
        nickname: payload.nickname || '离线好友',
        avatarColor: payload.avatarColor || demoData.AVATAR_COLORS[2],
        availability: payload.availability,
        spotVotes: payload.spotVotes,
        vetoReasons: payload.vetoReasons,
        newSpots: payload.newSpots,
        updatedAt: payload.updatedAt
      },
      { respectTimestamp: true }
    );
    if (!res.ok) return res;
    return Object.assign({}, res, { merged: true });
  }

  /**
   * 实时监听房间与响应变化（完美兼容 CloudBase PG + pgdoc）：
   * - 优先尝试 db.watch()（推送 syncMode: 'realtime'）
   * - 一旦 gWatcher 或 rWatcher 触发 onError，绝不降级到本地、绝不销毁 this.db！
   *   无缝切换至云端轻量轮询模式（默认每 2500ms 调用云端读取，快照签名对比仅数据变化时触发 onChange，
   *   并传递 syncMode: 'cloud_poll'），close() 时严格 clearInterval。
   */
  watchGathering(gatheringId, callbacks) {
    const cbs = callbacks || {};
    const onChange = typeof cbs.onChange === 'function' ? cbs.onChange : null;
    const onNotFound = typeof cbs.onNotFound === 'function' ? cbs.onNotFound : null;
    const pollMs = Number.isInteger(cbs.pollIntervalMs) && cbs.pollIntervalMs > 0
      ? cbs.pollIntervalMs
      : this.pollIntervalMs;

    if (!this._isCloudAvailable()) {
      return this.fallbackRepo.watchGathering(gatheringId, cbs);
    }

    let closed = false;
    let gReady = false;
    let rReady = false;
    let latestGathering = null;
    let latestResponses = [];
    let gWatcher = null;
    let rWatcher = null;
    let pollTimer = null;
    let pollInFlight = false;
    let lastEmittedSig = '';
    let switchedToPoll = false;

    const initialSnap = cbs.initialSnapshot;
    const hasInitialSnap = Boolean(initialSnap && initialSnap.gathering);
    if (hasInitialSnap) {
      lastEmittedSig = computeSnapshotSignature(
        initialSnap.gathering,
        Array.isArray(initialSnap.responses) ? initialSnap.responses : []
      );
    }

    const closeCloudWatchers = () => {
      if (gWatcher && typeof gWatcher.close === 'function') {
        try { gWatcher.close(); } catch (e) { /* ignore */ }
      }
      if (rWatcher && typeof rWatcher.close === 'function') {
        try { rWatcher.close(); } catch (e) { /* ignore */ }
      }
      gWatcher = null;
      rWatcher = null;
    };

    const stopPolling = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const emitSnapshot = (gathering, responses, syncMode) => {
      if (closed || !onChange || !gathering) return;
      const sig = computeSnapshotSignature(gathering, responses);
      if (sig === lastEmittedSig) return;
      lastEmittedSig = sig;
      try {
        onChange({
          gathering: deepClone(gathering),
          responses: deepClone(responses),
          mode: 'cloud',
          syncMode
        });
      } catch (e) {
        // 隔离调用方异常
      }
    };

    const emitRealtimeIfReady = () => {
      if (closed || switchedToPoll || !gReady || !rReady || !latestGathering) return;
      this.watchMode = 'realtime';
      emitSnapshot(latestGathering, latestResponses, 'realtime');
    };

    const pollOnce = async () => {
      if (closed || pollInFlight || !this._isCloudAvailable()) return;
      pollInFlight = true;
      try {
        const rawDoc = await this._fetchGatheringDocCloud(gatheringId);
        if (closed) return;
        if (!rawDoc) {
          if (onNotFound) {
            try { onNotFound(gatheringId); } catch (e) { /* ignore */ }
          }
          return;
        }
        const gathering = normalizeGathering(rawDoc);
        const responses = await this.fetchAllResponses(gathering.id);
        if (closed) return;
        emitSnapshot(gathering, responses, 'cloud_poll');
      } catch (pollErr) {
        // 单次轮询抖动仅记录错误，不误触发 onNotFound、不降级到本地，等待下次轮询恢复
        this._recordCloudError(pollErr);
      } finally {
        pollInFlight = false;
      }
    };

    const switchToCloudPolling = (err, options) => {
      if (closed || switchedToPoll) return;
      switchedToPoll = true;
      const opts = options || {};
      if (err) {
        this._watchUnsupported = true;
        this._recordCloudError(err);
      }
      closeCloudWatchers();
      this.watchMode = 'cloud_poll';

      // 若调用方尚未渲染初始快照，立即拉取一次；若刚预渲染过则等下一拍周期轮询避免双次重复读取
      if (!opts.skipImmediatePoll) {
        pollOnce();
      }
      pollTimer = setInterval(pollOnce, pollMs);
    };

    try {
      const gDoc = this.db.collection(envConfig.COLLECTIONS.GATHERINGS).doc(gatheringId);
      const rQuery = this.db.collection(envConfig.COLLECTIONS.RESPONSES).where({ gatheringId });

      if (this._watchUnsupported) {
        switchToCloudPolling(null, { skipImmediatePoll: hasInitialSnap });
      } else if (typeof gDoc.watch !== 'function' || typeof rQuery.watch !== 'function') {
        switchToCloudPolling(
          new Error('当前云数据库驱动不支持 watch 实时变更流，自动切换云端轮询'),
          { skipImmediatePoll: hasInitialSnap }
        );
      } else {
        gWatcher = gDoc.watch({
          onChange: (snapshot) => {
            if (closed || switchedToPoll) return;
            const doc = snapshot && Array.isArray(snapshot.docs) && snapshot.docs.length > 0
              ? snapshot.docs[0]
              : null;
            if (doc) {
              latestGathering = normalizeGathering(doc);
              gReady = true;
              emitRealtimeIfReady();
            } else if (onNotFound) {
              try { onNotFound(gatheringId); } catch (e) { /* ignore */ }
            }
          },
          onError: switchToCloudPolling
        });

        rWatcher = rQuery.watch({
          onChange: (snapshot) => {
            if (closed || switchedToPoll) return;
            const docs = snapshot && Array.isArray(snapshot.docs) ? snapshot.docs : [];
            if (docs.length >= CLOUD_PAGE_SIZE) {
              this.fetchAllResponses(gatheringId)
                .then((fullList) => {
                  if (closed || switchedToPoll) return;
                  latestResponses = fullList;
                  rReady = true;
                  emitRealtimeIfReady();
                })
                .catch(switchToCloudPolling);
            } else {
              latestResponses = deduplicateResponses(docs);
              rReady = true;
              emitRealtimeIfReady();
            }
          },
          onError: switchToCloudPolling
        });
      }
    } catch (err) {
      switchToCloudPolling(err);
    }

    return {
      close: () => {
        if (closed) return;
        closed = true;
        closeCloudWatchers();
        stopPolling();
      }
    };
  }
}

// ==================== 工厂与单例入口 ====================

let defaultRepositoryInstance = null;

/**
 * 创建双模 Repository 实例（默认 seedDemo: false；已配置 CLOUD_ENV_ID 且存在 wx.cloud 时走云模式）
 * @param {object} [options]
 */
function createRepository(options) {
  const opts = Object.assign({ seedDemo: false }, options || {});
  const envId = opts.envId !== undefined ? String(opts.envId).trim() : String(envConfig.CLOUD_ENV_ID || '').trim();
  const wxRef = opts.wxRef || (typeof wx !== 'undefined' ? wx : null);

  if (envId && wxRef && wxRef.cloud && typeof wxRef.cloud.init === 'function') {
    return new CloudWatchRepository(opts);
  }
  return new LocalDemoRepository(opts);
}

/**
 * 获取全局单例 Repository
 */
function getRepository() {
  if (!defaultRepositoryInstance) {
    defaultRepositoryInstance = createRepository();
  }
  return defaultRepositoryInstance;
}

module.exports = {
  CLOUD_PAGE_SIZE,
  DEFAULT_CLOUD_POLL_INTERVAL_MS,
  createMemoryStorage,
  createStorageAdapter,
  generateRoomCode,
  sanitizeRequiredParticipants,
  sanitizeSpotList,
  getResponseIdentityKey,
  deduplicateResponses,
  normalizeGathering,
  computeSnapshotSignature,
  isCloudPermissionError,
  isCloudInvalidEnvError,
  isCloudDegradableError,
  LocalDemoRepository,
  CloudWatchRepository,
  createRepository,
  getRepository
};
