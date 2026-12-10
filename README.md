# 多枪赛事寄存交接台

值守组用合成资料复盘寄存包的收件、运输及领取。包件只能处于一处，只有收齐各岗材料时才可发可回查清单。项目不处理真实参赛者或身份资料。

使用 Node.js 22。先执行 npm ci 装锁定的开发依赖，然后用 npm test、npm run build 和 npm run acceptance 验证。npm run desk -- --help 显示各命令的参数。验收入口会在临时目录构造样例。以下规则及时间只服务离线样例。

使用 encode 可以将一个合成 JSON 文件写成原件。文件携带 shift、team、batch 和 rows，明细均有 kind、box、at、seq。时刻是当天相对整数毫秒，序号从 1 连续，动作时间不回拨。receive 还带 wave、origin、stub。load 带 run，unload 带 run 与 tent。领取 claim 需要 tent 及对应的 stub，取消 cancel 只作用于仍在原点的包件。帐篷间转交分发出、接收两份原始记录：发出 `transfer` 带 `lane` 与 `from`（原帐），把已在原帐的包移入该车道的“转运中”位置并立即腾出原帐容量；接收 `transferReceive` 带 `lane` 与 `tent`（新帐），把转运中的包落入新帐。接收落帐与既有 `unload` 共用新帐的同一容量池，新帐已满时接收以 `capacity` 拒绝且不改动位置，包留在转运中（记入 waiting），待领取等动作腾出空位后由后续接收记录（新批次或补送原件）完成；已落位的包不会被迟来的更正或重复动作挤出。包号和取件条当天不复用。读入的包件记录不要求所有动作同在一份原件，但只应用确实封条完整的资料。`transfer`/`transferReceive` 也接受 dispatch、send、handoff、relay、accept 等近义 kind 与 source/target/destination/handoff 等别名字段，解析后一律归一到上述规范动作。

每个包帧从四个 ASCII 字节 BD01 开始，接 4 字节大端正文长度，正文是 UTF-8 JSON，然后有正文的 32 字节 SHA-256 和 CRLF。支持任意读边界。开头必须是 open version 1。最后有 seal，包含明细条数及按序拼接明细正文后的 SHA-256。损坏长度失去后续边界的依据时停止识别包帧；能定位结束的校验失败保留原件位置。位置以 0 开始，结束不包含在范围内。

用 replay 查看完整库存、分车交接、帐篷转交、拒绝原因和原件位置信息。每一份 --archive 以 LABEL=PATH 指定，标签用于定位原件。--policy 指向包含班次、线路、各点容量和帐篷转交车道的 JSON；可选 `transfers` 为 `[{ id, from, to, capacity? }]`，`from`/`to` 必须是已登记帐篷，`capacity` 是转运车道自身的在途上限（默认 30000，不约束新帐落位），也可用 `relays` 等别名节与 source/destination 字段。动作按报送时间排序，同包同刻有多条变更则均进入争用。已有合法包件因一次拒绝不离开当前位置。完全相同的来件不二次登记。同队同号异文时两份均待查。

用 `relay`（别名 `transfer`、`handoff`）加同样的 --policy/--archive，可一次同看原帐、转运车道、新帐及车、原点的真实 used/limit/free/maxUsed 与在箱清单：`lanes` 给出每条车道 sent/received/inTransit/waiting/delivered，`claimable` 按 --at 的波次领取窗口把当前可领包归到帐篷（不传 --at 时只给最终容量与车道状态），`staying` 列出原帐中从未有合法发出记录、因此必须继续只在原帐显示的留帐大件。`--lane` 只看一条车道及其两端，`--box` 额外附该包的完整动作链；`--out` 把看板写入新路径。用 `trace --box`（与 `evidence --box` 同形）可从一笔/一包动作回查 from、current、拒绝原因与对应原件字节。`replay` 的输出同时含 `result.relays` 与 `board`，供其它核对复用。

用 counter 加 --wave 和 --at 读取已收证据所能重放的时点及可取状态，无法消除未提交的历史资料影响。用 compare 加 --widths 对照多种读宽，evidence 加 --box 回读对应来件字节；diff 用 --revised 提供新的原件集合来找变更。issue 把已收齐的快照写新路径；verify 将已签清单与同样合成原件重放核对，摘要用于一致性检查，不承担身份认证。

用 survey 和 --counts 对照某一时点的帐篷、车、原点及转运车道盘点，输入 JSON 包含 shift、at、counts。每份盘点带 kind（origin、van、tent 或 transfer）、id、sealed 和 boxes。未闭合的盘点和未提交的盘点只指出待核处，不把暂缺填报当成已确认丢失。闭合盘点里多处都扫入同一包时显示所有来源。

可在策略中用 teamRules 为每个 requiredTeams 项登记 team 和 actions。角色未被授权的动作保留在拒绝记录中，不能占用库存或造成同刻争用。actions 可写规范动作名 receive、load、unload、claim、cancel、transfer、transferReceive，也接受前述近义别名。不配置 teamRules 的既有交件沿用按资料组进行归档的规则。

帐篷转交的一致性按同一套重放规则保证：发出与接收是各自封条完整的原件，接收未确认时包的位置是 transfer 车道，counter 状态为 transferring（容量拒绝且最近一次接收被拒时带 waiting=true），不会出现在任何帐篷的 collect 可领名单；确认接收后全系统只有新帐一处可领，原帐在发出时已腾位。两边记录无论按何种读宽分块、是否追加字节相同的重复原件，重放得到的 capacity、inventory.relays 与 relay 看板的可领分组完全一致；重复或迟来的矛盾动作只会进入拒绝记录，已落位包件的位置与容量不变。
