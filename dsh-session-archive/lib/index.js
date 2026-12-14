/**
 * dsh-session-archive —— IM 通道会话的归档 + 长期上下文交接
 *
 * 归档（原有能力，逻辑未改）：
 *   新开一个 IM 通道会话时，把「同一个通道」的旧会话归档（只归档、绝不删除），
 *   按通道分组、保留最近 keep 个、永远不动当前会话。
 *
 * 长期上下文交接（2026-11-09 改版）：
 *   不再为「最后一段会话」写一次性快照，而是维护一份跨会话累积的长期上下文：
 *     · 长期状态（模型 / 人维护）—— 插件只原样保留，永不覆盖
 *     · 会话时间线（插件维护）—— 每段会话一条，最新在上，超过 maxSessions 滚动丢弃
 *   写入时机：
 *     · 新 IM 会话出现 → 把即将退场的旧会话的事实并进去（新会话开局就能读到）
 *     · 每个 turn/end  → 把当前会话的最新一轮并进去（「一直在更新」）
 *   单一事实源：longterm-state.json；渲染成 LONGTERM.md（并镜像一份 AUTO-latest.md）。
 *   模型对 LONGTERM.md「长期状态」区的编辑，会在下一次渲染前被读回 state，不会被覆盖。
 *
 * 铁律（别改）：
 *   · 只归档，绝不删除：只往 workspace.json 的 global.archivedSessionIds 里加 id
 *   · 绝不按工作区清：按「通道前缀」分组，微信只清微信、QQ 只清 QQ
 *   · 保留最近 keep 个（默认 3），且永远不动当前会话
 *   · 自愈：每 healMs 对每个通道补跑一次归档；无通道前缀的旧会话按 noPrefixDays 天单独清
 *   · dryRun 默认 true：第一次上线只写日志，确认规则对了再改 false
 *   · 交接文档是「机械摘要」：只读 projcache，不调用模型、不花 token
 *   · 长期状态区（notes）插件永不覆盖，只原样搬运
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";

// 2026-11-16：本机绝对路径自动回退（换电脑/换用户名时不用手改配置）。
const WS_ROOT = (() => {
  try { return fileURLToPath(new URL("../../../../../", import.meta.url)).replace(/[\\/]+$/, ""); }
  catch { return ""; }
})();
function resolveDirPath(configured, fallback) {
  const value = String(configured ?? "").trim();
  if (value && (fs.existsSync(value) || fs.existsSync(path.dirname(value)))) return value;
  return fallback || value;
}
import { defineTool } from "@deepseek-ai/dsh-tools";
import path from "node:path";

const SEPS = [" ", "\t", "·", "・", "•", ":", "：", "-", "－", "—", "|", "｜", "/", "\\", "_"];

/** 标题是否以「通道名 + 分隔符」开头。 */
export function matchChannel(title, channels) {
  if (typeof title !== "string") return null;
  const t = title.trim();
  for (const ch of channels) {
    if (!t.startsWith(ch)) continue;
    const rest = t.slice(ch.length);
    if (!rest) continue;
    if (SEPS.includes(rest[0]) || /^\s/.test(rest[0])) return ch;
  }
  return null;
}

/**
 * 标题是否以这些前缀之一开头。
 * 用于「独立会话组」：定时任务每条开一个新会话，标题形如「主动问候（…） · 日期」，
 * 「（」「：」等后续字符不算分隔符，所以这里只看 startsWith，不要求 SEPS。
 */
export function matchPrefix(title, prefixes) {
  if (typeof title !== "string") return null;
  const t = title.trim();
  for (const p of prefixes) {
    if (p && t.startsWith(p)) return p;
  }
  return null;
}

/** 工作区路径 → sessions 目录名（--C-Users-YOURNAME-.dsh-im--）。 */
export function sessionsDirName(workspace) {
  return "--" + workspace.replace(/[:]/g, "").replace(/[\\/]/g, "-") + "--";
}

function readProj(projDir, id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(projDir, "sessions", id + ".json"), "utf8"));
  } catch {
    return null;
  }
}

function readTitle(projDir, id) {
  return readProj(projDir, id)?.record?.rows?.title?.val ?? "";
}

/** IM 插件把真实通道记在会话元数据 dshImChannel.channel（weixin / qq / …）。 */
const CHANNEL_CODE_NAMES = {
  weixin: "微信", wx: "微信", wechat: "微信",
  qq: "QQ",
  feishu: "飞书", lark: "飞书",
  wecom: "企业微信", wecomx: "企业微信",
  dingtalk: "钉钉",
  telegram: "Telegram", tg: "Telegram",
};

export function readChannelCode(projDir, id) {
  const ch = readProj(projDir, id)?.record?.rows?.dshImChannel?.val?.channel;
  return typeof ch === "string" ? ch.trim() : "";
}

/** 判通道：元数据优先（标题可能不带「微信 · / QQ ·」前缀），读不到再退回标题前缀。 */
export function resolveChannel(projDir, id, channels) {
  const code = readChannelCode(projDir, id).toLowerCase();
  if (code) {
    const name = CHANNEL_CODE_NAMES[code] ?? code;
    const hit = (channels ?? []).find((c) => {
      const s = String(c ?? "").trim();
      return s && (s.toLowerCase() === name.toLowerCase() || s.toLowerCase() === code);
    });
    if (hit) return hit;
  }
  return matchChannel(readTitle(projDir, id), channels);
}

/**
 * 纯函数：算出「该归档哪些」。
 */
