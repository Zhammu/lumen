// How much memory this server may use (its container's limit) and how much it uses now.
// Small servers (Render's free 512 MB, a 512 MB–1 GB VPS or container) get a lean setup and a
// guard that frees memory before the host kills the whole app for going over its limit.
const fs = require('fs');
const MB = 1024 * 1024;
const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };

function findLimit() {
  if (+process.env.MEM_LIMIT_MB) return +process.env.MEM_LIMIT_MB * MB;
  const v2 = read('/sys/fs/cgroup/memory.max'); // cgroup v2: "max" = no limit
  if (v2 && v2 !== 'max' && +v2 > 0) return +v2;
  const v1 = +read('/sys/fs/cgroup/memory/memory.limit_in_bytes'); // cgroup v1: huge = no limit
  if (v1 > 0 && v1 < 1e15) return v1;
  if (process.env.RENDER) return 512 * MB;
  return 0;
}
const LIMIT = findLimit();
const SMALL = !!process.env.SMALL_SERVER || !!process.env.RENDER || (LIMIT > 0 && LIMIT <= 1536 * MB);

// memory really in use (not the reclaimable file cache)
function used() {
  const m2 = /^anon (\d+)/m.exec(read('/sys/fs/cgroup/memory.stat'));
  if (m2) return +m2[1];
  const m1 = /^total_rss (\d+)/m.exec(read('/sys/fs/cgroup/memory/memory.stat'));
  if (m1) return +m1[1];
  return process.memoryUsage().rss;
}

module.exports = { MB, LIMIT, SMALL, used };
