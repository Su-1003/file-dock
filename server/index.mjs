#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const APP_URI = 'ui://file-dock/app.html';
const INLINE_URI = 'ui://file-dock/inline.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';
const SERVER_INFO = { name: 'file-dock', version: '1.0.0' };
const MAX_READ_BYTES = 1024 * 1024; // 1 MiB text copy limit

function parseArgs(argv) {
  let dataDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--data_dir=')) {
      dataDir = arg.slice('--data_dir='.length);
    } else if (arg === '--data_dir' && argv[i + 1]) {
      dataDir = argv[i + 1];
      i += 1;
    }
  }
  return { dataDir };
}

const { dataDir: DATA_DIR } = parseArgs(process.argv.slice(2));
const STATE_FILE = DATA_DIR ? path.join(DATA_DIR, 'state.json') : null;

function loadState() {
  const defaults = {
    pinnedPaths: [],
    lastPath: null,
    showHidden: false,
    folderDoubleClick: 'enter', // 'enter' | 'reveal'
  };
  if (!STATE_FILE) return defaults;
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      return {
        ...defaults,
        ...parsed,
        pinnedPaths: Array.isArray(parsed.pinnedPaths) ? parsed.pinnedPaths : [],
      };
    }
  } catch {
    // Ignore corrupt state file and fall back to defaults.
  }
  return defaults;
}

function saveState(nextState) {
  if (!STATE_FILE) return;
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(nextState, null, 2), 'utf8');
  } catch {
    // Non-fatal if persistence directory is not writable.
  }
}

let appState = loadState();

/**
 * Normalize user/model-supplied paths, `~` home shortcuts, and `file://` URIs
 * into a resolved OS path without Unix-only leading-slash drive artifacts.
 */
