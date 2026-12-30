/**
 * 高德地图 POI 地点与商圈搜索引擎
 * - 严格拦截高德空字段返回空数组 `[]` 的真实边界坑（EDGE-01）
 * - 支持 inputtips + place/text 组合检索、品类过滤、城市持久化与内存 TTL 缓存
 * - 任何网络/超时/额度/域名异常均优雅返回结构化结果，绝不抛未捕获异常
 * 严格 CommonJS，零外部依赖
 */

const envConfig = require('../config/env');

const DEFAULT_ERROR_MSG = '没连上地图搜索，可以直接添加输入的名字';
const DOMAIN_ERROR_MSG = '地图域名未配置（需在微信后台 request 合法域名加入 restapi.amap.com），暂时可直接添加';
const KEY_ERROR_MSG = '高德地图 Key 异常，暂时可直接添加输入的名字';
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 分钟
const MAX_CACHE_ENTRIES = 40;
const REQUEST_TIMEOUT_MS = 6000;
const MAX_SUB_ADDRESS_LEN = 26;
const INPUTTIPS_FALLBACK_MIN_ITEMS = 4;

const CATEGORY_TABS = [
  { key: 'all', label: '全部', types: '' },
  { key: 'mall', label: '商圈商场', types: '060100|060400|120000' },
  { key: 'food', label: '餐厅', types: '050000' },
  { key: 'fun', label: '玩乐', types: '080000|110000' }
];

const POPULAR_CITIES = [
  '全国',
  '北京',
  '上海',
  '广州',
  '深圳',
  '杭州',
  '南京',
  '成都',
  '武汉',
  '重庆',
  '西安',
  '苏州',
  '长沙',
  '南昌',
  '无锡',
  '天津',
  '郑州',
  '青岛',
  '厦门',
  '合肥'
];

// 内存搜索缓存：key -> { items, expiresAt }
const searchCache = new Map();

// 内存城市兜底（无 storage/wx 时）
let memoryCityFallback = '全国';

/**
 * 按 Unicode 码点安全截断字符串（不破坏 Emoji 代理对）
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
 * 安全清洗任意高德返回字段为纯字符串
 * 专门拦截高德空字段返回空数组 `[]`、嵌套空数组、null/undefined/纯对象等问题
 * @param {*} val
 * @returns {string}
 */
function asCleanString(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') {
    return val.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return '';
    const parts = [];
    for (let i = 0; i < val.length; i++) {
      const cleaned = asCleanString(val[i]);
      if (cleaned) parts.push(cleaned);
    }
    return parts.join(' ').trim();
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    return Number.isNaN(val) ? '' : String(val).trim();
  }
  return '';
}

/**
 * 解析高德 "lng,lat" 坐标串为 { longitude, latitude }
 * 非法、越界、空数组 `[]` 或 (0,0) 返回 null
 * @param {*} locStr
 * @returns {{ longitude: number, latitude: number } | null}
 */
function parseLocation(locStr) {
  const cleaned = asCleanString(locStr);
  if (!cleaned) return null;
  const parts = cleaned.split(',');
  if (parts.length !== 2) return null;

  const lngStr = parts[0].trim();
  const latStr = parts[1].trim();
  if (!lngStr || !latStr) return null;

  const longitude = Number(lngStr);
  const latitude = Number(latStr);
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return null;
  if (longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) return null;
  if (longitude === 0 && latitude === 0) return null;

  return { longitude, latitude };
}

/**
 * 切分高德省市区字符串为行政层级片段
 * 例如 "江西省南昌市红谷滩区" -> ["江西省", "南昌市", "红谷滩区"]
 * @param {string} districtStr
 * @returns {string[]}
 */
function splitAdminTokens(districtStr) {
  const clean = asCleanString(districtStr);
  if (!clean) return [];
  const re = /[^省市县区旗盟州]+?(?:特别行政区|自治区|自治州|自治县|林区|地区|省|市|区|县|旗|盟)/g;
  const matches = clean.match(re);
  if (!matches || matches.length === 0) {
    return [clean];
  }
  return matches.filter(Boolean);
}

/**
 * 去除字符串中常见空白并小写（用于去重比对）
 * @param {string} str
 * @returns {string}
 */
function normalizeCompareKey(str) {
  return asCleanString(str).replace(/[\s\u3000·\-_,，()（）]+/g, '').toLowerCase();
}