export function planArchive({ sessionsDir, projDir, channel, matchTitle, channelOf, keep = 1, keepNewest = false, currentId, archived = [] }) {
  let names = [];
  try {
    names = fs.readdirSync(sessionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return { keep: [], archive: [], scanned: 0 };
  }

  const archivedSet = new Set(archived);
  const items = [];
  for (const id of names) {
    if (id === currentId || archivedSet.has(id)) continue;
    const title = readTitle(projDir, id);
    let matched;
    if (typeof matchTitle === "function") {
      matched = !!matchTitle(title, id);
    } else if (typeof channelOf === "function") {
      matched = channelOf(id) === channel;
    } else {
      matched = !!title && matchChannel(title, [channel]) === channel;
    }
    if (!matched) continue;
    let mtime = 0;
    try { mtime = fs.statSync(path.join(sessionsDir, id)).mtimeMs; } catch {}
    items.push({ id, mtime });
  }

  items.sort((a, b) => b.mtime - a.mtime);
  const n = Math.max(0, Math.min(Number(keep) || 0, items.length));
  // 自愈轮没有「当前会话」可传，但绝不能把最新那一段（可能正在跑）归档掉。
  const protectedCount = keepNewest ? Math.max(1, n) : n;
  return {
    keep: items.slice(0, protectedCount).map((x) => x.id),
    archive: items.slice(protectedCount).map((x) => x.id),
    scanned: names.length,
  };
}

/** 把 id 合并进 workspace.json 的 archivedSessionIds（原子写）。 */
export function archiveSessions(workspaceFile, ids) {
  if (!ids.length) return [];
  const doc = JSON.parse(fs.readFileSync(workspaceFile, "utf8"));
  const cur = new Set(doc?.global?.archivedSessionIds ?? []);
  const added = ids.filter((id) => !cur.has(id));
  if (!added.length) return [];
  for (const id of added) cur.add(id);
  doc.global.archivedSessionIds = [...cur].sort();

  const tmp = workspaceFile + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), "utf8");
  fs.renameSync(tmp, workspaceFile);
  return added;
}

const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};

/** 从 projcache 机械生成一份「单次会话」快照（不调用模型），仍写进 auto/ 目录供回看。 */
export function buildHandoff(projDir, sessionId, meta = {}) {
  const doc = readProj(projDir, sessionId);
  if (!doc) return null;
  const rows = doc?.record?.rows ?? {};
  const title = rows.title?.val ?? "(无标题)";
  const turns = rows.turnOutline?.val?.turns ?? [];
  const stats = rows.sessionStats?.val ?? {};
  const cwd = rows.workingDirectory?.val ?? "";

  const L = [];
  L.push(`# 自动交接 · ${title}`);
  L.push("");
  L.push(`> 由 \`dsh-session-archive\` 于 ${new Date().toISOString()} 机械生成；内容取自会话记录，未经模型润色。`);
  L.push("");
  L.push("## 基本");
  L.push("");
  L.push(`- 会话 id：\`${sessionId}\``);
  L.push(`- 标题：${title}`);
  L.push(`- 工作区：\`${cwd}\``);
  L.push(`- 轮次：${stats.turns ?? turns.length}　步数：${stats.steps ?? "?"}`);
  if (meta.channel) L.push(`- 通道：${meta.channel}`);
  L.push("");

  const recent = turns.slice(-8);
  if (recent.length) {
    L.push("## 最近对话");
    L.push("");
    for (const t of recent) {
      L.push(`### 第 ${t.turn} 轮`);
      L.push("");
      L.push(`**用户**：${clip(t.prompt, 200)}`);
      L.push("");
      L.push(`**助手**：${clip(t.response, 400)}`);
      L.push("");
    }
  }

  const prompts = turns.map((t) => String(t.prompt ?? ""));
  const pending = prompts.filter((p) => /未完成|待办|下一步|遗留|还没|待确认/.test(p)).slice(-5);
  if (pending.length) {
    L.push("## 用户提过的「待办 / 下一步」关键词");
    L.push("");
    for (const p of pending) L.push(`- ${clip(p, 120)}`);
    L.push("");
  }

  const last = turns[turns.length - 1];
  if (last?.response) {
    L.push("## 最后一条结论（原文摘要）");
    L.push("");
    L.push(clip(last.response, 1200));
    L.push("");
  }

  L.push("---");
  L.push("");
  L.push("> 接手的会话：读完这份，先确认哪几件事还没收尾，再决定要不要问用户。");
  return L.join("\n");
}

// ---------------------------------------------------------------------------
// 长期上下文：facts → state → markdown
// ---------------------------------------------------------------------------

export const NOTES_BEGIN = "<!-- longterm:notes:begin -->";
export const NOTES_END = "<!-- longterm:notes:end -->";

export const DEFAULT_NOTES = [
  "<!-- 由模型 / 人维护：当前进展、重要决定、未收尾事项。插件只原样保留，永不覆盖。 -->",
  "### 当前进展",
  "",
  "- （还没有记录）",
  "",
  "### 未收尾 / 待办",
  "",
  "- （没有）",
  "",
  "### 重要决定 / 坑",
  "",
  "- （没有）",
].join("\n");

/** 从 projcache 提取一段会话的「事实」（纯数据，不含渲染）。 */
export function extractFacts(projDir, sessionId, meta = {}) {
  const doc = readProj(projDir, sessionId);
  if (!doc) return null;
  const rows = doc?.record?.rows ?? {};
  const title = String(rows.title?.val ?? "").trim() || "(无标题)";
  const cwd = String(rows.workingDirectory?.val ?? "");
  const turns = (rows.turnOutline?.val?.turns ?? []).map((t) => ({
    turn: t.turn,
    prompt: String(t.prompt ?? ""),
    response: String(t.response ?? ""),
  }));
  const stats = rows.sessionStats?.val ?? {};

  // projcache 没有「开始时间」，用文件 mtime 当「最后活动」。
  let at = new Date().toISOString();
  try {
    at = new Date(fs.statSync(path.join(projDir, "sessions", sessionId + ".json")).mtimeMs).toISOString();
  } catch {}

  const last = turns[turns.length - 1];
  const pending = [...new Set(
    turns.map((t) => t.prompt)
      .filter((p) => /未完成|待办|下一步|遗留|还没|待确认/.test(p))
      .map((p) => clip(p, 120)),
  )].slice(-5);

  return {
    sid: sessionId,
    title,
    channel: meta.channel ?? null,
    cwd,
    at,
    turns: stats.turns ?? turns.length,
    steps: stats.steps ?? null,
    lastUser: clip(last?.prompt, 200),
    lastAssistant: clip(last?.response, 1500),
    pending,
    recent: turns.slice(-3).map((t) => ({
      turn: t.turn,
      prompt: clip(t.prompt, 150),
      response: clip(t.response, 400),
    })),
  };
}

/** 把一段会话的事实并进 state（按 sid 去重、最新在上、超过 maxSessions 丢弃最旧）。 */
export function upsertSession(state, facts, { maxSessions = 30 } = {}) {
  if (!state || typeof state !== "object") throw new TypeError("state must be an object");
  if (!facts?.sid) throw new TypeError("facts.sid is required");
  const list = Array.isArray(state.sessions) ? state.sessions : [];
  const i = list.findIndex((s) => s?.sid === facts.sid);
  const entry = {};
  for (const [k, v] of Object.entries(facts)) if (v !== undefined && v !== null) entry[k] = v;
  if (i >= 0) {
    const old = list[i];
    list[i] = {
      ...old,
      ...entry,
      // 新一轮如果没读出待办（比如只跑了半截），别把旧的冲掉
      pending: entry.pending?.length ? entry.pending : (old.pending ?? []),
    };
  } else {
    list.unshift(entry);
  }
  list.sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
  const n = Math.max(1, Number(maxSessions) || 30);
  state.sessions = list.slice(0, n);
  state.updated = new Date().toISOString();
  return state;
}