export function expandPath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  let trimmed = inputPath.trim();
  if (!trimmed) return '';

  if (trimmed.toLowerCase().startsWith('file://')) {
    try {
      trimmed = fileURLToPath(trimmed);
    } catch {
      trimmed = decodeURIComponent(trimmed.replace(/^file:[/]{2,3}/i, ''));
      if (process.platform !== 'win32' && !trimmed.startsWith('/')) {
        trimmed = `/${trimmed}`;
      }
    }
  }

  const home = os.homedir();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(home, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

/**
 * Convert an OS filesystem path into a valid `file:///` URI for Antigravity host RPCs.
 */
export function toFileUri(targetPath) {
  try {
    return pathToFileURL(path.resolve(targetPath)).href;
  } catch {
    return '';
  }
}

function getAppDataDir() {
  return process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
}

function getBrainDir() {
  return path.join(getAppDataDir(), 'brain');
}

function pathExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isDirectoryPath(targetPath) {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function listWindowsDrives() {
  if (process.platform !== 'win32') return [];
  const drives = [];
  for (let code = 67; code <= 90; code += 1) {
    const letter = String.fromCharCode(code);
    const root = `${letter}:\\`;
    try {
      if (fs.existsSync(root)) {
        drives.push({ label: `${letter}: 盘`, path: root });
      }
    } catch {
      // Skip inaccessible drive letters.
    }
  }
  return drives;
}

function getQuickRoots() {
  const home = os.homedir();
  const roots = [];
  const seen = new Set();

  const pushRoot = (label, rawPath, category, badge) => {
    if (!rawPath) return;
    const resolved = expandPath(rawPath);
    const dedupeKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(dedupeKey) || !isDirectoryPath(resolved)) return;
    seen.add(dedupeKey);
    roots.push({ label, path: resolved, category, badge: badge || null });
  };

  const cwd = process.cwd();
  const parsedRoot = path.parse(cwd).root;
  const isUsefulCwd =
    cwd &&
    cwd !== parsedRoot &&
    cwd.toLowerCase() !== PLUGIN_ROOT.toLowerCase() &&
    cwd.toLowerCase() !== home.toLowerCase();

  if (isUsefulCwd) {
    pushRoot(path.basename(cwd) || '当前工作区', cwd, 'workspace', '工作区');
  }

  const convId = process.env.ANTIGRAVITY_CONVERSATION_ID;
  if (convId) {
    pushRoot('当前会话产物', path.join(getBrainDir(), convId), 'artifacts', '产物');
  }

  pushRoot('反重力产出 (brain)', getBrainDir(), 'artifacts', '产物');

  for (const p of appState.pinnedPaths) {
    pushRoot(path.basename(p) || p, p, 'pinned', '收藏');
  }

  pushRoot('桌面 (Desktop)', path.join(home, 'Desktop'), 'system');
  pushRoot('下载 (Downloads)', path.join(home, 'Downloads'), 'system');
  pushRoot('文档 (Documents)', path.join(home, 'Documents'), 'system');
  pushRoot('用户主目录', home, 'system');

  for (const drv of listWindowsDrives()) {
    pushRoot(drv.label, drv.path, 'drive', '磁盘');
  }

  return roots;
}

function resolveDefaultPath(requestedPath) {
  if (requestedPath) {
    const resolved = expandPath(requestedPath);
    if (isDirectoryPath(resolved)) return resolved;
    if (pathExists(resolved)) return path.dirname(resolved);
  }
  if (appState.lastPath && isDirectoryPath(appState.lastPath)) {
    return appState.lastPath;
  }
  const cwd = process.cwd();
  if (cwd && cwd !== path.parse(cwd).root && cwd.toLowerCase() !== PLUGIN_ROOT.toLowerCase()) {
    return cwd;
  }
  const brain = getBrainDir();
  if (isDirectoryPath(brain)) return brain;
  return os.homedir();
}

/**
 * Split a resolved directory path into clickable breadcrumb segments.
 */
export function buildBreadcrumbs(dirPath) {
  const parts = [];
  let current = path.resolve(dirPath);
  const root = path.parse(current).root;
  while (true) {
    const parent = path.dirname(current);
    const isRoot = current === root || parent === current;
    const name = isRoot ? current : path.basename(current);
    parts.unshift({ name, path: current });
    if (isRoot) break;
    current = parent;
  }
  return parts;
}

function readDirectoryEntries(dirPath, options = {}) {
  const {
    showHidden = false,
    sortBy = 'name',
    sortDir = 'asc',
    query = '',
    limit = 800,
  } = options;

  const resolvedDir = path.resolve(dirPath);
  const dirents = fs.readdirSync(resolvedDir, { withFileTypes: true });
  const normalizedQuery = query.trim().toLowerCase();
  const entries = [];

  for (const dirent of dirents) {
    if (!showHidden && dirent.name.startsWith('.')) {
      continue;
    }
    if (normalizedQuery && !dirent.name.toLowerCase().includes(normalizedQuery)) {
      continue;
    }

    const fullPath = path.join(resolvedDir, dirent.name);
    let isDirectory = dirent.isDirectory();
    let isSymlink = dirent.isSymbolicLink();
    let size = 0;
    let mtimeMs = 0;

    try {
      const lstat = fs.lstatSync(fullPath);
      size = lstat.size;
      mtimeMs = lstat.mtimeMs;
      if (isSymlink) {
        try {
          const targetStat = fs.statSync(fullPath);
          isDirectory = targetStat.isDirectory();
          if (!isDirectory) size = targetStat.size;
        } catch {
          // Broken symlink stays non-directory.
        }
      }
    } catch {
      // Unreadable entry; keep minimal info.
    }

    const ext = isDirectory ? '' : path.extname(dirent.name).toLowerCase();
    entries.push({
      name: dirent.name,
      path: fullPath,
      fileUri: toFileUri(fullPath),
      isDirectory,
      isSymlink,
      size,
      mtimeMs,
      ext,
    });
  }

  const direction = sortDir === 'desc' ? -1 : 1;
  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) {
      return a.isDirectory ? -1 : 1;
    }
    if (sortBy === 'mtime') {
      if (a.mtimeMs !== b.mtimeMs) return (a.mtimeMs - b.mtimeMs) * direction;
    } else if (sortBy === 'size') {
      if (a.size !== b.size) return (a.size - b.size) * direction;
    } else if (sortBy === 'ext') {
      const extCmp = a.ext.localeCompare(b.ext);
      if (extCmp !== 0) return extCmp * direction;
    }
    return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }) * direction;
  });

  const totalCount = entries.length;
  const truncated = totalCount > limit;
  const sliced = truncated ? entries.slice(0, limit) : entries;
  const parentDir = path.dirname(resolvedDir);
  const parentPath = parentDir !== resolvedDir ? parentDir : null;

  return {
    currentPath: resolvedDir,
    parentPath,
    breadcrumbs: buildBreadcrumbs(resolvedDir),
    entries: sliced,
    totalCount,
    truncated,
  };
}

