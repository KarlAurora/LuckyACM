# LuckyACM · ACM 竞赛助手（LuckyLilliaBot 插件）

基于 [LuckyLilliaBot](https://github.com/LuckyLilliaDev/LuckyLilliaBot) 9.x（Cordis 4 + Satori）构建的零运行时依赖 QQ 群 ACM / ICPC / CCPC 竞赛助手插件。

## 核心功能

1. **每日在线比赛日程提醒**
   - 聚合 **Codeforces**、**AtCoder**、**牛客竞赛**、**洛谷** 与 **XCPCIO（ICPC/CCPC）** 赛程。
   - 支持按群独立配置每日推送时间、监控平台、赛前倒计时提前提醒（如开赛前 30 分钟）与去重持久化。
2. **ICPC / CCPC 实时外榜抓取与查排名**
   - 直接解析 **XCPCIO** 官方数据源（`board-data.xcpcio.com/data/`）及自定义 XCPCIO 格式外榜。
   - 完整实现 ICPC 罚时、首杀（FB）、封榜状态、总排 / 正式队排 / 校排 / 金银铜奖牌区实时计算。
   - 支持自动检测进行中的 ICPC / CCPC 赛事，并按 **队名 / 学校 / 选手姓名 / 座位号** 模糊检索排名；也支持为群固定绑定指定外榜路径或链接。
3. **每日一题定时推送（双模式 + 群聊 AI 对话配置 + 后台配置）**
   - **OJ 题库随机搜题模式（`oj-search`）**：按中英文算法标签（支持 `OR` / `AND`）与难度区间在 Codeforces / 洛谷 / AtCoder 题库中去重随机抽题，并可附带题意摘要。
   - **AI 自主出题模式（`ai-generate`）**：调用接入的 AI 插件（原生兼容 **LuckyGemini** / `@luckylillia/plugin-aiprovider` 的 `ctx.ai` 与 OpenAI 兼容接口）按群自定义要求推荐题目，并自动回查 OJ 核验原题信息。
   - **双端配置**：既可在 **WebUI 控制台** 精细配置，也可在 QQ 群内通过 `配置每日一题 <自然语言>` 或 `@机器人` 直接让 AI 解析并更新本群配置。
4. **在线 OJ 选题与 AI 做法判定**
   - 支持输入题号或链接（`CF1900C`、`P1001`、`abc300_d`、任意在线 OJ 链接，或直接 `选题 每日一题`）自动抓取完整题面、时空限制与样例（内网 SSRF 安全防护）。
   - 群成员简述解题思路后，由 AI 教练对照原题约束给出结构化判定：`AC` / `PARTIAL` / `TLE_MLE` / `WA` / `UNCLEAR`，附复杂度分析、反例与不剧透改进提示；另支持 1~3 级渐进式提示（`给提示`）。

## 常用 QQ 群指令

| 场景 | 指令 / 别名 | 示例 |
| --- | --- | --- |
| 帮助 | `acm` / `acm帮助` | `acm` |
| 今日/近期比赛 | `今日比赛` / `acm.contest` | `今日比赛`、`今日比赛 -d 3 -p cf,at`、`今日比赛 on 08:30` |
| 实时外榜总览 | `外榜` / `acm.board` | `外榜`、`外榜 列表`、`外榜 搜索 区域赛` |
| 查队名/学校/选手排名 | `查榜` / `acm.rank` | `查榜 清华大学`、`查榜 张三 -o`、`查榜 -c icpc/51st/shanghai 交大` |
| 绑定群外榜 | `绑定外榜` / `acm.bind` | `绑定外榜 icpc/51st/shanghai`、`绑定外榜 clear` |
| 每日一题 | `每日一题` / `acm.daily` | `每日一题`、`每日一题 ai`、`每日一题 oj`、`每日一题 on 09:00` |
| 群聊 AI 对话配置 | `配置每日一题` / `acm.config` | `配置每日一题 每天9点推一道CF 1600-1900分的dp或图论题` |
| 选定 OJ 题目 | `选题` / `acm.select` | `选题 CF1900C`、`选题 P1001`、`选题 abc300_d`、`选题 每日一题` |
| AI 判定做法 | `交做法` / `acm.judge` | `交做法 用二分答案加贪心验证，时间 O(n log V)` |
| 分步不剧透提示 | `给提示` / `acm.hint` | `给提示 1`、`给提示 2` |
| 查看群状态 | `acm.status` / `acm状态` | `acm状态` |

## AI 插件对接

LuckyACM 会通过 Cordis 动态注入可选服务 `ctx.ai`：
- 已启用 **LuckyGemini** 或 **`@luckylillia/plugin-aiprovider`** 时，**零配置自动对接**，无需重复填写 API Key；
- 也可在 WebUI 插件设置中配置任意 **OpenAI 兼容接口**（支持无鉴权的本地桥接服务）作为备用或主引擎。

## 开发、测试与安装

```bash
npm install
npm run typecheck
npm test
npm run build
```

### 安装到 LuckyLilliaBot

1. **一键本地部署**（推荐开发调试）：
   ```bash
   npm run deploy:local
   # 或指定 LLBot 目录：
   npm run deploy:local -- --llbot D:\LuckyLillia\bin\llbot
   ```
2. **标准 `.tgz` 打包**（供 WebUI -> 插件 -> 本地安装上传）：
   ```bash
   npm run pack:plugin
   ```

## License

MIT
