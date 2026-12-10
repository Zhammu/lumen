// Web mode needs a Chrome on the server. Hosts like Render have none, so while the app is built
// there, fetch Chrome's headless browser into ./.chrome (it ships with the app).
// Runs after `npm install`; on a computer that has Chrome or Edge it does nothing.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const onRender = !!process.env.RENDER || process.cwd().startsWith('/opt/render');
if (!onRender && !process.env.WATCHROOM_GET_CHROME) process.exit(0);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const cacheDir = path.join(root, '.chrome');
try {
  const { install, resolveBuildId, detectBrowserPlatform, Browser } = await import('@puppeteer/browsers');
  // the version this puppeteer-core is made for, else the newest stable one
  let buildId = '';
  try {
    const dir = path.join(root, 'node_modules/puppeteer-core/lib/puppeteer');
    const f = fs.readdirSync(dir, { recursive: true }).find((n) => /revisions\.js$/.test(String(n)));
    if (f) buildId = (fs.readFileSync(path.join(dir, String(f)), 'utf8').match(/'chrome-headless-shell':\s*'([\d.]+)'/) || [])[1] || '';
  } catch {}
  const platform = detectBrowserPlatform();
  if (!buildId) buildId = await resolveBuildId(Browser.CHROMEHEADLESSSHELL, platform, 'stable');
  const r = await install({ browser: Browser.CHROMEHEADLESSSHELL, buildId, cacheDir, platform });
  console.log('WatchRoom: Chrome for Web mode ready at', r.executablePath);
} catch (e) {
  // Web mode will say it's unavailable; everything else still works
  console.warn('WatchRoom: could not fetch Chrome for Web mode:', e && e.message);
}