function collectRecentArtifacts({ includeInternal = false, query = '', limit = 150 } = {}) {
  const brainDir = getBrainDir();
  if (!isDirectoryPath(brainDir)) {
    return { brainDir, items: [], totalConversations: 0 };
  }

  const normalizedQuery = query.trim().toLowerCase();
  const convDirs = fs
    .readdirSync(brainDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => {
      const full = path.join(brainDir, d.name);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(full).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      return { id: d.name, full, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 20);

  const items = [];

  const walk = (dir, convId, convRoot, depth) => {
    if (depth > 3) return;
    let children;
    try {
      children = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of children) {
      if (!includeInternal && entry.name.startsWith('.')) continue;
      if (!includeInternal && entry.name.endsWith('.metadata.json')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, convId, convRoot, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;

      const rel = path.relative(convRoot, fullPath);
      if (normalizedQuery) {
        const hay = `${entry.name} ${rel} ${convId}`.toLowerCase();
        if (!hay.includes(normalizedQuery)) continue;
      }

      try {
        const stat = fs.statSync(fullPath);
        items.push({
          name: entry.name,
          path: fullPath,
          fileUri: toFileUri(fullPath),
          relativePath: rel,
          conversationId: convId,
          isCurrentConversation: convId === process.env.ANTIGRAVITY_CONVERSATION_ID,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ext: path.extname(entry.name).toLowerCase(),
        });
      } catch {
        // Ignore unreadable file.
      }
    }
  };

  for (const conv of convDirs) {
    walk(conv.full, conv.id, conv.full, 0);
  }

  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return {
    brainDir,
    totalConversations: convDirs.length,
    items: items.slice(0, limit),
  };
}

function readHtmlResource(envName, fallbackFilename) {
  const htmlPath = process.env[envName] || path.join(PLUGIN_ROOT, 'dist', fallbackFilename);
  return fs.readFileSync(htmlPath, 'utf8');
}

function buildInlineItems(args = {}) {
  const rawPaths = Array.isArray(args.paths) ? args.paths.filter((p) => typeof p === 'string' && p.trim()) : [];
  if (rawPaths.length > 0) {
    const items = [];
    for (const raw of rawPaths.slice(0, 50)) {
      const resolved = expandPath(raw);
      if (!resolved) continue;
      let exists = false;
      let isDirectory = false;
      let isSymlink = false;
      let size = 0;
      let mtimeMs = 0;
      try {
        const lstat = fs.lstatSync(resolved);
        exists = true;
        isSymlink = lstat.isSymbolicLink();
        size = lstat.size;
        mtimeMs = lstat.mtimeMs;
        isDirectory = lstat.isDirectory();
        if (isSymlink) {
          try {
            const st = fs.statSync(resolved);
            isDirectory = st.isDirectory();
            if (!isDirectory) size = st.size;
          } catch {
            // Broken symlink
          }
        }
      } catch {
        exists = false;
      }
      items.push({
        name: path.basename(resolved) || resolved,
        path: resolved,
        fileUri: toFileUri(resolved),
        parentDir: path.dirname(resolved),
        exists,
        isDirectory,
        isSymlink,
        size,
        mtimeMs,
        ext: isDirectory ? '' : path.extname(resolved).toLowerCase(),
      });
    }
    return {
      title: args.title || '产出文件列表',
      sourceDir: items[0]?.parentDir || null,
      items,
    };
  }

  if (args.directory) {
    const targetDir = resolveDefaultPath(args.directory);
    const listing = readDirectoryEntries(targetDir, {
      showHidden: appState.showHidden,
      sortBy: 'mtime',
      sortDir: 'desc',
      limit: 30,
    });
    return {
      title: args.title || `目录：${path.basename(listing.currentPath) || listing.currentPath}`,
      sourceDir: listing.currentPath,
      items: listing.entries.map((e) => ({
        ...e,
        parentDir: listing.currentPath,
        exists: true,
      })),
    };
  }

  const recent = collectRecentArtifacts({ limit: 15 });
  return {
    title: args.title || '最近 Antigravity 产出文件',
    sourceDir: recent.brainDir,
    items: recent.items.map((item) => ({
      name: item.name,
      path: item.path,
      fileUri: item.fileUri,
      parentDir: path.dirname(item.path),
      exists: true,
      isDirectory: false,
      isSymlink: false,
      size: item.size,
      mtimeMs: item.mtimeMs,
      ext: item.ext,
      subLabel: item.relativePath,
    })),
  };
}

/**
 * Locate VS Code binary on Windows without triggering Node's `.cmd` spawn EINVAL.
 */
export function findVsCodeExecutable() {
  const candidates = [];
  if (process.env.AGY_VSCODE_PATH) candidates.push(process.env.AGY_VSCODE_PATH);

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles;
  const programFilesX86 = process.env['ProgramFiles(x86)'];
  candidates.push(path.join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe'));
  if (programFiles) candidates.push(path.join(programFiles, 'Microsoft VS Code', 'Code.exe'));
  if (programFilesX86) candidates.push(path.join(programFilesX86, 'Microsoft VS Code', 'Code.exe'));

  for (const candidate of candidates) {
    if (candidate && pathExists(candidate)) {
      return { type: candidate.toLowerCase().endsWith('.cmd') ? 'cmd' : 'exe', path: candidate };
    }
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const codeCmd = path.join(dir, 'code.cmd');
    if (pathExists(codeCmd)) {
      const siblingExe = path.resolve(dir, '..', 'Code.exe');
      if (pathExists(siblingExe)) {
        return { type: 'exe', path: siblingExe };
      }
      return { type: 'cmd', path: codeCmd };
    }
    const codeExe = path.join(dir, 'Code.exe');
    if (pathExists(codeExe)) {
      return { type: 'exe', path: codeExe };
    }
  }
  return null;
}

function errorResult(text) {
  return {
    isError: true,
    content: [{ type: 'text', text }],
  };
}

function requireTarget(rawPath) {
  const targetPath = expandPath(rawPath);
  if (!targetPath || !pathExists(targetPath)) {
    return { error: errorResult(`文件或目录不存在：${rawPath || '(空路径)'}`) };
  }
  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    stat = fs.lstatSync(targetPath);
  }
  return { targetPath, stat };
}

async function runWindowsReveal(targetPath, isDir) {
  try {
    const args = isDir ? [targetPath] : [`/select,${targetPath}`];
    await execFileAsync('explorer.exe', args, { windowsHide: false });
  } catch (err) {
    // explorer.exe frequently returns exit code 1 even after opening the window.
    if (err && err.code === 1) return;
    throw err;
  }
}

async function runWindowsOpenDefault(targetPath) {
  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -LiteralPath $env:AGY_TARGET_PATH'],
    {
      env: { ...process.env, AGY_TARGET_PATH: targetPath },
      windowsHide: true,
    }
  );
}

async function runWindowsSaveAs(targetPath) {
  const defaultName = path.basename(targetPath);
  const initialDir = path.dirname(targetPath);
  const ext = path.extname(targetPath).replace(/^\./, '');
  const filter = ext ? `${ext.toUpperCase()} 文件 (*.${ext})|*.${ext}|所有文件 (*.*)|*.*` : '所有文件 (*.*)|*.*';

  const psScript = [
    'Add-Type -AssemblyName System.Windows.Forms;',
    '[System.Windows.Forms.Application]::EnableVisualStyles();',
    '$owner = New-Object System.Windows.Forms.Form;',
    '$owner.TopMost = $true;',
    '$dlg = New-Object System.Windows.Forms.SaveFileDialog;',
    '$dlg.FileName = $env:AGY_SAVE_NAME;',
    '$dlg.InitialDirectory = $env:AGY_SAVE_DIR;',
    '$dlg.Filter = $env:AGY_SAVE_FILTER;',
    '$dlg.OverwritePrompt = $true;',
    'if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {',
    '  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
    '  Write-Output $dlg.FileName;',
    '}',
    '$owner.Dispose();',
  ].join(' ');

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
    {
      env: {
        ...process.env,
        AGY_SAVE_NAME: defaultName,
        AGY_SAVE_DIR: initialDir,
        AGY_SAVE_FILTER: filter,
      },
      windowsHide: true,
      timeout: 120000,
      encoding: 'utf8',
    }
  );

  const destPath = (stdout || '').trim();
  if (!destPath) {
    return { cancelled: true, destPath: null };
  }
  await fs.promises.copyFile(targetPath, destPath);
  return { cancelled: false, destPath };
}

async function runWindowsClipboard(text) {
  if (typeof text !== 'string') {
    throw new Error('剪贴板内容必须是字符串');
  }
  const psScript = text.length === 0
    ? 'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::Clear()'
    : 'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::SetText($env:AGY_CLIP_TEXT)';

  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
    {
      env: { ...process.env, AGY_CLIP_TEXT: text },
      windowsHide: true,
      timeout: 10000,
    }
  );
}

