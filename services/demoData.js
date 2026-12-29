/**
 * 初始演示局数据工厂 & 聚餐常用快捷标签池
 * 日期全部基于当前时间动态生成，永不过期
 * 严格 CommonJS，零外部依赖
 */

const dateUtils = require('../utils/date');

const DEMO_GATHERING_ID = 'demo_gathering_weekend_6';
const DEMO_ROOM_CODE = 'LAOYOU';

const DEMO_LOCKED_GATHERING_ID = 'demo_gathering_friday_drinks';
const DEMO_LOCKED_ROOM_CODE = 'K8M2P6';

const AVATAR_COLORS = [
  '#2B66B3',
  '#277844',
  '#996420',
  '#66499E',
  '#A8445E',
  '#2B6F7D',
  '#3D5A80',
  '#52B788'
];

const VETO_REASON_PRESETS = [
  '太远',
  '忌口',
  '预算高',
  '去过了'
];

const SPOT_TAG_PRESETS = [
  '火锅',
  '粤菜',
  '烤肉',
  '日料',
  '川湘菜',
  '江浙菜',
  '西餐',
  '小酒馆'
];

const GATHERING_TITLE_PRESETS = [
  '周末 6 人聚餐',
  '周五下班小酌',
  '老友搓一顿',
  '部门聚餐',
  '生日饭局'
];

const DEMO_SWITCHABLE_PERSONAS = [
  {
    clientUid: 'demo_u_xiaolin',
    nickname: '小林（待填）',
    cleanNickname: '小林',
    avatarColor: '#2B66B3',
    role: '待填第 6 位'
  },
  {
    clientUid: 'demo_u_ajie',
    nickname: '阿杰',
    cleanNickname: '阿杰',
    avatarColor: '#66499E',
    role: '发起人 · 必须到'
  },
  {
    clientUid: 'demo_u_chenxi',
    nickname: '阿陈',
    cleanNickname: '阿陈',
    avatarColor: '#277844',
    role: '已填 · 不吃辣'
  },
  {
    clientUid: 'demo_u_laozhou',
    nickname: '老周',
    cleanNickname: '老周',
    avatarColor: '#996420',
    role: '已填 · 海鲜过敏'
  },
  {
    clientUid: 'demo_u_mimi',
    nickname: '唐唐',
    cleanNickname: '唐唐',
    avatarColor: '#A8445E',
    role: '已填 · 不吃辣'
  },
  {
    clientUid: 'demo_u_dafei',
    nickname: '小方',
    cleanNickname: '小方',
    avatarColor: '#2B6F7D',
    role: '已填'
  }
];

/**
 * 动态生成“周末 6 人聚餐”进行中演示局与 5 份已填响应（留出第 6 位待填体验）
 * @param {Date|string|number} [baseDate] 可选基准日期（默认今天）
 * @returns {{ gathering: object, responses: object[], pendingPersona: object }}
 */
