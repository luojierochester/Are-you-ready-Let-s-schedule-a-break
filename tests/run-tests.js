/**
 * 聚会协同小程序核心引擎 & 双模数据层 Node.js 自动化测试套件
 * 使用内置 assert，零外部依赖，全面覆盖全部 16+ 边界场景
 * 运行方式：node D:\微信小程序\tests\run-tests.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const envConfig = require('../config/env');
const dateUtils = require('../utils/date');
const codec = require('../utils/codec');
const scheduler = require('../utils/scheduler');
const schulze = require('../utils/schulze');
const amap = require('../utils/amap');
const poster = require('../utils/poster');
const demoData = require('../services/demoData');
const repoModule = require('../services/repository');

const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

// =========================================================================
// 1. config/env.js 常量配置验证
// =========================================================================

test('01. config/env.js 常量与双集合命名校验', () => {
  assert.strictEqual(envConfig.CLOUD_ENV_ID, 'isolated-mollusk-d7ea5ei11135eec');
  assert.strictEqual(envConfig.AMAP_KEY, '5f72611464c1065f00c0dde2fe226c12');
  assert.strictEqual(envConfig.AMAP_BASE_URL, 'https://restapi.amap.com');
  assert.strictEqual(envConfig.COLLECTIONS.GATHERINGS, 'gatherings');
  assert.strictEqual(envConfig.COLLECTIONS.RESPONSES, 'gathering_responses');
  assert.strictEqual(envConfig.MAX_PARTICIPANTS, 30);
  assert.strictEqual(envConfig.MAX_SPOTS, 12);
  assert.strictEqual(envConfig.MAX_NEW_SPOTS_PER_USER, 2);
  assert.strictEqual(envConfig.MAX_SPOT_NAME_LEN, 20);
  assert.strictEqual(envConfig.MAX_NICKNAME_LEN, 12);
  assert.strictEqual(envConfig.MAX_REQUIRED_PEOPLE, 10);
  assert.strictEqual(envConfig.STORAGE_KEYS.USER_PROFILE, 'yj_user_profile_v2');
  assert.strictEqual(envConfig.STORAGE_KEYS.AMAP_CITY, 'yj_amap_city_v1');
  assert.strictEqual(envConfig.STORAGE_KEYS.AMAP_CACHE, 'yj_amap_cache_v1');
});

// =========================================================================
// 2. utils/date.js iOS 安全日期解析与 10 位秒级时间戳边界
// =========================================================================

test('02. utils/date.js 纯数字日期解析（iOS安全、闰年、跨年、非法历法拦截）', () => {
  // 静态源码检查（去除注释后）：严禁 new Date('...') 字符串日期构造
  const dateSrc = fs.readFileSync(path.join(__dirname, '..', 'utils', 'date.js'), 'utf8');
  const dateCodeOnly = dateSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.strictEqual(/new\s+Date\s*\(\s*['"`]/.test(dateCodeOnly), false, '严禁使用 new Date("...") 字符串构造');

  const d = dateUtils.parseDateKey('2026-12-31');
  assert.ok(d instanceof Date);
  assert.strictEqual(d.getFullYear(), 2026);
  assert.strictEqual(d.getMonth(), 11);
  assert.strictEqual(d.getDate(), 31);
  assert.strictEqual(dateUtils.formatDateKey(d), '2026-12-31');
  assert.strictEqual(dateUtils.formatDateShort('2026-12-31'), '12/31 周四');

  // 闰年合法 vs 非闰年/不存在日期拦截
  assert.ok(dateUtils.parseDateKey('2024-02-29') instanceof Date);
  assert.strictEqual(dateUtils.parseDateKey('2026-02-29'), null);
  assert.strictEqual(dateUtils.parseDateKey('2026-02-30'), null);
  assert.strictEqual(dateUtils.parseDateKey('2026-13-01'), null);
  assert.strictEqual(dateUtils.parseDateKey('2026/12/31'), null);
  assert.strictEqual(dateUtils.parseDateKey(''), null);
  assert.strictEqual(dateUtils.parseDateKey(null), null);

  // 跨年日期生成
  const rollover = dateUtils.getUpcomingDates(4, '2026-12-30');
  assert.deepStrictEqual(rollover, ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);

  // 闰年 2 月跨月
  const leapRollover = dateUtils.getUpcomingDates(3, '2024-02-28');
  assert.deepStrictEqual(leapRollover, ['2024-02-28', '2024-02-29', '2024-03-01']);
});

test('03. utils/date.js 餐段/小时槽生成与严格 10 位秒级时间戳', () => {
  const mealSlots = dateUtils.buildSlotsForMode('meal');
  assert.strictEqual(mealSlots.length, 3);
  assert.deepStrictEqual(mealSlots.map((s) => s.key), ['lunch', 'tea', 'dinner']);
  assert.strictEqual(mealSlots[0].startHour, 12);
  assert.strictEqual(mealSlots[0].endHour, 14);
  assert.strictEqual(mealSlots[1].startHour, 15);
  assert.strictEqual(mealSlots[1].endHour, 17);
  assert.strictEqual(mealSlots[2].startHour, 18);
  assert.strictEqual(mealSlots[2].endHour, 21);

  const hourSlots = dateUtils.buildSlotsForMode('hour');
  assert.strictEqual(hourSlots.length, 12);
  assert.strictEqual(hourSlots[0].startHour, 9);
  assert.strictEqual(hourSlots[0].endHour, 10);
  assert.strictEqual(hourSlots[11].startHour, 20);
  assert.strictEqual(hourSlots[11].endHour, 21);

  // 晚饭 18:00-21:00 -> 严格 10 位秒级时间戳，跨度 10800 秒
  const dinnerTs = dateUtils.slotWindowToUnixSeconds('2026-12-31', mealSlots[2]);
  assert.strictEqual(String(dinnerTs.startTime).length, 10);
  assert.strictEqual(String(dinnerTs.endTime).length, 10);
  assert.strictEqual(dinnerTs.endTime - dinnerTs.startTime, 3 * 3600);

  // 连续 2 小时窗口 18:00-20:00 -> 7200 秒
  const twoHourTs = dateUtils.slotWindowToUnixSeconds('2026-12-31', hourSlots[9], hourSlots[10]);
  assert.strictEqual(String(twoHourTs.startTime).length, 10);
  assert.strictEqual(twoHourTs.endTime - twoHourTs.startTime, 2 * 3600);

  // 异常日期或倒挂起止时刻抛错
  assert.throws(() => dateUtils.slotWindowToUnixSeconds('2026-02-30', mealSlots[0]));
  assert.throws(() => dateUtils.slotWindowToUnixSeconds('2026-12-31', 20, 18));
});

// =========================================================================
// 3. utils/codec.js 三态紧缩打包 + 纯 JS Base64URL + 离线短口令防御
// =========================================================================

test('04. utils/codec.js 零环境依赖静态审查 & 5-trits-per-byte 紧缩往返一致', () => {
  const codecSrc = fs.readFileSync(path.join(__dirname, '..', 'utils', 'codec.js'), 'utf8');
  // 去掉注释后确认无 btoa / atob / Buffer / TextEncoder / TextDecoder 调用
  const stripped = codecSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.strictEqual(/\b(btoa|atob|Buffer|TextEncoder|TextDecoder)\b/.test(stripped), false, '禁止依赖 btoa/atob/Buffer');

  // 遍历所有余数长度（0..12, 48, 84）
  const lengths = [0, 1, 2, 3, 4, 5, 6, 7, 11, 12, 48, 84];
  for (const len of lengths) {
    const arr = [];
    for (let i = 0; i < len; i++) {
      arr.push((i * 7 + 2) % 3);
    }
    const packed = codec.packTrits(arr);
    assert.strictEqual(packed.length, Math.ceil(len / 5));
    for (let b = 0; b < packed.length; b++) {
      assert.ok(packed[b] >= 0 && packed[b] < 243, '单字节必须严格 < 243');
    }
    const unpacked = codec.unpackTrits(packed, len);
    assert.deepStrictEqual(unpacked, arr);
  }

  // 非法三态值与损坏字节拦截
  assert.throws(() => codec.packTrits([0, 1, 3]));
  assert.throws(() => codec.unpackTrits(new Uint8Array([243]), 5));
  assert.throws(() => codec.unpackTrits(new Uint8Array([81]), 2)); // 尾随填充位非零
});

test('05. utils/codec.js Base64URL + UTF-8(中文/Emoji) + 损坏短口令优雅防御', () => {
  // 全字节域 0..255 往返测试
  const allBytes = new Uint8Array(256);
  for (let i = 0; i < 256; i++) allBytes[i] = i;
  const b64 = codec.encodeBase64Url(allBytes);
  assert.ok(/^[A-Za-z0-9_-]+$/.test(b64), '仅允许 Base64URL 安全字符集');
  assert.deepStrictEqual(codec.decodeBase64Url(b64), allBytes);

  // 中文 + Emoji UTF-8 往返
  const unicodeStr = '阿杰🔥老友聚餐🍲Shake Shack';
  assert.strictEqual(codec.bytesToUtf8(codec.utf8ToBytes(unicodeStr)), unicodeStr);

  // 离线响应短口令打包与还原（含聊天文字包裹提取）
  const payload = {
    gatheringId: 'g_room_01',
    roomCode: 'AB12CD',
    clientUid: 'u_xiaowang',
    nickname: '小王🍲',
    avatarColor: '#2A9D8F',
    availability: [2, 1, 0, 2, 2, 0, 1, 2, 2, 0, 1, 2],
    spotVotes: { s1: 2, s2: -1, s3: 1 },
    vetoReasons: { s2: '不吃辣🌶️' },
    newSpots: [{ id: 'ns1', name: '潮汕牛肉火锅', tag: '火锅' }],
    updatedAt: 1767100000000
  };
  const shortCode = codec.encodeResponseCode(payload);
  assert.ok(shortCode.startsWith(codec.CODE_PREFIX));

  const decoded = codec.decodeResponseCode(shortCode);
  assert.strictEqual(decoded.ok, true);
  assert.strictEqual(decoded.data.gatheringId, payload.gatheringId);
  assert.strictEqual(decoded.data.roomCode, payload.roomCode);
  assert.strictEqual(decoded.data.nickname, payload.nickname);
  assert.deepStrictEqual(decoded.data.availability, payload.availability);
  assert.deepStrictEqual(decoded.data.spotVotes, payload.spotVotes);
  assert.deepStrictEqual(decoded.data.vetoReasons, payload.vetoReasons);
  assert.strictEqual(decoded.data.newSpots[0].name, '潮汕牛肉火锅');

  // 聊天文本包裹提取
  const wrapped = codec.decodeResponseCode('我填好时间啦，快粘贴： ' + shortCode + ' 收到回复');
  assert.strictEqual(wrapped.ok, true);
  assert.strictEqual(wrapped.data.clientUid, payload.clientUid);

  // 各类损坏口令均优雅返回 { ok: false, error } 且绝不抛异常
  const badInputs = [
    '',
    '   ',
    null,
    12345,
    'WRONG.abcdef',
    'YJ1.',
    shortCode + '!',
    shortCode.slice(0, shortCode.length - 3),
    // 篡改中间一个字符触发 CRC32 失败
    shortCode.slice(0, 10) + (shortCode[10] === 'A' ? 'B' : 'A') + shortCode.slice(11)
  ];
  for (const bad of badInputs) {
    const res = codec.decodeResponseCode(bad);
    assert.strictEqual(res.ok, false, '损坏输入必须拒绝: ' + String(bad));
    assert.ok(typeof res.error === 'string' && res.error.length > 0);
  }
});

// =========================================================================
// 4. utils/scheduler.js Per-User Sliding-Window Minimum 多目标调度引擎
// =========================================================================

test('06. scheduler: 严格按天分段不跨天拼接 & 非法时长 L 拦截', () => {
  const dates = ['2026-12-30', '2026-12-31'];
  const slots = dateUtils.buildSlotsForMode('meal'); // 3 slots/day

  // 非法时长校验：L < 1 或 L > slotsPerDay 必抛错
  assert.throws(() => scheduler.computeSchedule({ dates, slots, durationSlots: 0, responses: [] }), RangeError);
  assert.throws(() => scheduler.computeSchedule({ dates, slots, durationSlots: 4, responses: [] }), RangeError);
  assert.throws(() => scheduler.computeSchedule({ dates, slots, durationSlots: 1.5, responses: [] }), RangeError);

  // 跨天陷阱：Day0 最后一格(idx=2) = 2，Day1 第一格(idx=3) = 2，其余全 0，要求连续 L=2 格
  const res = scheduler.computeSchedule({
    dates,
    slots,
    durationSlots: 2,
    responses: [
      { uid: 'u1', nickname: '甲', availability: [0, 0, 2, 2, 0, 0] },
      { uid: 'u2', nickname: '乙', availability: [0, 0, 2, 2, 0, 0] }
    ]
  });

  // 每天 3 格取 L=2，每天仅 2 个窗口，共 4 个窗口，绝不包含跨天窗口 (idx 2..3)
  assert.strictEqual(res.allWindows.length, 4);
  for (const w of res.allWindows) {
    assert.strictEqual(w.startSlotIndex + 1, w.endSlotIndex);
    assert.ok(w.endSlotIndex < 3);
    assert.strictEqual(w.fullFreeCount, 0, '跨天不可拼接，所有当日连续窗口应为 0 人全空');
  }
  assert.strictEqual(res.allBusy, true);
});

test('07. scheduler: 单人滑窗瓶颈最小值（根除伪可用漏洞）与 [2,1] 优于 [1,1]', () => {
  const dates = ['2026-12-30'];
  const slots = dateUtils.buildSlotsForMode('meal'); // [lunch, tea, dinner]

  // 场景：L=2，窗口0=[lunch,tea]，窗口1=[tea,dinner]
  // 甲=[2,0,2]：窗口0 min=0，窗口1 min=0（绝对不可用！）
  // 乙=[0,2,0]：窗口0 min=0，窗口1 min=0（若用传统单格求和，窗口0会被误算为2！）
  // 丙=[2,1,1]：窗口0 min=1(avg=1.5)，窗口1 min=1(avg=1.0)
  const res = scheduler.computeSchedule({
    dates,
    slots,
    durationSlots: 2,
    responses: [
      { uid: 'a', nickname: '甲', availability: [2, 0, 2] },
      { uid: 'b', nickname: '乙', availability: [0, 2, 0] },
      { uid: 'c', nickname: '丙', availability: [2, 1, 1] }
    ]
  });

  assert.strictEqual(res.topWindows.length, 2);
  const w0 = res.topWindows[0];
  const w1 = res.topWindows[1];
  // 两个窗口均 0人全空, 1人勉强(丙), 2人冲突(甲、乙)
  assert.strictEqual(w0.fullFreeCount, 0);
  assert.strictEqual(w0.maybeCount, 1);
  assert.strictEqual(w0.busyCount, 2);
  assert.deepStrictEqual(w0.maybeNames, ['丙']);
  assert.deepStrictEqual(w0.busyNames, ['甲', '乙']);
  // 丙在窗口0为 [2,1]，窗口1为 [1,1]，窗口0 weightedScore 更高排第 1
  assert.strictEqual(w0.startSlotIndex, 0);
  assert.ok(w0.weightedScore > w1.weightedScore);
});

test('08. scheduler: 必到主角未填不误剪 + 已填主角硬剪枝 + 0 交集自动降级不空榜', () => {
  const dates = ['2026-12-30'];
  const slots = dateUtils.buildSlotsForMode('meal'); // 0:午饭, 1:下午茶, 2:晚饭

  // Case A: 必到主角 ['阿杰', '小敏']，仅阿杰已填，小敏未填
  // 午饭: 3普通人全空但阿杰=0 -> 被阿杰剪枝！
  // 晚饭: 阿杰=2 + 1普通人全空 -> 胜出！小敏未填不剪枝且出现在 pendingRequiredNames
  const resA = scheduler.computeSchedule({
    dates,
    slots,
    durationSlots: 1,
    requiredParticipants: ['阿杰', '小敏'],
    responses: [
      { uid: 'ajie', nickname: '阿杰', availability: [0, 0, 2] },
      { uid: 'u1', nickname: '甲', availability: [2, 0, 2] },
      { uid: 'u2', nickname: '乙', availability: [2, 0, 0] },
      { uid: 'u3', nickname: '丙', availability: [2, 0, 0] }
    ]
  });

  assert.strictEqual(resA.fallbackUsed, false);
  assert.deepStrictEqual(resA.pendingRequiredNames, ['小敏']);
  assert.ok(resA.pendingHint.indexOf('小敏') !== -1);
  assert.strictEqual(resA.topWindows.length, 1, '已填必到主角阿杰硬剪枝后仅剩晚饭可行');
  assert.strictEqual(resA.topWindows[0].startSlotIndex, 2);

  // Case B: 两位必到主角阿杰与小敏均已提交，但 0 交集！
  const resB = scheduler.computeSchedule({
    dates,
    slots,
    durationSlots: 1,
    requiredParticipants: ['阿杰', '小敏'],
    responses: [
      { uid: 'ajie', nickname: '阿杰', availability: [2, 0, 0] },
      { uid: 'xiaomin', nickname: '小敏', availability: [0, 0, 2] },
      { uid: 'u1', nickname: '甲', availability: [0, 0, 2] },
      { uid: 'u2', nickname: '乙', availability: [0, 0, 2] }
    ]
  });

  assert.strictEqual(resB.fallbackUsed, true, '必到主角 0 交集必须触发自动降级');
  assert.strictEqual(resB.pendingRequiredNames.length, 0);
  assert.strictEqual(resB.topWindows.length, 3, '降级后绝不空榜，输出最接近 Top-3');
  // 晚饭满足 1 位必到(小敏) + 3 人全空 > 午饭满足 1 位必到(阿杰) + 1 人全空
  assert.strictEqual(resB.topWindows[0].startSlotIndex, 2);
  assert.strictEqual(resB.topWindows[0].requiredMetCount, 1);
  assert.strictEqual(resB.topWindows[0].missingRequiredCount, 1);
  assert.deepStrictEqual(resB.topWindows[0].missingRequiredNames, ['阿杰']);
  assert.ok(resB.topWindows[0].shortLabel.indexOf('仅差1位必到(阿杰)') !== -1);
});

test('09. scheduler: 0 人提交 & 全灰(全0)防除零 NaN 校验', () => {
  const dates = ['2026-12-30', '2026-12-31'];
  const slots = dateUtils.buildSlotsForMode('meal');

  // 0 人提交
  const emptyRes = scheduler.computeSchedule({
    dates,
    slots,
    durationSlots: 1,
    requiredParticipants: ['阿杰'],
    responses: []
  });
  assert.strictEqual(emptyRes.participantCount, 0);
  assert.strictEqual(emptyRes.topWindows.length, 0);
  assert.deepStrictEqual(emptyRes.pendingRequiredNames, ['阿杰']);
  assert.strictEqual(emptyRes.heatmap.length, 2);
  for (const cell of emptyRes.heatmapFlat) {
    assert.strictEqual(Number.isNaN(cell.scoreRatio), false);
    assert.strictEqual(Number.isNaN(cell.level), false);
    assert.strictEqual(cell.level, 0);
    assert.strictEqual(cell.fullCount, 0);
  }

  // 全员全忙（全 0）
  const allBusyRes = scheduler.computeSchedule({
    dates,
    slots,
    durationSlots: 1,
    responses: [
      { uid: 'u1', nickname: '甲', availability: [0, 0, 0, 0, 0, 0] },
      { uid: 'u2', nickname: '乙', availability: [0, 0, 0, 0, 0, 0] }
    ]
  });
  assert.strictEqual(allBusyRes.allBusy, true);
  assert.strictEqual(allBusyRes.topWindows.length, 3);
  assert.strictEqual(allBusyRes.topWindows[0].consensusRate, 0);
  assert.strictEqual(allBusyRes.topWindows[0].shortLabel, '暂无人有空');
  for (const cell of allBusyRes.heatmapFlat) {
    assert.strictEqual(Number.isNaN(cell.scoreRatio), false);
    assert.strictEqual(cell.level, 0);
    assert.strictEqual(cell.busyCount, 2);
  }
});

// =========================================================================
// 5. utils/schulze.js 排雷分层 + 舒尔茨康多塞社会选择引擎
// =========================================================================

test('10. schulze: 康多塞胜者准则与共识度/短标签精确校验', () => {
  const spots = [
    { id: 's1', name: '潮汕牛肉火锅' },
    { id: 's2', name: '炭火烧鸟' },
    { id: 's3', name: '披萨小馆' }
  ];
  const responses = [
    { nickname: 'A', spotVotes: { s1: 2, s2: 1, s3: 0 } },
    { nickname: 'B', spotVotes: { s1: 2, s2: 1, s3: 1 } },
    { nickname: 'C', spotVotes: { s1: 2, s2: 2, s3: 0 } },
    { nickname: 'D', spotVotes: { s1: 2, s2: 1, s3: 1 } },
    { nickname: 'E', spotVotes: { s1: 1, s2: 2, s3: 0 } }
  ];

  const res = schulze.rankSpots({ spots, responses });
  assert.strictEqual(res.allVetoed, false);
  assert.strictEqual(res.winner.id, 's1');
  assert.strictEqual(res.winner.schulzeWins, 2);
  assert.strictEqual(res.winner.isUndefeated, true);
  // 4×love(2) + 1×ok(1) / 5 -> (4 + 0.7)/5 = 94%
  assert.strictEqual(res.winner.consensusRate, 94);
  assert.strictEqual(res.winner.shortTag, '0 排雷 · 全胜 · 共识 94%');
});

test('11. schulze: 破解石头剪刀布康多塞循环（Widest-Path Floyd-Warshall）', () => {
  const spots = [
    { id: 'A', name: 'A店' },
    { id: 'B', name: 'B店' },
    { id: 'C', name: 'C店' }
  ];
  // 经典循环：
  // 4票: A(2) > B(1) > C(0)
  // 3票: B(2) > C(1) > A(0)
  // 2票: C(2) > A(1) > B(0)
  // 两两直接对战：A>B (6:3), B>C (7:2), C>A (5:4) -> 成环！
  // 最强路径：A->B=6, B->A=min(7,5)=5 (A胜); A->C=min(6,7)=6, C->A=5 (A胜); B->C=7, C->B=min(5,6)=5 (B胜)
  // 严格结果：A(2胜) > B(1胜) > C(0胜)
  const responses = [];
  for (let i = 0; i < 4; i++) responses.push({ nickname: 'v1_' + i, spotVotes: { A: 2, B: 1, C: 0 } });
  for (let i = 0; i < 3; i++) responses.push({ nickname: 'v2_' + i, spotVotes: { B: 2, C: 1, A: 0 } });
  for (let i = 0; i < 2; i++) responses.push({ nickname: 'v3_' + i, spotVotes: { C: 2, A: 1, B: 0 } });

  const res = schulze.rankSpots({ spots, responses });
  assert.deepStrictEqual(res.rankedSpots.map((s) => s.id), ['A', 'B', 'C']);
  assert.deepStrictEqual(res.rankedSpots.map((s) => s.schulzeWins), [2, 1, 0]);
  assert.strictEqual(res.primarySchulze.p[0][2], 6); // A -> B -> C 瓶颈宽度 = 6
  assert.strictEqual(res.primarySchulze.p[2][0], 5); // C -> A 宽度 = 5
});

test('12. schulze: 抗克隆刷票（少数派连加 3 家相同川菜无法推翻多数派日料）', () => {
  const spots = [
    { id: 'jp', name: '精致日料' },
    { id: 'sc1', name: '川菜1号店' },
    { id: 'sc2', name: '川菜2号店' },
    { id: 'sc3', name: '川菜3号店' }
  ];
  const responses = [];
  // 4 位多数派喜欢日料(2)，对 3 家川菜均勉强(1)
  for (let i = 0; i < 4; i++) {
    responses.push({
      nickname: '多数_' + i,
      spotVotes: { jp: 2, sc1: 1, sc2: 1, sc3: 1 }
    });
  }
  // 3 位少数派刷了 3 家川菜克隆项并全给 2 分，日料给 1 分
  for (let i = 0; i < 3; i++) {
    responses.push({
      nickname: '少数_' + i,
      spotVotes: { jp: 1, sc1: 2, sc2: 2, sc3: 2 }
    });
  }

  const res = schulze.rankSpots({ spots, responses });
  assert.strictEqual(res.winner.id, 'jp', '日料必须在 3 家川菜克隆项围攻下稳居第一');
  assert.strictEqual(res.winner.schulzeWins, 3);
});

test('13. schulze: 排雷硬屏障（0排雷绝对优先）+ 全员有雷自动降级最少排雷', () => {
  // Case A: 高分有雷 vs 中分无雷
  const resA = schulze.rankSpots({
    spots: [
      { id: 'spicy', name: '重庆老火锅' },
      { id: 'canton', name: '清淡粤菜' }
    ],
    responses: [
      { nickname: 'A', spotVotes: { spicy: 2, canton: 1 } },
      { nickname: 'B', spotVotes: { spicy: 2, canton: 1 } },
      { nickname: 'C', spotVotes: { spicy: 2, canton: 1 } },
      { nickname: 'D', spotVotes: { spicy: -1, canton: 2 }, vetoReasons: { spicy: '不吃辣' } }
    ]
  });
  assert.strictEqual(resA.allVetoed, false);
  assert.strictEqual(resA.winner.id, 'canton', '0 排雷必须绝对排在有雷店之前');
  assert.strictEqual(resA.rankedSpots[1].vetoSummary, '1人不吃辣');

  // Case B: 全员皆有雷 -> allVetoed=true，按最少排雷自动降级
  const resB = schulze.rankSpots({
    spots: [
      { id: 's1', name: '店1' },
      { id: 's2', name: '店2' },
      { id: 's3', name: '店3' }
    ],
    responses: [
      { nickname: 'A', spotVotes: { s1: -1, s2: 2, s3: -1 }, vetoReasons: { s1: '不吃辣', s3: '太远' } },
      { nickname: 'B', spotVotes: { s1: -1, s2: -1, s3: -1 }, vetoReasons: { s1: '不吃辣', s2: '排队久', s3: '太远' } },
      { nickname: 'C', spotVotes: { s1: 2, s2: 2, s3: -1 }, vetoReasons: { s3: '太远' } }
    ]
  });
  assert.strictEqual(resB.allVetoed, true);
  assert.deepStrictEqual(resB.rankedSpots.map((s) => s.id), ['s2', 's1', 's3']);
  assert.deepStrictEqual(resB.rankedSpots.map((s) => s.vetoCount), [1, 2, 3]);
  assert.strictEqual(resB.rankedSpots[1].vetoSummary, '2人不吃辣');
});

test('14. schulze: 候选店名 G-Set 归一化归并（保留最早提名者、清洗超长字符、别名投票重映射）', () => {
  assert.strictEqual(schulze.normalizeSpotKey(' 海底捞  火锅 '), '海底捞火锅');
  assert.strictEqual(schulze.normalizeSpotKey('SHAKE　SHACK'), 'shakeshack');

  const overlongName = '超级无敌宇宙第一好吃的潮汕手打牛肉丸鲜切火锅总店旗舰店';
  const res = schulze.rankSpots({
    spots: [],
    responses: [
      // 刻意将较晚的提名放在数组前面，检验 CRDT 归并按 createdAt 保留最早提名者
      {
        nickname: '后来的小明',
        createdAt: 2000,
        newSpots: [
          { id: 'dup_hdl', name: '  海底捞  火锅 ', createdAt: 2000 },
          { id: 'long_shop', name: overlongName, createdAt: 2000 }
        ],
        spotVotes: { dup_hdl: 2, long_shop: 1 }
      },
      {
        nickname: '最早的老周',
        createdAt: 1000,
        newSpots: [
          { id: 'orig_hdl', name: '海底捞火锅', tag: '火锅', createdAt: 1000 }
        ],
        spotVotes: { orig_hdl: 2 }
      }
    ]
  });

  assert.strictEqual(res.totalSpots, 2, '同名海底捞应自动归并去重为 1 家');
  const hdl = res.rankedSpots.find((s) => s.normKey === '海底捞火锅');
  assert.ok(hdl);
  assert.strictEqual(hdl.id, 'orig_hdl');
  assert.strictEqual(hdl.createdBy, '最早的老周', '必须保留最早提名者');
  assert.strictEqual(hdl.name, '海底捞火锅');
  assert.strictEqual(hdl.loveCount, 2, '投票给别名 dup_hdl 的票必须重映射到主 ID');

  const longSpot = res.rankedSpots.find((s) => s.id === 'long_shop');
  assert.ok(longSpot);
  assert.strictEqual(Array.from(longSpot.name).length, envConfig.MAX_SPOT_NAME_LEN, '超长店名必须截断至上限 20 字');

  // 0 选民 & 0 候选店防 NaN 与 4 级确定性平票决胜校验
  const emptyVotes = schulze.rankSpots({
    spots: [{ id: 'a', name: '甲店' }, { id: 'b', name: '乙店' }],
    responses: []
  });
  assert.strictEqual(emptyVotes.rankedSpots[0].consensusRate, 0);
  assert.strictEqual(Number.isNaN(emptyVotes.rankedSpots[0].consensusRate), false);
  assert.deepStrictEqual(emptyVotes.rankedSpots.map((s) => s.id), ['a', 'b']);

  // 平票决胜：s1(1 love, 0 ok -> total=2) vs s2(0 love, 2 ok -> total=2)
  // 两者两两互胜 1:1 (schulzeWins=0)，按 loveCount DESC -> s1 胜出！
  const tieRes = schulze.rankSpots({
    spots: [{ id: 's2', name: '均赞店' }, { id: 's1', name: '铁粉店' }],
    responses: [
      { nickname: 'u1', spotVotes: { s1: 2, s2: 1 } },
      { nickname: 'u2', spotVotes: { s1: 0, s2: 1 } }
    ]
  });
  assert.strictEqual(tieRes.rankedSpots[0].id, 's1', '同 schulzeWins 时按 loveCount(2) DESC 决胜');

  // 元数据保留 + 同名归一化归并时自动补全缺失的坐标/地址/分类
  const metaRes = schulze.rankSpots({
    spots: [
      { id: 'orig_mall', name: '融创茂', createdAt: 100 }
    ],
    responses: [
      {
        nickname: '小赵',
        createdAt: 500,
        newSpots: [
          {
            id: 'rich_mall',
            name: ' 融创茂 ',
            address: '南龙蟠街666号',
            district: '江西省南昌市红谷滩区',
            subAddress: '红谷滩区 · 南龙蟠街666号',
            latitude: 28.6012,
            longitude: 115.7923,
            category: 'mall',
            createdAt: 500
          }
        ],
        spotVotes: { rich_mall: 2 }
      }
    ]
  });
  assert.strictEqual(metaRes.totalSpots, 1);
  assert.strictEqual(metaRes.winner.id, 'orig_mall');
  assert.strictEqual(metaRes.winner.address, '南龙蟠街666号');
  assert.strictEqual(metaRes.winner.district, '江西省南昌市红谷滩区');
  assert.strictEqual(metaRes.winner.subAddress, '红谷滩区 · 南龙蟠街666号');
  assert.strictEqual(metaRes.winner.latitude, 28.6012);
  assert.strictEqual(metaRes.winner.longitude, 115.7923);
  assert.strictEqual(metaRes.winner.category, 'mall');
  assert.strictEqual(metaRes.winner.loveCount, 1);
});

// =========================================================================
// 6. services/demoData.js 演示数据闭环校验
// =========================================================================

test('15. demoData: 动态日期永不过期 & 调度/舒尔茨引擎联跑结果精确', () => {
  const seed = demoData.buildDemoSeed('2027-05-01');
  assert.deepStrictEqual(seed.gathering.dates, ['2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04']);
  assert.strictEqual(seed.responses.length, 5);
  assert.strictEqual(seed.gathering.spots.length, 4);
  assert.deepStrictEqual(seed.gathering.requiredParticipants, ['阿杰']);

  const sched = scheduler.computeSchedule({
    dates: seed.gathering.dates,
    slots: seed.gathering.slots,
    durationSlots: seed.gathering.durationSlots,
    requiredParticipants: seed.gathering.requiredParticipants,
    responses: seed.responses
  });
  assert.strictEqual(sched.fallbackUsed, false);
  // Day 1 晚饭 (idx=5) 5人全空为 Top 1
  assert.strictEqual(sched.topWindows[0].flatStartIndex, 5);
  assert.strictEqual(sched.topWindows[0].fullFreeCount, 5);
  assert.strictEqual(sched.topWindows[0].shortLabel, '5人全空');
  // Day 0 晚饭 (idx=2) 因必到主角阿杰=0 已被硬剪枝
  assert.strictEqual(sched.allWindows.some((w) => w.flatStartIndex === 2), false);

  const voteRes = schulze.rankSpots({
    spots: seed.gathering.spots,
    responses: seed.responses
  });
  assert.strictEqual(voteRes.winner.id, 'spot_beef_hotpot');
  assert.strictEqual(voteRes.winner.shortTag, '0 排雷 · 全胜 · 共识 94%');
  const sichuan = voteRes.rankedSpots.find((s) => s.id === 'spot_sichuan_hotpot');
  assert.strictEqual(sichuan.vetoSummary, '2人不吃辣');
});

// =========================================================================
// 7. services/repository.js 双模 CRDT Repository 联测
// =========================================================================

test('16. LocalDemoRepository: 重复提交幂等去重、锁局拦截、解锁重开、离线短口令合并与实时订阅', async () => {
  const repo = new repoModule.LocalDemoRepository({
    storage: repoModule.createMemoryStorage(),
    seedDemo: true,
    baseDate: '2026-12-30'
  });

  // 校验自动种子与 6 位码检索
  const byCode = await repo.getGatheringByCode(demoData.DEMO_ROOM_CODE);
  assert.ok(byCode && byCode.gathering.id === demoData.DEMO_GATHERING_ID);
  assert.strictEqual(byCode.responses.length, 5);

  // 创建全新测试局
  const hostProfile = repo.setActiveProfile({ clientUid: 'u_host', nickname: '发起人小陈' });
  const room = await repo.createGathering({
    title: '周五桌游聚餐',
    mode: 'meal',
    dates: ['2026-12-30', '2026-12-31'],
    durationSlots: 1,
    spots: [{ id: 'sp1', name: '炭火烤肉' }, { id: 'sp2', name: '泰式冬阴功' }]
  });
  assert.strictEqual(room.code.length, 6);

  // 开启实时 watch 监听
  const watchEvents = [];
  const watcher = repo.watchGathering(room.id, {
    onChange: (ev) => watchEvents.push(ev)
  });

  // 同一 clientUid 重复提交 2 次 -> 幂等去重为 1 条，保留最新数据
  const r1 = await repo.submitResponse(room.id, {
    clientUid: hostProfile.clientUid,
    nickname: '发起人小陈',
    availability: [2, 0, 0, 0, 0, 0],
    spotVotes: { sp1: 1 }
  });
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.responses.length, 1);

  const r2 = await repo.submitResponse(room.id, {
    clientUid: hostProfile.clientUid,
    nickname: '发起人小陈',
    availability: [2, 2, 2, 0, 0, 0],
    spotVotes: { sp1: 2 }
  });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.responses.length, 1, '重复提交必须幂等去重，不可产生重复人数');
  assert.deepStrictEqual(r2.responses[0].availability, [2, 2, 2, 0, 0, 0]);
  assert.strictEqual(r2.responses[0].spotVotes.sp1, 2);

  // 离线短口令导入合并（模拟离线好友小李发来口令）
  const offlineCode = codec.encodeResponseCode({
    gatheringId: room.id,
    roomCode: room.code,
    clientUid: 'u_offline_li',
    nickname: '离线小李',
    availability: [0, 2, 2, 2, 0, 0],
    spotVotes: { sp1: 2, sp2: -1 },
    vetoReasons: { sp2: '香茅过敏' },
    updatedAt: Date.now() + 5000
  });
  const importRes = await repo.importResponseCode(room.id, offlineCode);
  assert.strictEqual(importRes.ok, true);
  assert.strictEqual(importRes.merged, true);
  assert.strictEqual(importRes.responses.length, 2);

  // 旧时间戳离线口令不可覆盖更新数据（LWW 保护）
  const staleCode = codec.encodeResponseCode({
    gatheringId: room.id,
    roomCode: room.code,
    clientUid: 'u_offline_li',
    nickname: '旧版本小李',
    availability: [0, 0, 0, 0, 0, 0],
    updatedAt: 1000
  });
  const staleImport = await repo.importResponseCode(room.id, staleCode);
  assert.strictEqual(staleImport.ok, true);
  assert.strictEqual(staleImport.skippedStale, true);
  const afterStale = await repo.getGatheringById(room.id);
  const liResp = afterStale.responses.find((x) => x.clientUid === 'u_offline_li');
  assert.strictEqual(liResp.nickname, '离线小李');

  // 错误房间口令拦截
  const wrongRoomCode = codec.encodeResponseCode({
    gatheringId: 'other_room',
    roomCode: 'ZZZZZZ',
    clientUid: 'u_other',
    nickname: '路人',
    availability: [2, 2, 2, 2, 2, 2]
  });
  const mismatch = await repo.importResponseCode(room.id, wrongRoomCode);
  assert.strictEqual(mismatch.ok, false);
  assert.strictEqual(mismatch.code, 'ROOM_MISMATCH');

  // 非发起人锁局被拒绝
  const forbiddenLock = await repo.lockDecision(room.id, { note: '偷锁' }, { operatorUid: 'u_other' });
  assert.strictEqual(forbiddenLock.ok, false);
  assert.strictEqual(forbiddenLock.code, 'FORBIDDEN');

  // 发起人拍板锁局 -> 后续提交与离线导入必须被拦截
  const locked = await repo.lockDecision(
    room.id,
    { windowLabel: '12/30 周三 晚饭', spotName: '炭火烤肉' },
    { operatorUid: 'u_host' }
  );
  assert.strictEqual(locked.ok, true);
  assert.strictEqual(locked.gathering.status, 'locked');

  const blockedSubmit = await repo.submitResponse(room.id, {
    clientUid: 'u_late',
    nickname: '迟到选手',
    availability: [2, 2, 2, 2, 2, 2]
  });
  assert.strictEqual(blockedSubmit.ok, false);
  assert.strictEqual(blockedSubmit.code, 'ROOM_LOCKED');

  const blockedImport = await repo.importResponseCode(room.id, offlineCode);
  assert.strictEqual(blockedImport.ok, false);
  assert.strictEqual(blockedImport.code, 'ROOM_LOCKED');

  // 发起人解锁重开 -> 提交重新恢复正常
  const unlocked = await repo.unlockDecision(room.id, { operatorUid: 'u_host' });
  assert.strictEqual(unlocked.ok, true);
  assert.strictEqual(unlocked.gathering.status, 'open');

  const resumedSubmit = await repo.submitResponse(room.id, {
    clientUid: 'u_late',
    nickname: '补交小张',
    availability: [2, 2, 2, 2, 2, 2]
  });
  assert.strictEqual(resumedSubmit.ok, true);
  assert.strictEqual(resumedSubmit.responses.length, 3);

  // 校验 watch 实时收到变更且 close 生效
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(watchEvents.length >= 3);
  const countBeforeClose = watchEvents.length;
  watcher.close();
  await repo.submitResponse(room.id, {
    clientUid: 'u_after_close',
    nickname: '关闭后提交',
    availability: [1, 1, 1, 1, 1, 1]
  });
  assert.strictEqual(watchEvents.length, countBeforeClose, 'watcher.close() 后不应再触发回调');

  // 校验 exportResponseCode -> 另一个本地实例导入合并往返
  const exported = await repo.exportResponseCode(room.id, 'u_host');
  assert.strictEqual(exported.ok, true);
  assert.ok(exported.code.startsWith(codec.CODE_PREFIX));

  // 校验 30 人上限（第 31 位新成员拦截 ROOM_FULL，但已有成员仍可正常更新）
  const capRoom = await repo.createGathering({
    title: '满员测试局',
    dates: ['2026-12-30'],
    mode: 'meal'
  });
  for (let i = 0; i < envConfig.MAX_PARTICIPANTS; i++) {
    const r = await repo.submitResponse(capRoom.id, {
      clientUid: 'cap_u_' + i,
      nickname: '成员' + i,
      availability: [2, 1, 0]
    });
    assert.strictEqual(r.ok, true);
  }
  const overCap = await repo.submitResponse(capRoom.id, {
    clientUid: 'cap_u_31',
    nickname: '第31人',
    availability: [2, 2, 2]
  });
  assert.strictEqual(overCap.ok, false);
  assert.strictEqual(overCap.code, 'ROOM_FULL');
  const existingUpdate = await repo.submitResponse(capRoom.id, {
    clientUid: 'cap_u_0',
    nickname: '成员0改名',
    availability: [2, 2, 2]
  });
  assert.strictEqual(existingUpdate.ok, true, '满员后已有成员仍可正常修改自己的填写');
});

test('17. CloudWatchRepository: 突破 20 条分页上限、docId 复用不重复建文档、_openid 幂等去重与单次抖动不永久降级', async () => {
  // 构造高仿真微信云开发 Mock（严格模拟单次查询 20 条上限与服务端 _openid 注入）
  function createMockWxCloud(options) {
    const opts = options || {};
    const collections = {
      gatherings: [],
      gathering_responses: []
    };
    let autoSeq = 1;
    let addCalls = 0;
    let updateCalls = 0;
    let failWith502005 = Boolean(opts.failWith502005);
    const activeWatchers = [];

    function make502005() {
      const err = new Error('errCode: -502005 database collection not exists');
      err.errCode = -502005;
      err.errMsg = 'collection.get:fail -502005 database collection not exists';
      return err;
    }

    function filterDocs(name, cond) {
      const list = collections[name] || [];
      return list.filter((doc) => {
        for (const k of Object.keys(cond || {})) {
          if (doc[k] !== cond[k]) return false;
        }
        return true;
      });
    }

    function buildQuery(name, cond, skipN, limitN) {
      return {
        skip(n) {
          return buildQuery(name, cond, n, limitN);
        },
        limit(n) {
          return buildQuery(name, cond, skipN, n);
        },
        orderBy() {
          return buildQuery(name, cond, skipN, limitN);
        },
        async get() {
          if (failWith502005) throw make502005();
          const matched = filterDocs(name, cond);
          // 严格模拟微信云开发小程序端单次最多返回 20 条！
          const effectiveLimit = Math.min(limitN || 20, 20);
          const sliced = matched.slice(skipN || 0, (skipN || 0) + effectiveLimit);
          return { data: JSON.parse(JSON.stringify(sliced)) };
        },
        watch(handlers) {
          let closed = false;
          const handle = {
            close() { closed = true; }
          };
          activeWatchers.push(handle);
          Promise.resolve().then(() => {
            if (closed) return;
            if (failWith502005) {
              handlers.onError && handlers.onError(make502005());
              return;
            }
            const matched = filterDocs(name, cond).slice(0, 20);
            handlers.onChange && handlers.onChange({ docs: JSON.parse(JSON.stringify(matched)) });
          });
          return handle;
        }
      };
    }

    const wxRef = {
      cloud: {
        init() { /* ok */ },
        database() {
          return {
            collection(name) {
              return {
                where(cond) {
                  return buildQuery(name, cond, 0, 20);
                },
                orderBy() {
                  return buildQuery(name, {}, 0, 20);
                },
                limit(n) {
                  return buildQuery(name, {}, 0, n);
                },
                async add({ data }) {
                  if (failWith502005) throw make502005();
                  addCalls++;
                  const _id = name + '_doc_' + (autoSeq++);
                  const doc = Object.assign({ _id, _openid: opts.currentOpenId || '' }, JSON.parse(JSON.stringify(data)));
                  collections[name].push(doc);
                  return { _id };
                },
                doc(id) {
                  return {
                    async get() {
                      if (failWith502005) throw make502005();
                      const found = collections[name].find((d) => d._id === id);
                      if (!found) throw new Error('document does not exist');
                      return { data: JSON.parse(JSON.stringify(found)) };
                    },
                    async update({ data }) {
                      if (failWith502005) throw make502005();
                      updateCalls++;
                      const idx = collections[name].findIndex((d) => d._id === id);
                      if (idx === -1) throw new Error('document does not exist');
                      collections[name][idx] = Object.assign({}, collections[name][idx], JSON.parse(JSON.stringify(data)));
                      return { stats: { updated: 1 } };
                    },
                    watch(handlers) {
                      let closed = false;
                      const handle = { close() { closed = true; } };
                      activeWatchers.push(handle);
                      Promise.resolve().then(() => {
                        if (closed) return;
                        if (failWith502005) {
                          handlers.onError && handlers.onError(make502005());
                          return;
                        }
                        const found = collections[name].find((d) => d._id === id);
                        handlers.onChange && handlers.onChange({ docs: found ? [JSON.parse(JSON.stringify(found))] : [] });
                      });
                      return handle;
                    }
                  };
                }
              };
            }
          };
        }
      }
    };

    return {
      wxRef,
      collections,
      getStats: () => ({ addCalls, updateCalls }),
      trigger502005: () => { failWith502005 = true; }
    };
  }

  // ---- Part A: 25 人分页拉取 + _openid 幂等去重 + 本地 docId 复用 ----
  const mock = createMockWxCloud({ currentOpenId: 'ox_me_001' });
  const cloudRepo = new repoModule.CloudWatchRepository({
    envId: 'prod-env-123',
    wxRef: mock.wxRef,
    storage: repoModule.createMemoryStorage(),
    seedDemo: true
  });
  assert.strictEqual(cloudRepo.mode, 'cloud');
  assert.strictEqual(cloudRepo.degraded, false);

  const g = await cloudRepo.createGathering({
    title: '25人大团建',
    dates: ['2026-12-30', '2026-12-31'],
    mode: 'meal',
    spots: [{ id: 's1', name: '潮汕火锅' }]
  });

  // 直接往云集合注入 25 位成员，其中第 1 位刻意构造同 _openid 的 2 份历史重复文档检验 LWW 去重
  for (let i = 1; i <= 25; i++) {
    mock.collections.gathering_responses.push({
      _id: 'seed_r_' + i,
      _openid: 'ox_member_' + i,
      gatheringId: g.id,
      clientUid: 'cu_' + i,
      nickname: '成员' + i,
      availability: [2, 2, 2, 1, 1, 1],
      spotVotes: { s1: 2 },
      vetoReasons: {},
      newSpots: [],
      createdAt: 1000 + i,
      updatedAt: 2000 + i
    });
  }
  // 注入同 _openid 较旧副本，应被 LWW 去重忽略
  mock.collections.gathering_responses.push({
    _id: 'seed_r_1_old',
    _openid: 'ox_member_1',
    gatheringId: g.id,
    clientUid: 'cu_1_other_device',
    nickname: '旧成员1',
    availability: [0, 0, 0, 0, 0, 0],
    spotVotes: {},
    vetoReasons: {},
    newSpots: [],
    createdAt: 900,
    updatedAt: 1500
  });

  // 拉取房间必须突破 20 条上限拿齐全部 25 人，且 _openid 幂等去重保留较新的“成员1”
  const fetched = await cloudRepo.getGatheringById(g.id);
  assert.strictEqual(fetched.responses.length, 25, '分页拉取必须突破微信云 20 条上限');
  const m1 = fetched.responses.find((r) => r._openid === 'ox_member_1');
  assert.strictEqual(m1.nickname, '成员1');

  // watchGathering 遇到 20 条快照上限自动触发全量分页拉取，返回全部 25 人，且带 syncMode: 'realtime'
  const watchSnapshot = await new Promise((resolve) => {
    const h = cloudRepo.watchGathering(g.id, {
      onChange: (snap) => {
        h.close();
        resolve(snap);
      }
    });
  });
  assert.strictEqual(watchSnapshot.mode, 'cloud');
  assert.strictEqual(watchSnapshot.syncMode, 'realtime');
  assert.strictEqual(watchSnapshot.responses.length, 25, 'watch 遇到 >=20 条快照必须自动分页补齐 25 人');

  // 本机成员连续提交 2 次：第 1 次 add，第 2 次命中本地持久化 docId 映射走 update，不产生重复文档！
  const statsBefore = mock.getStats();
  const sub1 = await cloudRepo.submitResponse(g.id, {
    clientUid: 'cu_me',
    nickname: '我第一次',
    availability: [2, 0, 0, 0, 0, 0]
  });
  assert.strictEqual(sub1.ok, true);
  assert.strictEqual(sub1.responses.length, 26);

  const sub2 = await cloudRepo.submitResponse(g.id, {
    clientUid: 'cu_me',
    nickname: '我第二次修改',
    availability: [2, 2, 2, 2, 2, 2]
  });
  assert.strictEqual(sub2.ok, true);
  assert.strictEqual(sub2.responses.length, 26, '复用 docId 更新，总人数保持 26');
  const statsAfter = mock.getStats();
  assert.strictEqual(statsAfter.addCalls - statsBefore.addCalls, 1, '仅应调用 1 次 add');
  assert.strictEqual(statsAfter.updateCalls - statsBefore.updateCalls, 1, '第 2 次提交应命中缓存 docId 走 update');

  // ---- Part B: 云端运行期间遇单次抖动绝不永久降级销毁 this.db；仅初始化无云环境才切本地 ----
  let transientFail = true;
  const transientWx = {
    cloud: {
      init() {},
      database() {
        return {
          collection() {
            return {
              where() {
                return {
                  limit() { return this; },
                  async get() {
                    if (transientFail) {
                      const err = new Error('network timeout');
                      err.errCode = -501001;
                      throw err;
                    }
                    return { data: [] };
                  }
                };
              }
            };
          }
        };
      }
    }
  };

  const resilientRepo = new repoModule.CloudWatchRepository({
    envId: 'prod-resilient-env',
    wxRef: transientWx,
    storage: repoModule.createMemoryStorage(),
    seedDemo: false
  });
  const firstTry = await resilientRepo.getGatheringByCode('ABC123');
  assert.strictEqual(firstTry, null);
  assert.strictEqual(resilientRepo.degraded, false, '云端单次网络抖动绝不可永久降级到本地');
  assert.strictEqual(resilientRepo.mode, 'cloud');
  assert.ok(resilientRepo.db !== null, '绝不可销毁 this.db');
  const diag = resilientRepo.getCloudDiagnostics();
  assert.strictEqual(diag.mode, 'cloud');
  assert.strictEqual(diag.lastErrorCode, '-501001');
  assert.ok(diag.lastErrorMsg.indexOf('network timeout') !== -1);

  // 网络恢复后下一次操作依然正常连云端
  transientFail = false;
  const secondTry = await resilientRepo.getGatheringByCode('ABC123');
  assert.strictEqual(secondTry, null);
  assert.strictEqual(resilientRepo.degraded, false);

  // 模拟 wx.cloud.init 同步抛错 -> 构造阶段自动平滑切本地，不抛异常
  const initCrashRepo = new repoModule.CloudWatchRepository({
    envId: 'bad-init-env',
    wxRef: {
      cloud: {
        init() { throw new Error('cloud.init failed: invalid env'); }
      }
    },
    storage: repoModule.createMemoryStorage(),
    seedDemo: true
  });
  assert.strictEqual(initCrashRepo.degraded, true);
  assert.strictEqual(initCrashRepo.mode, 'local');
  const afterCrashList = await initCrashRepo.listMyGatherings();
  assert.ok(afterCrashList.length >= 1);
});