const TOOLS = [
  {
    name: 'open_file_dock',
    title: 'File Dock 文件坞',
    description:
      '打开 File Dock 文件浏览器面板（侧边栏或全局视图），支持工作区目录、最近反重力产出与完整右键菜单。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '可选：初始浏览的目录或文件路径' },
        mode: {
          type: 'string',
          enum: ['directory', 'artifacts'],
          description: '可选：初始视图模式（directory 目录浏览，artifacts 最近反重力产出）',
        },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'File Dock 文件坞' },
          { type: 'global', title: 'File Dock 文件坞' },
        ],
      },
    },
  },
  {
    name: 'show_files_inline',
    title: '消息内嵌文件卡片',
    description:
      '在对话消息流中展示可右键操作的文件卡片（打开文件、侧边栏预览、VS Code 打开、打开方式、另存为、复制路径/内容、在资源管理器中打开）。',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: '要在卡片中展示的文件或目录绝对路径列表',
        },
        directory: {
          type: 'string',
          description: '可选：未传 paths 时列出指定目录下的文件',
        },
        title: {
          type: 'string',
          description: '可选：卡片标题，例如“产出文件列表”',
        },
      },
    },
    _meta: {
      ui: { resourceUri: INLINE_URI },
    },
  },
  {
    name: 'list_directory',
    title: '列出目录内容',
    description: '列出指定目录下的文件与子文件夹，供 File Dock 面板使用。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        showHidden: { type: 'boolean' },
        sortBy: { type: 'string', enum: ['name', 'mtime', 'size', 'ext'] },
        sortDir: { type: 'string', enum: ['asc', 'desc'] },
        query: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'get_recent_artifacts',
    title: '获取最近反重力产出',
    description: '扫描 ~/.gemini/antigravity/brain 下的最近产出文件列表。',
    inputSchema: {
      type: 'object',
      properties: {
        includeInternal: { type: 'boolean' },
        query: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'reveal_in_explorer',
    title: '在资源管理器中打开',
    description: '调用 Windows 资源管理器（explorer.exe /select）定位并高亮显示文件或目录。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'open_file',
    title: '打开文件',
    description: '用 Windows 系统默认应用程序打开文件，或直接打开文件夹窗口。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'open_in_vscode',
    title: '在 VS Code 中打开',
    description: '在 VS Code 中打开指定文件或目录。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'open_with_dialog',
    title: '打开方式...',
    description: '弹出 Windows 原生“打开方式”应用选择对话框。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'save_file_as',
    title: '另存为...',
    description: '弹出 Windows 原生保存对话框，将文件另存到指定位置。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'read_file_content',
    title: '读取文本文件内容',
    description: '安全读取 UTF-8 文本文件内容（上限 1 MiB）供复制文件内容使用。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'copy_to_clipboard',
    title: '写入系统剪贴板',
    description: '当内嵌 iframe 剪贴板权限受限时，作为服务端兜底写入 Windows 剪贴板。',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'update_browser_prefs',
    title: '保存面板偏好',
    description: '保存收藏路径、隐藏文件显示开关与双击文件夹行为。',
    inputSchema: {
      type: 'object',
      properties: {
        pinPath: { type: 'string' },
        unpinPath: { type: 'string' },
        showHidden: { type: 'boolean' },
        folderDoubleClick: { type: 'string', enum: ['enter', 'reveal'] },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

export async function handleToolCall(name, args = {}) {
  if (name === 'show_files_inline') {
    const inlineData = buildInlineItems(args);
    return {
      content: [
        {
          type: 'text',
          text: `已在消息中展示 ${inlineData.items.length} 个文件（${inlineData.title}），右键任意文件可打开完整操作菜单，双击可直接在资源管理器定位。`,
        },
      ],
      structuredContent: inlineData,
    };
  }

  if (name === 'open_file_dock') {
    const mode = args.mode === 'artifacts' ? 'artifacts' : 'directory';
    const targetPath = resolveDefaultPath(args.path);
    const listing = readDirectoryEntries(targetPath, {
      showHidden: appState.showHidden,
      limit: 300,
    });
    const artifacts = mode === 'artifacts' ? collectRecentArtifacts() : null;
    const roots = getQuickRoots();

    if (args.path && isDirectoryPath(targetPath)) {
      appState.lastPath = targetPath;
      saveState(appState);
    }

    return {
      content: [
        {
          type: 'text',
          text: `已打开 File Dock 文件坞，当前目录：${listing.currentPath}（共 ${listing.totalCount} 项）。右键任意文件可执行完整本地操作。`,
        },
      ],
      structuredContent: {
        mode,
        listing,
        artifacts,
        roots,
        prefs: {
          showHidden: appState.showHidden,
          folderDoubleClick: appState.folderDoubleClick,
          pinnedPaths: appState.pinnedPaths,
        },
        highlightPath: args.path && !isDirectoryPath(expandPath(args.path)) ? expandPath(args.path) : null,
      },
    };
  }

  if (name === 'list_directory') {
    const targetPath = resolveDefaultPath(args.path);
    const showHidden = typeof args.showHidden === 'boolean' ? args.showHidden : appState.showHidden;
    const listing = readDirectoryEntries(targetPath, {
      showHidden,
      sortBy: args.sortBy || 'name',
      sortDir: args.sortDir || 'asc',
      query: args.query || '',
      limit: 800,
    });
    appState.lastPath = listing.currentPath;
    saveState(appState);

    return {
      content: [{ type: 'text', text: `${listing.currentPath} (${listing.totalCount})` }],
      structuredContent: {
        listing,
        roots: getQuickRoots(),
        prefs: {
          showHidden: appState.showHidden,
          folderDoubleClick: appState.folderDoubleClick,
          pinnedPaths: appState.pinnedPaths,
        },
      },
    };
  }

  if (name === 'get_recent_artifacts') {
    const artifacts = collectRecentArtifacts({
      includeInternal: Boolean(args.includeInternal),
      query: args.query || '',
    });
    return {
      content: [{ type: 'text', text: `共找到 ${artifacts.items.length} 个最近产出文件。` }],
      structuredContent: { artifacts, roots: getQuickRoots() },
    };
  }

  if (name === 'reveal_in_explorer') {
    const check = requireTarget(args.path);
    if (check.error) return check.error;
    if (process.platform === 'win32') {
      await runWindowsReveal(check.targetPath, check.stat.isDirectory());
    } else if (process.platform === 'darwin') {
      await execFileAsync('open', ['-R', check.targetPath]);
    } else {
      return errorResult(`当前平台 (${process.platform}) 暂不支持资源管理器定位。`);
    }
    return {
      content: [{ type: 'text', text: `已在资源管理器中定位：${check.targetPath}` }],
      structuredContent: { ok: true, path: check.targetPath, action: 'reveal' },
    };
  }

  if (name === 'open_file') {
    const check = requireTarget(args.path);
    if (check.error) return check.error;
    if (process.platform === 'win32') {
      await runWindowsOpenDefault(check.targetPath);
    } else if (process.platform === 'darwin') {
      await execFileAsync('open', [check.targetPath]);
    } else {
      await execFileAsync('xdg-open', [check.targetPath]);
    }
    return {
      content: [{ type: 'text', text: `已用默认程序打开：${check.targetPath}` }],
      structuredContent: { ok: true, path: check.targetPath, action: 'open' },
    };
  }

  if (name === 'open_in_vscode') {
    const check = requireTarget(args.path);
    if (check.error) return check.error;
    const vscode = findVsCodeExecutable();
    if (!vscode) {
      return errorResult('未在本机检测到 VS Code（Code.exe 或 code.cmd）。');
    }
    if (vscode.type === 'exe') {
      await execFileAsync(vscode.path, [check.targetPath], { windowsHide: false });
    } else {
      await execFileAsync('cmd.exe', ['/d', '/c', vscode.path, check.targetPath], { windowsHide: true });
    }
    return {
      content: [{ type: 'text', text: `已在 VS Code 中打开：${check.targetPath}` }],
      structuredContent: { ok: true, path: check.targetPath, action: 'vscode' },
    };
  }

  if (name === 'open_with_dialog') {
    const check = requireTarget(args.path);
    if (check.error) return check.error;
    if (check.stat.isDirectory()) {
      return errorResult('文件夹不支持“打开方式”对话框。');
    }
    if (process.platform !== 'win32') {
      return errorResult('“打开方式”对话框仅支持 Windows。');
    }
    await execFileAsync('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', check.targetPath]);
    return {
      content: [{ type: 'text', text: `已弹出“打开方式”对话框：${check.targetPath}` }],
      structuredContent: { ok: true, path: check.targetPath, action: 'open_with' },
    };
  }

  if (name === 'save_file_as') {
    const check = requireTarget(args.path);
    if (check.error) return check.error;
    if (check.stat.isDirectory()) {
      return errorResult('暂不支持对整个文件夹执行“另存为”。');
    }
    if (process.platform !== 'win32') {
      return errorResult('“另存为”系统对话框仅支持 Windows。');
    }
    const result = await runWindowsSaveAs(check.targetPath);
    if (result.cancelled) {
      return {
        content: [{ type: 'text', text: '已取消另存为' }],
        structuredContent: { ok: true, cancelled: true },
      };
    }
    return {
      content: [{ type: 'text', text: `已另存为：${result.destPath}` }],
      structuredContent: { ok: true, cancelled: false, destPath: result.destPath },
    };
  }

  if (name === 'read_file_content') {
    const check = requireTarget(args.path);
    if (check.error) return check.error;
    if (check.stat.isDirectory()) {
      return errorResult('文件夹无法复制文件内容。');
    }
    if (check.stat.size > MAX_READ_BYTES) {
      return errorResult(`文件过大（${(check.stat.size / (1024 * 1024)).toFixed(2)} MB），超过 1 MB 复制上限。`);
    }
    const buf = await fs.promises.readFile(check.targetPath);
    if (buf.includes(0)) {
      return errorResult('该文件为二进制文件（如图片或压缩包），请使用“复制路径”或“另存为”。');
    }
    const text = buf.toString('utf8');
    return {
      content: [{ type: 'text', text: `已读取 ${buf.length} 字节文本内容。` }],
      structuredContent: { ok: true, text, bytes: buf.length },
    };
  }

  if (name === 'copy_to_clipboard') {
    if (process.platform !== 'win32') {
      return errorResult('服务端剪贴板写入仅支持 Windows。');
    }
    await runWindowsClipboard(String(args.text ?? ''));
    return {
      content: [{ type: 'text', text: '已写入 Windows 剪贴板' }],
      structuredContent: { ok: true },
    };
  }

  if (name === 'update_browser_prefs') {
    if (typeof args.showHidden === 'boolean') {
      appState.showHidden = args.showHidden;
    }
    if (args.folderDoubleClick === 'enter' || args.folderDoubleClick === 'reveal') {
      appState.folderDoubleClick = args.folderDoubleClick;
    }
    if (args.pinPath) {
      const resolved = expandPath(args.pinPath);
      if (isDirectoryPath(resolved) && !appState.pinnedPaths.includes(resolved)) {
        appState.pinnedPaths = [...appState.pinnedPaths, resolved];
      }
    }
    if (args.unpinPath) {
      const resolved = expandPath(args.unpinPath);
      appState.pinnedPaths = appState.pinnedPaths.filter((p) => p !== resolved);
    }
    saveState(appState);
    return {
      content: [{ type: 'text', text: '偏好已保存' }],
      structuredContent: {
        prefs: {
          showHidden: appState.showHidden,
          folderDoubleClick: appState.folderDoubleClick,
          pinnedPaths: appState.pinnedPaths,
        },
        roots: getQuickRoots(),
      },
    };
  }

  return errorResult(`未知工具：${name}`);
}

export async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;

  // Notifications expect no response.
  if (id === undefined || id === null) {
    return null;
  }

  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2025-03-26';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {}, resources: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }

    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      return { jsonrpc: '2.0', id, result };
    }

    if (method === 'resources/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              uri: APP_URI,
              name: 'File Dock 文件坞浏览器',
              description: 'Antigravity 侧边栏/全局 Windows 文件浏览器，支持完整 Codex 风格右键菜单',
              mimeType: APP_MIME_TYPE,
            },
            {
              uri: INLINE_URI,
              name: 'File Dock 消息内嵌文件卡片',
              description: '在对话消息流中展示文件列表，右键弹出完整本地文件操作菜单',
              mimeType: APP_MIME_TYPE,
            },
          ],
        },
      };
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri !== APP_URI && uri !== INLINE_URI) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Resource not found: ${uri}` } };
      }
      const isInline = uri === INLINE_URI;
      const html = isInline
        ? readHtmlResource('FILE_DOCK_INLINE_HTML', 'inline.html')
        : readHtmlResource('FILE_DOCK_APP_HTML', 'app.html');
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: APP_MIME_TYPE,
              text: html,
              _meta: { ui: { prefersBorder: isInline } },
            },
          ],
        },
      };
    }

    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (err) {
    if (method === 'tools/call') {
      return {
        jsonrpc: '2.0',
        id,
        result: errorResult(err instanceof Error ? err.message : String(err)),
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    };
  }
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMainModule) {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      process.stderr.write(`Invalid JSON-RPC input: ${err}\n`);
      return;
    }
    const response = await handleJsonRpcMessage(parsed);
    if (response) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });
}
