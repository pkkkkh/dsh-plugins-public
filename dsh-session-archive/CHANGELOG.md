# CHANGELOG

## 0.3.2 — 2026-12-14

**独立会话组：定时任务旧会话不再等 7 天**

- 新增配置 `soloPrefixes` / `soloKeep`：标题以这些前缀开头的一类会话（默认 `主动问候`、`B站午读`、
  `B站晚读`、`B站自由读`、`日记本`）按「组内只留当前这一段」处理（`soloKeep` 默认 0）；新会话首轮跑完后
  立刻归档上一段，不再等 `noPrefixDays`（原来 7 天）。
- 日记本 2026-12-12 经主人确认「连历史一起收」：重启后第一次自愈会把 20 段旧日记会话收到只剩最新一段（正文文件不动）。
- 事件（`session/title`）、轮询（`scanOnce`）、自愈（`healOnce`）三条路径都接上了；
  `planStalePlain` 会跳过这些组，避免重复处理。
- 归档仍然只加 `archivedSessionIds`，绝不删文件；当前会话永远不动。

- 通道识别优先读会话元数据 `dshImChannel.channel`（`weixin` → 微信、`qq` → QQ …），读不到才退回标题「微信 · / QQ ·」前缀——修复不带前缀的 IM 会话被漏归档。
- 归档改走宿主 API `workspaceRegistry.archiveSession`（拿不到时退回直写 `workspace.json`），修复运行中的 DSH 内存旧名单覆盖磁盘归档结果。
- 配置默认 `keep` 3 → 2。

## 0.3.1 — 2026-12-01

**新会话开场更省、更准（借鉴「一键记忆档案」）**

- 新会话注入里加「近三天日记（头两行）」：不用再单读日记，开场就知道昨天到哪了。
- 注入提示词修改：从「先用 read 读 LONGTERM」→「先跑 `python scripts/memory-recall.py`（≤1600 字首屏）」，
  明确「不要整读 36KB 的 LONGTERM」，上下文压缩后也要先跑一次；脚本不存在时退回读文件开头。
