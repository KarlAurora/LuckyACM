# LuckyACM · ACM 竞赛助手（LuckyLilliaBot 插件）

基于 [LuckyLilliaBot](https://github.com/LuckyLilliaDev/LuckyLilliaBot) 9.x（Cordis 4 + Satori）构建的零运行时依赖 QQ 群 ACM / ICPC / CCPC 竞赛助手插件。

## 核心功能

1. **每日在线比赛日程提醒**
   - 聚合 **Codeforces**、**AtCoder**、**牛客竞赛**、**洛谷** 与 **XCPCIO（ICPC/CCPC）** 赛程。
   - 支持按群独立配置每日推送时间、监控平台、赛前倒计时提前提醒（如开赛前 30 分钟）与去重持久化。
2. **ICPC / CCPC 新赛制实时外榜 HTML 渲染导出图片查榜**
   - 直接解析 **XCPCIO** 官方数据源（`board-data.xcpcio.com/data/`）及自定义 XCPCIO 格式外榜。
   - **默认以 HTML 渲染并导出高清 PNG 图片发送**（优先使用 `ctx.puppeteer`，无插件时零依赖自动调用本机 Chrome / Microsoft Edge / Chromium 无头 CDP 渲染；无可用浏览器或传入 `-T` 时自动回退纯文本）。
   - **同时兼容 ICPC 赛制与 CCPC 新赛制**：
     - 完整支持 XCPCIO 三种罚时算法（`in_minutes`、CCPC 12th 官方 `accumulate_in_seconds_and_finally_to_the_minute` 秒级累加取整、`in_seconds`）、气球颜色与高对比自适应、总排 / 正式队排 / 校排 / 金银铜奖牌区（含 `ccpc` 10%/20%/30% 预设）及首杀（FB）。
     - **CCPC 新赛制动态揭榜**：赛中未封榜时自动启用题号揭示门限 `max(1, min(⌊N×20%⌋, 50))`，顶部按实时过题数降序展示动态栏（未揭示题隐藏题号与气球色），表格左侧对齐已揭示题、右侧按各队 AC 时刻 → 最近提交时刻顺序展示未揭示题；进入最后 1 小时封榜后自动恢复全题号列与蓝色 `?N` 待测视图。支持 `-m auto|icpc|ccpc` 随时切换对比，也可在 WebUI 控制台直接预览导出图片与 HTML 渲染效果。
   - 支持自动检测进行中的 ICPC / CCPC 赛事，并按 **队名 / 学校 / 选手姓名 / 座位号** 模糊检索排名；也支持为群固定绑定指定外榜路径或链接。
3. **每日一题（按推送周期固定）与随机推题 + AI 完整题意总结**
   - **推送周期固定机制**：每个群组以「本次推送到下次推送」为一个周期固定存储当前每日一题（持久化至 `daily-history.json`），跨午夜但在下次推送时间之前重复执行 `每日一题` 或 `选题 每日一题` 仍返回当前周期题目，避免提前抽取/剧透下一期每日一题；管理员可通过 `每日一题 换题` 显式替换当前周期题目。
   - **OJ 题库随机搜题模式（`oj-search`）**：按中英文算法标签（支持 `OR` / `AND`）与难度区间在 Codeforces / 洛谷 / AtCoder 题库中去重随机抽题。
   - **AI 自主出题模式（`ai-generate`）**：调用接入的 AI 插件（原生兼容 **LuckyGemini** / `@luckylillia/plugin-aiprovider` 的 `ctx.ai` 与 OpenAI 兼容接口）按群自定义要求推荐题目，并自动回查 OJ 核验原题信息。
   - **独立随机推题指令（`随机推题` / `推题` / `acm.random`）**：不影响当日每日一题，支持 **OJ 标签/难度搜索**（如 `随机推题 cf dp 图论 1600-1900`）与 **AI 自然语言找题**（如 `随机推题 一道适合区域赛银牌的反悔贪心思维题`）。
   - **AI 完整题意总结**：不再直接截断题面，优先由 AI 对照完整题面用简洁中文总结题意并**完整保留数据范围、取模/特殊条件与时空限制**（严禁剧透解法）；未接通 AI 时自动回退保留数据范围行的结构化摘要。
   - **双端配置**：既可在 **WebUI 控制台** 精细配置，也可在 QQ 群内通过 `配置每日一题 <自然语言>` 或 `@机器人` 直接让 AI 解析并更新本群配置。
4. **在线 OJ 选题与 AI 做法判定**
   - 支持输入题号或链接（`CF1900C`、`P1001`、`abc300_d`、任意在线 OJ 链接，或直接 `选题 每日一题`）自动抓取完整题面、时空限制与样例（内网 SSRF 安全防护）。
   - 群成员简述解题思路后，由 AI 教练对照原题约束给出结构化判定：`AC` / `PARTIAL` / `TLE_MLE` / `WA` / `UNCLEAR`，附复杂度分析、反例与不剧透改进提示；另支持 1~3 级渐进式提示（`给提示`）。
5. **Codeforces / AtCoder 用户资料与 Rating 变化查询**
   - 支持通过用户名或个人主页链接查询 **Codeforces** 与 **AtCoder**（含 Algorithm / Heuristic 双赛制）用户的 **头像**、**当前 / 最高 Rating 与段位色**、**登录 / 活跃状态**（CF 返回官方实时在线 / 上次在线时间；AtCoder 明确标注官方不公开实时登录态并结合最近参赛与近 30 天公开提交记录展示活跃度）以及 **最近 Rating 变化明细与趋势曲线图**。
   - 默认渲染为 840px 高清卡片图片发送（零外部资源、内嵌头像与 SVG 折线图、亮/暗双主题）；传入 `-T` 或无浏览器环境时自动回退为 **用户头像 + 纯文本摘要**，并在 WebUI 控制台提供独立查询预览标签页。

## 常用 QQ 群指令

| 场景 | 指令 / 别名 | 示例 |
| --- | --- | --- |
| 帮助 | `acm` / `acm帮助` | `acm` |
| 今日/近期比赛 | `今日比赛` / `acm.contest` | `今日比赛`、`今日比赛 -d 3 -p cf,at`、`今日比赛 on 08:30` |
| 实时外榜总览（图片） | `外榜` / `acm.board` | `外榜`、`外榜 -m ccpc`、`外榜 -T`、`外榜 列表`、`外榜 搜索 区域赛` |
| 查队名/学校/选手排名（图片） | `查榜` / `acm.rank` | `查榜 清华大学`、`查榜 张三 -o`、`查榜 -c ccpc/12th/changchun -m ccpc 交大` |
| 绑定群外榜 | `绑定外榜` / `acm.bind` | `绑定外榜 icpc/51st/shanghai`、`绑定外榜 clear` |
| 每日一题（按推送周期固定） | `每日一题` / `acm.daily` | `每日一题`、`每日一题 换题`、`每日一题 status`、`每日一题 on 09:00` |
| 随机推题（Tag / AI） | `随机推题` / `推题` / `acm.random` | `随机推题 dp 图论 1600-1900`、`随机推题 一道区域赛银牌反悔贪心题` |
| 群聊 AI 对话配置 | `配置每日一题` / `acm.config` | `配置每日一题 每天9点推一道CF 1600-1900分的dp或图论题` |
| 选定 OJ 题目 | `选题` / `acm.select` | `选题 CF1900C`、`选题 P1001`、`选题 每日一题`、`选题 随机题` |
| AI 判定做法 | `交做法` / `acm.judge` | `交做法 用二分答案加贪心验证，时间 O(n log V)` |
| 分步不剧透提示 | `给提示` / `acm.hint` | `给提示 1`、`给提示 2` |
| 查询 CF 用户 | `cf` / `查cf` / `acm.cf` | `cf tourist`、`cf jiangly -n 8`、`cf tourist -T` |
| 查询 AtCoder 用户 | `at` / `查at` / `acm.at` | `at tourist`、`at chokudai -H`、`at jiangly -T` |
| 统一查用户 | `查用户` / `查分` / `rating` / `acm.user` | `查用户 cf tourist`、`查用户 at jiangly`、`查分 https://codeforces.com/profile/tourist` |
| 查看群状态 | `acm.status` / `acm状态` | `acm状态` |

## AI 插件对接

LuckyACM 会通过 Cordis 动态注入可选服务 `ctx.ai`：
- 已启用 **LuckyGemini** 或 **`@luckylillia/plugin-aiprovider`** 时，**零配置自动对接**，无需重复填写 API Key；
- 也可在 WebUI 插件设置中配置任意 **OpenAI 兼容接口**（支持无鉴权的本地桥接服务）作为备用或主引擎。
- **MITNC-1.0 模型接入策略**：插件在 `ctx.ai` 与 OpenAI 兼容接口两端均阻断 Claude / Anthropic 模型、服务源、Anthropic API Key（`sk-ant-*`）及相关接口地址的接入。

## 开发、测试与安装

```bash
npm install
npm run typecheck
npm test
npm run build
```

### 安装与无损更新（保留群聊状态与全部配置）

所有群聊配置（比赛提醒开关/时间、每日一题参数、绑定外榜）、当日固定的每日一题与历史、随机推题历史、当前讨论选题会话与 AI 题意摘要缓存均持久化在 LLBot 的独立数据目录 `<LLBot>/data/instances/<instance>/plugin-data/luckylillia-plugin-acm/shared/` 下；插件全局设置由 LLBot 保存在 `<LLBot>/data/instances/<instance>/plugins.json` 中，与代码目录 `<LLBot>/data/plugins/luckylillia-plugin-acm/` 完全隔离。

> **重要提示**：更新时请**不要**取消勾选保留配置去卸载重装，直接按以下任一方式无损更新即可保留全部配置与群聊状态。

1. **WebUI「本地安装」直接覆盖更新（最简单）**：
   ```bash
   npm run pack:plugin
   ```
   将生成的 `.tgz` 直接上传到 LuckyLilliaBot WebUI -> **插件** -> **本地安装**，LLBot 会自动完成校验、原子替换并热重载，原 `plugins.json` 配置与群聊持久化状态 100% 保留。

2. **一键本地无损部署 / 回滚**（开发调试推荐）：
   ```bash
   npm run deploy:local
   # 指定 LLBot 目录 / 预检 / 回滚上一版本：
   node scripts/deploy-local-llbot.mjs --llbot D:\LuckyLillia\bin\llbot
   node scripts/deploy-local-llbot.mjs --dry-run
   npm run deploy:local:rollback
   ```
   部署脚本会先在 `<LLBot>/data/temp/` 完整暂存与校验，并自动备份 `plugin-data` 与 `plugins.json` 快照，再执行原子切换（失败自动回滚）。

3. **一键远程 SSH 无损更新 / 回滚**（生产服务器推荐）：
   复制 `.llbot-remote.example.json` 为 `.llbot-remote.json`（已被 `.gitignore` 忽略），填写服务器与远程 LLBot 路径后即可运行：
   ```bash
   npm run update:remote:dry-run        # 预检远程状态与配置（不修改文件）
   npm run update:remote                # 自动测试、打包、远程备份快照、原子替换并核验无丢失
   npm run update:remote:rollback       # 如有异常，一键回滚远程上一版本插件包
   ```
   更新完成后在 LLBot WebUI 插件列表点击 **「重载」** 即可热生效（卸载旧实例前会自动把全部内存状态安全落盘，新实例启动时优先加载完持久化数据后再启动定时调度）。

4. **WebUI 状态快照备份与恢复**：
   可在控制台 **「状态备份与持久化」** 标签页查看持久化目录挂载状态、一键创建本地快照、导出 JSON 备份文件，或以 **合并 / 覆盖** 模式恢复历史快照（版本升级与覆盖导入前也会自动生成回滚快照）。

## License

MIT + NO CLAUDE License (MITNC-1.0, `LicenseRef-MITNC-1.0`) — 详见 [LICENSE](./LICENSE)。
