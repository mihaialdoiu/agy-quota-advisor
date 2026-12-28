import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(dirname(HERE), 'src', 'server.mjs');

test('MCP stdio server responds to initialize, tools/list, resources/read, and tools/call', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'qa-server-'));
  const child = spawn(process.execPath, [SERVER, `--data-dir=${dataDir}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: '',
      ANTIGRAVITY_CSRF_TOKEN: '',
      ANTIGRAVITY_DISABLE_DAEMON_DISCOVERY: '1',
    },
  });

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });

  const rl = createInterface({ input: child.stdout });
  const waiters = new Map();
  rl.on('line', line => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && waiters.has(msg.id)) {
      const resolve = waiters.get(msg.id);
      waiters.delete(msg.id);
      resolve(msg);
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
      waiters.set(id, msg => {
        clearTimeout(t);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.equal(init.result.serverInfo.name, 'quota_advisor');
    assert.ok(init.result.capabilities.resources);
    assert.ok(init.result.capabilities.tools);

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);

    const toolsRes = await rpc(2, 'tools/list');
    const names = toolsRes.result.tools.map(t => t.name);
    assert.deepEqual(names, ['open_quota_dashboard', 'get_usage_and_quota', 'recommend_model', 'sync_pricing']);
    const openTool = toolsRes.result.tools.find(t => t.name === 'open_quota_dashboard');
    assert.equal(openTool._meta.ui.resourceUri, 'ui://quota-advisor/app.html');
    assert.ok(openTool._meta['com.google.antigravity/ui'].entrypoints.some(e => e.type === 'aux_pane'));

    const resList = await rpc(3, 'resources/list');
    assert.equal(resList.result.resources[0].uri, 'ui://quota-advisor/app.html');

    const resRead = await rpc(4, 'resources/read', { uri: 'ui://quota-advisor/app.html' });
    assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    const html = resRead.result.contents[0].text;
    assert.ok(html.includes('Quota &amp; Cost Advisor'));
    assert.ok(html.includes('<details class="card collapsible"'));
    assert.ok(html.includes('data-breakdown="conversations"'));
    assert.ok(html.includes('data-breakdown="projects"'));
    assert.ok(html.includes('data-breakdown="models"'));
    assert.equal(/https?:\/\//.test(html), false, 'UI must have zero external URLs for CSP compliance');

    const rec = await rpc(5, 'tools/call', { name: 'recommend_model', arguments: { task_type: 'routine' } });
    assert.ok(rec.result.content[0].text.includes('Recommended (routine):'));
    assert.equal(rec.result.structuredContent.taskType, 'routine');
    assert.equal(rec.result.structuredContent.lsAvailable, false);
    assert.equal(stderr, '');
  } finally {
    rl.close();
    child.stdin.end();
    child.kill('SIGTERM');
    await rm(dataDir, { recursive: true, force: true });
  }
});