// =========================================================================
// 8. 对抗性真机边界测试（Canvas 2D / 纯约时间局 / 云权限拦截 / 涂抹零漂移 / 协同闭环）
// =========================================================================

test('18. utils/poster.js: Canvas 2D 全仿真（手写 arcTo、无 roundRect、150ms 缓冲、纯约时间局、>6人 +X 溢出、长文本截断）', async () => {
  function runMockRender(payload) {
    const ops = [];
    const texts = [];
    const startTs = Date.now();
    let exportDelayMs = 0;

    const mockCtx = {
      font: '500 28px sans-serif',
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      textBaseline: 'alphabetic',
      textAlign: 'left',
      shadowColor: '',
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      setTransform(a, b, c, d, e, f) { ops.push({ fn: 'setTransform', args: [a, b, c, d, e, f] }); },
      save() { ops.push({ fn: 'save' }); },
      restore() { ops.push({ fn: 'restore' }); },
      beginPath() { ops.push({ fn: 'beginPath' }); },
      closePath() { ops.push({ fn: 'closePath' }); },
      moveTo(x, y) { ops.push({ fn: 'moveTo', args: [x, y] }); },
      lineTo(x, y) { ops.push({ fn: 'lineTo', args: [x, y] }); },
      arcTo(x1, y1, x2, y2, r) { ops.push({ fn: 'arcTo', args: [x1, y1, x2, y2, r] }); },
      arc(x, y, r, s, e) { ops.push({ fn: 'arc', args: [x, y, r, s, e] }); },
      clip() { ops.push({ fn: 'clip' }); },
      fill() { ops.push({ fn: 'fill' }); },
      stroke() { ops.push({ fn: 'stroke' }); },
      setLineDash(arr) { ops.push({ fn: 'setLineDash', args: [arr] }); },
      fillRect(x, y, w, h) { ops.push({ fn: 'fillRect', args: [x, y, w, h], fillStyle: this.fillStyle }); },
      createLinearGradient() {
        return { addColorStop() {} };
      },
      measureText(str) {
        const m = /(\d+)px/.exec(this.font);
        const px = m ? parseInt(m[1], 10) : 28;
        let width = 0;
        const chars = Array.from(String(str || ''));
        for (let i = 0; i < chars.length; i++) {
          const code = chars[i].charCodeAt(0);
          width += (code >= 0x20 && code <= 0x7e) ? (px * 0.58) : px;
        }
        return { width };
      },
      fillText(str, x, y) {
        texts.push(String(str));
        ops.push({ fn: 'fillText', text: String(str), x, y });
      }
      // 刻意不提供 ctx.roundRect，验证全版本兼容！
    };

    const mockCanvas = {
      width: 300,
      height: 150,
      getContext(type) {
        assert.strictEqual(type, '2d');
        return mockCtx;
      }
    };

    const prevWx = global.wx;
    global.wx = {
      createSelectorQuery() {
        return {
          in() { return this; },
          select() { return this; },
          fields() { return this; },
          exec(cb) {
            cb([{ node: mockCanvas, width: 750, height: 1200 }]);
          }
        };
      },
      canvasToTempFilePath(opts) {
        exportDelayMs = Date.now() - startTs;
        assert.strictEqual(opts.width, poster.POSTER_WIDTH);
        assert.strictEqual(opts.destWidth, poster.POSTER_WIDTH);
        assert.strictEqual(opts.height, opts.destHeight);
        opts.success({ tempFilePath: 'wxfile://tmp_poster.png' });
      }
    };

    return poster.renderInvitePoster({}, '#invitePosterCanvas', payload)
      .then((res) => {
        global.wx = prevWx;
        return { res, ops, texts, exportDelayMs, mockCanvas };
      })
      .catch((err) => {
        global.wx = prevWx;
        throw err;
      });
  }

  // Case A: >6 人（10人）+ 超长标题 + 超长店名
  const tenPeople = [];
  for (let i = 1; i <= 10; i++) {
    tenPeople.push({ clientUid: 'u_' + i, nickname: '成员大名' + i });
  }
  const caseA = await runMockRender({
    title: '超级无敌长的老朋友周末跨年大聚餐狂欢局一定要来啊',
    monthText: '1月',
    dayText: '2',
    timeTitle: '周六 晚饭',
    timeSub: '18:30 见 · 千万别迟到呀大家一起开吃',
    spotName: '超级无敌长名字的潮汕鲜切牛肉火锅总店旗舰店',
    spotSub: '没人忌口 · 超级无敌长的补充说明文本',
    roomCode: 'K8M2P6',
    attendees: tenPeople,
    attendeeCount: 10
  });

  assert.strictEqual(caseA.res.width, 750);
  assert.ok(caseA.res.height <= poster.MAX_POSTER_HEIGHT);
  assert.ok(caseA.exportDelayMs >= 130, '必须有 150ms 渲染缓冲避免真机白图，实际 ' + caseA.exportDelayMs + 'ms');
  assert.ok(caseA.ops.some((o) => o.fn === 'arcTo'), '必须使用全版本兼容的 arcTo 绘制圆角');
  assert.ok(caseA.ops.some((o) => o.fn === 'setTransform' && o.args[0] === 1 && o.args[3] === 1), '必须锁定 dpr=1');
  assert.ok(
    caseA.ops.some((o) => o.fn === 'fillRect' && o.args[0] === 0 && o.args[1] === 0 && o.args[2] === 750 && o.fillStyle === '#F5F5F7'),
    '必须填充纯色背景防黑底'
  );
  assert.ok(caseA.texts.includes('+5'), '>6人(10人) 必须渲染 +5 溢出圆泡');
  assert.ok(caseA.texts.includes('等10人'));
  assert.ok(caseA.texts.some((t) => t.endsWith('…')), '超长标题/店名必须安全截断并附省略号');
  assert.ok(caseA.texts.every((t) => t.indexOf('undefined') === -1 && t.indexOf('NaN') === -1));

  // Case B: 纯约时间局（无餐厅 spotName = ''）
  const caseB = await runMockRender({
    title: '周六一起打羽毛球',
    monthText: '5月',
    dayText: '3',
    timeTitle: '周六 15:00-17:00',
    timeSub: '15:00 见',
    spotName: '',
    spotSub: '',
    roomCode: 'TIME88',
    attendees: [{ clientUid: 'u1', nickname: '小林' }, { clientUid: 'u2', nickname: '阿杰' }],
    attendeeCount: 2
  });

  assert.ok(caseB.res.height < caseA.res.height, '纯约时间局高度应自动收缩紧凑无空白塌陷');
  assert.ok(caseB.texts.every((t) => t.indexOf('undefined') === -1 && t.indexOf('NaN') === -1));
  assert.ok(caseB.texts.includes('周六 15:00-17:00'));
  assert.ok(caseB.texts.includes('TIME88'));
});

