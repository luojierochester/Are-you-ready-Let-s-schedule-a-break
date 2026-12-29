/**
 * 纯 JS 紧缩编解码引擎（三态时间数组 5-trits-per-byte + Base64URL + 离线短口令）
 * 严格零依赖：严禁使用 btoa / atob / Buffer / TextEncoder / TextDecoder
 * 兼容微信 iOS / Android 真机与 Node.js 环境
 */

const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_DECODE = new Int16Array(128);
B64URL_DECODE.fill(-1);
for (let i = 0; i < B64URL_ALPHABET.length; i++) {
  B64URL_DECODE[B64URL_ALPHABET.charCodeAt(i)] = i;
}

const CODE_PREFIX = 'YJ1.';
const TRIT_POWERS = [1, 3, 9, 27, 81];

// 预计算 IEEE 802.3 CRC32 查表（4 字节完整性校验）
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

/**
 * 计算字节数组的 CRC32 校验和
 * @param {Uint8Array} bytes
 * @param {number} [offset=0]
 * @returns {number} 无符号 32 位整数
 */
function crc32(bytes, offset) {
  let crc = 0xffffffff;
  const start = offset || 0;
  for (let i = start; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 纯 JS Base64URL 编码（RFC 4648 Section 5，无 '=' 填充）
 * @param {Uint8Array|number[]} inputBytes
 * @returns {string}
 */
function encodeBase64Url(inputBytes) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes || []);
  const len = bytes.length;
  if (len === 0) return '';

  const chars = [];
  let i = 0;
  while (i < len) {
    const b0 = bytes[i++];
    const hasB1 = i < len;
    const b1 = hasB1 ? bytes[i++] : 0;
    const hasB2 = i < len;
    const b2 = hasB2 ? bytes[i++] : 0;

    const triplet = (b0 << 16) | (b1 << 8) | b2;
    chars.push(B64URL_ALPHABET[(triplet >>> 18) & 0x3f]);
    chars.push(B64URL_ALPHABET[(triplet >>> 12) & 0x3f]);
    if (hasB1) {
      chars.push(B64URL_ALPHABET[(triplet >>> 6) & 0x3f]);
    }
    if (hasB2) {
      chars.push(B64URL_ALPHABET[triplet & 0x3f]);
    }
  }
  return chars.join('');
}

/**
 * 纯 JS Base64URL 解码
 * @param {string} str
 * @returns {Uint8Array}
 */
function decodeBase64Url(str) {
  if (typeof str !== 'string') {
    throw new TypeError('decodeBase64Url: 输入必须为字符串');
  }
  if (str.length === 0) return new Uint8Array(0);

  // 允许可选尾随 '=' 但先校验字符合法性
  let clean = str;
  while (clean.length > 0 && clean.charCodeAt(clean.length - 1) === 61) {
    clean = clean.slice(0, -1);
  }

  const len = clean.length;
  const rem = len % 4;
  if (rem === 1) {
    throw new Error('decodeBase64Url: 非法的 Base64URL 长度');
  }

  const outLen = Math.floor((len * 3) / 4);
  const out = new Uint8Array(outLen);
  let outIdx = 0;

  let i = 0;
  while (i < len) {
    const c0 = clean.charCodeAt(i++);
    const c1 = clean.charCodeAt(i++);
    const hasC2 = i < len;
    const c2 = hasC2 ? clean.charCodeAt(i++) : -1;
    const hasC3 = i < len;
    const c3 = hasC3 ? clean.charCodeAt(i++) : -1;

    const v0 = c0 < 128 ? B64URL_DECODE[c0] : -1;
    const v1 = c1 < 128 ? B64URL_DECODE[c1] : -1;
    const v2 = hasC2 ? (c2 < 128 ? B64URL_DECODE[c2] : -1) : 0;
    const v3 = hasC3 ? (c3 < 128 ? B64URL_DECODE[c3] : -1) : 0;

    if (v0 < 0 || v1 < 0 || (hasC2 && v2 < 0) || (hasC3 && v3 < 0)) {
      throw new Error('decodeBase64Url: 包含非法 Base64URL 字符');
    }

    // 校验非完整组尾随无效位必须为 0
    if (!hasC2 && (v1 & 0x0f) !== 0) {
      throw new Error('decodeBase64Url: 尾随校验位异常');
    }
    if (hasC2 && !hasC3 && (v2 & 0x03) !== 0) {
      throw new Error('decodeBase64Url: 尾随校验位异常');
    }

    const triplet = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outIdx++] = (triplet >>> 16) & 0xff;
    if (hasC2) {
      out[outIdx++] = (triplet >>> 8) & 0xff;
    }
    if (hasC3) {
      out[outIdx++] = triplet & 0xff;
    }
  }

  return out;
}