/**
 * 将高德冗长省市区门牌智能压缩成人类一眼看懂的一行精简大致位置
 * 例如：("江西省南昌市红谷滩区", "红谷滩区红谷滩新区南龙蟠街666号融创茂3楼3029B")
 *   -> "红谷滩区 · 南龙蟠街666号融创茂3楼"
 * @param {*} district
 * @param {*} address
 * @param {*} [name]
 * @returns {string}
 */
function buildShortSubAddress(district, address, name) {
  const rawDistrict = asCleanString(district);
  const rawAddress = asCleanString(address);
  const rawName = asCleanString(name);

  const adminTokens = splitAdminTokens(rawDistrict);
  const shortDistrict = adminTokens.length > 0 ? adminTokens[adminTokens.length - 1] : '';

  let cleanAddr = rawAddress;
  if (cleanAddr) {
    // 1. 先剥离完整 district 字符串前缀
    if (rawDistrict && cleanAddr.indexOf(rawDistrict) === 0) {
      cleanAddr = cleanAddr.slice(rawDistrict.length).trim();
    }

    // 2. 循环剥离各级省/市/区前缀（防止重复省市区前缀）
    let stripped = true;
    let guard = 0;
    while (stripped && cleanAddr && guard < 8) {
      stripped = false;
      guard++;
      for (let i = 0; i < adminTokens.length; i++) {
        const tok = adminTokens[i];
        if (tok && cleanAddr.indexOf(tok) === 0 && cleanAddr.length > tok.length) {
          cleanAddr = cleanAddr.slice(tok.length).trim();
          stripped = true;
          break;
        }
      }
      // 如果地址里本身带省级/市级冗余前缀（即使 rawDistrict 里只给了区）
      if (!stripped) {
        const leadingProv = cleanAddr.match(/^[^省市]{2,6}(?:省|自治区|特别行政区)/);
        if (leadingProv && cleanAddr.length > leadingProv[0].length) {
          cleanAddr = cleanAddr.slice(leadingProv[0].length).trim();
          stripped = true;
        }
      }
    }

    // 3. 剥离与末级区名同根的新区/开发区冗余连写（如 "红谷滩区" + "红谷滩新区南龙蟠街..."）
    if (shortDistrict && cleanAddr) {
      const core = shortDistrict.replace(/(?:区|县|市|旗)$/, '');
      if (core.length >= 2) {
        const dupSubRe = new RegExp(
          '^' + core.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
          '(?:高新技术产业开发区|经济技术开发区|高新开发区|工业园区|高新区|经开区|开发区|新区|区)'
        );
        const m = cleanAddr.match(dupSubRe);
        if (m && cleanAddr.length > m[0].length) {
          cleanAddr = cleanAddr.slice(m[0].length).trim();
        }
      }
    }

    // 4. 清理头部残留标点分隔符
    cleanAddr = cleanAddr.replace(/^[\s·,，、\-/:：]+/, '').trim();

    // 5. 智能精简楼层后过细的商铺/门牌号（如 "融创茂3楼3029B" -> "融创茂3楼"，"万象城L3层L318" -> "万象城L3层"）
    cleanAddr = cleanAddr.replace(
      /((?:[BbLlFf]?\d+|负[一二三四五]|[一二三四五六七八九十]+)[楼层])[\s\-_,，/]*[A-Za-z]?\d+[A-Za-z0-9\-]*(?:号铺|商铺|铺位|铺|室|单元|号)?$/,
      '$1'
    );
    // 清理尾部单独的铺位后缀（如 "...F3-302室" 前方已有商场名时保留到楼层）
    cleanAddr = cleanAddr.replace(
      /([LlFfBb]\d+)[\-_][A-Za-z]?\d+[A-Za-z0-9]*(?:号铺|商铺|铺|室)?$/,
      '$1'
    );
    cleanAddr = cleanAddr.replace(/[\s·,，、\-/]+$/, '').trim();

    // 6. 若清洗后与区名或店名完全重复则舍弃冗余部分
    const addrNorm = normalizeCompareKey(cleanAddr);
    if (
      !addrNorm ||
      (shortDistrict && addrNorm === normalizeCompareKey(shortDistrict)) ||
      (rawDistrict && addrNorm === normalizeCompareKey(rawDistrict)) ||
      (rawName && addrNorm === normalizeCompareKey(rawName))
    ) {
      cleanAddr = '';
    }
  }

  let result = '';
  if (shortDistrict && cleanAddr) {
    result = shortDistrict + ' · ' + cleanAddr;
  } else if (shortDistrict) {
    result = shortDistrict;
  } else {
    result = cleanAddr;
  }

  const chars = Array.from(result);
  if (chars.length > MAX_SUB_ADDRESS_LEN) {
    result = chars.slice(0, MAX_SUB_ADDRESS_LEN - 1).join('') + '…';
  }

  return result;
}

