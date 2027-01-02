// Runs the built server against a real Chrome: npm run build && npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readLogs(home) {
  const dir = path.join(home, '.puppeteer-mcp-server', 'logs');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
}

async function startServer(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-cwd-'));
  const client = new Client({ name: 'smoke', version: '1.0.0' }, { capabilities: {} });
  const entry = new URL('../dist/index.js', import.meta.url).href;
  // Patch homedir() instead of USERPROFILE: Chrome on Windows does not start with a fake profile directory
  const boot = `process.chdir(${JSON.stringify(cwd)}); require('os').homedir = () => ${JSON.stringify(home)}; import(${JSON.stringify(entry)})`;
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['-e', boot],
    // The patched homedir() would also hide Puppeteer's downloaded Chrome
    env: { ...process.env, PUPPETEER_HEADLESS: 'true', PUPPETEER_EXECUTABLE_PATH: await puppeteer.executablePath() },
  }));
  t.after(async () => {
    await client.close();
    await sleep(500);
    for (const dir of [home, cwd]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text;
  return { client, call, home, cwd };
}

test('launches headless, honours waitUntil, and keeps secrets out of the log', async (t) => {
  const { call, home, cwd } = await startServer(t);
  const url = 'data:text/html,<input id=p type=password>';
  assert.match(await call('puppeteer_navigate', { url, waitUntil: 'domcontentloaded', timeout: 5000 }), /Successfully navigated/);
  assert.match(await call('puppeteer_navigate', { url, waitUntil: 'bogus' }), /Navigation failed/);
  assert.match(await call('puppeteer_navigate', { url }), /Successfully navigated/);
  assert.equal(await call('puppeteer_fill', { selector: '#p', value: 'dummy-secret' }), 'Filled #p');
  assert.match(await call('puppeteer_evaluate', { script: 'return document.querySelector("#p").value' }), /dummy-secret/);

  assert.deepEqual(fs.readdirSync(cwd), [], 'nothing is written to the working directory');
  await call('puppeteer_navigate', { url: 'http://127.0.0.1:1/?token=dummy-secret' });
  await call('puppeteer_evaluate', { script: 'throw } dummy-secret' });
  await sleep(300);
  const text = readLogs(home);
  assert.match(text, /puppeteer_fill/);
  assert.doesNotMatch(text, /dummy-secret/);
});

test('attached Chrome: reports console errors and stays open after the server exits', async (t) => {
  const chrome = await puppeteer.launch({ headless: true });
  t.after(() => chrome.close().catch(() => {}));
  const debugPort = Number(new URL(chrome.wsEndpoint()).port);
  const { client, call, home } = await startServer(t);

  // Connecting twice must not record every message twice
  assert.match(await call('puppeteer_connect_active_tab', { debugPort }), /Successfully connected/);
  assert.match(await call('puppeteer_connect_active_tab', { debugPort }), /Successfully connected/);
  await call('puppeteer_evaluate', {
    script: 'console.warn("warn-msg"); console.error("error-msg"); setTimeout(() => { throw new Error("uncaught-msg") })',
  });
  await sleep(500);
  const { contents } = await client.readResource({ uri: 'console://logs' });
  for (const expected of ['warn-msg', 'error-msg', 'uncaught-msg']) {
    assert.equal(contents[0].text.split(expected).length - 1, 1, `${expected} in: ${contents[0].text}`);
  }
  assert.doesNotMatch(readLogs(home), /Launching browser/, 'no extra browser is launched');

  await client.close();
  await sleep(1000);
  assert.equal(chrome.connected, true, 'the user\'s Chrome is still running');
});

test('picks the requested tab, and recovers after a failed attach or a closed Chrome', async (t) => {
  const site = http.createServer((req, res) => res.end('<title>target tab</title>')).listen(0, '127.0.0.1');
  t.after(() => site.close());
  await new Promise((resolve) => site.once('listening', resolve));
  const origin = `http://127.0.0.1:${site.address().port}`;
  const chrome = await puppeteer.launch({ headless: true });
  t.after(() => chrome.close().catch(() => {}));
  await (await chrome.newPage()).goto(origin);
  const debugPort = Number(new URL(chrome.wsEndpoint()).port);
  const { call } = await startServer(t);

  assert.match(await call('puppeteer_connect_active_tab', { debugPort, targetUrl: 'https://not-open.example' }), /No open tab matches/);
  assert.match(await call('puppeteer_navigate', { url: 'data:text/html,ok' }), /Successfully navigated/);
  assert.match(await call('puppeteer_connect_active_tab', { debugPort, targetUrl: origin }), /target tab/);
  await chrome.close();
  await assert.rejects(call('puppeteer_navigate', { url: 'data:text/html,ok' }), /Reconnect with/);
  assert.match(await call('puppeteer_navigate', { url: 'data:text/html,ok' }), /Successfully navigated/);
});

test('parallel first calls share one browser', async (t) => {
  const { call, home } = await startServer(t);
  await Promise.all([1, 2, 3].map((n) => call('puppeteer_navigate', { url: `data:text/html,${n}` })));
  await sleep(300);
  assert.equal(readLogs(home).split('Launching browser').length - 1, 1);
});

test('a page cannot read another site', async (t) => {
  const site = http.createServer((req, res) => res.end('private-data')).listen(0, '127.0.0.1');
  t.after(() => site.close());
  await new Promise((resolve) => site.once('listening', resolve));
  const { call } = await startServer(t);
  await call('puppeteer_navigate', { url: 'data:text/html,ok' });
  const result = await call('puppeteer_evaluate', {
    script: `return fetch("http://127.0.0.1:${site.address().port}").then((r) => r.text()).catch((e) => "blocked: " + e.message)`,
  });
  assert.match(result, /blocked: Failed to fetch/);
});