function buildDemoSeed(baseDate) {
  const now = Date.now();
  const dates = dateUtils.getUpcomingDates(4, baseDate);
  const mode = 'meal';
  const slots = dateUtils.buildSlotsForMode(mode);

  const spots = [
    {
      id: 'spot_beef_hotpot',
      name: '潮汕牛肉火锅',
      tag: '火锅',
      note: '清汤鲜切，不辣大家都方便',
      createdBy: '阿杰',
      createdAt: now - 3600 * 1000 * 5
    },
    {
      id: 'spot_yakitori',
      name: '顺德粤菜',
      tag: '粤菜',
      note: '口味清爽，适合聚餐聊天',
      createdBy: '阿陈',
      createdAt: now - 3600 * 1000 * 4
    },
    {
      id: 'spot_sichuan_hotpot',
      name: '川味老火锅',
      tag: '火锅',
      note: '红油九宫格毛肚鹅肠',
      createdBy: '小方',
      createdAt: now - 3600 * 1000 * 3
    },
    {
      id: 'spot_canton_seafood',
      name: '粤式海鲜排档',
      tag: '粤菜',
      note: '避风塘炒蟹与煲仔饭',
      createdBy: '老周',
      createdAt: now - 3600 * 1000 * 2
    }
  ];

  const gathering = {
    id: DEMO_GATHERING_ID,
    _id: DEMO_GATHERING_ID,
    code: DEMO_ROOM_CODE,
    title: '周末 6 人聚餐',
    description: '',
    creatorUid: 'demo_u_ajie',
    creatorName: '阿杰',
    mode,
    dates,
    slots,
    durationSlots: 1,
    expectedParticipants: 6,
    requiredParticipants: ['阿杰'],
    spots,
    status: 'open',
    decision: null,
    isDemo: true,
    createdAt: now - 3600 * 1000 * 6,
    updatedAt: now - 1000 * 60 * 15
  };

  // 4 天 x 3 餐段 = 12 格：[D0午, D0茶, D0晚,  D1午, D1茶, D1晚,  D2午, D2茶, D2晚,  D3午, D3茶, D3晚]
  const responses = [
    {
      _id: 'demo_resp_ajie',
      gatheringId: DEMO_GATHERING_ID,
      clientUid: 'demo_u_ajie',
      nickname: '阿杰',
      avatarColor: '#66499E',
      availability: [0, 1, 0, 1, 1, 2, 2, 1, 2, 2, 0, 1],
      spotVotes: {
        spot_beef_hotpot: 2,
        spot_yakitori: 2,
        spot_sichuan_hotpot: 2,
        spot_canton_seafood: 1
      },
      vetoReasons: {},
      newSpots: [],
      createdAt: now - 3600 * 1000 * 5,
      updatedAt: now - 3600 * 1000 * 5
    },
    {
      _id: 'demo_resp_chenxi',
      gatheringId: DEMO_GATHERING_ID,
      clientUid: 'demo_u_chenxi',
      nickname: '阿陈',
      avatarColor: '#277844',
      availability: [1, 0, 2, 2, 1, 2, 2, 2, 2, 1, 1, 0],
      spotVotes: {
        spot_beef_hotpot: 2,
        spot_yakitori: 2,
        spot_sichuan_hotpot: -1,
        spot_canton_seafood: 2
      },
      vetoReasons: {
        spot_sichuan_hotpot: '不吃辣'
      },
      newSpots: [],
      createdAt: now - 3600 * 1000 * 4,
      updatedAt: now - 3600 * 1000 * 4
    },
    {
      _id: 'demo_resp_laozhou',
      gatheringId: DEMO_GATHERING_ID,
      clientUid: 'demo_u_laozhou',
      nickname: '老周',
      avatarColor: '#996420',
      availability: [0, 0, 2, 0, 1, 2, 2, 0, 2, 2, 0, 2],
      spotVotes: {
        spot_beef_hotpot: 2,
        spot_yakitori: 1,
        spot_sichuan_hotpot: 2,
        spot_canton_seafood: -1
      },
      vetoReasons: {
        spot_canton_seafood: '海鲜过敏'
      },
      newSpots: [],
      createdAt: now - 3600 * 1000 * 3,
      updatedAt: now - 3600 * 1000 * 3
    },
    {
      _id: 'demo_resp_mimi',
      gatheringId: DEMO_GATHERING_ID,
      clientUid: 'demo_u_mimi',
      nickname: '唐唐',
      avatarColor: '#A8445E',
      availability: [0, 2, 2, 1, 2, 2, 1, 2, 2, 0, 1, 1],
      spotVotes: {
        spot_beef_hotpot: 2,
        spot_yakitori: 1,
        spot_sichuan_hotpot: -1,
        spot_canton_seafood: 2
      },
      vetoReasons: {
        spot_sichuan_hotpot: '不吃辣'
      },
      newSpots: [],
      createdAt: now - 3600 * 1000 * 2,
      updatedAt: now - 3600 * 1000 * 2
    },
    {
      _id: 'demo_resp_dafei',
      gatheringId: DEMO_GATHERING_ID,
      clientUid: 'demo_u_dafei',
      nickname: '小方',
      avatarColor: '#2B6F7D',
      availability: [1, 1, 2, 2, 0, 2, 1, 0, 1, 2, 2, 1],
      spotVotes: {
        spot_beef_hotpot: 1,
        spot_yakitori: 2,
        spot_sichuan_hotpot: 2,
        spot_canton_seafood: 1
      },
      vetoReasons: {},
      newSpots: [],
      createdAt: now - 3600 * 1000 * 1,
      updatedAt: now - 3600 * 1000 * 1
    }
  ];

  return {
    gathering,
    responses,
    pendingPersona: DEMO_SWITCHABLE_PERSONAS[0]
  };
}

/**
 * 动态生成“周五下班小酌”已定档演示局（与首页「约好了」卡片和邀请卡呼应）
 * 严格使用纯数字日期推进找到最近的周五，永不过期
 * @param {Date|string|number} [baseDate]
 * @returns {{ gathering: object, responses: object[] }}
 */