test('19. 纯约时间局（0 家候选餐厅）端到端全链路验证（建局 -> 填档 -> 引擎 -> 锁档 -> 秒级时间戳）', async () => {
  const repo = new repoModule.LocalDemoRepository({
    storage: repoModule.createMemoryStorage(),
    seedDemo: false
  });
  repo.setActiveProfile({ clientUid: 'u_time_host', nickname: '球局发起人' });

  const room = await repo.createGathering({
    title: '周末羽毛球局',
    mode: 'hour',
    dates: ['2026-12-30', '2026-12-31'],
    durationSlots: 2,
    spots: [] // 0 家候选餐厅！
  });
  assert.strictEqual(room.spots.length, 0);

  const sub1 = await repo.submitResponse(room.id, {
    clientUid: 'u_time_host',
    nickname: '球局发起人',
    availability: [0, 0, 0, 0, 0, 2, 2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    spotVotes: {}
  });
  assert.strictEqual(sub1.ok, true);

  const sub2 = await repo.submitResponse(room.id, {
    clientUid: 'u_time_p2',
    nickname: '搭档阿明',
    availability: [0, 0, 0, 0, 0, 2, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    spotVotes: {}
  });
  assert.strictEqual(sub2.ok, true);

  const latest = await repo.getGatheringById(room.id);
  const sched = scheduler.computeSchedule({
    dates: latest.gathering.dates,
    slots: latest.gathering.slots,
    mode: latest.gathering.mode,
    durationSlots: latest.gathering.durationSlots,
    responses: latest.responses
  });
  const spotRank = schulze.rankSpots({ spots: latest.gathering.spots, responses: latest.responses });

  assert.strictEqual(spotRank.totalSpots, 0);
  assert.strictEqual(spotRank.winner, null);
  assert.strictEqual(sched.topWindows[0].fullFreeCount, 2);
  assert.strictEqual(String(sched.topWindows[0].startTime).length, 10);
  assert.strictEqual(sched.topWindows[0].endTime - sched.topWindows[0].startTime, 2 * 3600);

  const lockRes = await repo.lockDecision(room.id, {
    dateKey: sched.topWindows[0].dateKey,
    timeTitle: '周三 14:00-16:00',
    timeSub: '14:00 见',
    startTime: sched.topWindows[0].startTime,
    endTime: sched.topWindows[0].endTime,
    spotId: '',
    spotName: '',
    spotSub: ''
  }, { operatorUid: 'u_time_host' });
  assert.strictEqual(lockRes.ok, true);
  assert.strictEqual(lockRes.gathering.decision.spotName, '');
  assert.strictEqual(String(lockRes.gathering.decision.startTime).length, 10);
});

test('20. CloudWatchRepository: 非发起人云端 -502003 权限拒绝不误降级 & watchGathering onNotFound 保护 & resetDemoData 代理', async () => {
  const gatherings = [
    {
      _id: 'g_cloud_perm',
      _openid: 'ox_real_host',
      code: 'PERM01',
      title: '云端权限局',
      creatorUid: 'ox_real_host',
      creatorName: '真发起人',
      mode: 'meal',
      dates: ['2026-12-30'],
      slots: dateUtils.buildSlotsForMode('meal'),
      durationSlots: 1,
      spots: [],
      status: 'open',
      decision: null,
      createdAt: 1000,
      updatedAt: 1000
    }
  ];

  const wxRef = {
    cloud: {
      init() {},
      database() {
        return {
          collection(name) {
            return {
              where() {
                return {
                  limit() { return this; },
                  skip() { return this; },
                  async get() { return { data: [] }; },
                  watch(h) {
                    Promise.resolve().then(() => h.onChange && h.onChange({ docs: [] }));
                    return { close() {} };
                  }
                };
              },
              doc(id) {
                return {
                  async get() {
                    const doc = name === 'gatherings' ? gatherings.find((x) => x._id === id) : null;
                    if (!doc) throw new Error('document does not exist');
                    return { data: JSON.parse(JSON.stringify(doc)) };
                  },
                  async update() {
                    const err = new Error('errCode: -502003 database permission denied');
                    err.errCode = -502003;
                    throw err;
                  },
                  watch(h) {
                    Promise.resolve().then(() => {
                      const doc = name === 'gatherings' ? gatherings.find((x) => x._id === id) : null;
                      h.onChange && h.onChange({ docs: doc ? [doc] : [] });
                    });
                    return { close() {} };
                  }
                };
              }
            };
          }
        };
      }
    }
  };

  let degradedCalled = false;
  const repo = new repoModule.CloudWatchRepository({
    envId: 'prod-perm-env',
    wxRef,
    storage: repoModule.createMemoryStorage(),
    seedDemo: true,
    onDegrade: () => { degradedCalled = true; }
  });

  // 即使绕过 operatorUid 校验直接打到云端 update 遭遇 -502003，必须优雅返回 FORBIDDEN 且绝不全局降级！
  const permRes = await repo.lockDecision('g_cloud_perm', { timeTitle: '周三 晚饭' }, {});
  assert.strictEqual(permRes.ok, false);
  assert.strictEqual(permRes.code, 'FORBIDDEN');
  assert.strictEqual(repo.degraded, false, '云端写权限拒绝绝不可导致整个 App 降级到本地模式');
  assert.strictEqual(repo.mode, 'cloud');
  assert.strictEqual(degradedCalled, false);

  // watchGathering 查无此局触发 onNotFound（云端）
  const notFoundCloudId = await new Promise((resolve) => {
    const h = repo.watchGathering('g_non_existent', {
      onNotFound: (id) => { h.close(); resolve(id); }
    });
  });
  assert.strictEqual(notFoundCloudId, 'g_non_existent');

  // watchGathering 查无此局触发 onNotFound（本地）
  const localRepo = new repoModule.LocalDemoRepository({
    storage: repoModule.createMemoryStorage(),
    seedDemo: false
  });
  const notFoundLocalId = await new Promise((resolve) => {
    const h = localRepo.watchGathering('local_missing', {
      onNotFound: (id) => { h.close(); resolve(id); }
    });
  });
  assert.strictEqual(notFoundLocalId, 'local_missing');

  // CloudWatchRepository.resetDemoData 代理可用
  assert.strictEqual(typeof repo.resetDemoData, 'function');
  const resetSeed = repo.resetDemoData('2027-06-01');
  assert.strictEqual(resetSeed.gathering.dates[0], '2027-06-01');
});

test('21. pages/fill/fill.js: 滚动后单指滑动涂抹零漂移 + 单指点击不翻倍 + 空取消推荐店自动收起', async () => {
  const localRepo = new repoModule.LocalDemoRepository({
    storage: repoModule.createMemoryStorage(),
    seedDemo: false
  });
  localRepo.setActiveProfile({ clientUid: 'u_paint', nickname: '涂抹测试' });
  const room = await localRepo.createGathering({
    title: '滑动测试局',
    mode: 'meal',
    dates: ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'],
    durationSlots: 1,
    spots: [] // 同时测试纯约时间局取消推荐店
  });

  // 构建 3 行 x 4 列初始布局（y 坐标：row0=[200..260], row1=[270..330], row2=[340..400]）
  // x 坐标：col0=[60..130], col1=[140..210], col2=[220..290], col3=[300..370]
  let currentViewportScrollTop = 0;
  let delayMeasurement = false;
  let pendingMeasureExec = null;

  function buildRectsAtScroll(scrollTop) {
    const rects = [];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 4; c++) {
        rects.push({
          left: 60 + c * 80,
          right: 130 + c * 80,
          top: 200 + r * 70 - scrollTop,
          bottom: 260 + r * 70 - scrollTop
        });
      }
    }
    return rects;
  }

  function applyPathSetData(dataObj, patch) {
    for (const key of Object.keys(patch)) {
      const val = patch[key];
      const m = /^matrixRows\[(\d+)\]\.cells\[(\d+)\]\.state$/.exec(key);
      if (m) {
        dataObj.matrixRows[Number(m[1])].cells[Number(m[2])].state = val;
      } else {
        dataObj[key] = val;
      }
    }
  }

  let capturedPageDef = null;
  const fillPath = path.join(__dirname, '..', 'pages', 'fill', 'fill.js');
  const fillSrc = fs.readFileSync(fillPath, 'utf8');

  const mockWx = {
    createSelectorQuery() {
      return {
        in() { return this; },
        selectAll() { return this; },
        selectViewport() { return this; },
        select() { return this; },
        boundingClientRect() { return this; },
        scrollOffset() { return this; },
        exec(cb) {
          const run = () => cb([
            buildRectsAtScroll(currentViewportScrollTop),
            { scrollTop: currentViewportScrollTop },
            { scrollLeft: 0 }
          ]);
          if (delayMeasurement) {
            pendingMeasureExec = run;
          } else {
            run();
          }
        }
      };
    },
    showToast() {},
    showModal() {},
    navigateBack() {},
    redirectTo() {},
    reLaunch() {}
  };

  vm.runInNewContext(fillSrc, {
    Page(def) { capturedPageDef = def; },
    getApp() {
      return {
        getNavMetrics: () => ({ navTotalHeight: 88, capsuleTop: 50, capsuleHeight: 32, safeBottom: 34 }),
        getModeInfo: () => ({ isCloud: false, isLocal: true }),
        getRepo: () => localRepo,
        triggerLightHaptic: () => {}
      };
    },
    wx: mockWx,
    require(spec) {
      let resolved = path.resolve(path.dirname(fillPath), spec);
      if (!fs.existsSync(resolved) && fs.existsSync(resolved + '.js')) resolved += '.js';
      return require(resolved);
    },
    console, setTimeout, clearTimeout, Date, Math, JSON, Array, Object, String, Number, Boolean, Set, Map, Promise, RegExp, Error, encodeURIComponent, decodeURIComponent
  }, { filename: 'pages/fill/fill.js' });

  const page = Object.assign({}, capturedPageDef);
  page.data = JSON.parse(JSON.stringify(capturedPageDef.data));
  page.setData = function (patch, cb) {
    applyPathSetData(this.data, patch);
    if (typeof cb === 'function') cb();
  };

  page.onLoad({ id: room.id });
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(page._cellRects.length, 12);

  // 1) 模拟页面向下滚动 180px，并且新的异步测量尚未返回（延迟测量中）！
  currentViewportScrollTop = 180;
  delayMeasurement = true;
  page.onPageScroll({ scrollTop: 180 });

  // 滚动 180px 后：row2 (原 340..400) 在屏幕上的真实位置变为 y = 160..220！
  // row0 (原 200..260) 已滚出到 y = 20..80！
  // 手指按下 row2, col1 (flatIndex = col1*3 + row2 = 5)，并向右滑过 col2 (y=185, x=255)、col3 (y=185, x=335)
  page.onCellTouchStart({ currentTarget: { dataset: { row: 2, col: 1, index: 5 } } });
  page.onGridTouchMove({ touches: [{ clientX: 255, clientY: 185 }] }); // 应命中 row2, col2 (flatIndex=8)
  page.onGridTouchMove({ touches: [{ clientX: 335, clientY: 185 }] }); // 应命中 row2, col3 (flatIndex=11)
  page.onGridTouchEnd();

  assert.strictEqual(page._availability[5], 2, '起手格 (row2,col1) 应涂为有空');
  assert.strictEqual(page._availability[8], 2, '滚屏 180px 后横向滑动必须精准命中 (row2,col2)，零漂移！');
  assert.strictEqual(page._availability[11], 2, '滚屏 180px 后横向滑动必须精准命中 (row2,col3)，零漂移！');
  // 确认未错涂到 row0/row1
  assert.strictEqual(page._availability[0], 0);
  assert.strictEqual(page._availability[3], 0);
  assert.strictEqual(page._availability[6], 0);
  assert.strictEqual(page._availability[7], 0);

  // 异步测量回调返回后再次滑动同样精准
  if (pendingMeasureExec) pendingMeasureExec();
  delayMeasurement = false;

  // 2) 单指点击（仅 touchstart + touchend，不移动）绝不翻倍！
  assert.strictEqual(page._availability[0], 0);
  page.onCellTouchStart({ currentTarget: { dataset: { row: 0, col: 0, index: 0 } } });
  page.onGridTouchEnd();
  assert.strictEqual(page._availability[0], 2, '单指点击空态应只翻转一次为 2');

  // 再次单指点击同态格 -> 智能反选擦除归 0
  page.onCellTouchStart({ currentTarget: { dataset: { row: 0, col: 0, index: 0 } } });
  page.onGridTouchEnd();
  assert.strictEqual(page._availability[0], 0, '再点同色格应擦除归 0');

  // 3) 纯约时间局点「+ 搜地点推荐」打开高德选点弹层并取消关闭 -> 列表仍保持干净空态
  assert.strictEqual(page.data.showPlacePicker, false);
  page.onOpenPlacePicker();
  assert.strictEqual(page.data.showPlacePicker, true);
  page.onPlacePickerClose();
  assert.strictEqual(page.data.showPlacePicker, false);
  assert.strictEqual(page.data.spotItems.length, 0, '取消高德搜地点后仍应保持 0 个候选地点');
});