/**
 * 推断统一品类标识（food / mall / fun / ''）
 * @param {string} typecode
 * @param {string} typeText
 * @param {string} requestedCategory
 * @returns {string}
 */
function inferCategory(typecode, typeText, requestedCategory) {
  const code = asCleanString(typecode);
  const text = asCleanString(typeText);

  if (code) {
    if (/^(0601|0604|12)/.test(code)) return 'mall';
    if (/^05/.test(code)) return 'food';
    if (/^(08|11)/.test(code)) return 'fun';
  }

  if (text) {
    if (/餐饮|餐厅|火锅|美食|咖啡|茶艺|甜品|烧烤|小吃|酒馆/.test(text)) return 'food';
    if (/商场|购物中心|商圈|商业街|百货|大厦|广场/.test(text)) return 'mall';
    if (/影院|KTV|游乐|公园|景点|运动|健身|台球|剧本杀|密室|洗浴|棋牌|娱乐|休闲/.test(text)) return 'fun';
  }

  if (requestedCategory && requestedCategory !== 'all') {
    return requestedCategory;
  }
  return '';
}

/**
 * 合并省市区字段避免直辖市重复（如 "北京市" + "北京市" + "朝阳区" -> "北京市朝阳区"）
 * @param {*} pname
 * @param {*} cityname
 * @param {*} adname
 * @returns {string}
 */
function joinPoiDistrict(pname, cityname, adname) {
  const p = asCleanString(pname);
  const c = asCleanString(cityname);
  const a = asCleanString(adname);
  const parts = [];
  if (p) parts.push(p);
  if (c && c !== p) parts.push(c);
  if (a && a !== c && a !== p) parts.push(a);
  return parts.join('');
}

/**
 * 将高德 inputtips 单条记录规范化
 */
function normalizeTipItem(tip, idx, requestedCategory) {
  if (!tip || typeof tip !== 'object') return null;
  const name = asCleanString(tip.name);
  if (!name) return null;

  const rawId = asCleanString(tip.id);
  const district = asCleanString(tip.district);
  const address = asCleanString(tip.address);
  const loc = parseLocation(tip.location);

  // 过滤纯模糊热词（无 ID、无坐标、无区县、无地址）
  if (!rawId && !loc && !district && !address) {
    return null;
  }

  return {
    id: rawId || ('amap_tip_' + idx + '_' + normalizeCompareKey(name)),
    name,
    district,
    address,
    subAddress: buildShortSubAddress(district, address, name),
    latitude: loc ? loc.latitude : null,
    longitude: loc ? loc.longitude : null,
    category: inferCategory(tip.typecode, tip.type, requestedCategory),
    hasCoord: Boolean(loc)
  };
}

/**
 * 将高德 place/text 单条 POI 规范化
 */
function normalizePoiItem(poi, idx, requestedCategory) {
  if (!poi || typeof poi !== 'object') return null;
  const name = asCleanString(poi.name);
  if (!name) return null;

  const rawId = asCleanString(poi.id);
  const district = joinPoiDistrict(poi.pname, poi.cityname, poi.adname) || asCleanString(poi.district);
  const address = asCleanString(poi.address);
  const loc = parseLocation(poi.location);

  return {
    id: rawId || ('amap_poi_' + idx + '_' + normalizeCompareKey(name)),
    name,
    district,
    address,
    subAddress: buildShortSubAddress(district, address, name),
    latitude: loc ? loc.latitude : null,
    longitude: loc ? loc.longitude : null,
    category: inferCategory(poi.typecode, poi.type, requestedCategory),
    hasCoord: Boolean(loc)
  };
}

/**
 * 判断两个条目是否应视为同一高德 POI（支持同 POI ID、同名同址、同名且一方缺详细地址补全）
 */
