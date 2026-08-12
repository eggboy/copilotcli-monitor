#!/usr/bin/env bun
/**
 * Copilot CLI Menu Bar Monitor — SwiftBar/xbar plugin helper
 *
 * Reads ~/.copilot/session-state/ to find the latest active session,
 * parses events.jsonl + workspace.yaml, and outputs SwiftBar-formatted text.
 *
 * Usage: bun run scripts/copilot-menubar.ts
 */

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, unlinkSync, openSync, readSync, closeSync, mkdirSync } from 'fs';
import { join, basename, resolve } from 'path';
import { homedir } from 'os';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const COPILOT_DIR = join(homedir(), '.copilot');
const SESSION_DIR = join(COPILOT_DIR, 'session-state');
const PIN_FILE = join(COPILOT_DIR, '.comonitor-primary');
const CACHE_DIR = join(COPILOT_DIR, '.comonitor-cache');
// Cross-session store holding per-request billing rows, unlike the per-session
// session.db that carries todos and the inbox.
const SESSION_STORE_DB = join(COPILOT_DIR, 'session-store.db');

// Billing is recorded in nano-AIC (1e9 nano = 1 AIC) and 1 AIC bills at $0.01.
const NANO_PER_AIC = 1e9;
const USD_PER_AIC = 0.01;

// How many non-primary sessions the menu lists. Shared so the cost lookup
// queries exactly the set that gets drawn.
const MAX_OTHER_SESSIONS = 15;

const requireSync = createRequire(import.meta.url);
const MODULE_PATH = fileURLToPath(import.meta.url);

// Single source of truth for the version, so a release only has to bump
// package.json. A copy of this script deployed without the manifest alongside
// it degrades to 'dev' rather than failing to render.
const VERSION: string = (() => {
  try {
    const pkg = requireSync('../package.json') as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'dev';
  } catch {
    return 'dev';
  }
})();
const CHANGELOG_URL = 'https://github.com/eggboy/copilotcli-monitor/blob/main/CHANGELOG.md';

// Set by the SwiftBar wrapper so click actions re-enter through the wrapper
// (which knows how to locate a TypeScript runtime) instead of guessing one.
const WRAPPER_PATH = process.env.COPILOT_MENUBAR_PLUGIN ?? '';

// ── Types ──────────────────────────────────────────────────────────────

interface SessionMeta {
  id: string;
  cwd: string;
  gitRoot: string;
  repository: string;
  branch: string;
  summary: string;
}

interface InstructionFile {
  path: string;   // display path (~ for home, relative for repo)
  label: string;  // short human-readable type label
  scope: 'repo' | 'global';
}

interface ToolStat {
  name: string;
  count: number;
  failed: number;
  lastTs: string;
}

interface RecentTool {
  name: string;
  timestamp: string;
  success: boolean;
  callId: string;
}

interface SubagentInfo {
  callId: string;
  name: string;
  displayName: string;
  startTs: string;
  endTs?: string;
  model?: string;
  totalToolCalls?: number;
  totalTokens?: number;
  durationMs?: number;
}

interface SkillInvocation {
  name: string;
  description: string;
  timestamp: string;
}

interface HookFailure {
  hookType: string;
  ts: string;
  message: string;
}

interface ToolFailure {
  name: string;
  ts: string;
  code: string;
  message: string;
}

interface McpServerStatus {
  state: 'connected' | 'failed';
  ts: string;
  message: string;
}

interface Todo {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'blocked';
  description?: string;
}

interface InboxEntry {
  senderName: string;
  senderType: string;
  summary: string;
  unread: boolean;
  sentAt: number;
}

interface SessionStats {
  meta: SessionMeta;
  model: string;
  reasoningEffort: string;
  startTime: string;
  lastActivity: string;
  isActive: boolean; // has inuse lock
  tools: Map<string, ToolStat>;
  recentTools: RecentTool[];
  totalOutputTokens: number;
  turnCount: { user: number; assistant: number };
  pendingTools: Map<string, { name: string; startTs: string }>;
  activeSubagents: Map<string, SubagentInfo>;
  completedSubagents: SubagentInfo[];
  skills: SkillInvocation[];
  instructionFiles: InstructionFile[];
  hookFailures: HookFailure[];
  mcpStatus: Map<string, McpServerStatus>;
  todos: Todo[];
  inbox: InboxEntry[];
  toolFailures: ToolFailure[];
}

type JsonObject = Record<string, unknown>;