test('22. pages/room & pages/invite: 分享/扫码闭环、云端非发起人权限控制、watcher 双重释放与日历同步秒级时间戳', async () => {
  const localRepo = new repoModule.LocalDemoRepository({
    storage: repoModule.createMemoryStorage(),
    seedDemo: true,
    baseDate: '2026-12-30'
  });

  function loadMiniPage(relPagePath, appMock, wxMock) {
    const absPath = path.join(__dirname, '..', relPagePath);
    const src = fs.readFileSync(absPath, 'utf8');
    let def = null;
    vm.runInNewContext(src, {
      Page(d) { def = d; },
      getApp: () => appMock,
      wx: wxMock,
      getCurrentPages: () => [{}],
      require(spec) {
        let resolved = path.resolve(path.dirname(absPath), spec);
        if (!fs.existsSync(resolved) && fs.existsSync(resolved + '.js')) resolved += '.js';
        return require(resolved);
      },
      console, setTimeout, clearTimeout, Date, Math, JSON, Array, Object, String, Number, Boolean, Set, Map, Promise, RegExp, Error, encodeURIComponent, decodeURIComponent
    }, { filename: relPagePath });

    const inst = Object.assign({}, def);
    inst.data = JSON.parse(JSON.stringify(def.data));
    inst.setData = function (patch, cb) {
      Object.assign(this.data, patch);
      if (typeof cb === 'function') cb();
    };
    return inst;
  }

  // ---- Part A: 模拟云端模式下“新朋友从微信群点开分享卡片 / 小程序码进入 room” ----
  localRepo.setActiveProfile({ clientUid: 'u_new_guest', nickname: '新来朋友' });
  let watchCloseCount = 0;
  const origWatch = localRepo.watchGathering.bind(localRepo);
  const spyRepo = Object.create(localRepo);
  spyRepo.watchGathering = function (gid, cbs) {
    const handle = origWatch(gid, cbs);
    return {
      close() {
        watchCloseCount++;
        handle.close();
      }
    };
  };

  const roomPageCloudGuest = loadMiniPage(
    'pages/room/room.js',
    {
      getNavMetrics: () => ({ navTotalHeight: 88, capsuleTop: 50, capsuleHeight: 32, safeBottom: 34 }),
      getModeInfo: () => ({ isCloud: true, isLocal: false }),
      getRepo: () => spyRepo,
      triggerLightHaptic: () => {}
    },
    { showToast() {}, showModal() {}, navigateTo() {}, reLaunch() {}, stopPullDownRefresh() {} }
  );

  // 通过扫码 scene = LAOYOU 进入房间
  roomPageCloudGuest.onLoad({ scene: demoData.DEMO_ROOM_CODE });
  await roomPageCloudGuest._bootRoom();
  await new Promise((r) => setTimeout(r, 20));

  assert.strictEqual(roomPageCloudGuest.data.gatheringId, demoData.DEMO_GATHERING_ID);
  assert.strictEqual(roomPageCloudGuest.data.canLock, false, '云端非发起人绝不可见/触发锁档权限');
  assert.strictEqual(roomPageCloudGuest.data.hasMyResponse, false);
  assert.ok(roomPageCloudGuest.data.dockSummaryText.startsWith('目前最齐 '), '未填新朋友底部应显示「目前最齐」而非误导性的「已选」');

  const shareInfo = roomPageCloudGuest.onShareAppMessage();
  assert.ok(shareInfo.path.indexOf('id=' + encodeURIComponent(demoData.DEMO_GATHERING_ID)) !== -1);
  assert.ok(shareInfo.path.indexOf('code=' + demoData.DEMO_ROOM_CODE) !== -1);

  // 验证 onHide + onUnload 双重释放 watcher
  roomPageCloudGuest.onHide();
  assert.strictEqual(watchCloseCount, 1);
  await roomPageCloudGuest._bootRoom();
  roomPageCloudGuest.onUnload();
  assert.strictEqual(watchCloseCount, 2);

  // ---- Part B: 邀请卡页通过 code 分享进入 + 同步调用 wx.addPhoneCalendar 传 10 位秒级时间戳 ----
  let calendarCallArgs = null;
  const invitePage = loadMiniPage(
    'pages/invite/invite.js',
    {
      getNavMetrics: () => ({ navTotalHeight: 88, capsuleTop: 50, capsuleHeight: 32, safeBottom: 34, platform: 'ios' }),
      getModeInfo: () => ({ isCloud: false, isLocal: true }),
      getRepo: () => localRepo,
      triggerLightHaptic: () => {}
    },
    {
      addPhoneCalendar(args) {
        calendarCallArgs = args;
        args.success && args.success();
      },
      showToast() {},
      showModal() {},
      setClipboardData() {},
      reLaunch() {}
    }
  );

  // 通过 6 位口令 code 进入已定档的演示局邀请卡
  invitePage.onLoad({ code: demoData.DEMO_LOCKED_ROOM_CODE });
  await new Promise((r) => setTimeout(r, 20));

  assert.strictEqual(invitePage.data.loaded, true);
  assert.strictEqual(invitePage.data.roomCode, demoData.DEMO_LOCKED_ROOM_CODE);
  assert.strictEqual(invitePage.data.spotName, '精酿酒馆');

  // 同步调用 onAddToCalendar -> 当场立即同步调用 wx.addPhoneCalendar（未经过任何微任务/await）
  invitePage.onAddToCalendar();
  assert.ok(calendarCallArgs !== null, '必须在手势同步上下文内直接调用 wx.addPhoneCalendar');
  assert.strictEqual(String(calendarCallArgs.startTime).length, 10, 'startTime 必须是 10 位秒级时间戳');
  assert.strictEqual(String(calendarCallArgs.endTime).length, 10, 'endTime 必须是 10 位秒级时间戳');
  assert.ok(calendarCallArgs.endTime > calendarCallArgs.startTime);
});