/** ISO 时间 → 本地（插件运行机器的时区）`YYYY-MM-DD HH:mm`。 */
export function fmtLocal(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso ?? "?");
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 渲染长期上下文 markdown。 */
export function renderLongterm(state, opts = {}) {
  const title = opts.title || "IM 工作区";
  const maxDetail = Number.isFinite(opts.maxDetail) ? opts.maxDetail : 2;
  const sessions = Array.isArray(state?.sessions) ? state.sessions : [];
  const notes = String(state?.notes ?? "").trim() || DEFAULT_NOTES;
  const updated = state?.updated ? fmtLocal(state.updated) : "?";

  const L = [];
  L.push(`# 长期上下文交接 · ${title}`);
  L.push("");
  L.push("> 这份文件是**跨会话持续更新**的长期上下文，不是某一次会话的快照。");
  L.push(`> 由 \`dsh-session-archive\` 自动维护（新会话开局时生成、之后每轮刷新）；上次更新：${updated}`);
  L.push("> 「长期状态」区由模型 / 人在两个 marker 之间维护，插件原样保留；「会话时间线」由插件维护，不要手改。");
  L.push("");
  L.push("## 长期状态");
  L.push("");
  L.push(NOTES_BEGIN);
  L.push(notes);
  L.push(NOTES_END);
  L.push("");
  L.push("## 会话时间线（新 → 旧）");
  L.push("");
  if (!sessions.length) {
    L.push("- （还没有记录）");
    L.push("");
  }
  sessions.forEach((s, i) => {
    const when = s.at ? fmtLocal(s.at) : "?";
    L.push(`### ${when} · ${s.title ?? "(无标题)"}`);
    L.push("");
    L.push(`<!-- sid:${s.sid ?? "?"} -->`);
    L.push(`- 轮次 ${s.turns ?? "?"}${s.steps != null ? ` / 步数 ${s.steps}` : ""}${s.channel ? ` · 通道 ${s.channel}` : ""}`);
    const lastRecent = s.recent?.[s.recent.length - 1]?.prompt;
    if (s.lastUser && s.lastUser !== lastRecent) L.push(`- 最后提问：${s.lastUser}`);
    if (s.lastAssistant) {
      const cap = i < maxDetail ? 900 : i < maxDetail + 3 ? 400 : 180;
      L.push(`- 最后结论：${clip(s.lastAssistant, cap)}`);
    }
    if (s.pending?.length) L.push(`- 待办线索：${s.pending.join("；")}`);
    if (i < maxDetail && Array.isArray(s.recent) && s.recent.length) {
      L.push("- 近几轮：");
      for (const t of s.recent) {
        L.push(`  - 第 ${t.turn} 轮 · 用户：${t.prompt || "（空）"}`);
        if (t.response) L.push(`    助手：${t.response}`);
      }
    }
    L.push("");
  });

  L.push("---");
  L.push("");
  L.push("> 接手的会话：先读「长期状态」，再有需要就看时间线里最近 2 段；做完重要的事记得把结论写回「长期状态」。");
  return L.join("\n");
}

/** 从已有 markdown 里取回「长期状态」区（模型 / 人的编辑以此为准）。 */
export function parseNotes(markdown) {
  if (typeof markdown !== "string") return null;
  const i = markdown.indexOf(NOTES_BEGIN);
  if (i < 0) return null;
  const j = markdown.indexOf(NOTES_END, i + NOTES_BEGIN.length);
  if (j < 0) return null;
  return markdown.slice(i + NOTES_BEGIN.length, j).replace(/^\s*\n/, "").replace(/\n\s*$/, "");
}

/** 新会话开局注入的交接正文：上一段会话摘要 + 长期状态摘要。 */
export function buildBridgeText(prevFacts, notes, { maxChars = 1800, diaryHeads = [] } = {}) {
  const cut = (s, n) => {
    const t = String(s ?? "");
    return t.length > n ? t.slice(0, n) + "…" : t;
  };
  const L = [];
  L.push("【上一段对话的自动交接 · 系统注入，不是用户的新消息】");
  if (prevFacts?.title) {
    L.push(`上一段：${prevFacts.title}（${fmtLocal(prevFacts.at)}，${prevFacts.turns ?? "?"} 轮）`);
  }
  if (prevFacts?.lastUser) L.push(`用户最后在问：${cut(prevFacts.lastUser, 200)}`);
  if (prevFacts?.lastAssistant) L.push(`上次的结论：${cut(prevFacts.lastAssistant, 700)}`);
  if (prevFacts?.pending?.length) L.push(`待办线索：${prevFacts.pending.join("；")}`);
  const n = String(notes ?? "").trim();
  if (n) L.push(`长期状态摘要：\n${cut(n, 600)}`);
  if (Array.isArray(diaryHeads) && diaryHeads.length) L.push("近三天日记（头两行）：\n" + diaryHeads.join("\n"));
  L.push("直接接着聊即可，不用复述这段交接。");
  const text = L.join("\n");
  return text.length > maxChars ? text.slice(0, maxChars) + "…" : text;
}

export function loadState(file) {
  try {
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!doc || typeof doc !== "object") return { version: 1, sessions: [], notes: "" };
    return {
      version: 1,
      updated: typeof doc.updated === "string" ? doc.updated : null,
      notes: typeof doc.notes === "string" ? doc.notes : "",
      sessions: Array.isArray(doc.sessions) ? doc.sessions : [],
    };
  } catch {
    return { version: 1, sessions: [], notes: "" };
  }
}

export function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}

function readText(file) {
  try { return fs.readFileSync(file, "utf8"); } catch { return null; }
}

function appendLog(file, line) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line + "\n", "utf8");
  } catch {}
}

const MUTEX = { chain: Promise.resolve() };
function serial(fn) {
  MUTEX.chain = MUTEX.chain.then(fn, fn);
  return MUTEX.chain;
}

export const name = "dsh-session-archive";
export const inject = ["systemPrompt", "tools"];

