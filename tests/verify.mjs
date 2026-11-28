import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  expandPath,
  toFileUri,
  buildBreadcrumbs,
  findVsCodeExecutable,
} from '../server/index.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function runUnitTests() {
  // 1. JSON configs parse cleanly
  const pluginManifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
  assert.equal(pluginManifest.name, 'file-dock');
  assert.ok(pluginManifest.displayName);
  assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, pluginManifest.logo)));

  const mcpConfig = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpConfig.mcpServers.dock.command, 'node');

  // 2. Path normalization across file:// URIs and home shortcuts
  const sampleDir = path.join(PLUGIN_ROOT, 'server');
  const sampleUri = pathToFileURL(sampleDir).href;
  assert.equal(expandPath(sampleUri), sampleDir);
  assert.equal(expandPath('~'), os.homedir());
  assert.equal(expandPath('~/Desktop'), path.join(os.homedir(), 'Desktop'));
  assert.ok(toFileUri(sampleDir).startsWith('file:///'));

  // 3. Breadcrumbs
  const crumbs = buildBreadcrumbs(sampleDir);
  assert.equal(crumbs[crumbs.length - 1].name, 'server');
  assert.equal(crumbs[0].path, path.parse(sampleDir).root);

  // 4. VS Code detector returns null or valid executable path
  const vscode = findVsCodeExecutable();
  if (vscode) {
    assert.ok(fs.existsSync(vscode.path));
  }

  console.log('[PASS] Unit tests (JSON manifests, path normalization, breadcrumbs, VS Code lookup)');
}

async function runStdioRpcTests() {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-dock-test-'));
  const binaryStubPath = path.join(tempDataDir, 'stub.bin');
  fs.writeFileSync(binaryStubPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));

  const serverPath = path.join(PLUGIN_ROOT, 'server', 'index.mjs');
  const child = spawn(process.execPath, [serverPath, `--data_dir=${tempDataDir}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 1;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const entry = pending.get(msg.id);
    if (entry) {
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  });

  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 10000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    // 1. initialize & ping
    const init = await rpc('initialize', { protocolVersion: '2025-03-26' });
    assert.ok(init.result.capabilities.tools);
    assert.ok(init.result.capabilities.resources);
    assert.equal(init.result.serverInfo.name, 'file-dock');

    const pingRes = await rpc('ping');
    assert.deepEqual(pingRes.result, {});

    // 2. tools/list
    const toolsList = await rpc('tools/list');
    const toolNames = toolsList.result.tools.map((t) => t.name);
    for (const expected of [
      'open_file_dock',
      'show_files_inline',
      'list_directory',
      'get_recent_artifacts',
      'reveal_in_explorer',
      'open_file',
      'open_in_vscode',
      'open_with_dialog',
      'save_file_as',
      'read_file_content',
      'copy_to_clipboard',
      'update_browser_prefs',
    ]) {
      assert.ok(toolNames.includes(expected), `Missing tool ${expected}`);
    }

    const dockTool = toolsList.result.tools.find((t) => t.name === 'open_file_dock');
    assert.equal(dockTool._meta.ui.resourceUri, 'ui://file-dock/app.html');
    assert.equal(dockTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);

    // 3. resources/list & resources/read
    const resList = await rpc('resources/list');
    assert.equal(resList.result.resources.length, 2);

    for (const uri of ['ui://file-dock/inline.html', 'ui://file-dock/app.html']) {
      const readRes = await rpc('resources/read', { uri });
      const content = readRes.result.contents[0];
      assert.equal(content.mimeType, 'text/html;profile=mcp-app');
      assert.ok(content.text.includes('ui/initialize'));
      assert.ok(content.text.includes('toggle-aux-pane'));
      assert.ok(Buffer.byteLength(content.text, 'utf8') < 10 * 1024 * 1024);
    }

    // 4. show_files_inline
    const inlineRes = await rpc('tools/call', {
      name: 'show_files_inline',
      arguments: {
        title: 'Test Card',
        paths: [
          path.join(PLUGIN_ROOT, 'plugin.json'),
          path.join(PLUGIN_ROOT, 'non_existent_12345.txt'),
        ],
      },
    });
    const inlineSc = inlineRes.result.structuredContent;
    assert.equal(inlineSc.items.length, 2);
    assert.equal(inlineSc.items[0].exists, true);
    assert.ok(inlineSc.items[0].fileUri.startsWith('file:///'));
    assert.equal(inlineSc.items[1].exists, false);

    // 5. open_file_dock & list_directory
    const dockRes = await rpc('tools/call', {
      name: 'open_file_dock',
      arguments: { path: PLUGIN_ROOT },
    });
    assert.equal(dockRes.result.structuredContent.listing.currentPath, PLUGIN_ROOT);
    assert.ok(dockRes.result.structuredContent.roots.length > 0);

    // 6. read_file_content (UTF-8 pass, binary reject, directory reject)
    const textRead = await rpc('tools/call', {
      name: 'read_file_content',
      arguments: { path: path.join(PLUGIN_ROOT, 'plugin.json') },
    });
    assert.equal(textRead.result.structuredContent.ok, true);
    assert.ok(textRead.result.structuredContent.text.includes('"file-dock"'));

    const binRead = await rpc('tools/call', {
      name: 'read_file_content',
      arguments: { path: binaryStubPath },
    });
    assert.equal(binRead.result.isError, true);

    const dirOpenWith = await rpc('tools/call', {
      name: 'open_with_dialog',
      arguments: { path: PLUGIN_ROOT },
    });
    assert.equal(dirOpenWith.result.isError, true);

    // 7. update_browser_prefs persistence
    const prefRes = await rpc('tools/call', {
      name: 'update_browser_prefs',
      arguments: { showHidden: true, pinPath: PLUGIN_ROOT },
    });
    assert.equal(prefRes.result.structuredContent.prefs.showHidden, true);
    assert.ok(fs.existsSync(path.join(tempDataDir, 'state.json')));
    const saved = JSON.parse(fs.readFileSync(path.join(tempDataDir, 'state.json'), 'utf8'));
    assert.equal(saved.showHidden, true);
    assert.ok(saved.pinnedPaths.includes(PLUGIN_ROOT));

    console.log('[PASS] Stdio MCP JSON-RPC tests (initialize, tools, resources, inline/browser, read_file_content, prefs)');
  } finally {
    rl.close();
    child.kill();
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
}

runUnitTests();
await runStdioRpcTests();