// -------------------------------------------------------------------------
// Test 23: deleteGathering 完整闭环（本地删除不复活演示局、监听触发 onNotFound、云端权限拒绝不降级）
// -------------------------------------------------------------------------
test('23. deleteGathering: 本地删光不复活演示局、watcher 通知 onNotFound、云端 -502003 不误降级', async () => {
  const storage = repoModule.createMemoryStorage();
  const localRepo = new repoModule.LocalDemoRepository({ storage, seedDemo: true });

  const initList = await localRepo.listMyGatherings();
  assert.strictEqual(initList.length, 2, '初始应包含进行中与已定档两场演示局');

  let notFoundFired = false;
  const watchHandle = localRepo.watchGathering(initList[0].id, {
    onChange() {},
    onNotFound() { notFoundFired = true; }
  });
  await new Promise((r) => setTimeout(r, 15));

  // 删除全部约局
  for (let i = 0; i < initList.length; i++) {
    const del = await localRepo.deleteGathering(initList[i].id);
    assert.strictEqual(del.ok, true);
  }
  assert.strictEqual(notFoundFired, true, '删除正在监听的约局应触发 onNotFound');
  watchHandle.close();

  const afterList = await localRepo.listMyGatherings();
  assert.strictEqual(afterList.length, 0);

  // 模拟重启小程序重新实例化 LocalDemoRepository：绝不能把删光的演示局重新复活！
  const relaunchedRepo = new repoModule.LocalDemoRepository({ storage, seedDemo: true });
  const afterRelaunch = await relaunchedRepo.listMyGatherings();
  assert.strictEqual(afterRelaunch.length, 0, '用户主动删光全部约局后重启不得自动复活演示局');

  // 云端模式：非发起人删除遭遇 -502003 时返回 FORBIDDEN 且不降级
  const cloudDocs = new Map();
  cloudDocs.set('g_cloud_del', {
    _id: 'g_cloud_del',
    _openid: 'openid_host',
    creatorUid: 'uid_host',
    title: '云端聚餐',
    code: 'DEL999',
    mode: 'meal',
    dates: dateUtils.getUpcomingDates(3),
    slots: dateUtils.buildSlotsForMode('meal'),
    durationSlots: 1,
    spots: [],
    status: 'open',
    createdAt: Date.now(),
    updatedAt: Date.now()
  });

  const mockCloudWx = {
    cloud: {
      init() {},
      database() {
        return {
          collection(name) {
            return {
              doc(id) {
                return {
                  async get() {
                    if (name === envConfig.COLLECTIONS.GATHERINGS && cloudDocs.has(id)) {
                      return { data: cloudDocs.get(id) };
                    }
                    throw new Error('document not exist');
                  },
                  async remove() {
                    if (name === envConfig.COLLECTIONS.GATHERINGS) {
                      const err = new Error('DATABASE_PERMISSION_DENIED');
                      err.errCode = -502003;
                      throw err;
                    }
                  }
                };
              },
              where() {
                return {
                  limit() {
                    return { async get() { return { data: [] }; } };
                  },
                  async get() { return { data: [] }; }
                };
              }
            };
          }
        };
      }
    }
  };

  const cloudRepo = new repoModule.CloudWatchRepository({
    envId: 'cloud-del-test',
    wxRef: mockCloudWx,
    storage: repoModule.createMemoryStorage(),
    seedDemo: false
  });
  const denied = await cloudRepo.deleteGathering('g_cloud_del');
  assert.strictEqual(denied.ok, false);
  assert.strictEqual(denied.code, 'FORBIDDEN');
  assert.strictEqual(cloudRepo.degraded, false, '云端删除遇 -502003 权限拒绝绝不能触发全局降级');
});

