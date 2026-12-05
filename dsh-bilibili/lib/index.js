/**
 * dsh-bilibili — DeepSeek Harness tool plugin.
 *
 * Registers the model-facing `bilibili_extract` tool on ctx.tools:
 * extract a Bilibili video's text information first (metadata, transcript,
 * comments, danmaku), then capture keyframes at subtitle-driven timestamps,
 * and hand everything to the model for the final summary. Frame images are
 * saved as files and referenced by absolute path so the model can read_image
 * the ones it needs.
 *
 * Cordis plugin module: exports name / inject / Config / apply.
 *
 * @module dsh-bilibili
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { extractAll } from "./extractor.js";
import { buildSheet } from "./sheet.js";
import { formatExtraction, renderEnvReport } from "./format.js";
import { getEnvReport } from "./envcheck.js";
import {
  startQrLogin,
  pollQrLogin,
  loadStoredSessdata,
  saveManualSessdata,
  clearCredentials,
  credentialStatus,
} from "./login.js";

/** Cordis plugin name used by loader diagnostics. */
const name = "bilibili";

/** Services required by the tool plugin. */
const inject = ["tools", "systemPrompt"];

const DEFAULT_CONFIG = {
  sessdata: "",
  commentLimit: 20,
  maxFrames: 6,
  extractFrames: true,
  downloadVideo: true,
  keepVideo: false,
  maxVideoMinutes: 30,
  // 预算闸（2026-11-27）：480p 的 30 分钟视频约 30MB；120MB 足够，超了就改远程抽帧
  maxDownloadMb: 120,
  quality: 32,
  detectScenes: true,
  sceneThreshold: 0.4,
  sharpFrames: true,
  asrProvider: "bcut",
  crossCheckAsr: false,
  // 只有 AI 中文轨时多探几次人工 CC 轨（多约 2.4 秒，换来更稳的双轨交叉校验）
  probeManualTrack: true,
  whisperBin: "whisper-cli",
  whisperModel: "medium",
  whisperModelDir: "",
  whisperLanguage: "zh",
  whisperThreads: 0,
  sherpaBin: "",
  sherpaModel: "",
  sherpaModelType: "sense-voice",
  sherpaTokens: "",
  sherpaThreads: 0,
  visionProvider: "none",
  visionBaseUrl: "",
  visionModel: "medium",
  visionApiKey: "",
  visionPrompt: "",
  visionPromptByModel: {},
  visionMaxFrames: 6,
  framesDir: "",
  summaryTemplate: "",
  timeoutMs: 300000,
};

/** Deployment-tunable config, filled by the loader from the patch row. */
const Config = z.object({
  sessdata: z.string().default(""),
  commentLimit: z.number().default(20),
  maxFrames: z.number().default(6),
  extractFrames: z.boolean().default(true),
  downloadVideo: z.boolean().default(true),
  keepVideo: z.boolean().default(false),
  maxVideoMinutes: z.number().default(30),
  maxDownloadMb: z.number().default(120),
  quality: z.number().default(32),
  detectScenes: z.boolean().default(true),
  sceneThreshold: z.number().default(0.4),
  sharpFrames: z.boolean().default(true),
  asrProvider: z.string().default("bcut"),
  crossCheckAsr: z.boolean().default(false),
  probeManualTrack: z.boolean().default(true),
  whisperBin: z.string().default("whisper-cli"),
  whisperModel: z.string().default("medium"),
  whisperModelDir: z.string().default(""),
  whisperLanguage: z.string().default("zh"),
  whisperThreads: z.number().default(0),
  sherpaBin: z.string().default(""),
  sherpaModel: z.string().default(""),
  sherpaModelType: z.string().default("sense-voice"),
  sherpaTokens: z.string().default(""),
  sherpaThreads: z.number().default(0),
  visionProvider: z.string().default("none"),
  visionBaseUrl: z.string().default(""),
  visionModel: z.string().default("medium"),
  visionApiKey: z.string().default(""),
  visionPrompt: z.string().default(""),
  visionPromptByModel: z.dict(z.string()).default({}),
  visionMaxFrames: z.number().default(6),
  framesDir: z.string().default(""),
  summaryTemplate: z.string().default(""),
  timeoutMs: z.number().default(300000),
});

