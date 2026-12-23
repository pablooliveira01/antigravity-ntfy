import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REAL_SCRIPT_PATH = (() => {
  try { return fs.realpathSync(SCRIPT_PATH); } catch { return SCRIPT_PATH; }
})();

export function parseEnvContent(raw) {
  const out = {};
  for (const rawLine of String(raw || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      val = val.replace(/\s+#.*$/, "").trim();
    }
    out[key] = val;
  }
  return out;
}

function loadEnvFiles() {
  const candidates = [
    process.env.AGY_NTFY_ENV_FILE,
    path.join(os.homedir(), ".config", "antigravity-ntfy", ".env"),
    path.join(path.dirname(REAL_SCRIPT_PATH), ".env")
  ].filter(Boolean);

  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = parseEnvContent(fs.readFileSync(file, "utf8"));
      for (const [k, v] of Object.entries(parsed)) {
        if (process.env[k] === undefined || process.env[k] === "") {
          process.env[k] = v;
        }
      }
    } catch {}
  }
}

loadEnvFiles();

function parseBoolEnv(val, fallback) {
  if (val === undefined || val === "") return fallback;
  const s = String(val).trim().toLowerCase();
  if (s === "1" || s === "true" || s === "yes" || s === "on") return true;
  if (s === "0" || s === "false" || s === "no" || s === "off") return false;
  return fallback;
}

const TOPIC = String(process.env.NTFY_TOPIC || "").trim();
const NTFY_SERVER = String(process.env.NTFY_SERVER || "https://ntfy.sh").trim().replace(/\/+$/, "");
const NTFY_TOKEN = String(process.env.NTFY_TOKEN || "").trim();
const NTFY_TIMEOUT_MS = Math.max(1000, Number(process.env.NTFY_TIMEOUT_MS) || 5000);

const TMP_DIR = process.env.AGY_TMP_DIR || os.tmpdir();
const STATE_FILE = process.env.AGY_STATE_FILE || path.join(TMP_DIR, "notify-agy-state.json");
const DEBUG_FILE = process.env.AGY_DEBUG_FILE || path.join(TMP_DIR, "notify-agy-debug.jsonl");
const DEBUG_ENABLED = parseBoolEnv(process.env.AGY_DEBUG, true);
const WAIT_PREFIX = path.join(TMP_DIR, "notify-agy-wait-");
const STALL_PREFIX = path.join(TMP_DIR, "notify-agy-stall-");
const CONFIRM_SESSION_PREFIX = path.join(TMP_DIR, "notify-agy-confirm-session-");
const CONFIRM_WATCHER_PREFIX = path.join(TMP_DIR, "notify-agy-confirm-watcher-");
const CONFIRM_SENT_PREFIX = path.join(TMP_DIR, "notify-agy-confirm-sent-");

const DEFAULT_CLI_LOG_PATH = path.join(os.homedir(), ".gemini", "antigravity-cli", "cli.log");
const CONFIRM_POLL_MS = Number(process.env.AGY_CONFIRM_POLL_MS) || 1200;
const CONFIRM_DEBOUNCE_MS = Number(process.env.AGY_CONFIRM_DEBOUNCE_MS) || 1500;
const PENDING_TOOL_TTL_MS = Number(process.env.AGY_PENDING_TOOL_TTL_MS) || 60_000;

const SEND_PROGRESS_STEPS = parseBoolEnv(process.env.AGY_SEND_PROGRESS_STEPS, false);
const STALL_MINUTES = Number(process.env.AGY_STALL_MINUTES) || 10; // alerta de tarefa travada em segundo plano
const STALL_MS = Number(process.env.AGY_STALL_MS) || STALL_MINUTES * 60 * 1000;

export const PROFILES = {
  step:     { prefix: "Em andamento",     priority: 1 },
  warn:     { prefix: "Atenção",          priority: 4 },
  decision: { prefix: "Decisão pendente", priority: 4 },
  done:     { prefix: "Concluído",        priority: 3 }
};