// =========================================================================
// 9. v2.0 核心升级单测（高德搜索 / CloudBase pgdoc 轮询 / 完整 CRUD / 零小林残留）
// =========================================================================

test('24. utils/amap.js: 空数组 [] 防崩溃、精简 subAddress、坐标解析、分类参数、内存缓存命中与失败优雅降级', async () => {
  amap.clearSearchCache();

  // 1) asCleanString 拦截高德空数组 [] 等各种坑
  assert.strictEqual(amap.asCleanString([]), '');
  assert.strictEqual(amap.asCleanString([[]]), '');
  assert.strictEqual(amap.asCleanString(null), '');
  assert.strictEqual(amap.asCleanString(undefined), '');
  assert.strictEqual(amap.asCleanString({}), '');
  assert.strictEqual(amap.asCleanString('  红谷滩区  '), '红谷滩区');
  assert.strictEqual(amap.asCleanString(['红谷滩区']), '红谷滩区');

  // 2) parseLocation 校验合法与非法坐标
  assert.deepStrictEqual(amap.parseLocation('115.7923,28.6012'), { longitude: 115.7923, latitude: 28.6012 });
  assert.strictEqual(amap.parseLocation([]), null);
  assert.strictEqual(amap.parseLocation(''), null);
  assert.strictEqual(amap.parseLocation('invalid'), null);
  assert.strictEqual(amap.parseLocation('200.5,30.1'), null);
  assert.strictEqual(amap.parseLocation('115.0,99.0'), null);
  assert.strictEqual(amap.parseLocation('0,0'), null);

  // 3) buildShortSubAddress 精准压缩省市区冗余与商铺铺位号
  assert.strictEqual(
    amap.buildShortSubAddress(
      '江西省南昌市红谷滩区',
      '红谷滩区红谷滩新区南龙蟠街666号融创茂3楼3029B',
      '海底捞火锅(融创茂店)'
    ),
    '红谷滩区 · 南龙蟠街666号融创茂3楼'
  );
  assert.strictEqual(
    amap.buildShortSubAddress('北京市朝阳区', '朝阳区三里屯路19号太古里南区L3层L308', '烧鸟店'),
    '朝阳区 · 三里屯路19号太古里南区L3层'
  );
  assert.strictEqual(amap.buildShortSubAddress([], [], '无址店'), '');
  assert.strictEqual(amap.buildShortSubAddress('上海市静安区', '静安区', '静安寺'), '静安区');
  const veryLong = amap.buildShortSubAddress(
    '广东省深圳市南山区',
    '粤海街道深南大道超级无敌长的一条示范商业大道9999号万象天地购物中心北区',
    '某店'
  );
  assert.ok(Array.from(veryLong).length <= 26, '超长精简地址必须受控截断');

  // 4) 分类 Tabs 与热门城市校验
  assert.strictEqual(amap.CATEGORY_TABS.length, 4);
  assert.strictEqual(amap.CATEGORY_TABS.find((t) => t.key === 'mall').types, '060100|060400|120000');
  assert.strictEqual(amap.CATEGORY_TABS.find((t) => t.key === 'food').types, '050000');
  assert.strictEqual(amap.CATEGORY_TABS.find((t) => t.key === 'fun').types, '080000|110000');
  assert.strictEqual(amap.POPULAR_CITIES.length, 20);
  assert.ok(amap.POPULAR_CITIES.includes('全国') && amap.POPULAR_CITIES.includes('南昌') && amap.POPULAR_CITIES.includes('无锡'));

  // 5) searchPlaces: category='all' 优先 inputtips，不足自动补充 place/text，且妥善清洗 []
  const requestedUrls = [];
  const mockWx = {
    request(opts) {
      requestedUrls.push(opts.url);
      if (opts.url.indexOf('/v3/assistant/inputtips') !== -1) {
        opts.success({
          statusCode: 200,
          data: {
            status: '1',
            tips: [
              // 真实高德脏数据：空字段返回 []
              { id: [], name: '纯热词无地点信息', district: [], address: [], location: [] },
              {
                id: 'B001',
                name: '融创茂',
                district: '江西省南昌市红谷滩区',
                address: [],
                location: '115.7923,28.6012',
                typecode: '060100'
              }
            ]
          }
        });
      } else if (opts.url.indexOf('/v3/place/text') !== -1) {
        opts.success({
          statusCode: 200,
          data: {
            status: '1',
            pois: [
              // 与 inputtips 同名，且带更完整地址，应合并补全而不是重复两条！
              {
                id: 'B001',
                name: '融创茂',
                pname: '江西省',
                cityname: '南昌市',
                adname: '红谷滩区',
                address: '红谷滩区红谷滩新区南龙蟠街666号',
                location: '115.7923,28.6012',
                typecode: '060101'
              },
              {
                id: 'B002',
                name: '海底捞火锅(融创茂店)',
                pname: '江西省',
                cityname: '南昌市',
                adname: '红谷滩区',
                address: '红谷滩区红谷滩新区南龙蟠街666号融创茂3楼3029B',
                location: '115.7925,28.6015',
                typecode: '050117'
              }
            ]
          }
        });
      }
    }
  };

  const resAll = await amap.searchPlaces({ keyword: '融创茂', city: '南昌', category: 'all', wxRef: mockWx });
  assert.strictEqual(resAll.ok, true);
  assert.strictEqual(resAll.fromCache, false);
  assert.strictEqual(requestedUrls.length, 2, 'inputtips 结果少于阈值时自动补充 place/text');
  assert.strictEqual(resAll.items.length, 2, '同名融创茂去重合并、纯热词过滤');
  assert.strictEqual(resAll.items[0].name, '融创茂');
  assert.strictEqual(resAll.items[0].hasCoord, true);
  assert.strictEqual(resAll.items[0].subAddress, '红谷滩区 · 南龙蟠街666号');
  assert.strictEqual(resAll.items[1].subAddress, '红谷滩区 · 南龙蟠街666号融创茂3楼');
  assert.strictEqual(resAll.items[1].category, 'food');

  // 6) 内存缓存命中：完全相同的查询不重复烧额度
  const cachedRes = await amap.searchPlaces({ keyword: '融创茂', city: '南昌', category: 'all', wxRef: mockWx });
  assert.strictEqual(cachedRes.ok, true);
  assert.strictEqual(cachedRes.fromCache, true);
  assert.strictEqual(requestedUrls.length, 2, '命中内存缓存不得再次调用 wx.request');

  // 7) 指定品类 food -> 直接查 place/text 且带 types=050000；城市为全国时不带 city 参数
  const resFood = await amap.searchPlaces({ keyword: '火锅', city: '全国', category: 'food', wxRef: mockWx });
  assert.strictEqual(resFood.ok, true);
  assert.strictEqual(requestedUrls.length, 3);
  assert.ok(requestedUrls[2].indexOf('/v3/place/text') !== -1);
  assert.ok(requestedUrls[2].indexOf('types=050000') !== -1);
  assert.strictEqual(requestedUrls[2].indexOf('city='), -1, '选择全国时不应传 city 参数');

  // 8) 域名未配置 vs 网络超时均优雅降级，绝不抛异常，且不缓存失败结果
  const domainFailWx = {
    request(opts) {
      opts.fail({ errMsg: 'request:fail url not in domain list' });
    }
  };
  const domainFailRes = await amap.searchPlaces({ keyword: '海底捞', city: '上海', category: 'food', wxRef: domainFailWx });
  assert.strictEqual(domainFailRes.ok, false);
  assert.deepStrictEqual(domainFailRes.items, []);
  assert.strictEqual(domainFailRes.error, amap.DOMAIN_ERROR_MSG);

  const timeoutFailWx = {
    request(opts) {
      opts.fail({ errMsg: 'request:fail timeout' });
    }
  };
  const timeoutRes = await amap.searchPlaces({ keyword: '螺蛳粉', city: '青岛', category: 'food', wxRef: timeoutFailWx });
  assert.strictEqual(timeoutRes.ok, false);
  assert.strictEqual(timeoutRes.error, amap.DEFAULT_ERROR_MSG);

  // 恢复网络再搜同一词不会命中错误缓存，且指定城市携带 citylimit=true
  const recoveredRes = await amap.searchPlaces({ keyword: '海底捞', city: '上海', category: 'food', wxRef: mockWx });
  assert.strictEqual(recoveredRes.ok, true);
  assert.strictEqual(recoveredRes.fromCache, false);
  assert.ok(requestedUrls[requestedUrls.length - 1].indexOf('citylimit=true') !== -1, '指定城市搜索应携带 citylimit=true');

  // 9) 免权限 IP 城市自动识别（正常国内城市清洗末尾「市」+ 境外/代理空数组 [] 优雅兜底）
  const ipOkWx = {
    request(opts) {
      assert.ok(opts.url.indexOf('/v3/ip') !== -1);
      opts.success({ statusCode: 200, data: { status: '1', info: 'OK', province: '山东省', city: '青岛市' } });
    }
  };
  const ipOk = await amap.detectCurrentCity({ wxRef: ipOkWx });
  assert.strictEqual(ipOk.ok, true);
  assert.strictEqual(ipOk.city, '青岛');

  const ipEmptyWx = {
    request(opts) {
      opts.success({ statusCode: 200, data: { status: '1', info: 'OK', province: [], city: [] } });
    }
  };
  const ipEmpty = await amap.detectCurrentCity({ wxRef: ipEmptyWx });
  assert.strictEqual(ipEmpty.ok, false);
  assert.strictEqual(ipEmpty.city, '');

  // 10) 城市持久化读写
  const memStore = repoModule.createMemoryStorage();
  assert.strictEqual(amap.getSavedCity(memStore), '全国');
  assert.strictEqual(amap.saveCity('南昌', memStore), '南昌');
  assert.strictEqual(amap.getSavedCity(memStore), '南昌');
  assert.strictEqual(amap.saveCity('', memStore), '全国');
  assert.strictEqual(amap.getSavedCity(memStore), '全国');
});

test('25. CloudWatchRepository: pgdoc watch() 报错无缝切云端轮询双机同步 + orderBy 报错回退客户端排序 + -502003 自动 add 兜底', async () => {
  // 构建共享云端存储，模拟真实 CloudBase PG + pgdoc（watch 抛错、orderBy 抛错）
  const sharedCloud = {
    gatherings: [],
    gathering_responses: []
  };
  let seq = 1;
  let pollReadCount = 0;

  function createPgDocWx(currentOpenId, opts) {
    const cfg = opts || {};
    function filterDocs(name, cond) {
      return (sharedCloud[name] || []).filter((doc) => {
        for (const k of Object.keys(cond || {})) {
          if (doc[k] !== cond[k]) return false;
        }
        return true;
      });
    }
    function buildQuery(name, cond, skipN, limitN, failOnGet) {
      return {
        skip(n) { return buildQuery(name, cond, n, limitN, failOnGet); },
        limit(n) { return buildQuery(name, cond, skipN, n, failOnGet); },
        async get() {
          if (failOnGet) {
            const err = new Error('pgdoc orderBy index missing');
            err.errCode = -502001;
            throw err;
          }
          pollReadCount++;
          const matched = filterDocs(name, cond);
          const sliced = matched.slice(skipN || 0, (skipN || 0) + Math.min(limitN || 20, 20));
          return { data: JSON.parse(JSON.stringify(sliced)) };
        },
        watch(handlers) {
          Promise.resolve().then(() => {
            handlers.onError && handlers.onError(new Error('pgdoc realtime watch is not supported'));
          });
          return { close() {} };
        }
      };
    }

    return {
      cloud: {
        init() {},
        database() {
          return {
            collection(name) {
              return {
                where(cond) { return buildQuery(name, cond, 0, 20, false); },
                orderBy() { return buildQuery(name, {}, 0, 20, Boolean(cfg.failOrderBy)); },
                limit(n) { return buildQuery(name, {}, 0, n, false); },
                async add({ data }) {
                  const _id = name + '_' + (seq++);
                  const doc = Object.assign({ _id, _openid: currentOpenId }, JSON.parse(JSON.stringify(data)));
                  sharedCloud[name].push(doc);
                  return { _id };
                },
                doc(id) {
                  return {
                    async get() {
                      pollReadCount++;
                      const found = (sharedCloud[name] || []).find((d) => d._id === id);
                      if (!found) throw new Error('document does not exist');
                      return { data: JSON.parse(JSON.stringify(found)) };
                    },
                    async update({ data }) {
                      const idx = (sharedCloud[name] || []).findIndex((d) => d._id === id);
                      if (idx === -1) throw new Error('document does not exist');
                      if (sharedCloud[name][idx]._openid && sharedCloud[name][idx]._openid !== currentOpenId) {
                        const err = new Error('DATABASE_PERMISSION_DENIED');
                        err.errCode = -502003;
                        throw err;
                      }
                      sharedCloud[name][idx] = Object.assign({}, sharedCloud[name][idx], JSON.parse(JSON.stringify(data)));
                      return { stats: { updated: 1 } };
                    },
                    async remove() {
                      const idx = (sharedCloud[name] || []).findIndex((d) => d._id === id);
                      if (idx === -1) throw new Error('document does not exist');
                      if (sharedCloud[name][idx]._openid && sharedCloud[name][idx]._openid !== currentOpenId) {
                        const err = new Error('DATABASE_PERMISSION_DENIED');
                        err.errCode = -502003;
                        throw err;
                      }
                      sharedCloud[name].splice(idx, 1);
                      return { stats: { removed: 1 } };
                    },
                    watch(handlers) {
                      Promise.resolve().then(() => {
                        handlers.onError && handlers.onError(new Error('pgdoc realtime watch is not supported'));
                      });
                      return { close() {} };
                    }
                  };
                }
              };
            }
          };
        }
      }
    };
  }

  // Phone A 与 Phone B 各自独立的存储和 Repository 实例，直连同一个模拟 CloudBase PG 云库
  const phoneA = new repoModule.CloudWatchRepository({
    envId: 'isolated-mollusk-d7ea5ei11135eec',
    wxRef: createPgDocWx('openid_phone_A', { failOrderBy: true }),
    storage: repoModule.createMemoryStorage(),
    pollIntervalMs: 35,
    seedDemo: false
  });
  const phoneB = new repoModule.CloudWatchRepository({
    envId: 'isolated-mollusk-d7ea5ei11135eec',
    wxRef: createPgDocWx('openid_phone_B', { failOrderBy: true }),
    storage: repoModule.createMemoryStorage(),
    pollIntervalMs: 35,
    seedDemo: false
  });

  phoneA.setActiveProfile({ nickname: '手机A发起人' });
  phoneB.setActiveProfile({ nickname: '手机B好友' });

  // Phone A 建 2 场局（验证 listMyGatherings 的 orderBy 自动回退 + 客户端按 updatedAt 降序）
  const olderRoom = await phoneA.createGathering({
    title: '较早的约局',
    dates: ['2026-12-30'],
    mode: 'meal'
  });
  await new Promise((r) => setTimeout(r, 10));
  const newerRoom = await phoneA.createGathering({
    title: '周五跨年聚餐',
    dates: ['2026-12-30', '2026-12-31'],
    mode: 'meal',
    requiredParticipants: ['阿杰', '阿敏'],
    spots: [
      {
        id: 'sp_rcm',
        name: '融创茂',
        district: '江西省南昌市红谷滩区',
        address: '南龙蟠街666号',
        subAddress: '红谷滩区 · 南龙蟠街666号',
        latitude: 28.6012,
        longitude: 115.7923,
        category: 'mall'
      }
    ]
  });

  const listed = await phoneA.listMyGatherings();
  assert.strictEqual(listed.length, 2, 'orderBy 报错时必须自动回退无 orderBy 查询');
  assert.strictEqual(listed[0].id, newerRoom.id, '客户端必须按 updatedAt DESC 正确排序');
  assert.strictEqual(listed[1].id, olderRoom.id);
  assert.strictEqual(phoneA.degraded, false, 'orderBy 回退绝不可永久降级到本地');

  // Phone A 开启 watch -> pgdoc watch 报错后自动切云端轮询，不降级！
  const snapshotsA = [];
  const watcherA = phoneA.watchGathering(newerRoom.id, {
    onChange(snap) {
      snapshotsA.push(snap);
    }
  });

  await new Promise((r) => setTimeout(r, 90));
  assert.strictEqual(phoneA.degraded, false, 'pgdoc watch 报错绝不可触发 _degradeToLocal');
  assert.strictEqual(phoneA.mode, 'cloud');
  assert.ok(phoneA.db !== null);
  assert.strictEqual(phoneA.getCloudDiagnostics().watchMode, 'cloud_poll');
  assert.strictEqual(snapshotsA.length, 1, '数据未变时签名去重，不应重复触发 onChange');
  assert.strictEqual(snapshotsA[0].syncMode, 'cloud_poll');
  assert.strictEqual(snapshotsA[0].responses.length, 0);

  // Phone B 输入 6 位口令精准加入，并提交含高德新推荐地点的响应
  const missingCode = await phoneB.getGatheringByCode('NOPE99');
  assert.strictEqual(missingCode, null, '查无此口令返回 null 且不降级');
  assert.strictEqual(phoneB.degraded, false);

  const foundByB = await phoneB.getGatheringByCode(newerRoom.code.toLowerCase());
  assert.ok(foundByB && foundByB.gathering.id === newerRoom.id, '手机 B 必须能通过 6 位口令查到手机 A 云端建的局');
  assert.strictEqual(foundByB.gathering.spots[0].subAddress, '红谷滩区 · 南龙蟠街666号');
  assert.strictEqual(foundByB.gathering.spots[0].latitude, 28.6012);

  const subB = await phoneB.submitResponse(newerRoom.id, {
    nickname: '手机B好友',
    availability: [2, 2, 2, 1, 0, 0],
    spotVotes: { sp_rcm: 2 },
    newSpots: [
      {
        name: '海底捞火锅(融创茂店)',
        district: '江西省南昌市红谷滩区',
        address: '南龙蟠街666号融创茂3楼',
        subAddress: '红谷滩区 · 南龙蟠街666号融创茂3楼',
        latitude: 28.6015,
        longitude: 115.7925,
        category: 'food'
      }
    ]
  });
  assert.strictEqual(subB.ok, true);
  assert.strictEqual(subB.response.newSpots[0].latitude, 28.6015, 'submitResponse 必须完整保留 newSpots 坐标元数据');
  assert.strictEqual(subB.response.newSpots[0].subAddress, '红谷滩区 · 南龙蟠街666号融创茂3楼');

  // 等待 Phone A 轮询捕获 Phone B 的新提交
  await new Promise((r) => setTimeout(r, 90));
  assert.strictEqual(snapshotsA.length, 2, 'Phone A 云端轮询必须自动同步到 Phone B 的新提交');
  assert.strictEqual(snapshotsA[1].syncMode, 'cloud_poll');
  assert.strictEqual(snapshotsA[1].responses.length, 1);
  assert.strictEqual(snapshotsA[1].responses[0].nickname, '手机B好友');
  assert.strictEqual(snapshotsA[1].responses[0].newSpots[0].longitude, 115.7925);

  // 关闭 watcher 后必须严格 clearInterval，不再产生新的云端轮询读请求
  watcherA.close();
  const readsAtClose = pollReadCount;
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(pollReadCount, readsAtClose, 'watcher.close() 后必须停止所有轮询定时器');

  // 模拟 Phone B 遭遇他人旧文档 _id 权限冲突 (-502003) -> 自动 add() 创建本人新文档且不降级
  const foreignDocId = sharedCloud.gathering_responses[0]._id;
  phoneA._saveDocId(newerRoom.id, phoneA.getClientUid(), foreignDocId); // 故意指向 Phone B 的文档触发 -502003
  const conflictRecover = await phoneA.submitResponse(newerRoom.id, {
    nickname: '手机A发起人',
    availability: [2, 2, 2, 2, 2, 2]
  });
  assert.strictEqual(conflictRecover.ok, true, '遇 -502003 权限冲突应自动 add() 建新文档成功');
  assert.strictEqual(phoneA.degraded, false);
  assert.strictEqual(conflictRecover.responses.length, 2);
});