/** Render the bilibili_login tool result as chat text (QR shown as a Unicode-block code block). */
function renderLoginResult(value) {
  const v = value ?? {};
  if (v.status === "waiting_scan") {
    return [
      "B站扫码登录：请用手机 B 站 App 扫下面的二维码，并在 App 内点「确认登录」。",
      "",
      "```",
      String(v.qr_text ?? "").trimEnd(),
      "```",
      "",
      "本地二维码图片（若上面的字符二维码扫不出，可直接打开）： " + (v.qr_image_path || "未保存"),
      "qrcode_key: " + (v.qrcode_key ?? ""),
      "",
      "扫码确认后，让我调用 bilibili_login(action=\"poll\", qrcode_key=\"…\") 等待登录结果。",
    ].join("\n");
  }
  if (v.status === "success") {
    return "登录成功 ✅ B站账号 uid " + (v.dedeuserid || "未知") +
      "。SESSDATA 已保存到本地，后续提取自动生效；重新调用 bilibili_extract 即可拿到需要登录的字幕文稿。";
  }
  if (v.status === "timeout") return "扫码等待超时：限定时间内未完成登录。可重新 action=start 生成新二维码再试。";
  if (v.status === "expired") return "二维码已过期：" + (v.message ?? "") + " 请重新 action=start 生成新二维码。";
  if (v.status === "waiting" || v.status === "scanned") return "登录等待中：" + (v.message ?? v.status);
  if (v.status === "error") return "登录操作失败：" + (v.message ?? "未知错误");
  return JSON.stringify(v, null, 2);
}

/** Bundled default summary template — the replaceable output-format part. */
const BUNDLED_TEMPLATE_URL = new URL("../templates/summary.md", import.meta.url);

const FALLBACK_TEMPLATE_TEXT = "Summarize the video for the user: one-sentence takeaway, key points with timestamps, and shareable closing lines. Do not fabricate anything without evidence.";

/**
 * Load the summary template: the bundled default, or a user-supplied file.
 * A missing/unreadable custom file falls back to the bundled template so the
 * tool keeps working no matter what the user points at.
 */
function loadSummaryTemplate(pathOrEmpty) {
  if (pathOrEmpty) {
    try {
      return readFileSync(resolve(pathOrEmpty), "utf8");
    } catch {
      // fall through to the bundled template
    }
  }
  try {
    return readFileSync(BUNDLED_TEMPLATE_URL, "utf8");
  } catch {
    return FALLBACK_TEMPLATE_TEXT;
  }
}

/** ⑥ 观看索引（2026-11-27）：所有提取共用的记账文件——读过什么、用的什么材料、成没成。 */
const HISTORY_DIR = join(homedir(), ".dsh-bilibili");
const HISTORY_FILE = join(HISTORY_DIR, "history.jsonl");

function appendHistory(entry) {
  try {
    mkdirSync(HISTORY_DIR, { recursive: true });
    appendFileSync(HISTORY_FILE, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    // 记账失败不影响提取本身
  }
}

function readHistory(limit = 5) {
  try {
    if (!existsSync(HISTORY_FILE)) return { file: HISTORY_FILE, count: 0, recent: [] };
    const lines = readFileSync(HISTORY_FILE, "utf8").split("\n").filter(Boolean);
    const recent = lines
      .slice(-Math.max(1, Math.min(50, limit)))
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean);
    return { file: HISTORY_FILE, count: lines.length, recent };
  } catch {
    return { file: HISTORY_FILE, count: 0, recent: [] };
  }
}