export const ERROR_REASONS = {
  ERROR: "Execução interrompida por erro",
  MAX_INVOCATIONS: "Limite de iterações atingido",
  MAX_FORCED_INVOCATIONS: "Limite de continuações atingido",
  MAX_TOKEN_BUDGET_EXCEEDED: "Limite de tokens atingido"
};

export const CONFIRM_TOOL_LABELS = {
  Bash: "Permitir execução de comando no terminal",
  Edit: "Permitir edição de arquivo",
  EditFile: "Permitir edição de arquivo",
  Write: "Permitir escrita de arquivo",
  WriteFile: "Permitir escrita de arquivo",
  Read: "Permitir leitura de arquivo",
  ReadFile: "Permitir leitura de arquivo"
};

export const SURFACE_RE =
  /^I(\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\.\d+.*Surfacing tool confirmation:\s+"([^"]+)"\s+at step\s+(\d+)/;
export const RESPOND_RE = /Responding to tool confirmation:.*stepIdx=(\d+)/;
export const APPROVED_RE = /Tool confirmation for conversation .* step (\d+) .*approved=/;

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function writeJson(file, obj) {
  try { fs.writeFileSync(file, JSON.stringify(obj)); } catch {}
}

function appendDebug(entry) {
  if (!DEBUG_ENABLED) return;
  try {
    fs.appendFileSync(DEBUG_FILE, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
  } catch {}
}

export function shortHash(str) {
  return crypto.createHash("sha1").update(String(str || "")).digest("hex").slice(0, 12);
}

export function stripMarkdown(str) {
  return String(str || "")
    .replace(/`+/g, "")
    .replace(/\*\*|__/g, "")
    .replace(/^#+\s*/, "")
    .replace(/^[-*•]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function pickCleanLine(text, max = 130) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => stripMarkdown(l))
    .filter((l) => l.length >= 6 && !/^[-─_=]{3,}$/.test(l));
  return (lines[0] || "").slice(0, max);
}

export function cleanFallbackFromPrompt(lastUserInput) {
  const raw = String(lastUserInput || "");
  const ticket = raw.match(/\[[A-Za-z0-9._-]{2,24}\]/);
  return ticket ? `${ticket[0]} concluída` : "Tarefa concluída";
}

export function extractTextFromRecord(item) {
  if (!item || typeof item !== "object") return "";
  const role = String(item.source || item.role || item.author || item.message?.role || item.type || "").toLowerCase();
  if (role && !/assistant|model|agent/.test(role)) return "";

  const candidates = [
    item.response,
    item.text,
    item.content,
    item.message?.content,
    item.message?.text,
    item.parts,
    item.message?.parts
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
    if (Array.isArray(c)) {
      const joined = c
        .filter((p) => p && !p.thought && (typeof p === "string" || typeof p.text === "string"))
        .map((p) => (typeof p === "string" ? p : p.text))
        .join("\n")
        .trim();
      if (joined) return joined;
    }
  }
  return "";
}

function readLastAssistantLine(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string" || !fs.existsSync(transcriptPath)) {
    return "";
  }
  let fd;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const size = fs.fstatSync(fd).size;
    const chunkSize = Math.min(size, 65536);
    const buf = Buffer.alloc(chunkSize);
    fs.readSync(fd, buf, 0, chunkSize, size - chunkSize);
    const lines = buf.toString("utf8").split("\n").filter(Boolean);

    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const txt = extractTextFromRecord(JSON.parse(lines[i]));
        const clean = pickCleanLine(txt);
        if (clean) return clean;
      } catch {}
    }
  } catch {} finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
  return "";
}

export function formatTargetPath(rawPath, workdir) {
  const p = String(rawPath || "").trim();
  if (!p) return "";
  if (workdir && p.startsWith(workdir + "/")) return p.slice(workdir.length + 1);
  return p.length > 70 ? "…" + p.slice(-68) : p;
}

export function formatFirstCommandLine(rawCmd, max = 80) {
  const firstLine = String(rawCmd || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("#")) || "";
  return stripMarkdown(firstLine).slice(0, max);
}

export function buildToolDecision(toolCall, workdir) {
  const name = String(toolCall?.name || "");
  const args = toolCall?.args || {};

  if (name === "ask_question") {
    const q = args.questions?.[0]?.question;
    return { immediate: true, body: stripMarkdown(q || "Aguardando sua escolha para continuar") };
  }
  if (name === "ask_permission") {
    const detail = args.Reason || args.Target || args.Action || "Permissão adicional solicitada";
    return { immediate: true, body: `Permitir acesso: ${stripMarkdown(detail)}` };
  }
  if (name === "read_file") {
    const target = formatTargetPath(args.Path || args.path || args.TargetFile, workdir);
    return { immediate: false, body: target ? `Permitir leitura: ${target}` : "Permitir leitura de arquivo" };
  }
  if (name === "write_file" || name === "edit_file") {
    const target = formatTargetPath(args.Path || args.path || args.TargetFile, workdir);
    return { immediate: false, body: target ? `Permitir edição: ${target}` : "Permitir edição de arquivo" };
  }
  if (name === "run_command") {
    const cmd = formatFirstCommandLine(args.CommandLine || args.command || "");
    return { immediate: false, body: cmd ? `Permitir comando: ${cmd}` : "Permitir execução de comando" };
  }
  if (name === "call_mcp_tool" || name.startsWith("mcp_")) {
    return { immediate: false, body: `Permitir ferramenta: ${name}` };
  }
  return null;
}

export function parseConfirmLogLine(line) {
  const s = String(line || "");
  const mResp = s.match(RESPOND_RE) || s.match(APPROVED_RE);
  if (mResp) {
    return { type: "resolved", step: mResp[1] };
  }
  const mSurf = s.match(SURFACE_RE);
  if (mSurf) {
    const [, mm, dd, hh, mi, ss, toolName, step] = mSurf;
    return { type: "surface", mm, dd, hh, mi, ss, toolName, step };
  }
  return null;
}

export function buildNtfyPayload(kind, project, body, topic = TOPIC) {
  const p = PROFILES[kind] || PROFILES.done;
  return {
    topic: String(topic || "").trim(),
    title: `${p.prefix} · ${project}`,
    message: stripMarkdown(body).slice(0, 150) || "Atualização da tarefa",
    priority: p.priority
  };
}

function convHash(data) {
  return shortHash(data.conversationId || data.cwd || "global");
}

function toolTokenFile(data) {
  const tc = data.toolCall || {};
  const args = tc.args || {};
  const sig = tc.id || `${tc.name || ""}|${args.Path || args.path || args.CommandLine || args.Target || ""}`;
  return `${WAIT_PREFIX}${convHash(data)}-${shortHash(sig)}.json`;
}

function stallTokenFile(data) {
  return `${STALL_PREFIX}${convHash(data)}.json`;
}

function clearConvWaiters(data) {
  const prefix = `notify-agy-wait-${convHash(data)}-`;
  try {
    for (const f of fs.readdirSync(TMP_DIR)) {
      if (f.startsWith(prefix)) {
        try { fs.unlinkSync(path.join(TMP_DIR, f)); } catch {}
      }
    }
  } catch {}
}

function clearStallWaiter(data) {
  try { fs.unlinkSync(stallTokenFile(data)); } catch {}
}

function findAgyAncestorPid() {
  let pid = process.ppid;
  for (let depth = 0; depth < 8 && pid > 1; depth++) {
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
      if (!/notify-agy/i.test(cmd) && /(^|\/)agy(\s|$)|antigravity/i.test(cmd)) return pid;
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const m = status.match(/^PPid:\s+(\d+)/m);
      pid = m ? Number(m[1]) : 0;
    } catch {
      break;
    }
  }
  return 0;
}

function isPidAlive(pid) {
  if (!pid || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

function resolveCliLogPath(agyPid) {
  if (process.env.AGY_CLI_LOG) return process.env.AGY_CLI_LOG;
  if (agyPid > 1) {
    const fdDir = `/proc/${agyPid}/fd`;
    try {
      const allFds = fs.readdirSync(fdDir);
      const ordered = ["1", "2", ...allFds.filter((x) => x !== "1" && x !== "2")];
      for (const fd of ordered) {
        try {
          const target = fs.readlinkSync(path.join(fdDir, fd));
          if (/\/antigravity-cli\/log\/cli-[^/]+\.log$/.test(target)) {
            return target;
          }
        } catch {}
      }
    } catch {}
  }
  return DEFAULT_CLI_LOG_PATH;
}

function confirmSessionFile(agyPid) {
  return `${CONFIRM_SESSION_PREFIX}${agyPid || 0}.json`;
}

function confirmWatcherFile(agyPid) {
  return `${CONFIRM_WATCHER_PREFIX}${agyPid || 0}.json`;
}

function ensureConfirmWatcher(agyPid, project, pendingTool) {
  const key = agyPid || 0;
  const sessionFile = confirmSessionFile(key);
  const prev = readJson(sessionFile, {});
  const nextSession = {
    project: project || prev.project || "Projeto",
    updatedAt: Date.now(),
    pendingTool: pendingTool === undefined ? prev.pendingTool || null : pendingTool
  };
  writeJson(sessionFile, nextSession);

  const watcherFile = confirmWatcherFile(key);
  const existing = readJson(watcherFile, null);
  if (existing && existing.pid && isPidAlive(existing.pid)) {
    return;
  }

  const child = spawn(process.execPath, [SCRIPT_PATH, "--watch-confirm", String(key)], {
    detached: true,
    stdio: "ignore"
  });
  writeJson(watcherFile, { pid: child.pid, agyPid: key, startedAt: Date.now() });
  child.unref();
}

function pruneOldConfirmLocks() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  try {
    for (const f of fs.readdirSync(TMP_DIR)) {
      if (!f.startsWith("notify-agy-confirm-sent-")) continue;
      const full = path.join(TMP_DIR, f);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
      } catch {}
    }
  } catch {}
}

export function isGlogLineRecent(mm, dd, hh, mi, ss, windowMs = 15000, nowDate = new Date()) {
  const d = new Date(nowDate.getFullYear(), Number(mm) - 1, Number(dd), Number(hh), Number(mi), Number(ss));
  return Math.abs(nowDate.getTime() - d.getTime()) <= windowMs;
}

function claimConfirmLock(ino, step) {
  const lockFile = `${CONFIRM_SENT_PREFIX}${ino}-${step}`;
  try {
    const fd = fs.openSync(lockFile, "wx");
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

function readLogChunk(filePath, start, length) {
  if (length <= 0) return "";
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    return buf.toString("utf8", 0, bytesRead);
  } catch {
    return "";
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

export function buildConfirmMessage(toolName, step, session, nowMs = Date.now(), ttlMs = PENDING_TOOL_TTL_MS) {
  const pt = session?.pendingTool;
  if (pt && pt.body && nowMs - (pt.at || 0) <= ttlMs) {
    return pt.body;
  }
  const base = CONFIRM_TOOL_LABELS[toolName] || `Permitir ação: ${stripMarkdown(toolName)}`;
  return `${base} (passo ${step})`;
}

async function pushNtfy(kind, project, body) {
  if (!TOPIC) {
    appendDebug({ action: "missing_topic", kind, project });
    return { ok: false, status: 0, err: "NTFY_TOPIC not configured" };
  }
  const payload = buildNtfyPayload(kind, project, body, TOPIC);
  const headers = { "Content-Type": "application/json" };
  if (NTFY_TOKEN) headers.Authorization = `Bearer ${NTFY_TOKEN}`;

  const res = await fetch(NTFY_SERVER, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(NTFY_TIMEOUT_MS)
  });
  return { ok: res.ok, status: res.status };
}

async function runConfirmWatcher(rawAgyPid) {
  const agyPid = Number(rawAgyPid) || 0;
  const watcherFile = confirmWatcherFile(agyPid);
  const sessionFile = confirmSessionFile(agyPid);
  let logPath = resolveCliLogPath(agyPid);
  writeJson(watcherFile, { pid: process.pid, agyPid, logPath, startedAt: Date.now() });
  pruneOldConfirmLocks();

  const startedAt = Date.now();
  const maxFallbackMs = 30 * 60 * 1000;

  let initialized = false;
  let curIno = 0;
  let curOffset = 0;
  let partial = "";
  const resolvedSteps = new Set();
  const pendingTimers = new Map();

  function cleanupAndExit() {
    for (const t of pendingTimers.values()) clearTimeout(t);
    pendingTimers.clear();
    const cur = readJson(watcherFile, null);
    if (cur && cur.pid === process.pid) {
      try { fs.unlinkSync(watcherFile); } catch {}
    }
    try { fs.unlinkSync(sessionFile); } catch {}
    process.exit(0);
  }

  function processLines(text, onlyRecent) {
    const combined = partial + text;
    const lines = combined.split(/\r?\n/);
    partial = lines.pop() || "";

    for (const line of lines) {
      const ev = parseConfirmLogLine(line);
      if (!ev) continue;

      if (ev.type === "resolved") {
        resolvedSteps.add(ev.step);
        const timer = pendingTimers.get(ev.step);
        if (timer) {
          clearTimeout(timer);
          pendingTimers.delete(ev.step);
        }
        continue;
      }

      const { mm, dd, hh, mi, ss, toolName, step } = ev;
      if (onlyRecent && !isGlogLineRecent(mm, dd, hh, mi, ss, 15000)) continue;
      if (resolvedSteps.has(step) || pendingTimers.has(step)) continue;

      const capturedIno = curIno;
      const timer = setTimeout(async () => {
        pendingTimers.delete(step);
        pollOnce();
        if (resolvedSteps.has(step)) {
          appendDebug({ source: "confirm", action: "skip_confirm_already_answered", tool: toolName, step, logPath });
          return;
        }
        if (!claimConfirmLock(capturedIno, step)) return;
        const session = readJson(sessionFile, { project: "Projeto" });
        const project = session.project || "Projeto";
        const body = buildConfirmMessage(toolName, step, session);
        try {
          const res = await pushNtfy("decision", project, body);
          appendDebug({
            source: "confirm",
            action: "sent_tool_confirmation",
            agyPid,
            logPath,
            tool: toolName,
            step,
            project,
            body,
            res
          });
        } catch (e) {
          appendDebug({ source: "confirm", action: "confirm_err", tool: toolName, step, err: String(e?.message || e) });
        }
      }, CONFIRM_DEBOUNCE_MS);

      pendingTimers.set(step, timer);
    }
  }

  function pollOnce() {
    let st;
    try {
      st = fs.statSync(logPath);
    } catch {
      const refreshed = resolveCliLogPath(agyPid);
      if (refreshed !== logPath) {
        logPath = refreshed;
        writeJson(watcherFile, { pid: process.pid, agyPid, logPath, startedAt });
      }
      try {
        st = fs.statSync(logPath);
      } catch {
        return;
      }
    }

    if (!initialized) {
      initialized = true;
      curIno = st.ino;
      const tailLen = Math.min(st.size, 8192);
      const start = st.size - tailLen;
      const tail = readLogChunk(logPath, start, tailLen);
      curOffset = st.size;
      const cleanTail = start > 0 ? tail.slice(tail.indexOf("\n") + 1) : tail;
      if (cleanTail) processLines(cleanTail, true);
      return;
    }

    if (st.ino !== curIno || st.size < curOffset) {
      curIno = st.ino;
      curOffset = 0;
      partial = "";
      resolvedSteps.clear();
    }

    if (st.size > curOffset) {
      const chunk = readLogChunk(logPath, curOffset, st.size - curOffset);
      curOffset = st.size;
      if (chunk) processLines(chunk, false);
    }
  }

  pollOnce();

  setInterval(() => {
    const owner = readJson(watcherFile, null);
    if (owner && owner.pid && owner.pid !== process.pid) {
      process.exit(0);
    }
    if (agyPid > 1 && !isPidAlive(agyPid)) {
      cleanupAndExit();
    }
    if (agyPid <= 1 && Date.now() - startedAt > maxFallbackMs) {
      cleanupAndExit();
    }
    pollOnce();
  }, CONFIRM_POLL_MS);
}

async function runStallWatcher(tokenFile, nonce, delayMs) {
  await new Promise((r) => setTimeout(r, Math.max(1000, Number(delayMs) || STALL_MS)));
  if (!fs.existsSync(tokenFile)) return;
  const payload = readJson(tokenFile, null);
  if (!payload || payload.nonce !== nonce) return;
  try { fs.unlinkSync(tokenFile); } catch {}

  if (payload.agyPid > 1 && !isPidAlive(payload.agyPid)) {
    appendDebug({ source: "stall", action: "skip_stall_agy_exited", agyPid: payload.agyPid });
    return;
  }

  if (payload.transcriptPath && fs.existsSync(payload.transcriptPath)) {
    try {
      const mtime = fs.statSync(payload.transcriptPath).mtimeMs;
      if (mtime > (payload.at || 0) + 5000) {
        appendDebug({ source: "stall", action: "skip_stall_transcript_active" });
        return;
      }
    } catch {}
  }

  try {
    const res = await pushNtfy("warn", payload.project, payload.body);
    appendDebug({ source: "stall", action: "sent_stall_alert", minutes: STALL_MINUTES, body: payload.body, res });
  } catch (e) {
    appendDebug({ source: "stall", action: "stall_err", err: String(e?.message || e) });
  }
}

function armStallWatchdog(data, project) {
  const token = stallTokenFile(data);
  const nonce = crypto.randomBytes(6).toString("hex");
  const lastLine = readLastAssistantLine(data.transcriptPath);
  const body = lastLine
    ? `Sem progresso há ${STALL_MINUTES} min: ${lastLine}`
    : `Sem progresso há ${STALL_MINUTES} min aguardando tarefa em segundo plano`;

  writeJson(token, {
    nonce,
    at: Date.now(),
    project,
    agyPid: findAgyAncestorPid(),
    transcriptPath: data.transcriptPath || "",
    body
  });

  const child = spawn(process.execPath, [SCRIPT_PATH, "--watch-stall", token, nonce, String(STALL_MS)], {
    detached: true,
    stdio: "ignore"
  });
  child.unref();
}

async function runCli(args) {
  const rawKind = String(args[0] || "step").toLowerCase();
  const kind = PROFILES[rawKind] ? rawKind : "step";
  const body = stripMarkdown(args[1] || "Atualização da tarefa").slice(0, 150);
  const project = args[2] || path.basename(process.cwd()) || "Projeto";

  if (!TOPIC) {
    process.stderr.write("error: NTFY_TOPIC não configurado (~/.config/antigravity-ntfy/.env ou ./.env)\n");
    process.exit(1);
  }

  let result = { ok: false, status: 0 };
  try {
    result = await pushNtfy(kind, project, body);
  } catch (e) {
    result = { ok: false, status: 0, err: String(e?.message || e) };
  }

  writeJson(STATE_FILE, { at: Date.now(), source: "cli", kind, project, body, delivered: result.ok });
  appendDebug({ source: "cli", kind, project, body, result });
  process.stdout.write(result.ok ? `ok (${kind})\n` : `queued (${kind})\n`);
}

async function runHook() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;

  let data = {};
  try { data = JSON.parse(raw || "{}"); } catch {}

  const eventName = String(data.hookEventName || data.hook_event_name || "Stop");
  const workdir = data.cwd || (Array.isArray(data.workspacePaths) && data.workspacePaths[0]) || "";
  const project = workdir ? path.basename(workdir) : "Projeto";
  const agyPid = findAgyAncestorPid();

  if (eventName === "PreInvocation") {
    clearConvWaiters(data);
    clearStallWaiter(data);
    ensureConfirmWatcher(agyPid, project, null);
    return;
  }

  if (eventName === "PostToolUse") {
    clearStallWaiter(data);
    try { fs.unlinkSync(toolTokenFile(data)); } catch {}
    ensureConfirmWatcher(agyPid, project, null);
    return;
  }

  if (
    data.rootConversationId &&
    data.conversationId &&
    data.rootConversationId !== data.conversationId
  ) {
    appendDebug({ eventName, action: "skip_subagent", project });
    return;
  }

  if (eventName === "PreToolUse") {
    clearStallWaiter(data);
    const decision = buildToolDecision(data.toolCall, workdir);
    if (!decision || !decision.body) {
      ensureConfirmWatcher(agyPid, project, null);
      return;
    }
    if (decision.immediate) {
      ensureConfirmWatcher(agyPid, project, null);
      const res = await pushNtfy("decision", project, decision.body);
      appendDebug({ eventName, action: "sent_decision", tool: data.toolCall?.name, body: decision.body, res });
      return;
    }
    ensureConfirmWatcher(agyPid, project, {
      tool: data.toolCall?.name,
      body: decision.body,
      at: Date.now()
    });
    return;
  }

  clearConvWaiters(data);
  clearStallWaiter(data);
  ensureConfirmWatcher(agyPid, project, null);

  const state = readJson(STATE_FILE, null);
  const now = Date.now();
  if (state && state.delivered === false && now - (state.at || 0) < 10 * 60 * 1000) {
    try {
      const res = await pushNtfy(state.kind, state.project || project, state.body);
      if (res.ok) writeJson(STATE_FILE, { ...state, delivered: true, at: now });
      appendDebug({ eventName, action: "flush_queue", kind: state.kind, res });
      if (state.kind === "done") return;
    } catch {}
  }

  const reason = String(data.terminationReason || "");
  if (/cancel|abort|interrupt/i.test(reason)) {
    appendDebug({ eventName, action: "skip_cancelled", reason });
    return;
  }

  if (data.error || ERROR_REASONS[reason]) {
    const label = ERROR_REASONS[reason] || "Execução interrompida";
    const body = stripMarkdown(data.error ? `${label}: ${data.error}` : label);
    const res = await pushNtfy("warn", project, body);
    appendDebug({ eventName, action: "sent_warn", reason, fullyIdle: data.fullyIdle, body, res });
    return;
  }

  if (data.fullyIdle === false) {
    armStallWatchdog(data, project);
    if (!SEND_PROGRESS_STEPS) {
      appendDebug({ eventName, action: "skip_not_idle_armed_stall", reason, fullyIdle: false, stallMin: STALL_MINUTES });
      return;
    }
    if (state && state.kind === "step" && state.project === project && now - (state.at || 0) < 300_000) {
      appendDebug({ eventName, action: "skip_step_throttle", fullyIdle: false });
      return;
    }
    const stepLine = readLastAssistantLine(data.transcriptPath) || "Tarefas em segundo plano em andamento";
    const res = await pushNtfy("step", project, stepLine);
    writeJson(STATE_FILE, { at: now, source: "hook", kind: "step", project, body: stepLine, delivered: res.ok });
    appendDebug({ eventName, action: "sent_step", body: stepLine, res });
    return;
  }

  if (state && state.source === "cli" && state.kind === "done" && state.project === project && now - (state.at || 0) < 90_000) {
    appendDebug({ eventName, action: "skip_recent_cli_done", fullyIdle: data.fullyIdle });
    return;
  }

  const summary =
    readLastAssistantLine(data.transcriptPath) || cleanFallbackFromPrompt(data.lastUserInput);
  const res = await pushNtfy("done", project, summary);
  writeJson(STATE_FILE, { at: now, source: "hook", kind: "done", project, body: summary, delivered: res.ok });
  appendDebug({ eventName, action: "sent_done", reason, fullyIdle: data.fullyIdle, body: summary, res });
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === REAL_SCRIPT_PATH;
  } catch {
    return process.argv[1] === SCRIPT_PATH;
  }
})();

if (isMain) {
  const cliArgs = process.argv.slice(2);
  if (cliArgs[0] === "--watch-confirm") {
    runConfirmWatcher(cliArgs[1]).catch(() => process.exit(0));
  } else if (cliArgs[0] === "--watch-stall") {
    runStallWatcher(cliArgs[1], cliArgs[2], cliArgs[3]).catch(() => process.exit(0));
  } else if (cliArgs.length > 0) {
    runCli(cliArgs).catch(() => process.exit(0));
  } else {
    runHook()
      .catch((e) => appendDebug({ action: "fatal_err", err: String(e?.message || e) }))
      .finally(() => process.stdout.write("{}\n"));
  }
}