/**
 * 纯 JS UTF-8 编码（完整支持中文与 Emoji 代理对）
 * @param {string} str
 * @returns {Uint8Array}
 */
function utf8ToBytes(str) {
  const s = String(str);
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let code = s.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f)
        );
        i++;
      } else {
        out.push(0xef, 0xbf, 0xbd);
      }
    } else {
      out.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return new Uint8Array(out);
}

/**
 * 纯 JS UTF-8 解码（带边界与非法字节序列校验）
 * @param {Uint8Array} bytes
 * @param {number} [offset=0]
 * @returns {string}
 */
function bytesToUtf8(bytes, offset) {
  const chars = [];
  let i = offset || 0;
  const len = bytes.length;

  while (i < len) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      chars.push(String.fromCharCode(b0));
    } else if ((b0 & 0xe0) === 0xc0) {
      if (i >= len) throw new Error('UTF-8 序列截断');
      const b1 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80) throw new Error('UTF-8 续字节非法');
      const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      if (cp < 0x80) throw new Error('UTF-8 过长编码');
      chars.push(String.fromCharCode(cp));
    } else if ((b0 & 0xf0) === 0xe0) {
      if (i + 1 >= len) throw new Error('UTF-8 序列截断');
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) throw new Error('UTF-8 续字节非法');
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      if (cp < 0x800) throw new Error('UTF-8 过长编码');
      chars.push(String.fromCharCode(cp));
    } else if ((b0 & 0xf8) === 0xf0) {
      if (i + 2 >= len) throw new Error('UTF-8 序列截断');
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new Error('UTF-8 续字节非法');
      }
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) throw new Error('UTF-8 码点越界');
      const adjusted = cp - 0x10000;
      chars.push(
        String.fromCharCode(0xd800 + (adjusted >> 10)),
        String.fromCharCode(0xdc00 + (adjusted & 0x3ff))
      );
    } else {
      throw new Error('UTF-8 首字节非法');
    }
  }
  return chars.join('');
}

/**
 * 三态数组（值域 0/1/2）紧缩打包：每 5 格压入 1 字节（3^5 = 243 < 256）
 * @param {number[]|Uint8Array} states
 * @returns {Uint8Array}
 */
function packTrits(states) {
  if (!states || typeof states.length !== 'number') {
    throw new TypeError('packTrits: states 必须为数组或类数组');
  }
  const len = states.length;
  const byteLen = Math.ceil(len / 5);
  const out = new Uint8Array(byteLen);

  for (let i = 0; i < len; i += 5) {
    let val = 0;
    const end = Math.min(len, i + 5);
    for (let k = i; k < end; k++) {
      const s = states[k];
      if (s !== 0 && s !== 1 && s !== 2) {
        throw new RangeError('packTrits: 元素值必须为 0、1 或 2，实际收到 ' + String(s));
      }
      val += s * TRIT_POWERS[k - i];
    }
    out[i / 5] = val;
  }

  return out;
}

/**
 * 将紧缩 Uint8Array 解包为长度为 length 的三态数组（值域 0/1/2）
 * @param {Uint8Array|number[]} bytes
 * @param {number} length
 * @returns {number[]}
 */
