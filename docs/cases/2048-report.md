> 这是 [2048 案例](2048.md)中由程序生成的报告原文，未作删改。
> 一处已知错误：第 7 节里工程师的耗时应约为 30 分钟（含等待确认），当时的程序在每次恢复后会重新计时，现已修复。

# 验收报告

- 任务：20261226-699637
- 需求：实现一个2048前端的小游戏，并自动记录用户的分数在后端。所有用户的分数排行榜在页面展示。
- 方式：精简模式（没有架构师，验证规则相同）
- 分支：`crewdev/20261226-699637`（d4db16be96 → 7cb7527c1c）

## 1. 结论

**建议合并**：全部验收标准都由程序在最终提交上重新验证通过。

## 2. 验收标准

| 标准 | 结果 | 程序的判断依据 |
|---|---|---|
| **AC-1** 打开游戏页面即可开始一局 2048：棋盘为 4x4，使用方向键操作，相同数字的相邻方块按移动方向合并，每次有效移动后棋盘上出现一个新方块，当前得分随之累加合并得… | ✅ 通过 | 程序在最终提交上重新执行，全部成功 |
| **AC-2** 当棋盘已满且任意方向都无法再合并（无可进行移动）时，游戏进入结束状态并给出明确提示，此后不再响应移动操作。 | ✅ 通过 | 程序在最终提交上重新执行，全部成功 |
| **AC-3** 游戏结束时自动向后端提交本局得分与该用户的昵称，无需用户手动触发提交；提交成功后用户能看到“成绩已记录”的明确反馈，且本局只产生一条记录。 | ✅ 通过 | 程序在最终提交上重新执行，全部成功 |
| **AC-4** 排行榜区域展示所有已记录的成绩，按分数从高到低排列，每条至少包含用户昵称与分数；同分的多条记录都被展示，不因同分而丢失。 | ✅ 通过 | 程序在最终提交上重新执行，全部成功 |
| **AC-5** 排行榜数据来自后端持久化存储：刷新页面或重新打开后，之前记录的成绩依然存在并可见；新结束一局后，新成绩能在排行榜中看到。 | ✅ 通过 | 程序在最终提交上重新执行，全部成功 |
| **AC-6** 当后端提交失败（如网络异常）时，页面给出失败提示并提供重试入口，且不影响继续游戏；昵称为空时不发起提交并提示用户填写昵称。得分为 0 的结束对局同样会被记录并出… | ✅ 通过 | 程序在最终提交上重新执行，全部成功 |

### AC-1：✅ 通过

打开游戏页面即可开始一局 2048：棋盘为 4x4，使用方向键操作，相同数字的相邻方块按移动方向合并，每次有效移动后棋盘上出现一个新方块，当前得分随之累加合并得到的数字；合并出 2048 时给出成功提示并允许继续游戏。

测试员说明：独立用例（AC-1 逻辑/页面，共 4 条）核对了 4x4 开局、四方向合并顺序（含 2,2,2,2→4,4、8,0,8,16→16,16）、有效移动才生成新方块并累加得分、无效移动原样返回；页面层用规划出的按键序列真的合出 2048，提示含 2048 且之后仍可继续移动。另验证了 GET / 与 /app.js、/src/\*.js 等模块都能由后端取到。

cmd-083（程序复核，重跑 cmd-080），退出码 0：

```sh
node --test test/verify-acceptance.test.js
```

关键输出：