interface CopilotEvent {
  timestamp?: string;
  type?: string;
  data?: JsonObject;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── Session Discovery ──────────────────────────────────────────────────

interface SessionEntry { id: string; dir: string; mtime: number; hasLock: boolean }

// A cached lock scan. Creating or removing `inuse.<pid>.lock` changes the
// session directory's mtime, while appending to events.jsonl does not — so the
// directory mtime is a sound key for "do I need to re-read this directory?".
interface LockInfo { dirMtimeMs: number; hasLockFile: boolean; lockPid: number | null }

const LOCK_CACHE_FILE = join(CACHE_DIR, 'locks.json');

// Cache files that are not keyed by session id. pruneCache treats every other
// *.json in CACHE_DIR as a per-session entry and deletes it once that session
// disappears, so anything shared has to be listed here or it gets collected on
// the very tick that wrote it.
const RESERVED_CACHE_FILES = new Set(['locks.json']);

function readLockCache(): Record<string, LockInfo> {
  try {
    const parsed = JSON.parse(readFileSync(LOCK_CACHE_FILE, 'utf-8'));
    return isObject(parsed) ? (parsed as Record<string, LockInfo>) : {};
  } catch {
    return {};
  }
}

function writeLockCache(cache: Record<string, LockInfo>): void {
  ensureCacheDir();
  try {
    writeFileSync(LOCK_CACHE_FILE, JSON.stringify(cache));
  } catch { /* best-effort, never fail the render */ }
}

function scanLock(dir: string, dirMtimeMs: number): LockInfo {
  let hasLockFile = false;
  let lockPid: number | null = null;
  try {
    for (const f of readdirSync(dir)) {
      if (!f.startsWith('inuse.')) continue;
      hasLockFile = true;
      const m = f.match(/^inuse\.(\d+)/);
      if (m) lockPid = Number(m[1]);
      break;
    }
  } catch { /* directory vanished mid-scan */ }
  return { dirMtimeMs, hasLockFile, lockPid };
}

// A lock file is left behind when the CLI exits abnormally, so its presence
// alone does not mean the session is live. Signal 0 performs permission and
// existence checks without delivering anything; EPERM means the pid exists but
// is owned by another user.
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isSessionLive(info: LockInfo): boolean {
  if (!info.hasLockFile) return false;
  // Unparseable lock name: cannot disprove liveness, so assume it is live.
  if (info.lockPid === null) return true;
  return pidAlive(info.lockPid);
}

function findAllSessions(): SessionEntry[] {
  let entries;
  try {
    entries = readdirSync(SESSION_DIR, { withFileTypes: true });
  } catch {
    return []; // session dir missing or unreadable
  }

  const lockCache = readLockCache();
  const nextCache: Record<string, LockInfo> = {};
  const sessions: SessionEntry[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(SESSION_DIR, entry.name);

    // Isolated per session: a directory removed mid-scan must not abort the
    // whole render.
    try {
      const eventsMtime = statSync(join(dir, 'events.jsonl')).mtimeMs;
      const dirMtime = statSync(dir).mtimeMs;

      const cached = lockCache[entry.name];
      const info = cached && cached.dirMtimeMs === dirMtime ? cached : scanLock(dir, dirMtime);
      nextCache[entry.name] = info;

      sessions.push({ id: entry.name, dir, mtime: eventsMtime, hasLock: isSessionLive(info) });
    } catch {
      continue;
    }
  }

  // Sort: live sessions first (by recency), then the rest by recency
  sessions.sort((a, b) => {
    if (a.hasLock !== b.hasLock) return a.hasLock ? -1 : 1;
    return b.mtime - a.mtime;
  });

  writeLockCache(nextCache);
  return sessions;
}

// ── Instruction File Discovery ─────────────────────────────────────────

// Known instruction file patterns checked relative to gitRoot (and cwd when different).
const INSTRUCTION_CANDIDATES: Array<{ rel: string; label: string }> = [
  { rel: '.github/copilot-instructions.md', label: 'Copilot' },
  { rel: 'AGENTS.md',                       label: 'Agents'  },
  { rel: 'CLAUDE.md',                       label: 'Claude'  },
  { rel: '.cursorrules',                    label: 'Cursor'  },
  { rel: 'copilot-instructions.md',         label: 'Copilot' },
];

// Global (user-level) directories to scan for instruction files.
// Each entry: absolute dir path, label, and file extension filter.
function globalInstructionDirs(): Array<{ dir: string; label: string; exts: string[] }> {
  const home = homedir();
  const vscodeBase = join(home, 'Library', 'Application Support');
  return [
    { dir: join(home, '.copilot', 'instructions'),               label: 'Copilot', exts: ['.md'] },
    { dir: join(home, '.claude', 'rules'),                       label: 'Claude',  exts: ['.md'] },
    { dir: join(home, '.copilot', 'hooks', '.github', 'instructions'), label: 'Copilot', exts: ['.md'] },
    { dir: join(home, '.copilot', 'hooks', '.claude', 'rules'),  label: 'Claude',  exts: ['.md'] },
    { dir: join(vscodeBase, 'Code', 'User', 'prompts'),          label: 'VSCode',  exts: ['.md', '.prompt.md', '.agent.md', '.instructions.md'] },
    { dir: join(vscodeBase, 'Code - Insiders', 'User', 'prompts'), label: 'VSCode', exts: ['.md', '.prompt.md', '.agent.md', '.instructions.md'] },
  ];
}

function scanDir(dir: string, exts: string[], label: string, scope: InstructionFile['scope'], seen: Set<string>, home: string): InstructionFile[] {
  const found: InstructionFile[] = [];
  if (!existsSync(dir)) return found;
  try {
    for (const f of readdirSync(dir)) {
      if (f.endsWith('.bak')) continue;
      if (!exts.some(ext => f.endsWith(ext))) continue;
      const full = join(dir, f);
      if (seen.has(full)) continue;
      seen.add(full);
      const display = full.startsWith(home) ? '~' + full.slice(home.length) : full;
      found.push({ path: display, label, scope });
    }
  } catch { /* ignore unreadable dirs */ }
  return found;
}

function findInstructionFiles(gitRoot: string, cwd: string): InstructionFile[] {
  const found: InstructionFile[] = [];
  const seen = new Set<string>();
  const home = homedir();

  const checkFile = (base: string, rel: string, label: string) => {
    if (!base || !existsSync(base)) return;
    const full = join(base, rel);
    if (seen.has(full) || !existsSync(full)) return;
    seen.add(full);
    const display = base === gitRoot ? rel : join(base.replace(gitRoot + '/', ''), rel);
    found.push({ path: display, label, scope: 'repo' });
  };

  // ── Repo-level fixed candidates ──
  for (const { rel, label } of INSTRUCTION_CANDIDATES) {
    checkFile(gitRoot, rel, label);
    if (cwd && cwd !== gitRoot) checkFile(cwd, rel, label);
  }

  // ── Repo-level directory scans ──
  for (const [subDir, label] of [
    ['.github/instructions', 'Copilot'],
    ['.cursor/rules',        'Cursor' ],
  ] as const) {
    const dir = gitRoot ? join(gitRoot, subDir) : '';
    found.push(...scanDir(dir, ['.md', '.mdc', '.instructions.md'], label, 'repo', seen, home));
  }

  // ── Global / user-level directory scans ──
  for (const { dir, label, exts } of globalInstructionDirs()) {
    found.push(...scanDir(dir, exts, label, 'global', seen, home));
  }

  // ── Global / user-level single files ──
  for (const { abs, label } of [
    { abs: join(home, '.copilot', 'copilot-instructions.md'), label: 'Copilot' },
    { abs: join(home, '.claude', 'CLAUDE.md'),                label: 'Claude'  },
  ]) {
    if (seen.has(abs) || !existsSync(abs)) continue;
    seen.add(abs);
    const display = '~' + abs.slice(home.length);
    found.push({ path: display, label, scope: 'global' });
  }

  return found;
}

// ── Parsing ────────────────────────────────────────────────────────────

// Minimal top-level YAML reader for workspace.yaml. It deliberately handles
// only what that file uses: plain scalars, quoted scalars, and block scalars
// (`|`, `|-`, `>`, `>-`). A naive `^key:\s*(.+)$` regex captures the literal
// block-scalar indicator ("|-") instead of the body, which then renders as a
// bare "|-" and — because '|' is SwiftBar's delimiter — corrupts the line.
function parseSimpleYaml(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*)$/);
    if (!m) continue;
    const key = m[1];
    const rest = m[2].trim();

    const block = rest.match(/^([|>])([-+]?)(\d*)$/);
    if (block) {
      const folded = block[1] === '>';
      const body: string[] = [];
      let indent = -1;
      let j = i + 1;
      for (; j < lines.length; j++) {
        const line = lines[j];
        if (line.trim() === '') { body.push(''); continue; }
        const lineIndent = line.length - line.trimStart().length;
        if (lineIndent === 0) break;
        if (indent < 0) indent = lineIndent;
        if (lineIndent < indent) break;
        body.push(line.slice(indent));
      }
      i = j - 1;
      while (body.length && body[body.length - 1] === '') body.pop();
      out[key] = folded ? body.join(' ').replace(/\s+/g, ' ').trim() : body.join('\n');
      continue;
    }

    out[key] = unquoteScalar(rest);
  }

  return out;
}

function unquoteScalar(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\/nrt])/g, (_, c: string) => {
      switch (c) {
        case 'n': return '\n';
        case 'r': return '\r';
        case 't': return '\t';
        default: return c;
      }
    });
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function parseWorkspaceYaml(dir: string): SessionMeta {
  const yamlPath = join(dir, 'workspace.yaml');
  const defaults: SessionMeta = { id: '', cwd: '', gitRoot: '', repository: '', branch: '', summary: '' };

  let text: string;
  try {
    text = readFileSync(yamlPath, 'utf-8');
  } catch {
    return defaults; // missing or unreadable — render with what we know
  }

  const fields = parseSimpleYaml(text);
  return {
    id: fields.id ?? '',
    cwd: fields.cwd ?? '',
    gitRoot: fields.git_root ?? '',
    repository: fields.repository ?? '',
    branch: fields.branch ?? '',
    summary: fields.summary ?? '',
  };
}

function freshStats(meta: SessionMeta, hasLock: boolean): SessionStats {
  return {
    meta,
    model: 'unknown',
    reasoningEffort: '',
    startTime: '',
    lastActivity: '',
    isActive: hasLock,
    tools: new Map(),
    recentTools: [],
    totalOutputTokens: 0,
    turnCount: { user: 0, assistant: 0 },
    pendingTools: new Map(),
    activeSubagents: new Map(),
    completedSubagents: [],
    skills: [],
    // Populated only for the rendered primary session (see main): the scan
    // costs ~18 filesystem calls and no other session displays it.
    instructionFiles: [],
    hookFailures: [],
    mcpStatus: new Map(),
    todos: [],
    inbox: [],
    toolFailures: [],
  };
}