test('26. 完整 CRUD: updateGathering（改标题/日期/多人必到/带坐标地点 + 权限拒绝）与 deleteResponse（撤回填写）', async () => {
  // ---- Part A: LocalDemoRepository ----
  const localRepo = new repoModule.LocalDemoRepository({
    storage: repoModule.createMemoryStorage(),
    seedDemo: false
  });
  localRepo.setActiveProfile({ clientUid: 'u_host_crud', nickname: '罗钟杰' });

  const manyVips = [];
  for (let i = 1; i <= 15; i++) manyVips.push('必到人' + i);
  manyVips.push('必到人1'); // 重复项

  const g = await localRepo.createGathering({
    title: '初始约局',
    mode: 'meal',
    dates: ['2026-12-30', '2026-12-31'],
    durationSlots: 1,
    requiredParticipants: manyVips,
    spots: [
      {
        id: 'sp_a',
        name: '万象城',
        district: '江西省南昌市红谷滩区',
        address: '学府大道388号',
        subAddress: '红谷滩区 · 学府大道388号',
        latitude: 28.6611,
        longitude: 115.8122,
        category: 'mall'
      }
    ]
  });
  assert.strictEqual(g.requiredParticipants.length, 10, '必到人上限必须严格清洗去重至 10 人');
  assert.strictEqual(g.spots[0].latitude, 28.6611);

  // 非发起人修改被拒
  const deniedLocal = await localRepo.updateGathering(g.id, { title: '偷改标题' }, { operatorUid: 'u_intruder' });
  assert.strictEqual(deniedLocal.ok, false);
  assert.strictEqual(deniedLocal.code, 'FORBIDDEN');

  // 发起人修改标题、日期、模式、多人必到、带坐标地点
  const updatedLocal = await localRepo.updateGathering(
    g.id,
    {
      title: '改名后的跨年局',
      mode: 'hour',
      durationSlots: 2,
      dates: ['2027-01-01', '2027-01-02', '2027-01-03'],
      requiredParticipants: ['阿杰', '阿敏', '老周', '阿杰'],
      spots: [
        {
          id: 'sp_b',
          name: '潮汕牛肉火锅',
          district: '广东省深圳市南山区',
          address: '科苑南路2888号',
          subAddress: '南山区 · 科苑南路2888号',
          latitude: 22.5176,
          longitude: 113.9432,
          category: 'food'
        }
      ]
    },
    { operatorUid: 'u_host_crud' }
  );
  assert.strictEqual(updatedLocal.ok, true);
  assert.strictEqual(updatedLocal.gathering.title, '改名后的跨年局');
  assert.strictEqual(updatedLocal.gathering.mode, 'hour');
  assert.strictEqual(updatedLocal.gathering.durationSlots, 2);
  assert.deepStrictEqual(updatedLocal.gathering.dates, ['2027-01-01', '2027-01-02', '2027-01-03']);
  assert.deepStrictEqual(updatedLocal.gathering.requiredParticipants, ['阿杰', '阿敏', '老周']);
  assert.strictEqual(updatedLocal.gathering.spots[0].subAddress, '南山区 · 科苑南路2888号');
  assert.strictEqual(updatedLocal.gathering.spots[0].longitude, 113.9432);

  // 提交填写并撤回 deleteResponse
  await localRepo.submitResponse(g.id, { clientUid: 'u_host_crud', nickname: '罗钟杰', availability: [2, 2] });
  await localRepo.submitResponse(g.id, { clientUid: 'u_p2', nickname: '朋友乙', availability: [2, 2] });

  const delRespLocal = await localRepo.deleteResponse(g.id, 'u_p2');
  assert.strictEqual(delRespLocal.ok, true);
  assert.strictEqual(delRespLocal.responses.length, 1);
  assert.strictEqual(delRespLocal.responses[0].clientUid, 'u_host_crud');

  const delMissing = await localRepo.deleteResponse(g.id, 'u_p2');
  assert.strictEqual(delMissing.ok, false);
  assert.strictEqual(delMissing.code, 'RESPONSE_NOT_FOUND');

  // 锁局后禁止撤回
  await localRepo.lockDecision(g.id, { timeTitle: '周五 18:00' }, { operatorUid: 'u_host_crud' });
  const delLocked = await localRepo.deleteResponse(g.id, 'u_host_crud');
  assert.strictEqual(delLocked.ok, false);
  assert.strictEqual(delLocked.code, 'ROOM_LOCKED');

  // ---- Part B: CloudWatchRepository updateGathering + deleteResponse + -502003 不降级 ----
  const cloudStore = { gatherings: [], gathering_responses: [] };
  let cloudSeq = 1;
  function makeCloudWx(openId) {
    return {
      cloud: {
        init() {},
        database() {
          return {
            collection(name) {
              return {
                where(cond) {
                  return {
                    skip() { return this; },
                    limit() { return this; },
                    async get() {
                      const rows = cloudStore[name].filter((d) => Object.keys(cond).every((k) => d[k] === cond[k]));
                      return { data: JSON.parse(JSON.stringify(rows)) };
                    }
                  };
                },
                async add({ data }) {
                  const _id = name + '_c_' + (cloudSeq++);
                  cloudStore[name].push(Object.assign({ _id, _openid: openId }, JSON.parse(JSON.stringify(data))));
                  return { _id };
                },
                doc(id) {
                  return {
                    async get() {
                      const found = cloudStore[name].find((d) => d._id === id);
                      if (!found) throw new Error('not found');
                      return { data: JSON.parse(JSON.stringify(found)) };
                    },
                    async update({ data }) {
                      const idx = cloudStore[name].findIndex((d) => d._id === id);
                      if (idx === -1) throw new Error('not found');
                      if (cloudStore[name][idx]._openid !== openId) {
                        const err = new Error('DATABASE_PERMISSION_DENIED');
                        err.errCode = -502003;
                        throw err;
                      }
                      cloudStore[name][idx] = Object.assign({}, cloudStore[name][idx], JSON.parse(JSON.stringify(data)));
                      return { stats: { updated: 1 } };
                    },
                    async remove() {
                      const idx = cloudStore[name].findIndex((d) => d._id === id);
                      if (idx === -1) throw new Error('not found');
                      if (cloudStore[name][idx]._openid !== openId) {
                        const err = new Error('DATABASE_PERMISSION_DENIED');
                        err.errCode = -502003;
                        throw err;
                      }
                      cloudStore[name].splice(idx, 1);
                      return { stats: { removed: 1 } };
                    }
                  };
                }
              };
            }
          };
        }
      }
    };
  }

  const hostCloud = new repoModule.CloudWatchRepository({
    envId: 'prod-crud-env',
    wxRef: makeCloudWx('ox_host'),
    storage: repoModule.createMemoryStorage(),
    seedDemo: false
  });
  const guestCloud = new repoModule.CloudWatchRepository({
    envId: 'prod-crud-env',
    wxRef: makeCloudWx('ox_guest'),
    storage: repoModule.createMemoryStorage(),
    seedDemo: false
  });

  const cg = await hostCloud.createGathering({
    title: '云端局原名',
    mode: 'meal',
    dates: ['2026-12-30'],
    requiredParticipants: ['甲']
  });

  // 发起人云端编辑成功
  const cUpd = await hostCloud.updateGathering(cg.id, {
    title: '云端局新名',
    requiredParticipants: ['甲', '乙', '丙'],
    spots: [{ name: '太古里', subAddress: '朝阳区 · 三里屯路19号', latitude: 39.935, longitude: 116.455, category: 'mall' }]
  });
  assert.strictEqual(cUpd.ok, true);
  assert.strictEqual(cUpd.gathering.title, '云端局新名');
  assert.deepStrictEqual(cUpd.gathering.requiredParticipants, ['甲', '乙', '丙']);
  assert.strictEqual(cUpd.gathering.spots[0].latitude, 39.935);

  // 非发起人云端强改触发 -502003 -> FORBIDDEN 且绝不降级
  const guestUpd = await guestCloud.updateGathering(cg.id, { title: '非法修改' });
  assert.strictEqual(guestUpd.ok, false);
  assert.strictEqual(guestUpd.code, 'FORBIDDEN');
  assert.strictEqual(guestCloud.degraded, false);

  // 访客提交后撤回本人填写 + 清理 docId 缓存
  const guestSub = await guestCloud.submitResponse(cg.id, { nickname: '访客小王', availability: [2, 2, 0] });
  assert.strictEqual(guestSub.ok, true);
  assert.ok(guestCloud._getCachedDocId(cg.id, guestCloud.getClientUid()));

  // 发起人尝试删访客文档遭遇 -502003 -> FORBIDDEN 且不降级
  const hostDelGuest = await hostCloud.deleteResponse(cg.id, guestCloud.getClientUid());
  assert.strictEqual(hostDelGuest.ok, false);
  assert.strictEqual(hostDelGuest.code, 'FORBIDDEN');
  assert.strictEqual(hostCloud.degraded, false);

  // 访客本人撤回成功，docId 缓存同步清空
  const guestWithdraw = await guestCloud.deleteResponse(cg.id);
  assert.strictEqual(guestWithdraw.ok, true);
  assert.strictEqual(guestWithdraw.responses.length, 0);
  assert.strictEqual(guestCloud._getCachedDocId(cg.id, guestCloud.getClientUid()), '');
});

test('27. BUG-02 & BUG-06: 全新设备零「小林」残留、hasSetNickname 持久化与遗留演示局自动清除', async () => {
  // 静态检查 repository.js 不含硬编码 "小林" 或 "u_demo_lin"
  const repoSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'repository.js'), 'utf8');
  const repoCodeOnly = repoSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.strictEqual(repoCodeOnly.indexOf('小林'), -1, 'repository.js 绝不可硬编码小林');
  assert.strictEqual(repoCodeOnly.indexOf('u_demo_lin'), -1, 'repository.js 绝不可硬编码 u_demo_lin');

  // 1) 全新设备本地模式：无昵称、无演示局、非 demo clientUid
  const freshStorage = repoModule.createMemoryStorage();
  // 预先模拟遗留旧演示局在本地缓存中，验证默认 createRepository 自动清零
  freshStorage.set(envConfig.STORAGE_KEYS.LOCAL_GATHERINGS, {
    demo_gathering_weekend_6: { id: 'demo_gathering_weekend_6', title: '周末 6 人聚餐', isDemo: true },
    demo_gathering_friday_drinks: { id: 'demo_gathering_friday_drinks', title: '周五下班小酌', isDemo: true }
  });

  const repo1 = repoModule.createRepository({ envId: '', storage: freshStorage });
  const initProfile = repo1.getActiveProfile();
  assert.strictEqual(initProfile.nickname, '', '新设备默认昵称必须为空字符串，绝不是小林');
  assert.strictEqual(initProfile.hasSetNickname, false);
  assert.strictEqual(repo1.hasUserSetNickname(), false);
  assert.ok(initProfile.clientUid && !/^(demo_u_|u_demo_)/.test(initProfile.clientUid));

  const initList = await repo1.listMyGatherings();
  assert.strictEqual(initList.length, 0, '默认 createRepository 必须自动清理旧演示局');

  // 2) 设置昵称和头像色后持久化，重启重建实例依然记住
  const saved = repo1.setActiveProfile({ nickname: '罗钟杰', avatarColor: '#277844' });
  assert.strictEqual(saved.nickname, '罗钟杰');
  assert.strictEqual(saved.hasSetNickname, true);
  assert.strictEqual(saved.avatarColor, '#277844');
  assert.strictEqual(repo1.hasUserSetNickname(), true);

  const repo2 = repoModule.createRepository({ envId: '', storage: freshStorage });
  const persisted = repo2.getActiveProfile();
  assert.strictEqual(persisted.clientUid, initProfile.clientUid, '重启后设备 clientUid 必须一致');
  assert.strictEqual(persisted.nickname, '罗钟杰');
  assert.strictEqual(persisted.hasSetNickname, true);
  assert.strictEqual(persisted.avatarColor, '#277844');
  assert.strictEqual(repo2.hasUserSetNickname(), true);

  // 3) 支持清空昵称重填
  const cleared = repo2.setActiveProfile({ nickname: '' });
  assert.strictEqual(cleared.nickname, '');
  assert.strictEqual(cleared.hasSetNickname, false);
  assert.strictEqual(repo2.hasUserSetNickname(), false);

  // 4) 全新设备云端模式同样遵守零小林与全局持久化规范
  const cloudStorage = repoModule.createMemoryStorage();
  const cloudRepo = new repoModule.CloudWatchRepository({
    envId: 'isolated-mollusk-d7ea5ei11135eec',
    wxRef: {
      cloud: {
        init() {},
        database() {
          return { collection() { return {}; } };
        }
      }
    },
    storage: cloudStorage,
    seedDemo: false
  });
  const cp0 = cloudRepo.getActiveProfile();
  assert.strictEqual(cp0.nickname, '');
  assert.strictEqual(cp0.hasSetNickname, false);
  assert.strictEqual(cloudRepo.hasUserSetNickname(), false);
  cloudRepo.setActiveProfile({ nickname: '阿杰', avatarColor: '#66499E' });
  assert.strictEqual(cloudRepo.hasUserSetNickname(), true);
  assert.strictEqual(cloudRepo.getActiveProfile().nickname, '阿杰');
});