function isSamePlace(prev, item, normName, normAddr) {
  // 1. 相同真实高德 POI ID（非本地合成 id）
  if (
    prev.id &&
    item.id &&
    prev.id.indexOf('amap_') !== 0 &&
    item.id.indexOf('amap_') !== 0 &&
    prev.id === item.id
  ) {
    return true;
  }

  // 2. 同名校验
  if (normalizeCompareKey(prev.name) !== normName) {
    return false;
  }

  const prevAddr = normalizeCompareKey(prev.subAddress || prev.address || prev.district);
  if (!prevAddr || !normAddr || prevAddr === normAddr) {
    return true;
  }

  // 3. 同名且一方缺少详细门牌（仅到区县级别），另一方是其细化地址（前缀包含）
  const oneMissingStreet = !prev.address || !item.address;
  if (oneMissingStreet && (prevAddr.indexOf(normAddr) === 0 || normAddr.indexOf(prevAddr) === 0)) {
    // 若两方均有坐标，再确认坐标接近（约 1km 内），避免不同分店误合并
    if (prev.hasCoord && item.hasCoord) {
      const dLat = Math.abs(prev.latitude - item.latitude);
      const dLng = Math.abs(prev.longitude - item.longitude);
      return dLat < 0.01 && dLng < 0.01;
    }
    return true;
  }

  return false;
}

/**
 * 同名 + 同址去重合并（优先保留带坐标和完整地址的记录）
 * @param {object[]} list
 * @returns {object[]}
 */
function deduplicatePlaces(list) {
  const arr = Array.isArray(list) ? list : [];
  const result = [];
  const keyIndexMap = new Map();

  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (!item || !item.name) continue;
    const normName = normalizeCompareKey(item.name);
    const normAddr = normalizeCompareKey(item.subAddress || item.address || item.district);
    const dedupKey = normName + '|' + normAddr;

    let matchIdx = keyIndexMap.has(dedupKey) ? keyIndexMap.get(dedupKey) : -1;

    if (matchIdx === -1) {
      for (let j = 0; j < result.length; j++) {
        if (isSamePlace(result[j], item, normName, normAddr)) {
          matchIdx = j;
          break;
        }
      }
    }

    if (matchIdx === -1) {
      keyIndexMap.set(dedupKey, result.length);
      result.push(item);
    } else {
      const existing = result[matchIdx];
      // 若新条目信息更完整（带坐标或更详细地址），合并补全
      if (!existing.hasCoord && item.hasCoord) {
        existing.latitude = item.latitude;
        existing.longitude = item.longitude;
        existing.hasCoord = true;
      }
      if (!existing.district && item.district) existing.district = item.district;
      if (!existing.address && item.address) existing.address = item.address;
      if (!existing.subAddress && item.subAddress) {
        existing.subAddress = item.subAddress;
      } else if (
        item.subAddress &&
        item.subAddress.length > existing.subAddress.length &&
        existing.subAddress.indexOf('·') === -1 &&
        item.subAddress.indexOf('·') !== -1
      ) {
        existing.subAddress = item.subAddress;
      }
      if (!existing.category && item.category) existing.category = item.category;
      if (existing.id.indexOf('amap_') === 0 && item.id && item.id.indexOf('amap_') !== 0) {
        existing.id = item.id;
      }
    }
  }

  return result;
}

/**
 * 拼接 GET 查询参数（纯 JS，零 URLSearchParams 依赖）
 */
function buildQueryUrl(baseUrl, pathname, params) {
  const pairs = [];
  const keys = Object.keys(params || {});
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = params[k];
    if (v === undefined || v === null || v === '') continue;
    pairs.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
  }
  const cleanBase = String(baseUrl || envConfig.AMAP_BASE_URL || 'https://restapi.amap.com').replace(/\/+$/, '');
  return cleanBase + pathname + (pairs.length > 0 ? ('?' + pairs.join('&')) : '');
}

/**
 * 封装 wx.request 为永不外抛的 Promise
 */
function requestAmapJson(wxObj, url) {
  return new Promise(function (resolve) {
    if (!wxObj || typeof wxObj.request !== 'function') {
      resolve({ ok: false, data: null, error: 'NO_WX_REQUEST' });
      return;
    }
    try {
      wxObj.request({
        url,
        method: 'GET',
        dataType: 'json',
        timeout: REQUEST_TIMEOUT_MS,
        success(res) {
          const statusCode = res && typeof res.statusCode === 'number' ? res.statusCode : 0;
          const body = res ? res.data : null;
          if (statusCode >= 200 && statusCode < 300 && body && String(body.status) === '1') {
            resolve({ ok: true, data: body, error: '' });
          } else {
            const info = (body && (body.info || body.infocode)) ? String(body.info || body.infocode) : ('HTTP_' + statusCode);
            resolve({ ok: false, data: body, error: info });
          }
        },
        fail(err) {
          resolve({ ok: false, data: null, error: String((err && err.errMsg) || err || 'REQUEST_FAIL') });
        }
      });
    } catch (err) {
      resolve({ ok: false, data: null, error: String((err && err.message) || err || 'REQUEST_THROW') });
    }
  });
}

