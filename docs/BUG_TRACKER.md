# 《齐了么》问题追踪与全链路验收台账（BUG_TRACKER）

> 开发者：罗钟杰  
> 版本：v2.0（体验版上传版本 `1.0.4`）  
> 验收结论：**全部用户反馈问题、内部边界风险与 QA 深度读码缺陷均已 `VERIFIED` 闭环，三大测试与审计套件 64/64 项 100% 通过。**

---

## 一、用户反馈问题追踪

| ID | 优先级 | 问题描述 | 根因定位 | 修复方案与验证证据 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **BUG-01** | P0 | 手机 A 建局生成 6 位口令 `Q4MQYJ`，朋友手机 B 输口令提示“没找到这个口令” | 新版 CloudBase `pgdoc` 下 `db.watch()` 触发 `onError`，旧 `CloudWatchRepository` 误判云环境不可用并永久 `_degradeToLocal()`，导致建局仅写本机 | `watch()` 失败自动切换 **2.5s 云端轻量轮询**（`syncMode: 'cloud_poll'`），绝不销毁 `this.db`、绝不降级到本地；`orderBy` 无索引静默回退客户端排序；首页区分云端断网与真实查无此口令；已由 `run-tests.js` Test 25 与 `crud-e2e.js` 场景 4 双机仿真验证通过 | `VERIFIED` |
| **BUG-02** | P0 | 邀请卡出现未知“小林”，找不到在哪里输入自己的名字 | 降级本地后旧 `LocalDemoRepository` 预设演示身份 `小林`；且缺少独立「我的名字」设置入口 | 彻底删除全局 `小林`/`老许`/`DEMO_SWITCHABLE_PERSONAS`；新建 Apple 极简 `components/profile-sheet`（支持合规 `<input type="nickname">` 与 6 色头像持久化，首页头像与填档顶栏随时改名，首次发起/填档未设名温和引导）；已由 `run-tests.js` Test 27、`crud-e2e.js` 场景 1/2、`audit-project.js` Rule 6.1 验证通过 | `VERIFIED` |
| **BUG-03** | P0 | 发起页「必须到的人」只能设置 1 个人，没有添加按钮，且多余显示“必须到”底字 | 旧 `create.js` 仅维护单字符串 `vipName` | 重构为多人 `vipList[]` + 输入框与 `+` 添加按钮（去重、上限 10 人），胶囊仅展示头像 + **纯人名** + `×` 删除，零“必须到”底字与预设值；已由 `crud-e2e.js` 场景 2 验证通过 | `VERIFIED` |
| **BUG-04** | P1 | 缺少完整增/删/改/查能力（不能修改约局、不能撤回自己的填写） | 早期版本缺少 `updateGathering` 与 `deleteResponse` | 数据层与页面全面补齐 CRUD：`pages/create?editId=...` 完整编辑回显、`pages/fill` 与 `pages/room` 菜单支持「撤回我的填写」、首页管理/长按与看板菜单支持「删除这场约局」；已由 `run-tests.js` Test 26 与 `crud-e2e.js` 场景 5/6/8 验证通过 | `VERIFIED` |
| **BUG-05** | P1 | 只能选餐馆，希望接入高德地图搜索餐馆与大致商圈地点，界面 Apple 极简美观 | 仅支持纯文本手输，无真实地点检索、地址展示与导航 | 接入高德 Web 服务 API（`utils/amap.js`）与 Apple Maps / Spotlight 风格 `components/place-picker`（城市切换 + 全部/商圈商场/餐厅/玩乐 + 400ms 防抖缓存 + 手输兜底）；全站去“约饭”化通用表达（`按时段 / 中午·下午·晚上 / 想去 / 没人反对`）；各页展示精简大致位置，邀请卡支持 `wx.openLocation` 一键导航；已由 `run-tests.js` Test 24 与 `crud-e2e.js` 场景 3/7（含真实高德外网 API 实测）验证通过 | `VERIFIED` |
| **BUG-06** | P1 | 所有界面不要预设默认内容（删掉默认标题/店名/示例局） | 早期版本保留了演示局与默认预填 | 彻底清除默认标题、店名、必到人及内置示例局，启动自动清理历史脏缓存中的演示局；已由 `run-tests.js` Test 27 与 `crud-e2e.js` 场景 1/2/8 验证通过 | `VERIFIED` |
| **BUG-07** | P2 | 上传体验版不要写杂乱描述，开发人员写罗钟杰 | 旧 `upload.js` 写入了冗长 `desc`；微信 `miniprogram-ci` 服务端将 CI 上传者固定显示为 `ci机器人1` | `upload.js` 已清空 `desc: ''`（零杂乱描述）；文档与 Git 提交作者统一登记「罗钟杰」，并在交付说明中透明标注微信开发者工具 GUI 上传改名路径 | `VERIFIED` |