```
……
✔ AC-1 页面：方向键驱动合并、新方块与得分变化（逐帧核对） (16.442382ms)
✔ AC-1 页面：合并出 2048 时给出成功提示并允许继续游戏 (280.711985ms)
✔ AC-1 页面可直接由后端访问：首页元素与前端模块都能取到 (32.554784ms)
✔ AC-2 逻辑：只有棋盘填满且任意方向都无法合并时才结束 (0.441103ms)
✔ AC-2 页面：结束时给出明确提示，之后不再响应方向键也不再重复提交 (47.403787ms)
✔ AC-3 结束时自动提交昵称与得分，反馈“成绩已记录”，且本局只留一条记录 (52.059753ms)
✔ AC-3 提交响应丢失后重试，本局仍只留一条记录 (20.085844ms)
✔ AC-4 排行榜展示全部成绩、按分数降序、同分记录不丢失 (28.52248ms)
✔ AC-5 排行榜来自持久化存储：刷新、重开页面与重启服务后成绩仍在，新成绩可见 (30.7461ms)
✔ AC-6 提交失败时给出提示与重试入口，重试成功后只留一条，且不影响继续游戏 (24.38943ms)
✔ AC-6 昵称为空或全空白时不发起提交并提示填写昵称，补填后可提交 (54.641849ms)
✔ AC-6 得分为 0 的结束对局同样会被记录并出现在排行榜中 (10.863664ms)
ℹ tests 15
ℹ suites 0
ℹ pass 15
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 682.001558
```

cmd-084（程序复核，重跑 cmd-081），退出码 0：

```sh
npm test
```

关键输出：

```
……
✔ AC-1 页面：方向键驱动合并、新方块与得分变化（逐帧核对） (38.732628ms)
✔ AC-1 页面：合并出 2048 时给出成功提示并允许继续游戏 (399.752889ms)
✔ AC-1 页面可直接由后端访问：首页元素与前端模块都能取到 (32.962219ms)
✔ AC-2 逻辑：只有棋盘填满且任意方向都无法合并时才结束 (0.676414ms)
✔ AC-2 页面：结束时给出明确提示，之后不再响应方向键也不再重复提交 (50.911951ms)
✔ AC-3 结束时自动提交昵称与得分，反馈“成绩已记录”，且本局只留一条记录 (58.117732ms)
✔ AC-3 提交响应丢失后重试，本局仍只留一条记录 (21.381533ms)
✔ AC-4 排行榜展示全部成绩、按分数降序、同分记录不丢失 (31.306638ms)
✔ AC-5 排行榜来自持久化存储：刷新、重开页面与重启服务后成绩仍在，新成绩可见 (30.911379ms)
✔ AC-6 提交失败时给出提示与重试入口，重试成功后只留一条，且不影响继续游戏 (28.443457ms)
✔ AC-6 昵称为空或全空白时不发起提交并提示填写昵称，补填后可提交 (54.750603ms)
✔ AC-6 得分为 0 的结束对局同样会被记录并出现在排行榜中 (15.620252ms)
ℹ tests 68
ℹ suites 0
ℹ pass 68
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1015.296693
```

### AC-2：✅ 通过

当棋盘已满且任意方向都无法再合并（无可进行移动）时，游戏进入结束状态并给出明确提示，此后不再响应移动操作。

测试员说明：构造满盘无相邻同值（false）、满盘含横向/纵向可合并对（true）、留一空格（true）四类棋盘；并构造“最后一步填满且无可合并”的移动，断言 status 变为 over 且之后四方向都返回同一 state。页面层打完一局后提示含“游戏结束”，再按四个方向键棋盘、得分与提交次数都不变。

cmd-083：内容见上文

### AC-3：✅ 通过

游戏结束时自动向后端提交本局得分与该用户的昵称，无需用户手动触发提交；提交成功后用户能看到“成绩已记录”的明确反馈，且本局只产生一条记录。

测试员说明：页面全程不点击任何按钮，结束时立即 POST 一次，body 为去除首尾空白的昵称与本局最终得分并带 gameId；提示显示“成绩已记录”、重试入口隐藏，后端只有一条记录，结束后继续按键不再新增。补充竞态：首次请求已被后端保存但响应丢失时，重试沿用同一 gameId，最终仍只有一条记录。

cmd-083：内容见上文

### AC-4：✅ 通过

排行榜区域展示所有已记录的成绩，按分数从高到低排列，每条至少包含用户昵称与分数；同分的多条记录都被展示，不因同分而丢失。

测试员说明：预置 5 条记录（含 3 条同分 512、一条 4 分）断言接口与页面都按降序展示、条目数等于记录数、每条含昵称与分数、名次连续；再提交两条同为 512 的记录并刷新，7 条全部展示且顺序仍为降序。

cmd-083：内容见上文

### AC-5：✅ 通过