function cloneItems(items) {
  return Array.isArray(items)
    ? items.map(function (it) { return Object.assign({}, it); })
    : [];
}

function getCacheEntry(cacheKey) {
  if (!searchCache.has(cacheKey)) return null;
  const entry = searchCache.get(cacheKey);
  if (!entry || Date.now() > entry.expiresAt) {
    searchCache.delete(cacheKey);
    return null;
  }
  // 刷新 LRU 顺序
  searchCache.delete(cacheKey);
  searchCache.set(cacheKey, entry);
  return entry;
}

function setCacheEntry(cacheKey, items) {
  const now = Date.now();
  // 先清理过期项
  searchCache.forEach(function (val, k) {
    if (!val || now > val.expiresAt) {
      searchCache.delete(k);
    }
  });
  // 超上限按 FIFO/LRU 淘汰最旧项
  while (searchCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = searchCache.keys().next().value;
    if (oldestKey === undefined) break;
    searchCache.delete(oldestKey);
  }
  searchCache.set(cacheKey, {
    items: cloneItems(items),
    expiresAt: now + CACHE_TTL_MS
  });
}

/**
 * 清空高德搜索内存缓存
 */
function clearSearchCache() {
  searchCache.clear();
}

/**
 * 根据 category key 查找分类配置
 */
function getCategoryTab(categoryKey) {
  const target = asCleanString(categoryKey) || 'all';
  for (let i = 0; i < CATEGORY_TABS.length; i++) {
    if (CATEGORY_TABS[i].key === target) return CATEGORY_TABS[i];
  }
  return CATEGORY_TABS[0];
}

function formatAmapFailureMessage(rawError) {
  const errText = asCleanString(rawError);
  const lower = errText.toLowerCase();
  if (lower.indexOf('domain list') !== -1 || lower.indexOf('url not in domain') !== -1) {
    return DOMAIN_ERROR_MSG;
  }
  if (lower.indexOf('invalid_user_key') !== -1 || lower.indexOf('userkey') !== -1) {
    return KEY_ERROR_MSG;
  }
  return DEFAULT_ERROR_MSG;
}

/**
 * 将高德 IP 定位返回的城市名清洗为简洁城市名（如 "青岛市" -> "青岛"）
 */
function normalizeDetectedCityName(rawCity, rawProvince) {
  let city = asCleanString(rawCity);
  if (!city) {
    const prov = asCleanString(rawProvince);
    if (/^(北京|上海|天津|重庆)/.test(prov)) {
      city = prov;
    }
  }
  if (!city) return '';
  // 去掉末尾常见的「市」字，保持与常用城市胶囊风格一致（如 青岛市 -> 青岛）
  if (city.length >= 3 && city.charAt(city.length - 1) === '市') {
    city = city.slice(0, -1);
  }
  return safeSliceChars(city, 12);
}

/**
 * 免定位权限自动识别当前所在城市（走高德 Web 服务 /v3/ip，无需微信 wx.getLocation 隐私审批）
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, city: string, error: string }>}
 */
async function detectCurrentCity(options) {
  try {
    const opts = options || {};
    const apiKey = asCleanString(opts.key !== undefined ? opts.key : envConfig.AMAP_KEY);
    const baseUrl = asCleanString(opts.baseUrl !== undefined ? opts.baseUrl : envConfig.AMAP_BASE_URL) || 'https://restapi.amap.com';
    const wxObj = opts.wxRef || (typeof wx !== 'undefined' ? wx : null);

    if (!apiKey || !wxObj || typeof wxObj.request !== 'function') {
      return { ok: false, city: '', error: DEFAULT_ERROR_MSG };
    }

    const url = buildQueryUrl(baseUrl, '/v3/ip', { key: apiKey });
    const res = await requestAmapJson(wxObj, url);
    if (!res.ok || !res.data) {
      return { ok: false, city: '', error: formatAmapFailureMessage(res.error) };
    }

    const city = normalizeDetectedCityName(res.data.city, res.data.province);
    if (!city) {
      return { ok: false, city: '', error: '暂未识别到当前城市，请手动选择' };
    }

    return { ok: true, city, error: '' };
  } catch (err) {
    return { ok: false, city: '', error: DEFAULT_ERROR_MSG };
  }
}

