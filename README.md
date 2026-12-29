# 齐了么 · 约个空档

> 面向微信群多人聚会的**「定时间 + 选地点」一体化实时协同微信小程序**。  
> 开发者：罗钟杰 · Apple 极简大字高留白视觉 · 微信 `glass-easel` 新一代组件框架 · 高德地图 POI 检索与一键导航 · CloudBase PG 双集合零冲突实时同步（`watch` + 自动云轮询）· 瓶颈滑窗调度 + 舒尔茨康多塞排雷算法。

---

## 核心特性

1. **一局双定，全场景通用（吃饭、逛街、桌游、看电影皆可）**
   - 同一场约局里，朋友 15 秒一次填完**「哪天有空（单指滑动三态涂抹）」**与**「想去哪（想去 / 可以 / 不去 + 原因标签）」**，还能随时搜高德地点顺手推荐。
   - 支持**多人「必须到的人」**（最多 10 位，纯人名清爽展示）、**完整增删改查**（发起、查看、修改约局、撤回我的填写、删除约局、个人名字与头像色持久记忆）。
2. **高德地图地点与商圈搜索 + 一键导航**
   - 内置 Apple Maps / Spotlight 风格自定义搜地点组件（`components/place-picker`），支持**全国/多城市切换 + 全部 / 商圈商场 / 餐厅 / 玩乐分类筛选 + 400ms 防抖缓存 + 断网手输兜底**。
   - 首页、填档、看板与邀请卡清晰展示精简大致位置，定档邀请卡点击地点直接唤起 `wx.openLocation` 系统导航。
3. **Apple 级极简大字视觉（零预设、零黑话）**
   - 参考 Apple Invites / Apple Maps 设计语言：`#F5F5F7` 柔灰底 + `#FFFFFF` 大圆角纯白卡片、全站字号 `≥ 26rpx`、纯平 `#007AFF` 主按钮、全程自然口语（`按时段 / 中午·下午·晚上 / 想去 / 没人反对`），零内置假数据。
   - 经双轮多智能体设计评审定稿的 7 屏高清视觉原型完整保留在 [`design/v4_index.html`](./design/v4_index.html) 与 [`design/renders/`](./design/renders/)。
4. **多机实时云同步（适配 CloudBase PG + `pgdoc`）**
   - 双集合隔离写权限（`gatherings` + `gathering_responses`），10 人并发提交零覆盖冲突；首页严格按本人发起/参与/加入记录做**多用户隐私隔离**。
   - 优先使用 `db.watch()` 实时推送，遇到 `pgdoc` 不支持变更流或无索引报错时自动无缝切换 **2.5s 云端轻量轮询**与客户端排序，绝不误降级到本地。
5. **现代计算机核心算法与完整收尾闭环**
   - **时间调度（`utils/scheduler.js`）**：按天分段 + 单人滑窗瓶颈最小值 + 多人必到硬约束剪枝与自动降级 + Pareto 多目标排序。
   - **地点决策（`utils/schulze.js`）**：排雷屏障分层 + **舒尔茨康多塞（Schulze Condorcet）**最宽路径图算法（$O(M^3)$，抗克隆刷票与破解循环平票）+ 同名地点 G-Set 归并。
   - **紧缩离线码（`utils/codec.js`）**：5-trits-per-byte（$3^5=243<256$）+ 纯 JS Base64URL + CRC32 校验（完整保留坐标与地址）。
   - **Canvas 2D 邀请卡 + 一键日历**：拍板定档后自动生成邀请卡（`wx.previewImage` 零相册权限存图发群），同步支持 `wx.addPhoneCalendar` 写入手机系统日历。

---

## 目录结构

```text
├── app.json / app.js / app.wxss     # glass-easel + style v2 全局配置与 Apple 设计令牌
├── project.config.json              # 微信开发者工具工程配置
├── config/
│   └── env.js                       # CloudBase 环境 ID、高德地图配置与业务上限常量
├── components/
│   ├── place-picker/                # Apple Maps / Spotlight 风格高德地点与商圈搜索弹层
│   └── profile-sheet/               # 个人名字（type="nickname"）与 6 色头像设置弹层
├── utils/
│   ├── amap.js                      # 高德 POI 搜索引擎（空数组防御、精简位置、分类与缓存）
│   ├── date.js                      # 纯数字日期工具（免疫 iOS Invalid Date，10位秒级时间戳）
│   ├── codec.js                     # 5-trits 紧缩打包 + 纯 JS Base64URL + CRC32 短口令
│   ├── scheduler.js                 # 瓶颈滑窗 + 多人必到剪枝 + Pareto 调度引擎
│   ├── schulze.js                   # 排雷分层 + Schulze Condorcet 地点决策引擎
│   ├── poster.js                    # Canvas 2D (dpr=1, 手写 arcTo) 定档聚会邀请卡渲染器
│   └── ui.js                        # 头像色板、精简位置与自然人话文案映射
├── services/
│   ├── repository.js                # 双模 CRDT Repository（CloudWatch + 云轮询 + 隐私隔离）
│   └── demoData.js                  # 公共配色/排雷标签常量与测试夹具
├── pages/
│   ├── index/                       # 首页（个人头像设置、我的约局、管理删除、口令加入）
│   ├── create/                      # 发起 / 修改约局（零预设、多人必到、高德搜地点）
│   ├── fill/                        # 选时间和地点（单指零漂移涂抹、双层投票、撤回填写）
│   ├── room/                        # 决策看板（热力图、地点排行、改约局/撤回/删除、拍板）
│   └── invite/                      # 聚会邀请卡（一键地图导航、记到日历、存图发群）
├── design/                          # Apple HIG v4 7 屏视觉原型与高清渲染图
├── docs/
│   ├── PROJECT_SPEC.md              # v2.0 产品与技术架构总览
│   ├── BUG_TRACKER.md               # 全链路缺陷追踪与验收台账
│   └── 开发与部署指南.md              # 微信开发者工具、云开发、高德域名与体验版指南
└── tests/
    ├── run-tests.js                 # 27 项核心引擎、双模同步与页面逻辑单元测试
    ├── crud-e2e.js                  # 9 大端到端 CRUD、双机云同步与高德线上实测套件
    └── audit-project.js             # 28 项全仓（含组件）静态合规、契约与安全审计脚本
```

---

## 快速运行与自动化验证

### 1. 运行全套 64 项自动化测试与静态合规审计（Node.js）
```bash
node tests/run-tests.js      # 27/27 核心单元测试
node tests/crud-e2e.js       # 9/9 端到端 CRUD + 双机云同步 + 高德真接口实测
node tests/audit-project.js  # 28/28 全仓静态合规与组件契约审计
```

### 2. 在微信开发者工具中预览与上传体验版
1. 打开 **微信开发者工具** → 选择「导入项目」→ 目录指向本项目根目录，基础库选 `3.7.x` 或更新版本；
2. 云开发与高德域名配置详情见 [`docs/开发与部署指南.md`](./docs/开发与部署指南.md)：
   - 云开发集合：`gatherings`、`gathering_responses`（权限均为 `READONLY`：读取全部数据，修改本人数据）；
   - 微信小程序后台 `request` 合法域名：`https://restapi.amap.com`。
3. 点击顶部「上传」→ 在微信公众平台「版本管理」中设为体验版 → 添加体验成员即可扫码多机联机体验。