function unpackTrits(bytes, length) {
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError('unpackTrits: length 必须为非负整数');
  }
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const expectedBytes = Math.ceil(length / 5);
  if (arr.length < expectedBytes) {
    throw new RangeError('unpackTrits: 字节长度不足以解包指定格数');
  }
  if (arr.length > expectedBytes) {
    throw new RangeError('unpackTrits: 存在多余字节，数据长度不匹配');
  }

  const out = new Array(length);
  let idx = 0;

  for (let bIdx = 0; bIdx < expectedBytes; bIdx++) {
    let val = arr[bIdx];
    if (val < 0 || val >= 243) {
      throw new RangeError('unpackTrits: 字节值超出合法三态范围 [0, 242]');
    }
    for (let k = 0; k < 5; k++) {
      const trit = val % 3;
      val = Math.floor(val / 3);
      if (idx < length) {
        out[idx++] = trit;
      } else if (trit !== 0) {
        throw new RangeError('unpackTrits: 尾随填充三态位非零，数据可能损坏');
      }
    }
  }

  return out;
}

/**
 * 快捷编码三态时间数组为 Base64URL 字符串
 * @param {number[]} states
 * @returns {string}
 */
function encodeAvailability(states) {
  return encodeBase64Url(packTrits(states));
}

/**
 * 快捷解码 Base64URL 字符串为三态时间数组
 * @param {string} encoded
 * @param {number} length
 * @returns {number[]}
 */
function decodeAvailability(encoded, length) {
  const bytes = decodeBase64Url(encoded);
  return unpackTrits(bytes, length);
}

/**
 * 打包成员响应为离线分享短口令（带前缀与 CRC32 校验）
 * @param {object} payload
 * @returns {string}
 */
function encodeResponseCode(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new TypeError('encodeResponseCode: payload 必须为对象');
  }

  const availability = Array.isArray(payload.availability) ? payload.availability : [];
  const packedAvail = encodeAvailability(availability);

  const compact = {
    v: 1,
    g: payload.gatheringId ? String(payload.gatheringId) : '',
    rc: payload.roomCode ? String(payload.roomCode).toUpperCase() : '',
    u: payload.clientUid ? String(payload.clientUid) : '',
    n: payload.nickname ? String(payload.nickname) : '',
    c: payload.avatarColor ? String(payload.avatarColor) : '',
    sc: availability.length,
    a: packedAvail,
    sv: payload.spotVotes && typeof payload.spotVotes === 'object' ? payload.spotVotes : {},
    vr: payload.vetoReasons && typeof payload.vetoReasons === 'object' ? payload.vetoReasons : {},
    ns: Array.isArray(payload.newSpots) ? payload.newSpots : [],
    ts: typeof payload.updatedAt === 'number' && Number.isFinite(payload.updatedAt)
      ? Math.floor(payload.updatedAt)
      : Date.now()
  };

  const jsonBytes = utf8ToBytes(JSON.stringify(compact));
  const checksum = crc32(jsonBytes, 0);

  const packet = new Uint8Array(4 + jsonBytes.length);
  packet[0] = (checksum >>> 24) & 0xff;
  packet[1] = (checksum >>> 16) & 0xff;
  packet[2] = (checksum >>> 8) & 0xff;
  packet[3] = checksum & 0xff;
  packet.set(jsonBytes, 4);

  return CODE_PREFIX + encodeBase64Url(packet);
}

/**
 * 解析并校验离线分享短口令，任何异常输入均优雅返回 { ok: false, error }
 * @param {string} rawInput
 * @returns {{ ok: true, data: object } | { ok: false, error: string }}
 */