/**
 * 检查本地是否已手动保存过城市偏好
 */
function hasSavedCity(storage) {
  const key = envConfig.STORAGE_KEYS.AMAP_CITY || 'yj_amap_city_v1';
  try {
    if (storage && typeof storage.get === 'function') {
      return Boolean(asCleanString(storage.get(key)));
    }
    if (storage && typeof storage.getStorageSync === 'function') {
      return Boolean(asCleanString(storage.getStorageSync(key)));
    }
    if (typeof wx !== 'undefined' && typeof wx.getStorageSync === 'function') {
      return Boolean(asCleanString(wx.getStorageSync(key)));
    }
  } catch (e) {
    // ignore
  }
  return false;
}

/**
 * 搜索高德地点与商圈
 * - category === 'all' 优先查 /v3/assistant/inputtips；结果较少或失败时补充 /v3/place/text
 * - category !== 'all' 直接查 /v3/place/text（带 types 精准分类、完整地址与坐标）
 * - 内置 10 分钟 / 40 条内存缓存；任何异常优雅返回 { ok: false, items: [], error }
 * @param {object} options
 * @param {string} options.keyword
 * @param {string} [options.city='全国']
 * @param {'all'|'mall'|'food'|'fun'} [options.category='all']
 * @param {object} [options.wxRef]
 * @returns {Promise<{ ok: boolean, items: object[], fromCache: boolean, error: string }>}
 */
async function searchPlaces(options) {
  try {
    const opts = options || {};
    const keyword = asCleanString(opts.keyword);
    if (!keyword) {
      return { ok: true, items: [], fromCache: false, error: '' };
    }

    const rawCity = asCleanString(opts.city);
    const effectiveCity = (!rawCity || rawCity === '全国') ? '' : rawCity;
    const tab = getCategoryTab(opts.category);
    const cacheKey = [effectiveCity || '全国', tab.key, keyword.toLowerCase()].join('|');

    const cached = getCacheEntry(cacheKey);
    if (cached) {
      return {
        ok: true,
        items: cloneItems(cached.items),
        fromCache: true,
        error: ''
      };
    }

    const apiKey = asCleanString(opts.key !== undefined ? opts.key : envConfig.AMAP_KEY);
    const baseUrl = asCleanString(opts.baseUrl !== undefined ? opts.baseUrl : envConfig.AMAP_BASE_URL) || 'https://restapi.amap.com';
    const wxObj = opts.wxRef || (typeof wx !== 'undefined' ? wx : null);

    if (!apiKey || !wxObj || typeof wxObj.request !== 'function') {
      return {
        ok: false,
        items: [],
        fromCache: false,
        error: DEFAULT_ERROR_MSG
      };
    }

    let collected = [];
    let anySuccess = false;
    let lastRawError = '';

    if (tab.key === 'all') {
      // 1) 优先查 inputtips（联想全面、含商圈与门店；指定城市时严格 citylimit=true 只搜同城）
      const tipsParams = {
        key: apiKey,
        keywords: keyword,
        datatype: 'poi'
      };
      if (effectiveCity) {
        tipsParams.city = effectiveCity;
        tipsParams.citylimit = 'true';
      }

      const tipsUrl = buildQueryUrl(baseUrl, '/v3/assistant/inputtips', tipsParams);
      const tipsRes = await requestAmapJson(wxObj, tipsUrl);
      if (tipsRes.ok && tipsRes.data) {
        anySuccess = true;
        const tipsList = Array.isArray(tipsRes.data.tips) ? tipsRes.data.tips : [];
        for (let i = 0; i < tipsList.length; i++) {
          const norm = normalizeTipItem(tipsList[i], i, 'all');
          if (norm) collected.push(norm);
        }
      } else if (tipsRes.error) {
        lastRawError = tipsRes.error;
      }

      // 2) 若 inputtips 失败或有效结果较少，补充查询 place/text（例如搜“螺蛳粉”“火锅”等通用品类词）
      if (!anySuccess || collected.length < INPUTTIPS_FALLBACK_MIN_ITEMS) {
        const textParams = {
          key: apiKey,
          keywords: keyword,
          offset: 12,
          page: 1,
          extensions: 'base'
        };
        if (effectiveCity) {
          textParams.city = effectiveCity;
          textParams.citylimit = 'true';
        }

        const textUrl = buildQueryUrl(baseUrl, '/v3/place/text', textParams);
        const textRes = await requestAmapJson(wxObj, textUrl);
        if (textRes.ok && textRes.data) {
          anySuccess = true;
          const pois = Array.isArray(textRes.data.pois) ? textRes.data.pois : [];
          for (let i = 0; i < pois.length; i++) {
            const norm = normalizePoiItem(pois[i], i, 'all');
            if (norm) collected.push(norm);
          }
        } else if (textRes.error) {
          lastRawError = textRes.error;
        }
      }
    } else {
      // 指定品类直接查 place/text，携带高德 types 精准分类与坐标，选定城市严格同城限定
      const textParams = {
        key: apiKey,
        keywords: keyword,
        types: tab.types,
        offset: 15,
        page: 1,
        extensions: 'base'
      };
      if (effectiveCity) {
        textParams.city = effectiveCity;
        textParams.citylimit = 'true';
      }

      const textUrl = buildQueryUrl(baseUrl, '/v3/place/text', textParams);
      const textRes = await requestAmapJson(wxObj, textUrl);
      if (textRes.ok && textRes.data) {
        anySuccess = true;
        const pois = Array.isArray(textRes.data.pois) ? textRes.data.pois : [];
        for (let i = 0; i < pois.length; i++) {
          const norm = normalizePoiItem(pois[i], i, tab.key);
          if (norm) collected.push(norm);
        }
      } else if (textRes.error) {
        lastRawError = textRes.error;
      }
    }

    if (!anySuccess) {
      return {
        ok: false,
        items: [],
        fromCache: false,
        error: formatAmapFailureMessage(lastRawError)
      };
    }

    const deduped = deduplicatePlaces(collected).slice(0, 15);
    setCacheEntry(cacheKey, deduped);

    return {
      ok: true,
      items: cloneItems(deduped),
      fromCache: false,
      error: ''
    };
  } catch (err) {
    return {
      ok: false,
      items: [],
      fromCache: false,
      error: DEFAULT_ERROR_MSG
    };
  }
}