function buildLockedDemoSeed(baseDate) {
  const now = Date.now();
  const upcoming7 = dateUtils.getUpcomingDates(7, baseDate);
  let fridayKey = upcoming7[0];
  for (let i = 0; i < upcoming7.length; i++) {
    const parsed = dateUtils.parseDateKey(upcoming7[i]);
    if (parsed && parsed.getDay() === 5) {
      fridayKey = upcoming7[i];
      break;
    }
  }

  const mode = 'hour';
  const slots = dateUtils.buildSlotsForMode(mode);
  const dates = [fridayKey];
  const slot20 = slots[11]; // 20:00-21:00
  const unixTimes = dateUtils.slotWindowToUnixSeconds(fridayKey, 20, 22);
  const weekday = dateUtils.getWeekdayLabel(fridayKey);

  const spots = [
    {
      id: 'spot_craft_pub',
      name: '精酿酒馆',
      tag: '小酒馆',
      note: '下班微醺小聚',
      createdBy: '小林',
      createdAt: now - 3600 * 1000 * 24
    }
  ];

  const gathering = {
    id: DEMO_LOCKED_GATHERING_ID,
    _id: DEMO_LOCKED_GATHERING_ID,
    code: DEMO_LOCKED_ROOM_CODE,
    title: '周五下班小酌',
    description: '',
    creatorUid: 'demo_u_xiaolin',
    creatorName: '小林',
    mode,
    dates,
    slots,
    durationSlots: 2,
    expectedParticipants: 4,
    requiredParticipants: [],
    spots,
    status: 'locked',
    decision: {
      dateKey: fridayKey,
      dateShort: dateUtils.formatDateShort(fridayKey),
      weekday,
      slotKey: slot20.key,
      startHour: 20,
      startMinute: 0,
      endHour: 22,
      endMinute: 0,
      timeTitle: weekday + ' 20:00',
      timeSub: '20:00 见',
      windowLabel: weekday + ' 20:00',
      startTime: unixTimes.startTime,
      endTime: unixTimes.endTime,
      spotId: 'spot_craft_pub',
      spotName: '精酿酒馆',
      spotSub: '没人忌口',
      lockedAt: now - 3600 * 1000 * 10,
      lockedBy: '小林'
    },
    isDemo: true,
    createdAt: now - 3600 * 1000 * 26,
    updatedAt: now - 3600 * 1000 * 10
  };

  const fullAvail = [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 2];
  const responses = [
    {
      _id: 'demo_locked_r1',
      gatheringId: DEMO_LOCKED_GATHERING_ID,
      clientUid: 'demo_u_xiaolin',
      nickname: '小林',
      avatarColor: '#2B66B3',
      availability: fullAvail.slice(),
      spotVotes: { spot_craft_pub: 2 },
      vetoReasons: {},
      newSpots: [],
      createdAt: now - 3600 * 1000 * 20,
      updatedAt: now - 3600 * 1000 * 20
    },
    {
      _id: 'demo_locked_r2',
      gatheringId: DEMO_LOCKED_GATHERING_ID,
      clientUid: 'demo_u_chenxi',
      nickname: '阿陈',
      avatarColor: '#277844',
      availability: fullAvail.slice(),
      spotVotes: { spot_craft_pub: 2 },
      vetoReasons: {},
      newSpots: [],
      createdAt: now - 3600 * 1000 * 19,
      updatedAt: now - 3600 * 1000 * 19
    },
    {
      _id: 'demo_locked_r3',
      gatheringId: DEMO_LOCKED_GATHERING_ID,
      clientUid: 'demo_u_laozhou',
      nickname: '周周',
      avatarColor: '#996420',
      availability: fullAvail.slice(),
      spotVotes: { spot_craft_pub: 1 },
      vetoReasons: {},
      newSpots: [],
      createdAt: now - 3600 * 1000 * 18,
      updatedAt: now - 3600 * 1000 * 18
    },
    {
      _id: 'demo_locked_r4',
      gatheringId: DEMO_LOCKED_GATHERING_ID,
      clientUid: 'demo_u_laoxu',
      nickname: '老许',
      avatarColor: '#66499E',
      availability: fullAvail.slice(),
      spotVotes: { spot_craft_pub: 2 },
      vetoReasons: {},
      newSpots: [],
      createdAt: now - 3600 * 1000 * 17,
      updatedAt: now - 3600 * 1000 * 17
    }
  ];

  return { gathering, responses };
}

module.exports = {
  DEMO_GATHERING_ID,
  DEMO_ROOM_CODE,
  DEMO_LOCKED_GATHERING_ID,
  DEMO_LOCKED_ROOM_CODE,
  AVATAR_COLORS,
  VETO_REASON_PRESETS,
  SPOT_TAG_PRESETS,
  GATHERING_TITLE_PRESETS,
  DEMO_SWITCHABLE_PERSONAS,
  buildDemoSeed,
  buildLockedDemoSeed
};
