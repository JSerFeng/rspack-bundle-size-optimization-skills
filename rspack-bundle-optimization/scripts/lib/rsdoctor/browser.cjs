const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { web, assetPath } = require('./graph.cjs');

function browserAPI(job) {
  const load = createRequire(path.join(job.project, 'package.json'));
  for (const name of ['playwright-core', 'playwright', '@playwright/test']) {
    try {
      return load(name).chromium;
    } catch (e) {
      if (e.code !== 'MODULE_NOT_FOUND') throw e;
    }
  }
  throw Error('Use a browser network capture via --requests or provide Playwright in the project');
}

// Prefer emitted files and directory indexes. Only a page navigation can use the SPA shell.
function resolvePreviewFile(root, file, isPage) {
  const candidates = [file];
  if (isPage && !path.extname(file)) candidates.push(path.join(file, 'index.html'), 'index.html');
  for (const name of candidates) {
    const candidate = path.resolve(root, name);
    if (!candidate.startsWith(root + path.sep)) return;
    try {
      const resolved = fs.realpathSync(candidate);
      if (!resolved.startsWith(root + path.sep)) return;
      if (fs.statSync(resolved).isFile()) return resolved;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return;
    }
  }
}

// An isolated browser context with network access limited to this output directory.
async function record(job, dir) {
  const browser = await browserAPI(job).launch({
    channel: 'chrome',
    headless: true,
    args: ['--disable-background-networking'],
  });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    const root = fs.realpathSync(path.join(dir, 'dist'));
    const origin = 'http://localhost:8090';
    const target = new URL(job.route, origin);
    if (target.origin !== origin) throw Error('Use a local route or supply a real request capture');
    const errors = [],
      requests = [],
      failed = [];
    page.on('pageerror', (e) => errors.push(e.name));
    await context.route('**/*', async (route) => {
      const r = route.request(),
        url = new URL(r.url());
      const file = assetPath(url.href) || 'index.html';
      if (url.origin === origin && r.method() === 'GET') {
        const isPage = r.resourceType() === 'document' && url.pathname === target.pathname;
        const resolved = resolvePreviewFile(root, file, isPage);
        if (resolved)
          return route.fulfill({ path: resolved, headers: { 'cache-control': 'no-store' } });
      }
      if (web(file) || r.resourceType() === 'document') failed.push(file);
      return route.abort();
    });
    page.on('response', (r) => {
      const file = assetPath(r.url());
      if (web(file)) requests.push([file, r.status()]);
    });
    await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
    if (job.ready)
      await page.locator(job.ready).first().waitFor({ state: 'visible', timeout: 30000 });
    else await page.waitForLoadState('networkidle', { timeout: 30000 });
    return { source: 'local-preview', requests, failed, errors, ready: job.ready || null };
  } finally {
    await browser.close();
  }
}

// Read an already-open tab without navigating, installing a hook or retaining the URL query.
async function tab(job, endpoint, target) {
  const url = new URL(endpoint);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    throw Error('Expected a local debugging endpoint');
  const browser = await browserAPI(job).connectOverCDP(endpoint, { timeout: 10000 });
  try {
    const pages = browser
      .contexts()
      .flatMap((c) => c.pages())
      .filter((p) => p.url() === target);
    if (pages.length !== 1) throw Error('Expected one matching open tab');
    const requests = await pages[0].evaluate(() =>
      performance
        .getEntriesByType('resource')
        .map((r) => [new URL(r.name).pathname, r.responseStatus || 200])
        .filter(([p]) => /\.[cm]?js$|\.css$/i.test(p)),
    );
    return { source: 'resource-timing', requests, partial: true };
  } finally {
    await browser.close();
  }
}
module.exports = { record, tab, resolvePreviewFile };