/**
 * 读取持久化搜索城市偏好（默认 '全国'）
 * @param {object} [storage] 支持 { get, set } 或 wx 存储接口
 * @returns {string}
 */
function getSavedCity(storage) {
  const key = envConfig.STORAGE_KEYS.AMAP_CITY || 'yj_amap_city_v1';
  try {
    if (storage && typeof storage.get === 'function') {
      const val = asCleanString(storage.get(key));
      return val || '全国';
    }
    if (storage && typeof storage.getStorageSync === 'function') {
      const val = asCleanString(storage.getStorageSync(key));
      return val || '全国';
    }
    if (typeof wx !== 'undefined' && typeof wx.getStorageSync === 'function') {
      const val = asCleanString(wx.getStorageSync(key));
      return val || '全国';
    }
  } catch (e) {
    // 忽略读取异常
  }
  return memoryCityFallback || '全国';
}

/**
 * 持久化搜索城市偏好
 * @param {string} city
 * @param {object} [storage]
 * @returns {string}
 */
function saveCity(city, storage) {
  const key = envConfig.STORAGE_KEYS.AMAP_CITY || 'yj_amap_city_v1';
  const clean = safeSliceChars(asCleanString(city), 12) || '全国';
  memoryCityFallback = clean;
  try {
    if (storage && typeof storage.set === 'function') {
      storage.set(key, clean);
    } else if (storage && typeof storage.setStorageSync === 'function') {
      storage.setStorageSync(key, clean);
    } else if (typeof wx !== 'undefined' && typeof wx.setStorageSync === 'function') {
      wx.setStorageSync(key, clean);
    }
  } catch (e) {
    // 忽略写入异常
  }
  return clean;
}

module.exports = {
  CATEGORY_TABS,
  POPULAR_CITIES,
  CACHE_TTL_MS,
  MAX_CACHE_ENTRIES,
  DEFAULT_ERROR_MSG,
  DOMAIN_ERROR_MSG,
  asCleanString,
  parseLocation,
  buildShortSubAddress,
  searchPlaces,
  detectCurrentCity,
  hasSavedCity,
  getSavedCity,
  saveCity,
  clearSearchCache
};