function clampInteger(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function apply(ctx, config) {
  const resolved = { ...DEFAULT_CONFIG, ...(config ?? {}) };
  // defineTool rejects a non-positive timeout, which would fail the whole plugin load
  const timeoutMs = Number.isFinite(resolved.timeoutMs) && resolved.timeoutMs > 0
    ? resolved.timeoutMs
    : DEFAULT_CONFIG.timeoutMs;

  // 首用排查：后台预热环境体检缓存（不阻塞插件加载；失败静默，结果 1 小时有效）
  void getEnvReport(resolved).catch(() => {});

  const template = loadSummaryTemplate(resolved.summaryTemplate);

  /** extractAll 的公共参数（bilibili_extract / bilibili_zoom 共用，2026-11-16 抽出）。 */
  const buildExtractArgs = async (args, exec, envReport = null) => ({
    url: args.url,
    commentLimit: clampInteger(args.comment_limit, resolved.commentLimit, 1, 50),
    maxFrames: clampInteger(args.max_frames, resolved.maxFrames, 1, 20),
    extractFrames: args.extract_frames ?? resolved.extractFrames,
    downloadVideo: resolved.downloadVideo,
    keepVideo: resolved.keepVideo,
    maxVideoMinutes: resolved.maxVideoMinutes,
    maxDownloadMb: clampInteger(args.max_download_mb, resolved.maxDownloadMb, 1, 800),
    quality: resolved.quality,
    timestamps: args.timestamps,
    detectScenes: resolved.detectScenes,
    sceneThreshold: resolved.sceneThreshold,
    sharpFrames: resolved.sharpFrames,
    asrProvider: resolved.asrProvider,
    crossCheckAsr: args.cross_check ?? resolved.crossCheckAsr,
    probeManualTrack: resolved.probeManualTrack,
    whisperBin: resolved.whisperBin,
    whisperModel: resolved.whisperModel,
    whisperModelDir: resolved.whisperModelDir,
    whisperLanguage: resolved.whisperLanguage,
    whisperThreads: resolved.whisperThreads,
    sherpaBin: resolved.sherpaBin,
    sherpaModel: resolved.sherpaModel,
    sherpaModelType: resolved.sherpaModelType,
    sherpaTokens: resolved.sherpaTokens,
    sherpaThreads: resolved.sherpaThreads,
    visionProvider: resolved.visionProvider,
    visionBaseUrl: resolved.visionBaseUrl,
    visionModel: resolved.visionModel,
    visionApiKey: resolved.visionApiKey,
    visionPrompt: resolved.visionPrompt,
    visionPromptByModel: resolved.visionPromptByModel,
    visionMaxFrames: resolved.visionMaxFrames,
    framesDir: resolved.framesDir,
    sessdata: resolved.sessdata || ((await loadStoredSessdata())?.sessdata ?? ""),
    envReport,
    signal: exec.signal,
  });
  ctx.systemPrompt.section({
    name: "tool:bilibili_extract",
    order: 160,
    // DSH interpolates {{variables}} strictly and fails the request on unknown ones;
    // the summary template is user-supplied, so keep this section literal
    interpolate: false,
    text: "Use the bilibili_extract tool to analyze Bilibili videos. 主路径是**提示词驱动的两段式**：先读文稿，再由你判断哪几处必须看画面。\n\n" +
      "【一·读文稿】bilibili_extract(url, extract_frames: false) 只拿文字（秒级、零下载）。逐段找「离开画面就不完整」的位置：指代悬空（这个/如图/就是它）、只给评价没给数据、操作没说清选项、数秒无声演示、对比没展开。记下该句附近的时间点；纯口播不用看画面。\n\n" +
      "【二·定向抓帧】回复末尾用固定格式列出时刻：[建议抓帧] mm:ss 理由，随即调 bilibili_extract(url, timestamps: [...])。只引用「配图建议=适合」且画面清晰的帧，每段至多 1–2 张；没有需要就不配图。模型支持图像时可用 read_image 看帧。\n\n" +
      "【登录】字幕需要登录时用 bilibili_login：action=start 出二维码（字符码放代码块 + 本地图片路径，别交给第三方二维码服务）→ 用户扫码后 action=poll。成功后 SESSDATA 自动保存。\n" +
      "【环境】每次提取附带体检（约缓存 1 小时）；出现 warn/missing/unreachable/error 时把「处理建议」转达用户；改依赖或配置后用 bilibili_doctor(refresh=true)。\n" +
      "【兜底·bili_watch】平时**不要**调用 bili_watch（dsh-bili-watch 插件的工具）。只有 bilibili_extract 明确暴露出下列问题时，才用它兜底，并在结果里标注数据来源：\n" +
      "  (1) 需要画面里的文字（OCR、硬字幕、表格截图），而本插件只提供了帧图；\n" +
      "  (2) 字幕被判「错配/疑似诱饵」且 ASR 也失败；\n" +
      "  (3) bcut 超时或不可用，需要本地离线转写。\n" +
      "  其余情况一律用 bilibili_extract；不要为了「更全面」重复再扒一遍（重复跑等于双份 token）。\n\n" +
      "按下面的模板输出（可用 summaryTemplate 配置替换）：\n\n" + template +
      "\n\n更深的输出形态（学习笔记/时间轴/问答卡）改用 bilibili-video-analyzer skill。",
  });

  ctx.tools.register(defineTool({
    name: "bilibili_extract",
    description:
      "Analyze a Bilibili video: metadata, transcript, hot comments, danmaku, keyframes. " +
      "Use when given a bilibili.com/video/BV… URL, b23.tv link, or BV id. Returns a text digest plus " +
      "absolute paths of captured frames (open them with read_image). Auto frames are scene-change based; " +
      "pass `timestamps` for precise moments. Preferred flow: extract_frames: false to read the transcript, " +
      "then a second call with timestamps for the moments that need visual confirmation.",
    parameters: {
      url: {
        type: "string",
        required: true,
        description: "Bilibili video URL (bilibili.com/video/BV..., b23.tv) or a bare BV id",
      },
      comment_limit: {
        type: "integer",
        description: "Maximum comments to fetch (1-50; defaults to the configured 20)",
      },
      max_frames: {
        type: "integer",
        description: "Maximum keyframes to capture (1-20; defaults to the configured 6)",
      },
      extract_frames: {
        type: "boolean",
        description: "Whether to capture keyframes (default true; set false for text-only extraction)",
      },
      timestamps: {
        type: "array",
        items: { type: "number" },
        description: "Optional explicit capture timestamps in seconds — skips auto-selection; use it to zoom into specific moments after a first pass",
      },
      cross_check: {
        type: "boolean",
        description: "Run a second ASR pass (bcut) and flag transcript sentences that disagree. Adds ~1 min.",
      },
      sheet: {
        type: "boolean",
        description:
          "Merge captured frames into ONE contact sheet with burned-in「#index mm:ss」labels (much cheaper to read: 1 image instead of 6-9). Result at value.sheet.path; original frames stay in value.frames.frames.",
      },
      max_download_mb: {
        type: "integer",
        description:
          "Budget gate: skip the video download (fall back to remote frame capture) when the stream is bigger than this many MB (1-800; default 120, config maxDownloadMb)",
      },
    },
    output: {
      schema: { type: "json" },
      render: (_args, value) => [{ type: "text", text: formatExtraction(value) }],
    },
    timeoutMs,
    async execute(args, exec) {
      let envReport = null;
      try {
        envReport = await getEnvReport(resolved);
      } catch {
        // 体检失败不阻塞提取：门禁关闭，行为与旧版一致
      }
      const value = await extractAll(await buildExtractArgs(args, exec, envReport));
      if (envReport) value.environment = envReport;

      // ⑥ 观看索引：每次提取落一行（成功失败都记，失败要写原因）
      appendHistory({
        at: new Date().toISOString(),
        bvid: value?.bvid ?? null,
        title: value?.metadata?.title ?? null,
        ok: value?.success === true,
        source: value?.transcript?.source ?? null,
        frames: value?.cost?.frames ?? 0,
        download_mb: value?.cost?.download_mb ?? 0,
        budget_hit: Boolean(value?.cost?.budget_hit),
        error: value?.success === true ? null : String(value?.error ?? "").slice(0, 160),
      });

      // ── 宫格图（2026-11-16 加）：把多张零散帧合成一张带 mm:ss 的图，省 token 又能对时间 ──
      if (args.sheet) {
        const cells = Array.isArray(value?.frames?.frames)
          ? value.frames.frames.filter((frame) => frame && frame.path)
          : [];
        if (cells.length >= 2) {
          const firstPath = String(cells[0].path);
          const dir = firstPath.slice(0, Math.max(0, firstPath.lastIndexOf("/")));
          const made = await buildSheet({
            frames: cells.map((frame) => ({ path: frame.path, time: frame.time })),
            outPath: dir + "/sheet_" + Date.now() + ".png",
            cols: cells.length <= 4 ? 2 : 3,
          });
          value.sheet = made.ok
            ? {
                ok: true,
                path: made.path,
                cols: made.cols,
                labeled: made.labeled,
                cells: made.cells.map((cell) => ({ index: cell.index, time: cell.time, stamp: cell.stamp })),
                note: "宫格图：每格左下角有「#序号 mm:ss」；一次 read_image 看完，细节再用 bilibili_zoom(at=秒)",
              }
            : { ok: false, error: made.error, note: "宫格合成失败，已保住逐帧路径" };
          if (made.ok) value.frames.note = "已合并为宫格：" + made.path + "（原始帧仍在 frames.frames）";
        } else {
          value.sheet = { ok: false, error: "可用帧少于 2 张", note: "没有合成宫格" };
        }
      }
      return value;
    },
    presentCall: (args) => ({ card: "generic", title: args.url, kind: "fetch", rawInput: args.url }),
  }));

  ctx.tools.register(defineTool({
    name: "bilibili_zoom",
    description:
      "Grab ONE high-detail frame at an exact second of a Bilibili video (for details the contact sheet is too small to show), " +
      "and return that moment's nearby subtitle/transcript lines. Use after bilibili_extract(sheet: true) points you at a time.",
    parameters: {
      url: { type: "string", required: true, description: "Bilibili video URL or bare BV id" },
      at: { type: "number", required: true, description: "Exact second to capture (e.g. 754 for 12:34)" },
    },
    output: {
      schema: { type: "json" },
      render: (_args, value) => [{ type: "text", text: formatExtraction(value) }],
    },
    timeoutMs,
    async execute(args, exec) {
      const at = Number(args.at);
      if (!Number.isFinite(at) || at < 0) return { ok: false, error: "at must be a non-negative second value" };
      const value = await extractAll(await buildExtractArgs(
        { url: args.url, extract_frames: true, max_frames: 1, timestamps: [at], comment_limit: 1 },
        exec,
      ));
      const frame = (Array.isArray(value?.frames?.frames) ? value.frames.frames : []).find((item) => item && item.path) ?? null;
      const transcript = Array.isArray(value?.transcript?.segments) ? value.transcript.segments
        : Array.isArray(value?.transcript?.lines) ? value.transcript.lines
        : [];
      const nearby = transcript.filter((line) => {
        const start = Number(line?.start ?? line?.time ?? NaN);
        return Number.isFinite(start) && Math.abs(start - at) <= 6;
      }).slice(0, 12);
      return {
        ok: Boolean(frame),
        url: args.url,
        at,
        stamp: new Date(at * 1000).toISOString().slice(14, 19),
        frame: frame ? frame.path : null,
        nearby,
        note: frame
          ? "单帧已抓；nearby 是该秒 ±6 秒的字幕/转写，可用于核对画面与台词"
          : "没抓到帧（视频可能不可下载/超时），检查 frames.error 或环境体检",
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: "bilibili_login",
    description:
      "Bilibili login for bilibili_extract: start (QR code), poll (wait for scan), status, logout, save (manual SESSDATA). " +
      "A stored SESSDATA unlocks login-required subtitles. Never return the raw SESSDATA to the user.",
    parameters: {
      action: {
        type: "string",
        required: true,
        description: "start (generate a new QR code) | poll (wait for the scan result; needs qrcode_key) | status (is a credential stored?) | logout (delete the stored credential) | save (store a manually provided SESSDATA)",
      },
      qrcode_key: {
        type: "string",
        description: "QR session key returned by action=start; required for action=poll",
      },
      sessdata: {
        type: "string",
        description: "Manual SESSDATA cookie value (from the browser); only for action=save",
      },
      wait_seconds: {
        type: "integer",
        description: "Maximum wait for action=poll in seconds (5-180; default 90). The QR stays valid ~3 minutes.",
      },
    },
    output: {
      schema: { type: "json" },
      render: (_args, value) => [{ type: "text", text: renderLoginResult(value) }],
    },
    timeoutMs,
    async execute(args, exec) {
      const action = String(args.action ?? "status");
      if (action === "start") {
        try {
          const qr = await startQrLogin();
          return {
            status: "waiting_scan",
            qrcode_key: qr.qrcode_key,
            login_url: qr.login_url,
            qr_text: qr.qr_text,
            qr_image_path: qr.qr_image_path,
            message: "请用手机 B 站 App 扫码并确认登录，然后调用 action=poll 等待结果",
          };
        } catch (error) {
          return { status: "error", message: String(error?.message ?? error) };
        }
      }
      if (action === "poll") {
        if (!args.qrcode_key) return { status: "error", message: "poll 需要 qrcode_key（先调用 action=start）" };
        const waitMs = clampInteger(args.wait_seconds, 90, 5, 180) * 1000;
        const deadline = Date.now() + waitMs;
        for (;;) {
          if (exec.signal?.aborted) return { status: "error", message: "登录等待被取消" };
          let result;
          try {
            result = await pollQrLogin(args.qrcode_key);
          } catch (error) {
            result = { status: "retry", message: String(error?.message ?? error) };
          }
          if (result.status === "success") {
            return {
              ...result,
              message: "登录成功，SESSDATA 已保存到本地；重新调用 bilibili_extract 即可获取需要登录的字幕文稿",
            };
          }
          if (result.status === "expired" || result.status === "error") {
            return { ...result, message: (result.message ?? "") + "（可重新 action=start 生成新二维码）" };
          }
          if (Date.now() >= deadline) {
            return { status: "timeout", message: "等待超时，用户未完成登录；可重新 action=start / action=poll" };
          }
          await new Promise((res) => setTimeout(res, 2000));
        }
      }
      if (action === "status") {
        const st = await credentialStatus();
        return { status: "ok", ...st };
      }
      if (action === "logout") {
        const cleared = await clearCredentials();
        return { status: "ok", cleared, message: cleared ? "本地登录凭证已删除" : "没有可删除的本地凭证" };
      }
      if (action === "save") {
        if (!args.sessdata) return { status: "error", message: "action=save 需要 sessdata 参数" };
        try {
          await saveManualSessdata(args.sessdata);
          return { status: "ok", saved: true, message: "已保存手动提供的 SESSDATA；后续提取自动生效（请确保凭证来源可信）" };
        } catch (error) {
          return { status: "error", message: String(error?.message ?? error) };
        }
      }
      return { status: "error", message: "未知 action：" + action };
    },
  }));

  ctx.tools.register(defineTool({
    name: "bilibili_doctor",
    description:
      "Run the dsh-bilibili environment check: binaries (ffmpeg/whisper/sherpa-onnx), models, vision endpoint, output dir, " +
      "config, stored SESSDATA, API reachability. Auto-runs on first extraction (cached ~1h); call to re-check after " +
      "installing or changing dependencies. Never exposes credentials.",
    parameters: {
      refresh: {
        type: "boolean",
        description: "Force a fresh probe instead of returning the cached report (default false)",
      },
    },
    output: {
      schema: { type: "json" },
      render: (_args, value) => [{ type: "text", text: renderEnvReport(value) }],
    },
    timeoutMs,
    async execute(args) {
      const report = await getEnvReport(resolved, { force: args?.refresh === true });
      // ⑥ 观看索引：体检里顺带报一下「读过多少条、最近读了什么」（挂这里是为了不新增工具）
      return { ...report, history: readHistory(5) };
    },
    presentCall: (args) => ({
      card: "generic",
      title: "环境体检",
      kind: "execute",
      rawInput: String(args?.refresh === true ? "强制重检" : "读取缓存报告"),
    }),
  }));
}

export { Config, apply, inject, name };
export { extractAll, normalizeRequestedTimestamps } from "./extractor.js";
export { formatExtraction, formatEnvironment, renderEnvReport } from "./format.js";
export { selectKeyframeTimestamps, formatTime } from "./keyframes.js";
export { getEnvReport, probeEnvironment, summarizeChecks, ASR_PROVIDERS } from "./envcheck.js";