export function apply(ctx, config = {}) {
  const channels = (Array.isArray(config.channels) ? config.channels : [])
    .map((c) => String(c ?? "").trim())
    .filter(Boolean);
  const workspace = resolveDirPath(config.imWorkspace, WS_ROOT);
  const keep = Number(config.keep ?? 3);
  const dryRun = config.dryRun !== false;
  const autoHandoff = config.autoHandoff !== false;
  const logFile = resolveDirPath(config.logFile, WS_ROOT + "/logs/im-archive.log");
  const maxSessions = Math.max(1, Number(config.maxSessions ?? 30));
  // 新会话开局自动交接：写一份文档到 handoff/auto，并把摘要注入新会话
  const injectOnNew = config.injectOnNewSession !== false;
  const injectDocDir = String(config.injectDocDir || "").trim()
    || path.join(workspace, ".dsh", "handoff", "auto");
  const injectMaxChars = Math.max(300, Number(config.injectMaxChars ?? 1800));
  // 轮询兜底：session/event、session/created 在 App 重启后实测可能收不到，
  // 用低频扫描 projcache 保证「长期上下文一直在更新」+「新会话能拿到注入」。
  const pollMs = Math.max(4000, Number(config.pollMs ?? 8000));
  // 自愈：周期性补归档（2026-11-24 加）。session/created、session/title 在 App 重启窗口里会丢，
  // 而 scanOnce 只补注入、不补归档 → 那段时间新建/退场的会话会永久漏网（11-22 18:36 就漏了两条微信会话）。
  const healMs = Math.max(60000, Number(config.healMs ?? 15 * 60 * 1000));
  // 没有通道前缀的会话（日记本 / 读站 / 单条视频）不属于任何通道，按「超过这么多天」单独清。
  const noPrefixDays = Math.max(1, Number(config.noPrefixDays ?? 7));
  // 独立会话组（2026-12-12 加）：定时任务每条开一个新会话，标题形如
  // 「主动问候（…） · 2026-12-12 08:30」「B站午读（…） · …」「日记本：… · …」；这类会话不属于 IM 通道，
  // 原来只能等 noPrefixDays 天才收。现在按组内「只留当前这一段的 soloKeep 段旧会话」处理：
  // 默认 0 = 新会话首轮跑完就把上一段归档，不等 7 天。
  const soloPrefixes = (Array.isArray(config.soloPrefixes)
    ? config.soloPrefixes
    : ["主动问候", "B站午读", "B站晚读", "B站自由读", "日记本"])
    .map((s) => String(s ?? "").trim())
    .filter(Boolean);
  const soloKeep = Math.max(0, Number(config.soloKeep ?? 0));

  // ── longterm_search：在 LONGTERM.md 里按关键词检索（只读、免费、不联网）──
  // 2026-11-16 加：LONGTERM.md 已到 100KB 级别，全量读太贵，按需召回几片更划算。
  {
    // 2026-11-16：LONGTERM.md 路径也做回退（配置指向旧机器时按插件位置推导）
    const longtermPath = (() => {
      const configured = String(config.handoffLatest || "").trim();
      if (configured && fs.existsSync(configured)) return configured;
      const fromWs = path.join(WS_ROOT || "", ".dsh", "memory", "LONGTERM.md");
      if (WS_ROOT && fs.existsSync(fromWs)) return fromWs;
      if (configured) return configured;
      const cfgDir = String(config.handoffDir || "").trim()
        || path.join(resolveDirPath(config.imWorkspace, WS_ROOT), ".dsh", "memory", "auto");
      return path.join(path.dirname(cfgDir), "LONGTERM.md");
    })();

    const tokenize = (q) => {
      const set = new Set();
      for (const p of String(q || "").toLowerCase().split(/[\s,，、;；|]+/).filter(Boolean)) {
        set.add(p);
        const cjk = p.replace(/[^\u4e00-\u9fa5]/g, "");
        if (cjk.length >= 4) for (let i = 0; i + 2 <= cjk.length; i++) set.add(cjk.slice(i, i + 2));
      }
      return [...set].filter((t) => t.length >= 1);
    };

    try {
      ctx.tools.register(defineTool({
        name: "longterm_search",
        description:
          "在长期上下文 LONGTERM.md 里按关键词检索相关片段（只读、免费、不联网）。" +
          "文件很大（100KB+）时用它按需召回，而不是整体读。",
        parameters: {
          query: { type: "string", required: true, description: "关键词，空格分隔多个（支持中文二字切片）" },
          limit: { type: "integer", description: "返回几条（默认 6，最多 20）" },
        },
        output: {
          schema: { type: "object", additionalProperties: true, properties: {} },
          render: (_a, v) => [{ type: "text", text: String(v?.text ?? "") }],
        },
        async execute(args) {
          const q = String(args?.query ?? "").trim();
          const limit = Math.max(1, Math.min(20, Number(args?.limit ?? 6)));
          if (!q) return { ok: false, text: "请给一个关键词（可用空格分隔多个）。" };
          let text = "";
          try { text = fs.readFileSync(longtermPath, "utf8"); }
          catch (e) { return { ok: false, text: "读不到长期上下文：" + longtermPath + "（" + String(e?.message ?? e) + "）" }; }

          const lines = text.split(/\r?\n/);
          const blocks = [];
          let cur = null;
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!line.trim()) { if (cur) { blocks.push(cur); cur = null; } continue; }
            if (!cur) cur = { start: i + 1, lines: [] };
            cur.lines.push(line);
          }
          if (cur) blocks.push(cur);

          const tokens = tokenize(q);
          const scored = [];
          for (const b of blocks) {
            const body = b.lines.join("\n").toLowerCase();
            let score = 0;
            for (const t of tokens) {
              const hits = body.split(t).length - 1;
              if (hits > 0) score += hits;
            }
            if (score > 0) {
              if (tokens.some((t) => b.lines[0].toLowerCase().includes(t))) score += 3; // 标题命中加权
              scored.push({ ...b, score });
            }
          }
          if (!scored.length) return { ok: true, text: "LONGTERM.md 里没命中「" + q + "」（共 " + blocks.length + " 段 / " + lines.length + " 行）。" };
          scored.sort((a, b) => (b.score - a.score) || (a.start - b.start));
          const picked = scored.slice(0, limit).map((b) => {
            const body = b.lines.join("\n").replace(/\s+/g, " ").slice(0, 260);
            return "L" + b.start + "-" + (b.start + b.lines.length - 1) + " (score " + b.score + ")\n" + body;
          });
          return {
            ok: true,
            text: "在 LONGTERM.md 命中 " + scored.length + " 段（显示前 " + picked.length + "）｜文件 " + longtermPath
              + "\n\n" + picked.join("\n\n"),
          };
        },
      }));
    } catch (error) {
      ctx.logger?.warn?.("[dsh-session-archive] longterm_search 注册失败: " + String(error?.message ?? error));
    }
  }

  if (!channels.length || !workspace) {
    ctx.logger?.info?.("[dsh-session-archive] 没配置 channels / imWorkspace，空转");
    return;
  }

  // 2026-11-09 15:06：插件进程里的 process.env.DSH_HOME 可能拿不到（实测读到了 C 的旧 home），
  // 所以显式配置 dshHome 优先。
  const home = String(config.dshHome || "").trim()
    || process.env.DSH_HOME
    || path.join(process.env.USERPROFILE || "", ".dsh");
  const sessionsDir = path.join(home, "sessions", sessionsDirName(workspace));
  const projDir = path.join(home, "storages", "session_projcache");
  const workspaceFile = path.join(home, "storages", "workspace.json");
  const handoffDir = resolveDirPath(config.handoffDir, path.join(workspace, ".dsh", "memory", "auto"));
  const handoffLatest = resolveDirPath(config.handoffLatest, path.join(path.dirname(handoffDir), "LONGTERM.md"));
  const handoffMirror = String(config.handoffMirror || "").trim();
  const stateFile = String(config.handoffState || "").trim()
    || path.join(path.dirname(handoffLatest), "longterm-state.json");

  const done = new Set();
  const timers = new Set();
  const channelCache = new Map();
  const log = (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    if (logFile) appendLog(logFile, line);
    ctx.logger?.info?.("[dsh-session-archive] " + msg);
  };

  // 归档名单优先问运行时的 workspaceRegistry（实时、与宿主一致）；读不到才退回存储文件。
  const getArchivedIds = () => {
    try {
      const reg = typeof ctx.get === "function" ? ctx.get("workspaceRegistry") : undefined;
      const ids = reg?.archivedSessionIds;
      if (Array.isArray(ids)) return [...ids];
    } catch {}
    try {
      const ws = JSON.parse(fs.readFileSync(workspaceFile, "utf8"));
      return Array.isArray(ws?.global?.archivedSessionIds) ? ws.global.archivedSessionIds : [];
    } catch { return []; }
  };

  // 归档必须走宿主 API：直接改 workspace.json 会被宿主内存里的旧状态覆盖回去。
  async function archiveIds(ids, tag = "") {
    if (!ids?.length) return [];
    let reg = null;
    try { reg = typeof ctx.get === "function" ? ctx.get("workspaceRegistry") : null; } catch {}
    if (reg && typeof reg.archiveSession === "function") {
      const added = [];
      for (const id of ids) {
        try {
          await reg.archiveSession(id);
          added.push(id);
        } catch (e) {
          log(`POLL-ARCHIVE-SKIP [${tag}] ${id.replace(/^session-/, "").slice(0, 8)} ${e?.message ?? e}`);
        }
      }
      return added;
    }
    return archiveSessions(workspaceFile, ids);
  }

  log(`loaded: channels=${channels.join("/")} keep=${keep} solo=${soloPrefixes.join("/")}@${soloKeep} dryRun=${dryRun} autoHandoff=${autoHandoff} maxSessions=${maxSessions} home=${home} pollMs=${pollMs}`);

  // 让「新会话」知道有这么一份长期上下文（静态规则，靠模型遵守；不强制）
  // 2026-11-09：字段名必须是 text（不是 content），否则每次请求都会炸：
  //   TypeError: Cannot read properties of undefined (reading 'indexOf')
  //   —— 表现就是「助手不说话」。WorkBuddy 的回滚日志里抓到的正是这条。
  if (autoHandoff && config.promptInjection !== false) {
    try {
      ctx.systemPrompt?.section?.({
        name: "im:auto-handoff",
        order: 150,
        interpolate: false,
        text:
          "【IM 长期上下文】工作区 ~/.dsh/im 的会话共享一份长期上下文文件 " +
          `${handoffLatest}（跨会话累积：长期状态 + 会话时间线，插件会自动更新）。` +
          "处理本会话第一条用户消息时，**先跑 `python scripts/memory-recall.py`**（≤1600 字首屏：长期状态 18 行 + 近三天日记头两行；要看骨架加 `--index`），脚本不在就直接 read 文件开头。**不要整读**它（36KB 级，太贵），细节用 `longterm_search` 或 grep；**上下文被压缩后也先跑一次**。**不要**在回复里声明「已接上上一段对话…」，用户明确不喜欢这句；文件不存在就跳过。\n" +
          "这份文件是长期记忆：本轮如果完成了重要工作、做出决定、或发现新的未收尾事项，" +
          "请用 edit 更新其中「长期状态」区（两个 marker 之间）——覆盖过时信息、保持精炼，别堆流水账；" +
          "「会话时间线」由插件维护，不要手改。",
      });
    } catch (e) {
      log(`systemPrompt section failed: ${e?.message ?? e}`);
    }
  }

  // ---------------- 长期上下文状态 ----------------
  const state = loadState(stateFile);
  const existing = readText(handoffLatest);
  const existingNotes = existing ? parseNotes(existing) : null;
  if (existingNotes !== null && existingNotes.trim()) state.notes = existingNotes;

  let lastRendered = "";

  function persist(reason) {
    try {
      // 模型可能刚编辑过 LONGTERM.md 的「长期状态」区 → 以磁盘上的为准
      const cur = readText(handoffLatest);
      const notes = cur ? parseNotes(cur) : null;
      if (notes !== null && notes.trim() && notes !== state.notes) state.notes = notes;

      state.updated = new Date().toISOString();
      const text = renderLongterm(state, {
        title: String(config.contextTitle || "").trim() || "IM 工作区",
        maxDetail: 2,
      });
      if (text === lastRendered && text === cur) return;

      saveState(stateFile, state);
      writeTextAtomic(handoffLatest, text);
      if (handoffMirror) writeTextAtomic(handoffMirror, text);
      lastRendered = text;
      log(`CONTEXT ${reason} sessions=${state.sessions.length} bytes=${text.length}`);
    } catch (e) {
      log(`CONTEXT-FAIL ${reason} ${e?.message ?? e}`);
    }
  }

  /** 会话 id → 通道（命中才算 IM 会话；只缓存命中，标题可能还没生成）。 */
  function channelFor(id) {
    const hit = channelCache.get(id);
    if (hit) return hit;
    const ch = resolveChannel(projDir, id, channels);
    if (ch) channelCache.set(id, ch);
    return ch;
  }

  function factsFor(id) {
    const doc = readProj(projDir, id);
    if (!doc) return null;
    // 不再按 cwd 过滤：IM 会话中途 cd 到别处（例如 agent 切工作目录）也要继续跟踪；
    // 通道前缀（标题）已足够区分是不是 IM 会话。
    return extractFacts(projDir, id, { channel: channelFor(id) });
  }

  // ---------- 新会话开局自动交接 ----------
  const injected = new Set();
  const pendingInjects = new Set(); // 防并发重试（session/created 与轮询可能同时触发）

  /** 同工作区、最近的「另一段」IM 会话。 */
  function latestOtherImSession(currentId) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(projDir, "sessions"))
        .filter((f) => f.startsWith("session-") && f.endsWith(".json"))
        .map((f) => f.slice(0, -".json".length));
    } catch {
      return null;
    }
    let best = null;
    for (const id of names) {
      if (id === currentId) continue;
      const title = readTitle(projDir, id);
      if (!resolveChannel(projDir, id, channels)) continue;
      let mt = 0;
      try { mt = fs.statSync(path.join(projDir, "sessions", id + ".json")).mtimeMs; } catch {}
      if (!best || mt > best.mt) best = { id, mt, title };
    }
    return best;
  }

  /**
   * 给新会话注入交接：写一份文档到 handoff/auto，再把摘要 inject 进新会话。
   * agent 可能还没激活、projcache 也可能还没落盘 → 最多重试约 15 秒。
   */
  function tryInjectHandoff(sid, attempt = 0) {
    if (!injectOnNew || injected.has(sid)) return;
    if (attempt === 0) {
      if (pendingInjects.has(sid)) return; // 已有一个重试循环在跑
      pendingInjects.add(sid);
    }
    const retry = () => {
      if (attempt >= 200) {
        log(`INJECT-GIVEUP ${sid}（100 秒内没等到空闲/就绪）`);
        pendingInjects.delete(sid);
        return;
      }
      const t = setTimeout(() => { timers.delete(t); tryInjectHandoff(sid, attempt + 1); }, 500);
      timers.add(t);
      if (typeof t.unref === "function") t.unref();
    };

    // 确认新会话确实是本工作区的（projcache 还没写就等一等）
    const cur = readProj(projDir, sid);
    if (!cur) return retry();
    const curCwd = String(cur?.record?.rows?.workingDirectory?.val ?? "");
    const curTitle = String(cur?.record?.rows?.title?.val ?? "");
    if (curTitle || readChannelCode(projDir, sid)) {
      // 标题已生成：以 IM 通道（元数据优先、标题前缀兜底）为准（cwd 可能被 agent 中途改掉）
      if (!resolveChannel(projDir, sid, channels)) { pendingInjects.delete(sid); return; }
    } else if (curCwd && path.resolve(curCwd).toLowerCase() !== path.resolve(workspace).toLowerCase()) {
      // 标题还没生成时用 cwd 兜底
      pendingInjects.delete(sid);
      return;
    }
    // 有较多历史的会话（例如被恢复的旧会话）不当作「新会话」注入
    const curTurns = cur?.record?.rows?.turnOutline?.val?.turns?.length ?? 0;
    if (curTurns > 2) { pendingInjects.delete(sid); return; }

    // 只在会话空闲时注入：首轮还在跑（append 中）就别抢——2026-11-09 15:20 实测
    // 注入和首条消息的 append 撞车会触发 INTERNAL_UNKNOWN，让用户那条消息失败。
    const stats = cur?.record?.rows?.sessionStats?.val ?? {};
    const turnList = cur?.record?.rows?.turnOutline?.val?.turns ?? [];
    const lastTurn = turnList[turnList.length - 1];
    const lastDone = lastTurn && String(lastTurn.response ?? "").trim().length > 0;
    if (stats.openStep || !lastDone) return retry();

    const prev = latestOtherImSession(sid);
    if (!prev) return; // 没有旧会话可交接

    const agents = (() => { try { return ctx.get?.("agents"); } catch { return null; } })();
    const agent = agents?.get?.(sid);
    if (!agent || typeof agent.inject !== "function") return retry();

    try {
      const channel = resolveChannel(projDir, prev.id, channels) || matchChannel(prev.title, channels);
      const facts = extractFacts(projDir, prev.id, { channel });
      const md = buildHandoff(projDir, prev.id, { channel });
      let docPath = "";
      if (md) {
        fs.mkdirSync(injectDocDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 13);
        docPath = path.join(injectDocDir, `${stamp}-${prev.id.replace(/^session-/, "").slice(0, 8)}.md`);
        fs.writeFileSync(docPath, md, "utf8");
      }
      const diaryHeads = (() => {
        try {
          const dir = path.join(workspace, "diary");
          if (!fs.existsSync(dir)) return [];
          const files = fs.readdirSync(dir).filter((x) => /^\d{4}-\d{2}-\d{2}\.md$/.test(x)).sort().slice(-3);
          return files.map((x) => {
            const body = fs.readFileSync(path.join(dir, x), "utf8").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            return `- ${x.slice(0, 10)}：${body.slice(1, 3).join(" / ").slice(0, 120)}`;
          });
        } catch { return []; }
      })();
      const text = buildBridgeText(facts, state.notes, { maxChars: injectMaxChars, diaryHeads })
        + (docPath ? `\n（完整交接文档：${docPath}）` : "");
      agent.inject({ content: [{ type: "text", text }], source: { kind: "dsh-session-archive" } });
      injected.add(sid);
      pendingInjects.delete(sid);
      log(`INJECT new=${sid} prev=${prev.id} chars=${text.length} doc=${docPath || "-"}`);
    } catch (e) {
      // 常见：新会话正在发布第一条消息（append 重入限制）→ 退避重试，别只靠标题事件兜底
      log(`INJECT-FAIL ${sid} ${e?.message ?? e}`);
      retry();
    }
  }

  // 微信 /new 之后第一条消息会创建新会话 → 在这里把上一段交接注入进去
  ctx.on("session/created", (session) => {
    const sid = session?.id;
    if (!sid) return;
    const cwd = String(session?.header?.cwd ?? session?.cwd ?? "");
    if (cwd && path.resolve(cwd).toLowerCase() !== path.resolve(workspace).toLowerCase()) return;
    tryInjectHandoff(sid);
  }, { global: true });

  // ---------- 轮询兜底 ----------
  const metaCache = new Map(); // sid -> { mt, title, cwd, channel, im }
  let pollSeeded = false;

  function refreshFacts(sid, reason) {
    serial(async () => {
      const facts = factsFor(sid);
      if (!facts) return;
      upsertSession(state, facts, { maxSessions });
      persist(reason);
    });
  }

  let pollTick = 0;
  function scanOnce() {
    pollTick += 1;
    let names = [];
    try {
      names = fs.readdirSync(path.join(projDir, "sessions"))
        .filter((f) => f.startsWith("session-") && f.endsWith(".json"));
    } catch (e) {
      log(`POLL-FAIL readdir ${e?.message ?? e}`);
      return;
    }
    const changed = [];
    for (const f of names) {
      const sid = f.slice(0, -".json".length);
      let mt = 0;
      try { mt = fs.statSync(path.join(projDir, "sessions", f)).mtimeMs; } catch { continue; }
      const old = metaCache.get(sid);
      if (old && old.mt === mt) continue;
      const doc = readProj(projDir, sid);
      if (!doc) continue;
      const rows = doc?.record?.rows ?? {};
      const title = String(rows.title?.val ?? "");
      const cwd = String(rows.workingDirectory?.val ?? "");
      const ch = resolveChannel(projDir, sid, channels);
      const solo = ch ? null : matchPrefix(title, soloPrefixes);
      metaCache.set(sid, { mt, title, cwd, channel: ch, solo, im: !!ch });
      if (ch || solo) changed.push({ sid, existed: !!old });
    }
    log(`POLL tick=${pollTick} files=${names.length} changed=${changed.length} known=${metaCache.size}`);
    if (!pollSeeded) {
      pollSeeded = true; // 第一次只建立基线，不注入、不刷新
      log(`POLL baseline sessions=${metaCache.size}`);
      return;
    }
    for (const s of changed) {
      if (!s.existed) {
        const meta = metaCache.get(s.sid);
        if (meta?.channel) {
          tryInjectHandoff(s.sid);
          archiveOnNewSession(s.sid, { channel: meta.channel });
        } else if (meta?.solo) {
          archiveOnNewSession(s.sid, { prefix: meta.solo });
        }
      } else {
        refreshFacts(s.sid, `poll ${s.sid.slice(-12)}`);
      }
    }
  }

  /**
   * 归档同通道旧会话（只加 id，不删文件）。
   * 只有「新会话已经真正用起来」（第一轮有回复）才归档——否则会出现
   * 「新对话还没建好，旧对话先被藏起来」的情况（2026-11-09 15:22 实测）。
   */
  async function archiveOnNewSession(sid, group = {}, attempt = 0) {
    const channel = group.channel || null;
    const prefix = group.prefix || null;
    if (!channel && !prefix) return;
    const cur = readProj(projDir, sid);
    const turns = cur?.record?.rows?.turnOutline?.val?.turns ?? [];
    const last = turns[turns.length - 1];
    const ready = last && String(last.response ?? "").trim().length > 0;
    if (!ready) {
      if (attempt < 12) {
        const t = setTimeout(() => {
          timers.delete(t);
          archiveOnNewSession(sid, group, attempt + 1);
        }, 10000);
        timers.add(t);
        if (typeof t.unref === "function") t.unref();
      } else {
        log(`ARCHIVE-GIVEUP ${sid}（新会话一直没有完成首轮）`);
      }
      return;
    }
    try {
      const archived = getArchivedIds();
      const plan = planArchive({
        sessionsDir,
        projDir,
        channel,
        matchTitle: prefix ? (t) => String(t).startsWith(prefix) : undefined,
        channelOf: !prefix ? (id) => resolveChannel(projDir, id, channels) : undefined,
        keep: prefix ? soloKeep : keep,
        currentId: sid,
        archived,
      });
      const pretty = (ids) => ids.map((id) => id.replace(/^session-/, "").slice(0, 8)).join(",");
      if (!plan.archive.length) return;
      const tag = prefix ? `solo:${prefix}` : `channel:${channel}`;
      if (dryRun) {
        log(`POLL-DRY-RUN [${tag}] would archive: ${pretty(plan.archive)}`);
        return;
      }
      const added = await archiveIds(plan.archive, tag);
      if (added.length) log(`POLL-ARCHIVED [${tag}] ${added.length}: ${pretty(added)}`);
      else log(`POLL-ARCHIVE-NOOP [${tag}] ${plan.archive.length} 条没生效`);
    } catch (e) {
      log(`POLL-ARCHIVE-FAIL ${e?.message ?? e}`);
    }
  }

  /**
   * 无通道前缀的旧会话：不属于任何 IM 通道，所以 planArchive 筛不到它们。
   * 规则：有标题、且目录 mtime 早于 noPrefixDays 天才归档（只加 id，不删文件）。
   */
  function planStalePlain({ archived = [] } = {}) {
    const out = { archive: [], scanned: 0 };
    let names = [];
    try {
      names = fs.readdirSync(sessionsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return out;
    }
    const archivedSet = new Set(archived);
    const cutoff = Date.now() - noPrefixDays * 86400000;
    for (const id of names) {
      if (archivedSet.has(id)) continue;
      out.scanned += 1;
      const title = readTitle(projDir, id);
      if (!title) continue;                        // 还没用起来 / 没标题 → 别动
      if (resolveChannel(projDir, id, channels)) continue; // 有通道（元数据或前缀）的交给通道规则
      if (matchPrefix(title, soloPrefixes)) continue; // 独立会话组交给组规则
      let mt = 0;
      try { mt = fs.statSync(path.join(sessionsDir, id)).mtimeMs; } catch { continue; }
      if (mt < cutoff) out.archive.push(id);
    }
    return out;
  }

  /**
   * 自愈一轮：①每个通道按 keep 补归档 ②无前缀旧会话按 noPrefixDays 清。
   * 补的是「事件丢了」的那种漏网，不改 keep 的语义（最新 keep 个永远留着，当前会话在最前面）。
   */
  let healRunning = false;
  function healOnce(trigger) {
    if (healRunning) return;
    healRunning = true;
    serial(async () => {
      try {
        const archivedSet = new Set(getArchivedIds());
        const pretty = (ids) => ids.map((id) => id.replace(/^session-/, "").slice(0, 8)).join(",");
        const picks = [];
        let scanned = 0;
        for (const ch of channels) {
          let plan;
          try {
            plan = planArchive({ sessionsDir, projDir, channel: ch, channelOf: (id) => resolveChannel(projDir, id, channels), keep, archived: [...archivedSet] });
          } catch (e) {
            log(`HEAL-PLAN-FAIL ${ch} ${e?.message ?? e}`);
            continue;
          }
          scanned += plan.scanned;
          for (const id of plan.archive) { picks.push(id); archivedSet.add(id); }
        }
        for (const p of soloPrefixes) {
          let plan;
          try {
            plan = planArchive({
              sessionsDir,
              projDir,
              matchTitle: (t) => String(t).startsWith(p),
              keep: soloKeep,
              keepNewest: true,
              archived: [...archivedSet],
            });
          } catch (e) {
            log(`HEAL-PLAN-FAIL solo:${p} ${e?.message ?? e}`);
            continue;
          }
          scanned += plan.scanned;
          for (const id of plan.archive) { picks.push(id); archivedSet.add(id); }
        }
        const plain = planStalePlain({ archived: [...archivedSet] });
        scanned += plain.scanned;
        for (const id of plain.archive) { picks.push(id); archivedSet.add(id); }
        if (!picks.length) {
          log(`HEAL ${trigger} nothing-to-do scanned=${scanned}`);
          return;
        }
        if (dryRun) {
          log(`HEAL-DRY-RUN ${trigger} would archive ${picks.length}: ${pretty(picks)}`);
          return;
        }
        const added = await archiveIds(picks, trigger);
        if (added.length) log(`HEAL ${trigger} archived=${added.length}: ${pretty(added)}`);
        else log(`HEAL ${trigger} noop picks=${picks.length}`);
      } catch (e) {
        log(`HEAL-FAIL ${trigger} ${e?.message ?? e}`);
      } finally {
        healRunning = false;
      }
    });
  }

  const pollTimer = setInterval(scanOnce, pollMs);
  if (typeof pollTimer.unref === "function") pollTimer.unref();
  // 启动即扫一次（建基线）
  scanOnce();
  // 启动后 90 秒先自愈一次（补上重启窗口里漏掉的），之后每 healMs 一轮
  const healBootTimer = setTimeout(() => { healOnce("boot"); }, 90000);
  if (typeof healBootTimer.unref === "function") healBootTimer.unref();
  const healTimer = setInterval(() => healOnce("poll"), healMs);
  if (typeof healTimer.unref === "function") healTimer.unref();

  // 每轮结束后刷新「当前会话」在长期上下文里的位置（「一直在更新」）
  function scheduleRefresh(sessionId) {
    if (timers.size > 64) return;
    const t = setTimeout(() => {
      timers.delete(t);
      serial(async () => {
        if (!channelFor(sessionId)) return;
        const facts = factsFor(sessionId);
        if (!facts) return;
        upsertSession(state, facts, { maxSessions });
        persist(`turn-end ${sessionId.slice(-12)}`);
      });
    }, 1200);
    timers.add(t);
    if (typeof t.unref === "function") t.unref();
  }

  // global: true —— 订阅所有会话的事件（否则 App 重启/会话恢复后可能收不到 turn/end，
  // 2026-11-09 14:30 后观察到 CONTEXT 日志不再出现）。过滤条件在 handler 内部。
  ctx.on("session/event", (session, event) => {
    if (!event) return;
    if (event.type === "turn/end") {
      const sid = session?.id;
      if (sid) scheduleRefresh(sid);
      return;
    }
    if (event.type !== "session/title") return;

    const title = event.data?.title;
    const currentId = session?.id;
    const channel = (currentId && channelFor(currentId)) || matchChannel(title, channels);
    const soloPrefix = channel ? null : matchPrefix(title, soloPrefixes);
    if (!channel && !soloPrefix) return;
    if (!currentId || done.has(currentId)) return;
    done.add(currentId);
    if (channel) channelCache.set(currentId, channel);

    // 独立会话组：只归档旧的，不做 IM 那套快照 / 注入
    if (soloPrefix) {
      archiveOnNewSession(currentId, { prefix: soloPrefix });
      return;
    }

    // 兜底：如果 session/created 时没注入成功（例如 agent 还没激活），标题出来后补一次
    tryInjectHandoff(currentId);

    serial(async () => {
      let plan;
      try {
        plan = planArchive({ sessionsDir, projDir, channel, channelOf: (id) => resolveChannel(projDir, id, channels), keep, currentId });
      } catch (e) {
        log(`PLAN-FAIL ${currentId} ${e?.message ?? e}`);
        return;
      }
      const pretty = (ids) => ids.map((id) => id.replace(/^session-/, "").slice(0, 8)).join(",");
      log(`TITLE "${String(title).slice(0, 24)}" channel=${channel} current=${currentId} scanned=${plan.scanned} keep=${plan.keep.length} archive=${plan.archive.length}`);

      // ① 给「即将退场的那个旧会话」留一份单次快照（审计用），并并进长期上下文
      if (autoHandoff && plan.keep[0]) {
        const prevId = plan.keep[0];
        try {
          const md = buildHandoff(projDir, prevId, { channel });
          if (md) {
            fs.mkdirSync(handoffDir, { recursive: true });
            const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 13);
            const file = path.join(handoffDir, `${stamp}-${prevId.replace(/^session-/, "").slice(0, 8)}.md`);
            fs.writeFileSync(file, md, "utf8");
            log(`SNAPSHOT prev=${prevId} -> ${file} (${md.length} bytes)`);
          } else {
            log(`SNAPSHOT-SKIP prev=${prevId}（读不到 projcache）`);
          }
          const facts = factsFor(prevId);
          if (facts) {
            upsertSession(state, { ...facts, channel }, { maxSessions });
            log(`CONTEXT-MERGE prev=${prevId} title="${facts.title}"`);
          }
        } catch (e) {
          log(`HANDOFF-FAIL ${e?.message ?? e}`);
        }
        persist(`new-session ${currentId.slice(-12)}`);
      }

      // ② 归档旧会话（等新会话首轮真正完成后再归档）
      archiveOnNewSession(currentId, { channel });
    });
  }, { global: true });

  // 清理未触发的定时器（插件卸载 / 进程退出时）
  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      clearInterval(pollTimer);
      clearTimeout(healBootTimer);
      clearInterval(healTimer);
    }, "dsh-session-archive: pending refresh timers");
  }
}