// Reads bytes [fromOffset, totalSize) of events.jsonl and folds full lines
// into `stats`/`pendingHooks`. Returns the new offset (advanced only past
// complete, newline-terminated lines so a half-written tail line gets re-read
// on the next tick).
//
// Reads in fixed-size chunks rather than allocating the whole range: a cold
// parse of a 69 MB log otherwise pushes RSS past 340 MB in a process that
// respawns every 5 seconds. Splitting on byte 0x0A is UTF-8 safe because no
// continuation byte can equal it, so a chunk boundary never splits a line
// mid-character once the trailing partial line is carried forward.
const READ_CHUNK_BYTES = 1 << 20; // 1 MiB

function parseEventsRange(
  eventsFile: string,
  fromOffset: number,
  totalSize: number,
  stats: SessionStats,
  pendingHooks: Map<string, { hookType: string; startTs: string }>,
): number {
  const remaining = totalSize - fromOffset;
  if (remaining <= 0) return fromOffset;

  const fd = openSync(eventsFile, 'r');
  let totalRead = 0;
  let carry: Buffer = Buffer.alloc(0); // bytes after the last newline seen

  try {
    const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
    let left = remaining;

    while (left > 0) {
      const want = Math.min(buf.length, left);
      const n = readSync(fd, buf, 0, want, fromOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
      left -= n;

      const chunk = carry.length > 0 ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      const lastNl = chunk.lastIndexOf(0x0a);
      if (lastNl < 0) {
        // No line terminator yet — a single record longer than the chunk.
        carry = Buffer.from(chunk);
        continue;
      }

      processLines(chunk.subarray(0, lastNl + 1).toString('utf-8'), stats, pendingHooks);
      carry = Buffer.from(chunk.subarray(lastNl + 1));
    }
  } finally {
    closeSync(fd);
  }

  // `carry` holds exactly the bytes after the final newline, so everything
  // before it was consumed as complete lines.
  return fromOffset + totalRead - carry.length;
}

function processLines(
  text: string,
  stats: SessionStats,
  pendingHooks: Map<string, { hookType: string; startTs: string }>,
): void {
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const evt = JSON.parse(line) as unknown;
      if (isObject(evt)) processEvent(stats, evt as CopilotEvent, pendingHooks);
    } catch {
      // skip malformed lines
    }
  }
}

function parseEvents(dir: string, hasLock: boolean): SessionStats {
  const meta = parseWorkspaceYaml(dir);
  const stats = freshStats(meta, hasLock);

  const eventsFile = join(dir, 'events.jsonl');
  let size: number;
  try {
    size = statSync(eventsFile).size;
  } catch {
    return stats;
  }

  const pendingHooks = new Map<string, { hookType: string; startTs: string }>();
  parseEventsRange(eventsFile, 0, size, stats, pendingHooks);
  return stats;
}

// ── Cache layer ────────────────────────────────────────────────────────

const CACHE_VERSION = 4;

interface CacheEntry {
  v: number;
  size: number;
  mtimeMs: number;
  inode: number;
  lastOffset: number;
  stats: SerializedSessionStats;
  pendingHooks: Array<[string, { hookType: string; startTs: string }]>;
  cachedAt: number;
}

type SerializedSessionStats = Omit<SessionStats, 'tools' | 'pendingTools' | 'activeSubagents' | 'mcpStatus'> & {
  tools: Array<[string, ToolStat]>;
  pendingTools: Array<[string, { name: string; startTs: string }]>;
  activeSubagents: Array<[string, SubagentInfo]>;
  mcpStatus: Array<[string, McpServerStatus]>;
};

function ensureCacheDir(): void {
  if (!existsSync(CACHE_DIR)) {
    try { mkdirSync(CACHE_DIR, { recursive: true }); } catch { /* ignore */ }
  }
}

function cachePath(sessionId: string): string {
  return join(CACHE_DIR, `${sessionId}.json`);
}

function serializeStats(s: SessionStats): SerializedSessionStats {
  return {
    ...s,
    tools:           Array.from(s.tools.entries()),
    pendingTools:    Array.from(s.pendingTools.entries()),
    activeSubagents: Array.from(s.activeSubagents.entries()),
    mcpStatus:       Array.from(s.mcpStatus.entries()),
  };
}

function deserializeStats(s: Partial<SerializedSessionStats>): SessionStats {
  return {
    ...s,
    meta:             s.meta             ?? { id: '', cwd: '', gitRoot: '', repository: '', branch: '', summary: '' },
    model:            s.model            ?? 'unknown',
    reasoningEffort:  s.reasoningEffort  ?? '',
    startTime:        s.startTime        ?? '',
    lastActivity:     s.lastActivity     ?? '',
    isActive:         s.isActive         ?? false,
    totalOutputTokens: s.totalOutputTokens ?? 0,
    tools:           new Map(s.tools ?? []),
    pendingTools:    new Map(s.pendingTools ?? []),
    activeSubagents: new Map(s.activeSubagents ?? []),
    mcpStatus:       new Map(s.mcpStatus ?? []),
    // Defensive defaults in case schema added fields since cache was written.
    recentTools:        s.recentTools        ?? [],
    completedSubagents: s.completedSubagents ?? [],
    skills:             s.skills             ?? [],
    instructionFiles:   s.instructionFiles   ?? [],
    hookFailures:       s.hookFailures       ?? [],
    todos:              s.todos              ?? [],
    inbox:              s.inbox              ?? [],
    toolFailures:       s.toolFailures       ?? [],
    turnCount:          s.turnCount          ?? { user: 0, assistant: 0 },
  };
}

function readCache(sessionId: string): CacheEntry | null {
  const p = cachePath(sessionId);
  if (!existsSync(p)) return null;
  try {
    const entry = JSON.parse(readFileSync(p, 'utf-8'));
    if (entry?.v !== CACHE_VERSION) return null;
    return entry as CacheEntry;
  } catch {
    return null;
  }
}

function writeCache(sessionId: string, entry: CacheEntry): void {
  ensureCacheDir();
  try {
    writeFileSync(cachePath(sessionId), JSON.stringify(entry));
  } catch { /* best-effort, never fail the render */ }
}

// Public entry point: parse a session's events.jsonl, using the on-disk cache
// to avoid re-reading bytes we've already folded into derived stats.
//
// `meta` and lock state are refreshed on every call regardless of cache state:
// they live outside events.jsonl, so keying them on its size/mtime would pin a
// summary or branch to whatever it was when the cache was written.
function loadStats(entry: SessionEntry): SessionStats {
  const { id: sessionId, dir, hasLock } = entry;
  const eventsFile = join(dir, 'events.jsonl');

  let st;
  try {
    st = statSync(eventsFile);
  } catch {
    return parseEvents(dir, hasLock);
  }

  const cache = readCache(sessionId);

  const finish = (stats: SessionStats): SessionStats => {
    stats.meta = parseWorkspaceYaml(dir);
    stats.isActive = hasLock;
    return stats;
  };

  // Cache valid + file unchanged → reuse verbatim. Most ticks land here for
  // idle "other sessions" — that's where the saved I/O matters.
  if (
    cache &&
    cache.inode === st.ino &&
    cache.size === st.size &&
    cache.mtimeMs === st.mtimeMs
  ) {
    return finish(deserializeStats(cache.stats));
  }

  // Cache valid + file only grew on same inode → tail-read new bytes.
  if (
    cache &&
    cache.inode === st.ino &&
    st.size > cache.size &&
    cache.lastOffset <= st.size
  ) {
    const stats = deserializeStats(cache.stats);
    const pendingHooks = new Map<string, { hookType: string; startTs: string }>(cache.pendingHooks ?? []);
    const newOffset = parseEventsRange(eventsFile, cache.lastOffset, st.size, stats, pendingHooks);
    writeCache(sessionId, {
      v: CACHE_VERSION,
      size: st.size,
      mtimeMs: st.mtimeMs,
      inode: st.ino,
      lastOffset: newOffset,
      stats: serializeStats(stats),
      pendingHooks: Array.from(pendingHooks.entries()),
      cachedAt: Date.now(),
    });
    return finish(stats);
  }

  // Cache missing, stale, or file rotated/shrunk → full reparse.
  const stats = freshStats(parseWorkspaceYaml(dir), hasLock);
  const pendingHooks = new Map<string, { hookType: string; startTs: string }>();
  const newOffset = parseEventsRange(eventsFile, 0, st.size, stats, pendingHooks);
  writeCache(sessionId, {
    v: CACHE_VERSION,
    size: st.size,
    mtimeMs: st.mtimeMs,
    inode: st.ino,
    lastOffset: newOffset,
    stats: serializeStats(stats),
    pendingHooks: Array.from(pendingHooks.entries()),
    cachedAt: Date.now(),
  });
  return finish(stats);
}

