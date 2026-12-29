/**
 * 聚会协同小程序全局环境与约束配置
 * 严格 CommonJS，零外部依赖
 */

// 微信云开发环境 ID（留空时自动启用本地零配置模式）：
// 1. 在微信开发者工具顶部点击「云开发」开通环境并复制环境 ID；
// 2. 在云开发控制台创建 `gatherings` 与 `gathering_responses` 两个集合；
// 3. 将环境 ID 填入下方 CLOUD_ENV_ID 即可自动切换为真多机实时联机模式。
const CLOUD_ENV_ID = 'isolated-mollusk-d7ea5ei11135eec';

// 高德地图 Web 服务配置（POI 关键词搜索 + 输入提示）
const AMAP_KEY = '5f72611464c1065f00c0dde2fe226c12';
const AMAP_BASE_URL = 'https://restapi.amap.com';

const COLLECTIONS = {
  GATHERINGS: 'gatherings',
  RESPONSES: 'gathering_responses'
};

const MAX_PARTICIPANTS = 30;
const MAX_SPOTS = 12;
const MAX_NEW_SPOTS_PER_USER = 2;
const MAX_SPOT_NAME_LEN = 20;
const MAX_NICKNAME_LEN = 12;
const MAX_REQUIRED_PEOPLE = 10;
const ROOM_CODE_LEN = 6;

const LIMITS = {
  MAX_PARTICIPANTS,
  MAX_SPOTS,
  MAX_NEW_SPOTS_PER_USER,
  MAX_SPOT_NAME_LEN,
  MAX_NICKNAME_LEN,
  MAX_REQUIRED_PEOPLE,
  ROOM_CODE_LEN
};

const STORAGE_KEYS = {
  CLIENT_UID: 'yj_client_uid_v1',
  ACTIVE_PROFILE: 'yj_active_profile_v1',
  USER_PROFILE: 'yj_user_profile_v2',
  AMAP_CITY: 'yj_amap_city_v1',
  AMAP_CACHE: 'yj_amap_cache_v1',
  LOCAL_GATHERINGS: 'yj_local_gatherings_v1',
  LOCAL_RESPONSES: 'yj_local_responses_v1',
  CLOUD_DOC_MAP: 'yj_cloud_response_doc_map_v1',
  MY_GATHERINGS: 'yj_my_gatherings_v1',
  DEMO_SEEDED: 'yj_demo_seeded_v1'
};

module.exports = {
  CLOUD_ENV_ID,
  AMAP_KEY,
  AMAP_BASE_URL,
  COLLECTIONS,
  MAX_PARTICIPANTS,
  MAX_SPOTS,
  MAX_NEW_SPOTS_PER_USER,
  MAX_SPOT_NAME_LEN,
  MAX_NICKNAME_LEN,
  MAX_REQUIRED_PEOPLE,
  ROOM_CODE_LEN,
  LIMITS,
  STORAGE_KEYS
};
