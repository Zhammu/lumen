// Web mode needs a Chrome on the server. Hosts like Render (and most Linux servers) have none,
// so while the app is installed there, fetch Chrome's headless browser into ./.chrome.
// Runs after `npm install`; where Chrome, Chromium or Edge is already installed it does nothing.
// Force it with WATCHROOM_GET_CHROME=1, skip it with WATCHROOM_GET_CHROME=0.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const onRender = !!process.env.RENDER || process.cwd().startsWith('/opt/render');
const have = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium']
  .some((p) => { try { return p && fs.statSync(p).isFile(); } catch { return false; } });
const want = process.env.WATCHROOM_GET_CHROME;
if (want === '0') process.exit(0);
// a Linux server without a browser (Windows and Mac computers use the installed Chrome or Edge)
const need = onRender || want === '1' || (process.platform === 'linux' && !have);
if (!need) process.exit(0);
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