// Best-effort pruning: drop cache entries whose session directory is gone.
// Runs once per tick (cheap: a single readdir of the cache dir).
function pruneCache(liveSessionIds: Set<string>): void {
  if (!existsSync(CACHE_DIR)) return;
  try {
    for (const f of readdirSync(CACHE_DIR)) {
      if (!f.endsWith('.json')) continue;
      if (RESERVED_CACHE_FILES.has(f)) continue;
      const id = f.slice(0, -'.json'.length);
      if (!liveSessionIds.has(id)) {
        try { unlinkSync(join(CACHE_DIR, f)); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

function processEvent(stats: SessionStats, evt: CopilotEvent, pendingHooks: Map<string, { hookType: string; startTs: string }>): void {
  const ts = evt.timestamp ?? '';
  const data = evt.data ?? {};
  if (ts) stats.lastActivity = ts;

  switch (evt.type) {
    case 'session.start':
      stats.startTime = typeof data.startTime === 'string' ? data.startTime : ts;
      break;

    case 'session.model_change': {
      const newModel = data.newModel;
      if (typeof newModel === 'string') stats.model = newModel;
      const effort = data.reasoningEffort;
      if (typeof effort === 'string') stats.reasoningEffort = effort;
      break;
    }

    case 'user.message':
      stats.turnCount.user++;
      break;

    case 'assistant.message': {
      stats.turnCount.assistant++;
      if (typeof data.outputTokens === 'number') stats.totalOutputTokens += data.outputTokens;
      // Extract model from tool execution_complete events (more reliable)
      break;
    }

    case 'tool.execution_start': {
      const name = typeof data.toolName === 'string' ? data.toolName : 'unknown';
      const callId = typeof data.toolCallId === 'string' ? data.toolCallId : '';
      stats.pendingTools.set(callId, { name, startTs: ts });

      const existing = stats.tools.get(name);
      if (existing) {
        existing.count++;
        existing.lastTs = ts;
      } else {
        stats.tools.set(name, { name, count: 1, failed: 0, lastTs: ts });
      }
      break;
    }

    case 'tool.execution_complete': {
      const callId = typeof data.toolCallId === 'string' ? data.toolCallId : '';
      const success = typeof data.success === 'boolean' ? data.success : true;
      const model = data.model;
      if (typeof model === 'string') stats.model = model;

      const pending = stats.pendingTools.get(callId);
      const name = pending?.name ?? 'unknown';
      stats.pendingTools.delete(callId);

      if (!success) {
        const stat = stats.tools.get(name);
        if (stat) stat.failed++;
        const error = isObject(data.error) ? data.error : {};
        const errMsg = String(error.message ?? data.error ?? 'unknown error');
        const errCode = String(error.code ?? '');
        stats.toolFailures.push({ name, ts, code: errCode, message: errMsg });
        if (stats.toolFailures.length > 10) {
          stats.toolFailures = stats.toolFailures.slice(-10);
        }
      }

      stats.recentTools.push({ name, timestamp: ts, success, callId });
      // Keep only last 10
      if (stats.recentTools.length > 10) {
        stats.recentTools = stats.recentTools.slice(-10);
      }
      break;
    }

    case 'skill.invoked': {
      const name = data.name;
      if (typeof name === 'string') {
        stats.skills.push({
          name,
          description: typeof data.description === 'string' ? data.description : '',
          timestamp: ts,
        });
      }
      break;
    }

    case 'subagent.started': {
      const callId = typeof data.toolCallId === 'string' ? data.toolCallId : '';
      const agentName = typeof data.agentName === 'string' ? data.agentName : 'unknown';
      const displayName = typeof data.agentDisplayName === 'string' ? data.agentDisplayName : agentName;
      const info: SubagentInfo = {
        callId,
        name: agentName,
        displayName,
        startTs: ts,
      };
      stats.activeSubagents.set(callId, info);
      break;
    }

    case 'subagent.completed': {
      const callId = typeof data.toolCallId === 'string' ? data.toolCallId : '';
      const active = stats.activeSubagents.get(callId);
      const completed: SubagentInfo = {
        callId,
        name: typeof data.agentName === 'string' ? data.agentName : active?.name ?? 'unknown',
        displayName: typeof data.agentDisplayName === 'string' ? data.agentDisplayName : active?.displayName ?? 'unknown',
        startTs: active?.startTs ?? ts,
        endTs: ts,
        model: typeof data.model === 'string' ? data.model : undefined,
        totalToolCalls: typeof data.totalToolCalls === 'number' ? data.totalToolCalls : undefined,
        totalTokens: typeof data.totalTokens === 'number' ? data.totalTokens : undefined,
        durationMs: typeof data.durationMs === 'number' ? data.durationMs : undefined,
      };
      stats.activeSubagents.delete(callId);
      stats.completedSubagents.push(completed);
      break;
    }

    case 'hook.start': {
      const id = typeof data.hookInvocationId === 'string' ? data.hookInvocationId : '';
      const hookType = typeof data.hookType === 'string' ? data.hookType : 'unknown';
      if (id) pendingHooks.set(id, { hookType, startTs: ts });
      break;
    }

    case 'hook.end': {
      const id = typeof data.hookInvocationId === 'string' ? data.hookInvocationId : '';
      const success = data.success !== false; // default true if missing
      const pending = pendingHooks.get(id);
      pendingHooks.delete(id);
      if (!success) {
        const error = isObject(data.error) ? data.error : {};
        const msg = error.message ?? 'hook failed';
        stats.hookFailures.push({
          hookType: pending?.hookType ?? (typeof data.hookType === 'string' ? data.hookType : 'unknown'),
          ts,
          message: String(msg).split('\n')[0].slice(0, 200),
        });
        if (stats.hookFailures.length > 5) {
          stats.hookFailures = stats.hookFailures.slice(-5);
        }
      }
      break;
    }

    case 'session.info':
    case 'session.warning': {
      const kind = data.infoType ?? data.warningType;
      if (kind !== 'mcp') break;
      const message = typeof data.message === 'string' ? data.message : '';
      // Messages look like:
      //   "GitHub MCP Server: Connected"
      //   `Failed to connect to MCP server "powerbi-remote". Execute …`
      const failed = evt.type === 'session.warning' || /fail/i.test(message);
      // Extract a server name. Prefer a quoted name; otherwise take the
      // leading "<name>: …" segment up to the first colon.
      let server = '';
      const quoted = message.match(/"([^"]+)"/);
      if (quoted) {
        server = quoted[1];
      } else {
        const colon = message.indexOf(':');
        if (colon > 0) server = message.slice(0, colon).trim();
      }
      if (!server) break;
      stats.mcpStatus.set(server, {
        state: failed ? 'failed' : 'connected',
        ts,
        message: message.slice(0, 200),
      });
      break;
    }
  }
}

// ── Session DB (todos + inbox) ─────────────────────────────────────────

// Best-effort SQLite reader. Tries bun:sqlite first (the recommended runtime),
// then node:sqlite (Node ≥ 22 with the experimental flag, stable in Node 24).
// Returns null if neither is available — the rest of the UI continues to
// render without the sections these tables feed.
type AnyDb = { prepare(sql: string): { all(...params: unknown[]): unknown[] }; close(): void };

interface TodoRow {
  id?: unknown;
  title?: unknown;
  status?: unknown;
  description?: unknown;
}

interface InboxRow {
  sender_name?: unknown;
  sender_type?: unknown;
  summary?: unknown;
  unread?: unknown;
  sent_at?: unknown;
}

function openDb(path: string): AnyDb | null {
  if (!existsSync(path)) return null;

  // Bun's built-in SQLite. {readonly:true} prevents WAL/shm writes.
  try {
    const { Database } = requireSync('bun:sqlite');
    return new Database(path, { readonly: true });
  } catch { /* not on Bun */ }

  // Node 22+ built-in SQLite (experimental until 24). Same prepare/all API.
  try {
    const { DatabaseSync } = requireSync('node:sqlite');
    return new DatabaseSync(path, { readOnly: true });
  } catch { /* not on Node 22+ with sqlite enabled */ }

  return null;
}

function readTodos(db: AnyDb): Todo[] {
  try {
    const rows = db.prepare(
      `SELECT id, title, status, description FROM todos
       ORDER BY CASE status
         WHEN 'in_progress' THEN 0
         WHEN 'pending'     THEN 1
         WHEN 'blocked'     THEN 2
         WHEN 'done'        THEN 3
         ELSE 4
       END, updated_at DESC`
    ).all() as TodoRow[];
    return rows.map((r) => ({
      id: String(r.id ?? ''),
      title: String(r.title ?? ''),
      status: (r.status ?? 'pending') as Todo['status'],
      description: typeof r.description === 'string' ? r.description : undefined,
    }));
  } catch {
    return []; // table may not exist in older session.db files
  }
}

function readInbox(db: AnyDb): InboxEntry[] {
  try {
    const rows = db.prepare(
      `SELECT sender_name, sender_type, summary, unread, sent_at
       FROM inbox_entries ORDER BY sent_at DESC LIMIT 5`
    ).all() as InboxRow[];
    return rows.map((r) => ({
      senderName: String(r.sender_name ?? ''),
      senderType: String(r.sender_type ?? ''),
      summary: String(r.summary ?? ''),
      unread: !!r.unread,
      sentAt: Number(r.sent_at ?? 0),
    }));
  } catch {
    return [];
  }
}

function enrichWithSessionDb(stats: SessionStats, dir: string): void {
  const db = openDb(join(dir, 'session.db'));
  if (!db) return;
  try {
    stats.todos = readTodos(db);
    stats.inbox = readInbox(db);
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

// ── Usage / Cost ───────────────────────────────────────────────────────

interface UsageSlice { key: string; aic: number; requests: number }

interface SessionUsage {
  aic: number;
  requests: number;
  byModel: UsageSlice[];
  byInitiator: UsageSlice[];
}

interface MonthUsage { aic: number; requests: number; sessions: number }

interface UsageReport {
  bySession: Map<string, SessionUsage>;
  monthToDate: MonthUsage | null;
}

interface UsageTotalRow { session_id?: unknown; nano?: unknown; requests?: unknown }
interface UsageSliceRow { model?: unknown; initiator?: unknown; nano?: unknown; requests?: unknown }
interface MonthUsageRow { nano?: unknown; requests?: unknown; sessions?: unknown }

function emptyUsage(): SessionUsage {
  return { aic: 0, requests: 0, byModel: [], byInitiator: [] };
}

// Fold rows grouped by (model, initiator) into two independent one-dimensional
// breakdowns, largest first.
function foldSlices(rows: UsageSliceRow[], pick: (r: UsageSliceRow) => string): UsageSlice[] {
  const acc = new Map<string, UsageSlice>();
  for (const r of rows) {
    const key = String(pick(r) || 'unknown');
    const slice = acc.get(key) ?? { key, aic: 0, requests: 0 };
    slice.aic += Number(r.nano ?? 0) / NANO_PER_AIC;
    slice.requests += Number(r.requests ?? 0);
    acc.set(key, slice);
  }
  return Array.from(acc.values()).sort((a, b) => b.aic - a.aic);
}

// Reads billing rows for every displayed session in one pass. `detailedId` also
// gets a per-model/per-initiator breakdown; the rest only need a total, so the
// whole menu costs two indexed queries rather than one per session.
//
// Never cached: cost accrues per request and is unrelated to events.jsonl size,
// which is what the stats cache is keyed on.
function readUsage(sessionIds: string[], detailedId: string): UsageReport {
  const out = new Map<string, SessionUsage>();
  const report: UsageReport = { bySession: out, monthToDate: null };
  if (sessionIds.length === 0) return report;

  const db = openDb(SESSION_STORE_DB);
  if (!db) return report;

  try {
    const placeholders = sessionIds.map(() => '?').join(',');
    const totals = db.prepare(
      `SELECT session_id, SUM(total_nano_aiu) AS nano, COUNT(*) AS requests
       FROM assistant_usage_events
       WHERE session_id IN (${placeholders})
       GROUP BY session_id`
    ).all(...sessionIds) as UsageTotalRow[];

    for (const r of totals) {
      const id = String(r.session_id ?? '');
      if (!id) continue;
      out.set(id, {
        ...emptyUsage(),
        aic: Number(r.nano ?? 0) / NANO_PER_AIC,
        requests: Number(r.requests ?? 0),
      });
    }

    const detail = out.get(detailedId);
    if (detail) {
      const rows = db.prepare(
        `SELECT model, initiator, SUM(total_nano_aiu) AS nano, COUNT(*) AS requests
         FROM assistant_usage_events
         WHERE session_id = ?
         GROUP BY model, initiator`
      ).all(detailedId) as UsageSliceRow[];
      detail.byModel = foldSlices(rows, r => String(r.model ?? ''));
      detail.byInitiator = foldSlices(rows, r => String(r.initiator ?? ''));
    }

    // Billing runs monthly, so the session figure alone does not show exposure.
    // created_at is ISO-8601 UTC text, which sorts lexicographically.
    const month = db.prepare(
      `SELECT SUM(total_nano_aiu) AS nano, COUNT(*) AS requests,
              COUNT(DISTINCT session_id) AS sessions
       FROM assistant_usage_events
       WHERE created_at >= strftime('%Y-%m-01T00:00:00.000Z', 'now')`
    ).all() as MonthUsageRow[];
    const m = month[0];
    if (m && m.nano != null) {
      report.monthToDate = {
        aic: Number(m.nano) / NANO_PER_AIC,
        requests: Number(m.requests ?? 0),
        sessions: Number(m.sessions ?? 0),
      };
    }
  } catch {
    // Table absent on older installs, or the store is locked by a writer.
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }

  return report;
}

// ── Formatting ─────────────────────────────────────────────────────────

function formatDuration(startIso: string): string {
  const start = new Date(startIso).getTime();
  const now = Date.now();
  const secs = Math.floor((now - start) / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  if (mins < 60) return `${mins}m ${remSecs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '??:??:??';
  }
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

// Below 100 credits the fractional part still carries signal; above it, decimals
// are noise against a four-digit number.
function formatAic(aic: number): string {
  return aic >= 100 ? Math.round(aic).toLocaleString('en-US') : aic.toFixed(1);
}

function formatUsd(aic: number): string {
  return `$${(aic * USD_PER_AIC).toFixed(2)}`;
}

function formatMs(ms: number): string {
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${rem}s`;
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
}

// Collapse a possibly-multiline value to its first non-empty line. Block-scalar
// YAML summaries and error messages are routinely multiline.
function firstLine(s: string): string {
  for (const line of String(s).split('\n')) {
    const t = line.trim();
    if (t) return t;
  }
  return '';
}

// GitHub Invertocat mark — 18x18 black-on-transparent PNG for templateImage
const GITHUB_ICON = 'iVBORw0KGgoAAAANSUhEUgAAABIAAAASCAYAAABWzo5XAAAABmJLR0QA/wD/AP+gvaeTAAABbUlEQVQ4jZXTPWtUQRTG8V/uEhBXRBQUWTbFLrZCBBtBsTZYpDIYCPY2wS8gaGcnqI2VnVba2Il+gEhIsoEEzErSJBokCagoi2/Fnasn17tJ9oGBuXOe85+ZM+cOqVYT47iI0/iNdbzBC3zok/dXx/AAvZRcNb7hHg73g7SxvAegPGbRKENOYCUZvhwAUnjmcQSGEugprqX5CI7jDo7iPTK0sInbKW8x+R/hJoziV9jtUL+7B50K/h5aGa6Hk322RxGDavie5sOYgLlAv3sASKH7Ie91Ju+ZQjMDgKK3maEeFrIBQLUwr2f4FBZGBwCdC/NNeO7fXTfkT7+fGtgJeY9hKn10U7CDy6WjFxrGGN7Z3aBXyPtmDUs4j9UU3MLJAGnjq/+7fEGo7Rh+4hnOyH/c6YoTdUuQHi6UTbfkHf4Ql+wuZqG3AfIDNyo8YBLbyfiqIj6bYh9xNQbKBe3gSdptowJ2Fi/lDzQfA38Am7p3Of8VttAAAAAASUVORK5CYII=';

function statusIcon(stats: SessionStats): { label: string; params: string } {
  const hasProblem = stats.hookFailures.length > 0 || hasFailedMcp(stats);
  if (!stats.isActive) {
    // No inuse lock — check recency of last event
    if (!stats.lastActivity) return { label: '⚪', params: 'size=14' };
    const ageSec = (Date.now() - new Date(stats.lastActivity).getTime()) / 1000;
    if (ageSec < 300) return { label: hasProblem ? '🟠' : '🟡', params: 'size=14' }; // recently finished
    return { label: '⚪', params: 'size=14' };
  }
  // Session has an inuse lock → show GitHub icon, append a warning dot
  // alongside when hooks/MCP servers are in a failed state so the user
  // notices without opening the menu.
  if (hasProblem) return { label: '⚠️', params: 'size=14' };
  return { label: '', params: `templateImage=${GITHUB_ICON}` };
}

function hasFailedMcp(stats: SessionStats): boolean {
  for (const [, s] of stats.mcpStatus) if (s.state === 'failed') return true;
  return false;
}

// ── Output ─────────────────────────────────────────────────────────────

// SwiftBar adaptive colors: color accepts light_color,dark_color format
const CLR = 'color=#1d1d1f,#f5f5f7';        // primary text
const CLR_SUB = 'color=#3a3a3c,#d1d1d6';    // secondary / mono text
const CLR_HEAD = 'color=#000000,#ffffff';    // section headers

// SwiftBar splits a line at the FIRST literal '|' (MenuLineParameters.swift:
// `line.range(of: "|")`), and xbar does the same. Neither supports a backslash
// escape, so a '|' inside session text does not merely corrupt the label — the
// remainder is parsed as parameters, which can attach a clickable `bash=`
// action. Substitute a look-alike instead, and drop control characters since a
// newline would inject additional menu rows.
function sanitizeLabel(text: string): string {
  return text.replace(/\|/g, '│').replace(/\p{Cc}/gu, ' ');
}

// Values interpolated into a quoted parameter (paths, session ids).
function sanitizeParam(value: string): string {
  return value.replace(/["\\]/g, '').replace(/\p{Cc}/gu, ' ');
}

// Single choke point for menu output: every label is sanitized here, while
// `params` is emitted verbatim so the delimiter and directives survive.
function emit(label: string, params = ''): void {
  const safe = sanitizeLabel(label);
  if (!params) {
    console.log(safe);
    return;
  }
  console.log(safe ? `${safe} | ${params}` : `| ${params}`);
}

function sep(): void {
  console.log('---');
}

function renderNoSession(): void {
  emit('⚪', 'size=14');
  sep();
  emit('No active Copilot CLI session', CLR);
  sep();
  emit(`Session dir: ${SESSION_DIR}`, `size=12 ${CLR_SUB}`);
  renderVersion();
}

// Emitted by every render path: SwiftBar gives no other indication of which
// copy of the plugin is installed, which makes a stale deploy hard to spot.
function renderVersion(): void {
  emit(`Copilot CLI Monitor v${VERSION}`, `size=11 ${CLR_SUB} href="${CHANGELOG_URL}"`);
}

function render(stats: SessionStats, entry: SessionEntry, usage: SessionUsage | undefined, month: MonthUsage | null): void {
  // ── Menu bar line ──
  const icon = statusIcon(stats);
  emit(icon.label, icon.params);
  sep();

  // ── Session info ──
  const repo = stats.meta.repository?.split('/').pop() || (stats.meta.cwd ? basename(stats.meta.cwd) : 'unknown');
  const branch = stats.meta.branch ? ` (${stats.meta.branch})` : '';
  emit(`📂 ${repo}${branch}`, `size=13 ${CLR}`);

  if (stats.meta.summary) {
    emit(`💬 ${truncate(firstLine(stats.meta.summary), 80)}`, `size=12 ${CLR}`);
  }

  const modelShort = stats.model.replace('claude-', '').replace('gpt-', 'GPT ');
  const effort = stats.reasoningEffort ? ` (${stats.reasoningEffort})` : '';
  emit(`🤖 ${modelShort}${effort}`, `size=12 ${CLR}`);

  if (stats.startTime) {
    emit(`⏱ ${formatDuration(stats.startTime)}`, `size=12 ${CLR}`);
  }

  emit(`🔑 ${entry.id.slice(0, 8)}…`, `size=12 ${CLR}`);

  // ── Stats ──
  const totalCalls = Array.from(stats.tools.values()).reduce((s, t) => s + t.count, 0);
  const totalFailed = Array.from(stats.tools.values()).reduce((s, t) => s + (t.failed ?? 0), 0);
  const subagentTokens = stats.completedSubagents.reduce((s, sa) => s + (sa.totalTokens ?? 0), 0);
  const combinedTokens = stats.totalOutputTokens + subagentTokens;
  sep();
  const failedSuffix = totalFailed > 0 ? ` (${totalFailed} failed)` : '';
  emit(`🔧 ${totalCalls} tool calls${failedSuffix}`, `size=12 ${CLR}`);
  emit(`📊 ${formatNumber(combinedTokens)} tokens${subagentTokens > 0 ? ` (${formatNumber(stats.totalOutputTokens)} out + ${formatNumber(subagentTokens)} subagent)` : ''}`, `size=12 ${CLR}`);
  emit(`💬 ${stats.turnCount.user} user / ${stats.turnCount.assistant} assistant turns`, `size=12 ${CLR}`);

  if (usage && usage.requests > 0) {
    emit(`💵 ${formatUsd(usage.aic)} · ${formatAic(usage.aic)} AIC`, `size=12 ${CLR}`);
    emit(`--${usage.requests} billed model requests`, `size=11 ${CLR_SUB}`);
    for (const [title, slices] of [['By model', usage.byModel], ['By initiator', usage.byInitiator]] as const) {
      if (slices.length === 0) continue;
      emit('-----');
      emit(`--${title}`, `size=11 ${CLR_HEAD}`);
      for (const s of slices) {
        emit(`--  ${s.key} — ${formatUsd(s.aic)} · ${formatAic(s.aic)} AIC · ${s.requests} req`, `size=11 font=Menlo ${CLR_SUB}`);
      }
    }
  }

  if (month && month.requests > 0) {
    emit(`📅 ${formatUsd(month.aic)} this month · ${formatAic(month.aic)} AIC`, `size=12 ${CLR}`);
    emit(`--${month.requests} requests across ${month.sessions} sessions on this machine`, `size=11 ${CLR_SUB}`);
  }

  // ── Recent tool failures ──
  if (stats.toolFailures.length > 0) {
    sep();
    emit(`❌ Recent tool failures (${stats.toolFailures.length})`, `size=13 ${CLR_HEAD}`);
    const recent = stats.toolFailures.slice(-5).reverse();
    for (const f of recent) {
      const timeLabel = new Date(f.ts).toLocaleTimeString();
      const shortMsg = truncate(firstLine(f.message), 70);
      emit(`-- ${timeLabel} · 🔧 ${f.name}`, `size=11 ${CLR_SUB}`);
      emit(`---- ${shortMsg}`, `size=11 ${CLR_SUB}`);
    }
  }

  // ── Todos (from session.db) ──
  if (stats.todos.length > 0) {
    const inProgress = stats.todos.filter(t => t.status === 'in_progress');
    const pending    = stats.todos.filter(t => t.status === 'pending');
    const blocked    = stats.todos.filter(t => t.status === 'blocked');
    const done       = stats.todos.filter(t => t.status === 'done');
    sep();
    const parts = [
      inProgress.length ? `${inProgress.length} in-progress` : '',
      pending.length    ? `${pending.length} pending`        : '',
      blocked.length    ? `${blocked.length} blocked`        : '',
      done.length       ? `${done.length} done`              : '',
    ].filter(Boolean).join(' · ');
    emit(`📝 Todos (${parts})`, `size=13 ${CLR_HEAD}`);
    for (const t of inProgress) {
      emit(`  🔄 ${truncate(t.title, 80)}`, `size=12 font=Menlo ${CLR_SUB}`);
    }
    for (const t of pending.slice(0, 5)) {
      emit(`  ⬜ ${truncate(t.title, 80)}`, `size=12 font=Menlo ${CLR_SUB}`);
    }
    if (pending.length > 5) {
      emit(`  … and ${pending.length - 5} more pending`, `size=11 ${CLR_SUB}`);
    }
    for (const t of blocked) {
      const why = t.description ? ` — ${truncate(firstLine(t.description), 60)}` : '';
      emit(`  🚫 ${truncate(t.title, 60)}${why}`, `size=12 font=Menlo ${CLR_SUB}`);
    }
    // Drill-down with everything (including all done items).
    if (stats.todos.length > inProgress.length + Math.min(pending.length, 5) + blocked.length) {
      emit(`All Todos (${stats.todos.length})`, `size=12 ${CLR_SUB}`);
      for (const t of stats.todos) {
        const icon = t.status === 'done' ? '✅'
                   : t.status === 'in_progress' ? '🔄'
                   : t.status === 'blocked' ? '🚫'
                   : '⬜';
        emit(`--${icon} ${truncate(t.title, 90)}`, `size=12 font=Menlo ${CLR_SUB}`);
      }
    }
  }

  // ── Subagents ──
  const totalSubagents = stats.activeSubagents.size + stats.completedSubagents.length;
  if (totalSubagents > 0) {
    sep();
    emit(`🤖 Subagents (${totalSubagents})`, `size=13 ${CLR_HEAD}`);

    // Active subagents first
    for (const [, sa] of stats.activeSubagents) {
      const elapsed = formatDuration(sa.startTs);
      emit(`  🔄 ${sa.displayName} (${elapsed})`, `size=12 font=Menlo ${CLR_SUB}`);
    }

    // Completed subagents (most recent first)
    const recent = stats.completedSubagents.slice(-5).reverse();
    for (const sa of recent) {
      const dur = sa.durationMs ? formatMs(sa.durationMs) : '?';
      const tools = sa.totalToolCalls ?? 0;
      const tokens = sa.totalTokens ? formatNumber(sa.totalTokens) : '?';
      emit(`  ✅ ${sa.displayName}`, `size=12 font=Menlo ${CLR_SUB}`);
      emit(`     ${dur} · ${tools} calls · ${tokens} tok`, `size=11 font=Menlo ${CLR_SUB}`);
    }
    if (stats.completedSubagents.length > 5) {
      emit(`  … and ${stats.completedSubagents.length - 5} more`, `size=12 ${CLR_SUB}`);
    }
  }

  // ── Skills ──
  if (stats.skills.length > 0) {
    sep();
    emit(`📚 Skills (${stats.skills.length})`, `size=13 ${CLR_HEAD}`);
    for (const sk of stats.skills) {
      const time = formatTime(sk.timestamp);
      emit(`  ${time} ${sk.name}`, `size=12 font=Menlo ${CLR_SUB}`);
    }
  }

  // ── Inbox (from session.db) ──
  if (stats.inbox.length > 0) {
    const unread = stats.inbox.filter(e => e.unread).length;
    sep();
    const tag = unread > 0 ? ` (${unread} unread)` : '';
    emit(`📬 Inbox${tag}`, `size=13 ${CLR_HEAD}`);
    for (const e of stats.inbox) {
      const font = e.unread ? 'font=Menlo-Bold' : 'font=Menlo';
      const tagPart = e.senderType ? `[${e.senderType}] ` : '';
      emit(`  ${tagPart}${e.senderName} — ${truncate(firstLine(e.summary), 60)}`, `size=12 ${font} ${CLR_SUB}`);
    }
  }

  // ── Hooks & MCP health ──
  const failedMcp = Array.from(stats.mcpStatus.entries())
    .filter(([, s]) => s.state === 'failed');
  const connectedMcp = Array.from(stats.mcpStatus.entries())
    .filter(([, s]) => s.state === 'connected');
  if (stats.hookFailures.length > 0 || failedMcp.length > 0) {
    sep();
    const parts = [
      stats.hookFailures.length > 0 ? `${stats.hookFailures.length} hook fail` : '',
      failedMcp.length > 0          ? `${failedMcp.length} MCP down`          : '',
    ].filter(Boolean).join(' · ');
    emit(`🪝 Hooks & MCP (${parts})`, `size=13 ${CLR_HEAD}`);
    for (const h of stats.hookFailures.slice(-5).reverse()) {
      emit(`  ❌ ${formatTime(h.ts)} ${h.hookType} — ${truncate(firstLine(h.message), 70)}`, `size=12 font=Menlo ${CLR_SUB}`);
    }
    for (const [name, s] of failedMcp) {
      emit(`  🔌 ${name}: failed — ${truncate(firstLine(s.message), 70)}`, `size=12 font=Menlo ${CLR_SUB}`);
    }
    if (connectedMcp.length > 0) {
      emit(`MCP servers (${connectedMcp.length} ok)`, `size=12 ${CLR_SUB}`);
      for (const [name] of connectedMcp) {
        emit(`--✅ ${name}`, `size=12 font=Menlo ${CLR_SUB}`);
      }
    }
  }

  // ── Instructions ──
  if (stats.instructionFiles.length > 0) {
    const repoFiles = stats.instructionFiles.filter(f => f.scope === 'repo');
    const nonVsc    = stats.instructionFiles.filter(f => f.scope === 'global' && f.label !== 'VSCode');
    const vscode    = stats.instructionFiles.filter(f => f.label === 'VSCode');

    if (repoFiles.length > 0 || nonVsc.length > 0 || vscode.length > 0) {
      sep();
      const parts = [
        repoFiles.length > 0 ? `${repoFiles.length} repo`   : '',
        nonVsc.length    > 0 ? `${nonVsc.length} global`    : '',
        vscode.length    > 0 ? `${vscode.length} vscode`    : '',
      ].filter(Boolean).join(' · ');
      emit(`📋 Instructions (${parts})`, `size=13 ${CLR_HEAD}`);

      for (const f of repoFiles) {
        emit(`  [${f.label}] ${f.path}`, `size=12 font=Menlo ${CLR_SUB}`);
      }
      if (repoFiles.length > 0 && nonVsc.length > 0) {
        emit(`  ─── global ───`, `size=11 ${CLR_SUB}`);
      }
      for (const f of nonVsc) {
        emit(`  [${f.label}] ${f.path}`, `size=12 font=Menlo ${CLR_SUB}`);
      }

      // VSCode prompts as a drill-down submenu (hidden by default)
      if (vscode.length > 0) {
        emit(`VSCode Prompts (${vscode.length})`, `size=12 ${CLR_SUB}`);
        for (const f of vscode) {
          const name = f.path.split('/').pop() ?? f.path;
          emit(`--${name}`, `size=12 font=Menlo ${CLR_SUB}`);
        }
      }
    }
  }

  // ── Currently Running ──
  if (stats.pendingTools.size > 0) {
    const running = Array.from(stats.pendingTools.values()).filter(i => i.name !== 'report_intent');
    if (running.length > 0) {
      sep();
      emit(`⏳ Running Now`, `size=13 ${CLR_HEAD}`);
      for (const info of running) {
        emit(`  ${formatTime(info.startTs)} 🔄 ${info.name}`, `size=12 font=Menlo ${CLR_SUB}`);
      }
    }
  }

  // ── Actions ──
  sep();
  emit('Open Session Folder', `bash="open" param1="${sanitizeParam(entry.dir)}" terminal=false`);
  emit('Refresh', 'refresh=true');
  renderVersion();
}

// ── Pin / Switch Session ───────────────────────────────────────────────

function readPinnedId(): string | null {
  try {
    return readFileSync(PIN_FILE, 'utf-8').trim() || null;
  } catch {
    return null;
  }
}

// Build the click-action parameters for re-invoking this plugin.
//
// The wrapper exports its own path so actions re-enter through it and inherit
// its runtime probing (bun → tsx → npx). Falling back to process.argv[0] would
// hand the .ts file to whichever runtime is running us, which breaks on Node
// builds without native TypeScript support even though rendering works.
function actionParams(args: string[]): string {
  const parts: string[] = [];
  if (WRAPPER_PATH) {
    parts.push(`bash="${sanitizeParam(WRAPPER_PATH)}"`);
    args.forEach((a, i) => parts.push(`param${i + 1}="${sanitizeParam(a)}"`));
  } else {
    parts.push(`bash="${sanitizeParam(process.argv[0])}"`);
    parts.push(`param1="${sanitizeParam(MODULE_PATH)}"`);
    args.forEach((a, i) => parts.push(`param${i + 2}="${sanitizeParam(a)}"`));
  }
  parts.push('terminal=false', 'refresh=true');
  return parts.join(' ');
}

// ── Main ───────────────────────────────────────────────────────────────

function renderOtherSessions(sessions: SessionEntry[], primaryIdx: number, usage: Map<string, SessionUsage>): void {
  const others = sessions.filter((_, i) => i !== primaryIdx).slice(0, MAX_OTHER_SESSIONS);
  if (others.length === 0) return;

  sep();
  emit(`Other Sessions (${others.length})`, `size=13 ${CLR_HEAD}`);
  for (const s of others) {
    let other: SessionStats;
    try {
      other = loadStats(s);
    } catch {
      continue; // a session removed mid-render must not drop the rest
    }
    const repo = other.meta.repository?.split('/').pop() || (other.meta.cwd ? basename(other.meta.cwd) : 'unknown');
    const model = other.model.replace('claude-', '').replace('gpt-', 'GPT ');
    const calls = Array.from(other.tools.values()).reduce((sum, t) => sum + t.count, 0);
    const tokens = formatNumber(other.totalOutputTokens);
    const dot = s.hasLock ? '🟢' : '⚪';
    const timeLabel = other.lastActivity ? `updated ${formatDuration(other.lastActivity)} ago` : '?';
    const cost = usage.get(s.id);
    const costLabel = cost && cost.requests > 0 ? ` · 💵 ${formatUsd(cost.aic)}` : '';
    emit(`--${dot} ${repo} · ${model}`, `${actionParams(['pin', s.id])} size=12 ${CLR}`);
    emit(`--   ${timeLabel} · 🔧 ${calls} · 📊 ${tokens} tok${costLabel}`, `size=11 ${CLR_SUB}`);
    if (other.meta.summary) {
      emit(`--   💬 ${truncate(firstLine(other.meta.summary), 60)}`, `size=11 ${CLR_SUB}`);
    }
  }
}

function main(): void {
  const cmd = process.argv[2];
  if (cmd === 'pin' && process.argv[3]) {
    writeFileSync(PIN_FILE, process.argv[3].trim());
    return;
  }
  if (cmd === 'unpin') {
    try { unlinkSync(PIN_FILE); } catch { /* already gone */ }
    return;
  }

  const sessions = findAllSessions();
  if (sessions.length === 0) {
    renderNoSession();
    return;
  }

  const pinnedId = readPinnedId();
  let primaryIdx = 0;
  if (pinnedId) {
    const idx = sessions.findIndex(s => s.id === pinnedId);
    if (idx >= 0) primaryIdx = idx;
  }

  const primary = sessions[primaryIdx];
  const stats = loadStats(primary);
  stats.instructionFiles = findInstructionFiles(stats.meta.gitRoot, stats.meta.cwd);
  enrichWithSessionDb(stats, primary.dir);

  // Use the discovered directory/id rather than workspace.yaml's `id`, which
  // is empty when that file is missing — the old fallback opened the
  // session-state root instead of the session.
  const displayed = [primary, ...sessions.filter((_, i) => i !== primaryIdx).slice(0, MAX_OTHER_SESSIONS)];
  const usage = readUsage(displayed.map(s => s.id), primary.id);

  render(stats, primary, usage.bySession.get(primary.id), usage.monthToDate);

  if (pinnedId) {
    emit('📌 Pinned — Reset to Auto', actionParams(['unpin']));
  }

  renderOtherSessions(sessions, primaryIdx, usage.bySession);

  try {
    pruneCache(new Set(sessions.map(s => s.id)));
  } catch { /* best-effort */ }
}

// Guard so the module can be imported (for tests) without rendering.
const isEntrypoint = !process.argv[1] || resolve(process.argv[1]) === MODULE_PATH;
if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    // Never leave SwiftBar without a parseable menu.
    emit('⚠️', 'size=14');
    sep();
    emit('Copilot monitor error', `size=12 ${CLR}`);
    emit(truncate(firstLine(String(err instanceof Error ? err.message : err)), 90), `size=11 ${CLR_SUB}`);
    emit('Refresh', 'refresh=true');
    renderVersion();
  }
}