test('28. utils/date.js 实时动态 1 个月日历计算（跨年、月末截齐、闰年、周一至周日对齐与跨周标题防歧义）', () => {
  const ui = require('../utils/ui');

  // 1) 跨年整月：2026-12-30 -> 2027-01-30（共 32 天）
  const crossYear = dateUtils.getUpcomingMonthDates('2026-12-30');
  assert.strictEqual(crossYear[0], '2026-12-30');
  assert.strictEqual(crossYear[crossYear.length - 1], '2027-01-30');
  assert.strictEqual(crossYear.length, 32);

  // 2) 非闰年月末截齐：2026-01-31 -> 2026-02-28（绝不溢出到 3 月）
  const janNonLeap = dateUtils.getUpcomingMonthDates('2026-01-31');
  assert.strictEqual(janNonLeap[0], '2026-01-31');
  assert.strictEqual(janNonLeap[janNonLeap.length - 1], '2026-02-28');
  assert.strictEqual(janNonLeap.length, 29);

  // 3) 闰年月末截齐：2024-01-31 -> 2024-02-29
  const janLeap = dateUtils.getUpcomingMonthDates('2024-01-31');
  assert.strictEqual(janLeap[0], '2024-01-31');
  assert.strictEqual(janLeap[janLeap.length - 1], '2024-02-29');
  assert.strictEqual(janLeap.length, 30);

  // 4) 实时当前系统时间（不传参）
  const liveMonth = dateUtils.getUpcomingMonthDates();
  const realToday = dateUtils.formatDateKey(new Date());
  assert.strictEqual(liveMonth[0], realToday, '不传参必须实时从当前系统今天开始');
  assert.ok(liveMonth.length >= 29 && liveMonth.length <= 32, '动态 1 个月天数必须在 29..32 之间');

  // 5) Apple Calendar 7 列周一至周日分组（含跨年月份标注）
  const items = crossYear.map((k) => ({ key: k, selected: false }));
  const sections = dateUtils.buildCalendarMonthSections(items);
  assert.strictEqual(sections.length, 2);
  assert.strictEqual(sections[0].monthLabel, '12月');
  assert.strictEqual(sections[1].monthLabel, '2027年1月');
  // 2026-12-30 是周三（monIndex=2），前应补 2 个空白格
  assert.strictEqual(sections[0].cells[0].isPad, true);
  assert.strictEqual(sections[0].cells[1].isPad, true);
  assert.strictEqual(sections[0].cells[2].isPad, false);
  assert.strictEqual(sections[0].cells[2].dayNum, 30);

  // 6) 跨周/跨月标题自动带具体月日防重复星期歧义
  assert.strictEqual(ui.shouldIncludeDateInTitle(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']), false);
  assert.strictEqual(ui.shouldIncludeDateInTitle(['2027-01-02', '2027-01-16']), true);
  const hMulti = ui.formatWindowHuman(
    { dateKey: '2027-01-16', startSlot: { key: 'dinner', label: '晚上', startHour: 18, endHour: 21 } },
    'meal',
    { includeDate: true }
  );
  assert.strictEqual(hMulti.title, '1/16 周六 晚上');
});

test('29. CloudWatchRepository 遇 -501000 Environment not found 自动回退无参 database() 与默认绑定环境重连', async () => {
  // 场景 A：显式 database({ env }) 报 -501000，无参 database() 立即恢复成功
  const initCallsA = [];
  const dbCallsA = [];
  const mockWxA = {
    cloud: {
      init(opts) {
        initCallsA.push(opts || {});
      },
      database(opts) {
        dbCallsA.push(opts || null);
        const failMode = Boolean(opts && opts.env);
        return {
          collection() {
            return {
              async add({ data }) {
                if (failMode) {
                  const err = new Error('Environment not found');
                  err.errCode = -501000;
                  throw err;
                }
                return { _id: 'g_recovered_stage1', data };
              }
            };
          }
        };
      }
    }
  };

  const repoA = new repoModule.CloudWatchRepository({
    envId: 'isolated-mollusk-d7ea5ei11135eec',
    wxRef: mockWxA,
    storage: repoModule.createMemoryStorage(),
    seedDemo: false
  });
  const createdA = await repoA.createGathering({
    title: '阶段1自动恢复',
    dates: ['2026-12-31'],
    mode: 'meal'
  });
  assert.strictEqual(createdA.id, 'g_recovered_stage1');
  assert.strictEqual(dbCallsA.length, 2, '应先尝试 database({env}) 再自动回退无参 database()');
  assert.strictEqual(dbCallsA[1], null);
  assert.strictEqual(repoA.getCloudDiagnostics().lastErrorCode, '', '恢复成功后应清空旧错误码');

  // 场景 B：前两阶段均报 -501000，自动切换默认绑定环境 init({ traceUser: true }) + database() 后成功
  const initCallsB = [];
  let useDefaultEnvOk = false;
  const mockWxB = {
    cloud: {
      init(opts) {
        initCallsB.push(opts || {});
        if (!opts || !opts.env) {
          useDefaultEnvOk = true;
        }
      },
      database() {
        const okNow = useDefaultEnvOk;
        return {
          collection() {
            return {
              async add() {
                if (!okNow) {
                  const err = new Error('[-501000] Environment not found');
                  err.errCode = -501000;
                  throw err;
                }
                return { _id: 'g_recovered_stage2' };
              }
            };
          }
        };
      }
    }
  };

  const repoB = new repoModule.CloudWatchRepository({
    envId: 'isolated-mollusk-d7ea5ei11135eec',
    wxRef: mockWxB,
    storage: repoModule.createMemoryStorage(),
    seedDemo: false
  });
  const createdB = await repoB.createGathering({
    title: '阶段2默认环境恢复',
    dates: ['2026-12-31'],
    mode: 'meal'
  });
  assert.strictEqual(createdB.id, 'g_recovered_stage2');
  assert.strictEqual(initCallsB.length, 2);
  assert.strictEqual(initCallsB[1].env, undefined, '阶段2应以默认绑定环境重新 init');

  // 场景 C：所有阶段均报 -501000 时有界终止（绝不死循环）并透出清晰错误
  let attemptCountC = 0;
  const mockWxC = {
    cloud: {
      init() {},
      database() {
        return {
          collection() {
            return {
              async add() {
                attemptCountC++;
                const err = new Error('Environment not found');
                err.errCode = -501000;
                throw err;
              }
            };
          }
        };
      }
    }
  };
  const repoC = new repoModule.CloudWatchRepository({
    envId: 'isolated-mollusk-d7ea5ei11135eec',
    wxRef: mockWxC,
    storage: repoModule.createMemoryStorage(),
    seedDemo: false
  });
  let threwC = false;
  try {
    await repoC.createGathering({ title: '有界失败测试', dates: ['2026-12-31'], mode: 'meal' });
  } catch (e) {
    threwC = true;
    assert.strictEqual(repoModule.isCloudInvalidEnvError(e), true);
  }
  assert.strictEqual(threwC, true);
  assert.strictEqual(attemptCountC, 3, '最多尝试 3 次（显式 env / 无参 db / 默认 env），绝不死循环');
});

test('30. CloudBase 真机语义：lockDecision/unlockDecision/submitResponse 使用 db.command.set 替换 null 与清旧票 + doc.set 兜底', async () => {
  // 严格仿真真实微信云开发 MongoDB/pgdoc 语义：
  // 1) update 传入普通对象到 decision: null 时必抛 Cannot create field ... in element {decision: null}
  // 2) update 传入普通对象到 spotVotes/vetoReasons 时只做浅合并而不删旧键；传入 _.set(val) 时整值替换！
  const SET_TAG = '__WX_CMD_SET__';
  const dbStore = { gatherings: {}, gathering_responses: {} };
  let forceUpdateFailOnLock = false;
  let setFallbackCalls = 0;

  function applyRealCloudUpdate(colName, targetDoc, patch) {
    Object.keys(patch).forEach((k) => {
      const val = patch[k];
      if (val && typeof val === 'object' && val[SET_TAG] === true) {
        targetDoc[k] = val.value === null ? null : JSON.parse(JSON.stringify(val.value));
        return;
      }
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        if (targetDoc[k] === null) {
          const err = new Error("Cannot create field 'dateKey' in element {" + k + ': null}');
          err.errCode = -502001;
          throw err;
        }
        // 真实云开发默认合并普通对象，不删除旧键
        targetDoc[k] = Object.assign({}, targetDoc[k] || {}, JSON.parse(JSON.stringify(val)));
        return;
      }
      targetDoc[k] = val;
    });
  }

  const mockWxStrict = {
    cloud: {
      init() {},
      database() {
        return {
          command: {
            set(value) {
              return { [SET_TAG]: true, value };
            }
          },
          collection(colName) {
            const store = dbStore[colName];
            return {
              async add({ data }) {
                // add() 绝不能收到 db.command.set 包装对象
                Object.keys(data).forEach((k) => {
                  assert.ok(!(data[k] && data[k][SET_TAG]), 'add() 不允许传入 db.command.set 包装对象: ' + k);
                });
                const id = colName + '_' + (Object.keys(store).length + 1);
                store[id] = Object.assign({ _id: id, _openid: 'oid_host' }, JSON.parse(JSON.stringify(data)));
                return { _id: id };
              },
              doc(id) {
                return {
                  async get() {
                    if (!store[id]) throw new Error('not found');
                    return { data: JSON.parse(JSON.stringify(store[id])) };
                  },
                  async update({ data }) {
                    if (colName === 'gatherings' && data.status === 'locked' && forceUpdateFailOnLock) {
                      const err = new Error('pgdoc update unsupported');
                      err.errCode = -502001;
                      throw err;
                    }
                    applyRealCloudUpdate(colName, store[id], data);
                    return { stats: { updated: 1 } };
                  },
                  async set({ data }) {
                    setFallbackCalls++;
                    assert.strictEqual(data._id, undefined, 'doc.set 不能包含保留字段 _id');
                    assert.strictEqual(data._openid, undefined, 'doc.set 不能包含保留字段 _openid');
                    store[id] = Object.assign({ _id: id, _openid: store[id]._openid }, JSON.parse(JSON.stringify(data)));
                    return { stats: { updated: 1 } };
                  },
                  async remove() {
                    delete store[id];
                    return { stats: { removed: 1 } };
                  }
                };
              },
              where(cond) {
                return {
                  limit() { return this; },
                  async get() {
                    const arr = Object.values(store).filter((doc) =>
                      Object.keys(cond).every((k) => doc[k] === cond[k])
                    );
                    return { data: JSON.parse(JSON.stringify(arr)) };
                  }
                };
              }
            };
          }
        };
      }
    }
  };

  const repo = new repoModule.CloudWatchRepository({
    envId: 'isolated-mollusk-d7ea5ei11135eec',
    wxRef: mockWxStrict,
    storage: repoModule.createMemoryStorage(),
    seedDemo: false
  });
  repo.setActiveProfile({ nickname: '罗钟杰' });

  // 1) 创建房间（初始 decision: null）
  const g = await repo.createGathering({
    title: '元旦小聚',
    dates: ['2026-12-31'],
    mode: 'meal',
    spots: [{ id: 's1', name: '融创茂' }, { id: 's2', name: '万象城' }]
  });
  assert.strictEqual(dbStore.gatherings[g.id].decision, null);

  // 2) 首次填档投 s1=2、s2=-1(太远)，再改档撤掉 s2 投票 -> 必须彻底清除旧键 s2
  await repo.submitResponse(g.id, {
    availability: [2, 0, 0],
    spotVotes: { s1: 2, s2: -1 },
    vetoReasons: { s2: '太远' }
  });
  const afterEdit = await repo.submitResponse(g.id, {
    availability: [2, 2, 0],
    spotVotes: { s1: 2 },
    vetoReasons: {}
  });
  assert.strictEqual(afterEdit.ok, true);
  assert.deepStrictEqual(afterEdit.responses[0].spotVotes, { s1: 2 }, '改档取消的地点投票必须从云端彻底清除');
  assert.deepStrictEqual(afterEdit.responses[0].vetoReasons, {}, '改档取消的排雷理由必须从云端彻底清除');

  // 3) 拍板锁定：原 decision 为 null，借助 db.command.set() 一次成功绝不报 Cannot create field
  const lockRes = await repo.lockDecision(g.id, {
    dateKey: '2026-12-31',
    timeTitle: '周四 晚上',
    spotId: 's1',
    spotName: '融创茂'
  });
  assert.strictEqual(lockRes.ok, true, 'lockDecision 必须成功覆盖原 decision: null');
  assert.strictEqual(dbStore.gatherings[g.id].status, 'locked');
  assert.strictEqual(dbStore.gatherings[g.id].decision.spotName, '融创茂');

  // 4) 解锁重开 -> 再次拍板（开启 update 失败兜底测试 -> 自动走 doc.set 成功）
  const unlockRes = await repo.unlockDecision(g.id);
  assert.strictEqual(unlockRes.ok, true);
  assert.strictEqual(dbStore.gatherings[g.id].decision, null);

  forceUpdateFailOnLock = true;
  const lockRes2 = await repo.lockDecision(g.id, {
    dateKey: '2026-12-31',
    timeTitle: '周四 下午',
    spotId: 's2',
    spotName: '万象城'
  });
  assert.strictEqual(lockRes2.ok, true, 'update 遇 pgdoc 异常时 doc.set 兜底必须成功');
  assert.strictEqual(setFallbackCalls, 1);
  assert.strictEqual(dbStore.gatherings[g.id].decision.spotName, '万象城');
});

// =========================================================================
// 执行全部测试
// =========================================================================

async function runAll() {
  let passed = 0;
  let failed = 0;
  const startAll = Date.now();

  console.log('============================================================');
  console.log(' 聚会协同小程序核心引擎 & 双模数据层自动化单元测试');
  console.log('============================================================');

  for (let i = 0; i < tests.length; i++) {
    const t = tests[i];
    const t0 = Date.now();
    try {
      await t.fn();
      passed++;
      console.log('  [PASS] ' + t.name + ' (' + (Date.now() - t0) + 'ms)');
    } catch (err) {
      failed++;
      console.error('  [FAIL] ' + t.name);
      console.error('        ', err && err.stack ? err.stack : err);
    }
  }

  console.log('------------------------------------------------------------');
  console.log(
    ' 总计: ' + tests.length + ' | 通过: ' + passed + ' | 失败: ' + failed + ' | 耗时: ' + (Date.now() - startAll) + 'ms'
  );
  console.log('============================================================');

  if (failed > 0) {
    process.exitCode = 1;
  }
}

runAll().catch((err) => {
  console.error('测试运行器发生未捕获异常:', err);
  process.exitCode = 1;
});