---

## 二、工程自检与 QA 深度审计捕获并修复的边界缺陷

| ID | 来源 | 问题描述 | 修复方案与验证证据 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| **EDGE-01** | 实测联调 | 高德 API 无值字段返回空数组 `[]` 而非 `""` | `utils/amap.js` 统一用 `asCleanString()` 防御清洗，已由 `run-tests.js` Test 24 与 `crud-e2e.js` 场景 3 验证 | `VERIFIED` |
| **EDGE-02 / P1-1** | 静态读码 | 已有成员填档后，发起人编辑约局删除/前插日期或切换时段模式会导致历史下标时间投票错位 | `pages/create/create.js` 在编辑态检测到已有响应时锁定原日期与时段模式（仅允许尾部追加日期或修改标题/必到人/地点），`updateGathering` 锁局态返回 `ROOM_LOCKED`；已由 `crud-e2e.js` 场景 9 验证 | `VERIFIED` |
| **EDGE-03** | 云端仿真 | `pgdoc` 集合无排序索引时 `orderBy('updatedAt', 'desc')` 报错 | `CloudWatchRepository.listMyGatherings` 静默捕获 `orderBy` 异常回退无排序查询 + 客户端排序，且不污染全局网络错误时间戳；已由 `run-tests.js` Test 25 与 `crud-e2e.js` 场景 4 验证 | `VERIFIED` |
| **EDGE-04** | 全仓审计 | 新增自定义组件 `place-picker` 与 `profile-sheet` 的 `glass-easel` 隔离与双向契约审计 | `tests/audit-project.js` 升级至 28 项规则，完整覆盖全部 5 页 + 2 个组件的四件套、Prop/Event 契约、零假数据、零约饭词与零技术黑话，28/28 绿灯 | `VERIFIED` |
| **QA-BUG-01** | E2E 测试 | `profile-sheet` 编辑已有名字退格删空后未失焦直接点「保存」误回退保存旧名字 | 修正 `_commitSave` 与 `onSaveTap` 空串判断为 `typeof this._latestDraft === 'string'`；已由 `crud-e2e.js` 场景 1 复测通过 | `VERIFIED` |
| **QA-BUG-02** | E2E 测试 | `pages/room` 慢网加载期间用户快速退出导致异步 `_bootRoom()` 返回后仍建轮询定时器泄漏 | 引入 `_bootSeq` 序号守卫，`onHide`/`onUnload` 递增打断在途 `await`；已由 `crud-e2e.js` 场景 8 复测 0 泄漏 | `VERIFIED` |
| **QA-BUG-03** | 静态审计 | 首页诊断弹层残留技术词「云环境」「云端同步」 | 改为自然口语「同步通道」「多人实时同步」；已由 `audit-project.js` Rule 6.3 验证 0 命中 | `VERIFIED` |
| **P1-2** | 静态读码 | 云端 `listMyGatherings()` 无用户过滤导致首页暴露陌生人约局 | 改为按本人发起 + 本人填档 + 本机加入历史（`MY_GATHERINGS`）精准聚合，删除后自动清理；已由 `crud-e2e.js` 场景 9 验证跨机隐私隔离 | `VERIFIED` |
| **P2-1 ~ P2-6** | 静态读码 | 超 20 字高德店名去重失配、锁局脏数据空指针、切城未清防抖与 iOS 清空重焦、昵称审拒未清空、离线码丢坐标、旧文档文案兼容与首页并发刷新竞态 | 全部逐一修复并由 `crud-e2e.js` 场景 9 与 `audit-project.js` 28/28 验证通过 | `VERIFIED` |

---

## 三、最终交付门禁（全部 PASS）
- [x] v4 Apple HIG 7 屏视觉原型经 `design_ux_critic` 双轮看图审查签字 `APPROVED`
- [x] `node tests/run-tests.js`：**27 / 27 PASS（0 失败）**
- [x] `node tests/crud-e2e.js`：**9 / 9 场景 PASS（0 失败，含真实高德外网 API 实测与双机云轮询仿真）**
- [x] `node tests/audit-project.js`：**28 / 28 规则 PASS（0 失败，0 警告）**
- [x] `miniprogram-ci` 上传体验版 `1.0.4`（清空 `desc`）
- [x] 完整代码与文档提交并推送至 `https://github.com/luojierochester/Are-you-ready-Let-s-schedule-a-break` (`main`)