排行榜数据来自后端持久化存储：刷新页面或重新打开后，之前记录的成绩依然存在并可见；新结束一局后，新成绩能在排行榜中看到。

测试员说明：预置两条同分 4096 历史记录：打开页面即可见，打完一局后新成绩自动出现在排行榜且历史记录未丢；重新加载页面、以及用同一 scores.json 重启服务后三条记录仍在并按分数降序；同时核对了磁盘上的持久化文件内容。

cmd-083：内容见上文

### AC-6：✅ 通过

当后端提交失败（如网络异常）时，页面给出失败提示并提供重试入口，且不影响继续游戏；昵称为空时不发起提交并提示用户填写昵称。得分为 0 的结束对局同样会被记录并出现在排行榜中。

测试员说明：首个 POST 抛网络错误时页面提示“提交失败”、显示可用重试入口、后端无记录，重试成功后只留一条；随后点“新游戏”可正常游玩并在结束时再次自动提交。昵称为全空白时不发任何 POST 且提示填写昵称，补填后可提交。0 分对局用搜索规划出一条全程无合并的 14 步对局在页面上打完，得分 0 仍自动提交并在排行榜显示。

cmd-083：内容见上文


## 3. 改了什么、为什么

文件列表来自 Git；说明文字由模型撰写，未经核实。

### 交付一个可玩的 2048 网页小游戏，游戏结束时自动把用户得分记录到后端，并在页面上展示所有用户得分构成的排行榜。