function decodeResponseCode(rawInput) {
  if (typeof rawInput !== 'string') {
    return { ok: false, error: '口令不能为空且必须为文本' };
  }

  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: '口令不能为空' };
  }

  let token = trimmed;
  if (trimmed.indexOf(CODE_PREFIX) !== 0) {
    // 兼容从微信聊天记录整段复制（如："我填好了 YJ1.xxxxx"）
    const idx = trimmed.indexOf(CODE_PREFIX);
    if (idx === -1) {
      return { ok: false, error: '口令格式无效，缺少有效前缀 ' + CODE_PREFIX };
    }
    const rest = trimmed.slice(idx);
    const spaceIdx = rest.search(/\s/);
    token = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
  }

  const body = token.slice(CODE_PREFIX.length);
  if (!body) {
    return { ok: false, error: '口令内容为空' };
  }

  let packet;
  try {
    packet = decodeBase64Url(body);
  } catch (err) {
    return { ok: false, error: '口令包含非法字符或长度已截断' };
  }

  if (packet.length < 6) {
    return { ok: false, error: '口令过短，可能复制不完整' };
  }

  const expectedCrc =
    (((packet[0] << 24) >>> 0) |
      (packet[1] << 16) |
      (packet[2] << 8) |
      packet[3]) >>> 0;
  const actualCrc = crc32(packet, 4);

  if (expectedCrc !== actualCrc) {
    return { ok: false, error: '口令校验失败，可能复制不完整或已被篡改' };
  }

  let jsonStr;
  try {
    jsonStr = bytesToUtf8(packet, 4);
  } catch (err) {
    return { ok: false, error: '口令字符编码损坏，无法解析' };
  }

  let compact;
  try {
    compact = JSON.parse(jsonStr);
  } catch (err) {
    return { ok: false, error: '口令数据结构损坏' };
  }

  if (!compact || typeof compact !== 'object' || compact.v !== 1) {
    return { ok: false, error: '不支持的口令版本或结构无效' };
  }

  if (!Number.isInteger(compact.sc) || compact.sc < 0 || compact.sc > 1000) {
    return { ok: false, error: '口令中的时间格数量非法' };
  }

  let availability;
  try {
    availability = decodeAvailability(typeof compact.a === 'string' ? compact.a : '', compact.sc);
  } catch (err) {
    return { ok: false, error: '口令中的时间数据损坏' };
  }

  // 清洗投票映射
  const spotVotes = {};
  if (compact.sv && typeof compact.sv === 'object') {
    const keys = Object.keys(compact.sv);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = compact.sv[k];
      if (v === -1 || v === 0 || v === 1 || v === 2) {
        spotVotes[k] = v;
      }
    }
  }

  const vetoReasons = {};
  if (compact.vr && typeof compact.vr === 'object') {
    const keys = Object.keys(compact.vr);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (typeof compact.vr[k] === 'string') {
        vetoReasons[k] = compact.vr[k];
      }
    }
  }

  const newSpots = [];
  if (Array.isArray(compact.ns)) {
    for (let i = 0; i < compact.ns.length; i++) {
      const item = compact.ns[i];
      if (item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim()) {
        const lat = typeof item.latitude === 'number' && Number.isFinite(item.latitude) ? item.latitude : null;
        const lng = typeof item.longitude === 'number' && Number.isFinite(item.longitude) ? item.longitude : null;
        const hasCoord = lat !== null && lng !== null && !(lat === 0 && lng === 0);
        newSpots.push({
          id: item.id ? String(item.id) : '',
          name: item.name.trim(),
          tag: typeof item.tag === 'string' ? item.tag.trim() : '',
          note: typeof item.note === 'string' ? item.note.trim() : '',
          address: typeof item.address === 'string' ? item.address.trim() : '',
          district: typeof item.district === 'string' ? item.district.trim() : '',
          subAddress: typeof item.subAddress === 'string' ? item.subAddress.trim() : '',
          latitude: hasCoord ? lat : null,
          longitude: hasCoord ? lng : null,
          category: typeof item.category === 'string' ? item.category.trim() : ''
        });
      }
    }
  }

  return {
    ok: true,
    data: {
      version: 1,
      gatheringId: typeof compact.g === 'string' ? compact.g : '',
      roomCode: typeof compact.rc === 'string' ? compact.rc : '',
      clientUid: typeof compact.u === 'string' ? compact.u : '',
      nickname: typeof compact.n === 'string' ? compact.n : '',
      avatarColor: typeof compact.c === 'string' ? compact.c : '',
      slotCount: compact.sc,
      availability,
      spotVotes,
      vetoReasons,
      newSpots,
      updatedAt: typeof compact.ts === 'number' && Number.isFinite(compact.ts) ? compact.ts : Date.now()
    }
  };
}

module.exports = {
  CODE_PREFIX,
  crc32,
  encodeBase64Url,
  decodeBase64Url,
  utf8ToBytes,
  bytesToUtf8,
  packTrits,
  unpackTrits,
  encodeAvailability,
  decodeAvailability,
  encodeResponseCode,
  decodeResponseCode
};