已在空仓库中从零实现可玩的 2048 网页小游戏（前端页面 + Node 后端 + JSON 持久化排行榜），并补充了完整测试。 实现内容： - 玩法（AC-1/AC-2）：\`src/game.js\` 纯函数实现 4x4 棋盘、四方向滑动合并（同一次移动每个方块只合并一次）、每次有效移动后生成一个新方块、合并值累加得分、合并出 2048 给出成功提示并保持可继续游戏；棋盘已满且无相邻可合并时状态变为 \`over\`，此后再不响应方向键。 - 页面（\`public/index.html\`、\`public/styles.css\`、\`public/app.js\`）：方向键操作、棋盘与得分渲染、昵称输入框、新游戏按钮、游戏状态提示、提交状态区（成功显示“成绩已记录”，失败显示“提交失败…请点击重试”并提供重试/提交按钮，昵称为空时提示先填写昵称且不发起请求）、排行榜列表（排名/昵称/分数，刷新按钮）。 - 自动提交与幂等（AC-3/AC-6）：\`src/submit-flow.js\` 在游戏结束时自动提交并保证同一局只产生一条记录（提交中/已成功均不重复；失败可重试且重试沿用同一 \`gameId\`；0 分同样提交）；开始新一局会重置提示但不允许旧对局重复提交；提交失败不影响新游戏与页面其它功能。 - 后端与持久化（AC-4/AC-5）：\`src/server.js\` 提供静态资源与 \`GET /api/scores\`、\`POST /api/scores\`（校验空昵称、昵称长度、非负整数得分，按 \`gameId\` 去重）；\`src/store.js\` 将记录以原子写入方式保存到 JSON 文件（默认 \`data/scores.json\`，可用 \`SCORES_FILE\` 覆盖），排行榜按分数从高到低返回全部记录，同分记录全部保留；\`server.js\` 为入口（\`npm start\`，默认 http://localhost:3000）。 - 测试：\`test/\` 下 37 个用例全部通过（\`npm test\`），覆盖玩法规则、结束判定、存储排序/持久化/去重、提交状态机、客户端接口封装、HTTP 接口与静态资源安全，以及用轻量 DOM 替身加载真实 \`public/app.js\` 对接真实后端的页面交互测试（自动提交、昵称空提示、失败重试、结束后不再响应、新一局再次提交）。同时用真实服务做过 curl 冒烟验证（页面 200、0 分提交成功、排行榜返回、\`/src/game.js\` 200）。 需要说明的一点：仓库中原有的 \`faq.test.mjs\` 是上一轮“README 常见问题”演示任务的遗留测试，其 AC-5 断言“仓库中除 README.md 与本测试文件外不应新增任何文件”（同时检查 \`git ls-files\` 与根目录 \`readdirSync\`），与本次任务“在空仓库中新建前端页面与后端服务”直接冲突，因此这条断言必然失败。我按要求没有删除、跳过或放宽该既有测试，也没有修改 README.md；其余 4 条断言仍通过。若需保留旧测试继续通过，需要由需求方决定是否放宽其文件白名单限制。

- 新增 `.gitignore`
- 新增 `package.json`
- 新增 `public/app.js`
- 新增 `public/index.html`
- 新增 `public/styles.css`
- 新增 `server.js`
- 新增 `src/game.js`
- 新增 `src/score-client.js`
- 新增 `src/server.js`
- 新增 `src/store.js`
- 新增 `src/submit-flow.js`
- 新增 `test/game.test.js`
- 新增 `test/helpers/fake-dom.js`
- 新增 `test/page.test.js`
- 新增 `test/score-client.test.js`
- 新增 `test/server.test.js`
- 新增 `test/store.test.js`
- 新增 `test/submit-flow.test.js`
- 提交：d9a67e3efc

### 测试员新增测试

- 新增 `test/acceptance.test.js`
- 新增 `test/defects/stale-submit-repro.mjs`
- 提交：925678911a

### 返工 1：DEF-1

修复 DEF-1：提交状态一律按对局（roundId）绑定，上一局迟到的提交结果不再污染新一局，重试也不会记录新一局尚未结束的分数。 改动： 1. src/submit-flow.js - 状态字段扩展为 phase/message/canRetry/roundId/stale；用 submittedRoundIds(Set) 取代单个 submittedRoundId，保证同一局仍然只记录一次。 - 新增 currentRoundId（当前对局）与按对局保存的 pendingPayloads（roundId + 昵称 + 分数在提交时就固定），reset() 只把 currentRoundId 置空并释放 inFlightRoundId，因此新一局不会被上一局的在途请求挡住，也不会把新一局误标为“已记录”。 - 在途提交结束时按 roundId 判断它是不是当前对局：结果照常记录后，stale = roundId !== currentRoundId 会置为 true，页面据此不把上一局的结果/重试入口摆到新一局面前（迟到成功也不再返回“提交中”的旧快照）。 - 新增 retry({ nickname })：只重试当前展示状态所属那一局的载荷（该局记下的 roundId 与比分）；仅当那一局就是当前对局时才采用用户最新填写的昵称（保持“昵称为空→补填→提交”的既有行为）。attempt() 增加 isRetry 标记，补交上一局不会抢走“当前对局”身份，新一局结束时仍会正常自动提交自己的最终分数。 2. public/app.js - renderSubmitState 用 state.stale 决定提交提示区域的显隐，上一局的迟到结果不会弹到新一局。 - 重试按钮改为调用 submitFlow.retry({ nickname })，不再直接把当前 game.score 交上去（原来就是把新一局 0 分记成最终成绩的根源）。 3. test/submit-flow.test.js：补充 5 个用例——上一局在途提交迟到成功/迟到失败（stale）的隔离、重试补交的是失败那一局的 roundId/昵称/分数、同一局内重试沿用该局分数并可采用新昵称、成功后重复重试不产生重复提交。 自测：npm test 全绿（53/53），node --test test/defects/stale-submit-repro.mjs 两个用例全部通过（缺陷场景下新一局 2836 分等最终成绩都能正确入库）。既有测试未做任何删除或放宽。

- 修改 `public/app.js`
- 修改 `src/submit-flow.js`
- 修改 `test/submit-flow.test.js`
- 提交：de79daa8e5

### 测试员新增测试

- 新增 `test/verify-acceptance.test.js`
- 提交：7cb7527c1c


## 4. 风险点

- `package.json:1` 依赖、构建或部署配置有改动，请确认
- `src/submit-flow.js:71` 上一局迟到的成功结果会把 state 换成上一局的 roundId 并将 stale 置为 true。若此时新一局已成功提交并显示了“成绩已记录”，该提示会被隐藏（后端数据仍正确）。极端慢网络竞态，建议人工确认是否可接受。（测试员提出）
- `src/store.js:47` scores.json 损坏或读取失败时只打印警告并按空数据启动，之后任意一次写入都会用空历史覆盖原文件，历史成绩会永久丢失；是否有备份/降级策略需要确认。（测试员提出）
- `public/app.js:76` 新一局开始后上一局的提交结果被整体隐藏（stale），若上一局是失败状态，用户再也无法补交那一局的成绩。需求未明确说明，建议确认这是否是期望行为。（测试员提出）

## 5. 实际运行过的命令

以下内容由程序在执行时记录，模型无法修改。

| 编号 | 角色 | 命令 | 退出码 |
|---|---|---|---|
| cmd-001 | 工程师 | `ls -la /workspace && cat /workspace/*.md 2>/dev/null \| head -50` | 0 ※ |
| cmd-002 | 工程师 | `node --version; npm --version; python3 --version` | 0 ※ |
| cmd-003 | 工程师 | `head -80 /workspace/faq.test.mjs; echo ---; git -C /workspace log --oneline \| he…` | 被禁止 |
| cmd-004 | 工程师 | `cd /workspace && node --test faq.test.mjs 2>&1 \| tail -20` | 0 ※ |
| cmd-005 | 工程师 | `cd /workspace && sed -n '173,237p' faq.test.mjs` | 0 |
| cmd-006 | 工程师 | `cd /workspace && node --test test/ 2>&1 \| tail -40` | 0 ※ |
| cmd-007 | 工程师 | `cd /workspace && node --test test/*.test.js 2>&1 \| tail -60` | 0 ※ |
| cmd-008 | 工程师 | `cd /workspace && (ls /usr/lib/node_modules 2>/dev/null; npm ls -g --depth=0 2>/d…` | 2 |
| cmd-009 | 工程师 | `cd /workspace && python3 - <<'EOF' import re p='public/app.js' s=open(p).read() …` | 0 ※ |
| cmd-010 | 工程师 | `cd /workspace && node --test test/page.test.js 2>&1 \| tail -50` | 0 ※ |
| cmd-011 | 工程师 | `cd /workspace && node --test test/*.test.js 2>&1 \| tail -15` | 0 ※ |
| cmd-012 | 工程师 | `cd /workspace && (PORT=3111 SCORES_FILE=/tmp/scores-smoke.json node server.js &)…` | 143 |
| cmd-013 | 工程师 | `cd /workspace && node --test test/*.test.js 2>&1 \| tail -15` | 0 ※ |
| cmd-014 | 工程师 | `cd /workspace && find . -path ./.git -prune -o -type f -print \| sort && echo "--…` | 0 ※ |
| cmd-015 | 工程师 | `cd /workspace && npm test 2>&1 \| tail -12` | 0 ※ |
| cmd-016 | 工程师 | `cd /workspace && node --test test/*.test.js 2>&1 \| tail -8 && node --test test/*…` | 0 ※ |
| cmd-017 | 工程师 | `cd /workspace && node --test faq.test.mjs 2>&1 \| grep -A6 "AssertionError" \| hea…` | 0 ※ |
| cmd-018 | 工程师 | `cd /workspace && (pkill -f "node server.js" \|\| true) && sleep 0.3 && (pgrep -af …` | 143 |
| cmd-019 | 工程师 | `pgrep -af "server.js" \|\| echo "no server running"; ls /workspace; ls /tmp/scores…` | 被禁止 |
| cmd-020 | 工程师 | `cd /workspace && ps -ef \| grep -c "[s]erver.js" ; ls -a` | 0 ※ |
| cmd-021 | 测试员 | `ls -la && cat package.json && ls test test/helpers src public` | 0 ※ |
| cmd-022 | 测试员 | `node --version` | 0 ※ |
| cmd-023 | 测试员 | `cat src/game.js src/submit-flow.js` | 0 ※ |
| cmd-024 | 测试员 | `cat src/store.js src/server.js public/app.js` | 0 ※ |
| cmd-025 | 测试员 | `cat test/store.test.js test/submit-flow.test.js test/helpers/fake-dom.js README.…` | 0 ※ |
| cmd-026 | 测试员 | `head -60 faq.test.mjs && git log --oneline \| head -20 && git status --short` | 0 ※ |
| cmd-027 | 测试员 | `npm test 2>&1 \| tail -30` | 0 ※ |
| cmd-028 | 测试员 | `cat > /tmp/exp.mjs <<'EOF' import { createGame, move } from '/workspace/src/game…` | 被禁止 |
| cmd-029 | 测试员 | `node --test test/acceptance.test.js` | 1 |
| cmd-030 | 测试员 | `node --test test/acceptance.test.js` | 0 |
| cmd-031 | 测试员 | `node --test test/defects/stale-submit-repro.mjs` | 1 |
| cmd-032 | 测试员 | `node --test test/acceptance.test.js` | 0 |
| cmd-033 | 测试员 | `npm test` | 0 |
| cmd-034 | 测试员 | `grep -n "function reset\\|submitting = \\|submittedRoundId" src/submit-flow.js && …` | 0 |
| cmd-035 | 测试员 | `grep -n "srcMatch\\|resolveStaticPath\\|body.nickname" src/server.js` | 0 |
| cmd-036 | 测试员 | `node --input-type=module -e "import { startServer } from './src/server.js'; impo…` | 0 |
| cmd-037 | 测试员 | `node --test faq.test.mjs` | 1 |
| cmd-038 | 测试员 | `grep -n "tmpPath\\|function persist" src/store.js` | 0 |
| cmd-039 | 程序复核（重跑 cmd-032） | `node --test test/acceptance.test.js` | 0 |
| cmd-040 | 程序复核（重跑 cmd-031） | `node --test test/defects/stale-submit-repro.mjs` | 1 |
| cmd-041 | 工程师 | `find . -type f -not -path "./node_modules/*" -not -path "./.git/*" \| head -50` | 0 ※ |
| cmd-042 | 工程师 | `sed -n 130,300p test/page.test.js` | 0 |
| cmd-043 | 工程师 | `grep -n "submit-flow\\|createSubmitFlow\\|reset\\|retry\\|submit-retry\\|submit-area\…` | 0 ※ |
| cmd-044 | 工程师 | `sed -n 540,880p test/acceptance.test.js` | 0 |
| cmd-045 | 工程师 | `sed -n 140,200p test/defects/stale-submit-repro.mjs` | 0 |
| cmd-046 | 工程师 | `tail -5 test/submit-flow.test.js` | 0 ※ |
| cmd-047 | 工程师 | `cat >> test/submit-flow.test.js <<'EOF' test('上一局在途提交迟到成功，不影响新一局的提交状态', async ()…` | 0 ※ |
| cmd-048 | 工程师 | `node --test test/ 2>&1 \| tail -40` | 0 ※ |
| cmd-049 | 工程师 | `cat package.json` | 0 ※ |
| cmd-050 | 工程师 | `node --test test/defects/stale-submit-repro.mjs` | 1 |
| cmd-051 | 工程师 | `cd /workspace && python3 - <<'PY' import re p='src/submit-flow.js' s=open(p).rea…` | 0 ※ |
| cmd-052 | 工程师 | `node --test test/defects/stale-submit-repro.mjs` | 0 |
| cmd-053 | 工程师 | `npm test 2>&1 \| tail -30` | 0 ※ |
| cmd-054 | 工程师 | `sed -n 175,215p test/submit-flow.test.js` | 0 |
| cmd-055 | 工程师 | `python3 - <<'PY' p='test/submit-flow.test.js' s=open(p).read() old = s[s.index("…` | 0 ※ |
| cmd-056 | 工程师 | `python3 - <<'PY' p='src/submit-flow.js' s=open(p).read() s=s.replace(""" async f…` | 0 ※ |
| cmd-057 | 工程师 | `node --test test/submit-flow.test.js 2>&1 \| head -60` | 0 ※ |
| cmd-058 | 工程师 | `sed -n 175,215p test/submit-flow.test.js` | 0 |
| cmd-059 | 工程师 | `cat > /tmp/dbg.mjs <<'EOF' import { createSubmitFlow } from '/workspace/src/subm…` | 被禁止 |
| cmd-060 | 工程师 | `sed -n 118,150p test/submit-flow.test.js` | 0 |
| cmd-061 | 工程师 | `npm test 2>&1 \| tail -15` | 0 ※ |
| cmd-062 | 工程师 | `node --test test/defects/stale-submit-repro.mjs faq.test.mjs 2>&1 \| tail -20` | 0 ※ |
| cmd-063 | 工程师 | `node --test test/defects/stale-submit-repro.mjs 2>&1 \| tail -12; sed -n 215,240p…` | 0 ※ |
| cmd-064 | 工程师 | `node --test --test-name-pattern="新游戏进行中" test/defects/stale-submit-repro.mjs 2>&…` | 0 ※ |
| cmd-065 | 工程师 | `node tmp-close-probe.mjs` | 0 |
| cmd-066 | 工程师 | `sed -e "s#\.\./\.\./src/server.js#./src/server.js#" -e "s#\.\./helpers/fake-dom.…` | 0 ※ |
| cmd-067 | 工程师 | `git status --short; git --no-pager diff -- public/app.js src/submit-flow.js \| he…` | 被禁止 |
| cmd-068 | 工程师 | `sed -n 60,100p public/app.js; echo ---; sed -n 130,155p public/app.js; echo ---;…` | 0 ※ |
| cmd-069 | 测试员 | `ls -la && cat package.json && ls -R src public test \| head -50` | 0 ※ |
| cmd-070 | 测试员 | `wc -l test/*.js test/helpers/*.js faq.test.mjs` | 0 ※ |
| cmd-071 | 测试员 | `git log --oneline -5 && git status --short` | 0 ※ |
| cmd-072 | 测试员 | `npm test 2>&1 \| tail -40` | 0 ※ |
| cmd-073 | 测试员 | `node --test test/defects/stale-submit-repro.mjs 2>&1 \| tail -20` | 0 ※ |
| cmd-074 | 测试员 | `cat > /tmp/zero-search.mjs <<'EOF' import { emptyBoard, cloneBoard, emptyCells, …` | 被禁止 |
| cmd-075 | 测试员 | `cat public/index.html` | 0 ※ |
| cmd-076 | 测试员 | `node --test test/verify-acceptance.test.js` | 1 |
| cmd-077 | 测试员 | `node --test --test-name-pattern "为 0 的结束对局" test/verify-acceptance.test.js` | 0 |
| cmd-078 | 测试员 | `node --test test/verify-acceptance.test.js` | 1 |
| cmd-079 | 测试员 | `node --test test/verify-acceptance.test.js` | 0 |
| cmd-080 | 测试员 | `node --test test/verify-acceptance.test.js` | 0 |
| cmd-081 | 测试员 | `npm test` | 0 |
| cmd-082 | 测试员 | `git status --short` | 0 ※ |
| cmd-083 | 程序复核（重跑 cmd-080） | `node --test test/verify-acceptance.test.js` | 0 |
| cmd-084 | 程序复核（重跑 cmd-081） | `npm test` | 0 |

※ 这类命令的退出码不能说明检查是否通过，不作为证据。

## 6. 没有验证的内容

- 真实浏览器中的渲染与样式（CSS 网格布局、排行榜 max-height 滚动、方向键长按与输入法行为）未验证；页面交互是通过仓库的极简 DOM 替身 test/helpers/fake-dom.js 驱动 public/app.js 验证的。（测试员提出）
- 多用户高并发提交未做压力测试，只验证了顺序提交与同一局的幂等去重。（测试员提出）
- 程序只能证明命令确实成功，不能证明命令足以说明标准，请对照第 2 节判断。

## 7. 用量

| 角色 | 模型 | 调用次数 | 输入 token | 输出 token | 费用 | 耗时（秒，含等待确认） |
|---|---|---|---|---|---|---|
| 产品经理 | deepseek/deepseek-v4-flash | 1 | 2658 | 1769 | 0.0022 USD | 9 |
| 工程师 | deepseek/deepseek-v4-flash | 72 | 2934410 | 77725 | 0.1259 USD | 19 |
| 测试员 | deepseek/deepseek-v4-flash | 57 | 4417641 | 111989 | 0.1956 USD | 397 |

合计：7546192 token，0.3237 USD。返工次数：1。
