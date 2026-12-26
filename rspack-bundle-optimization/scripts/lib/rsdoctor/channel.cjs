const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
function publish(file, value) {
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  try {
    fs.linkSync(temp, file);
  } finally {
    fs.unlinkSync(temp);
  }
}
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
function tailLog(dir, maxLines = 15) {
  const logFile = path.join(dir, 'build.log');
  if (!fs.existsSync(logFile)) return '';
  try {
    const text = fs.readFileSync(logFile, 'utf8').trim();
    if (!text) return '';
    return '\n--- build.log (tail) ---\n' + text.split('\n').slice(-maxLines).join('\n');
  } catch {
    return '';
  }
}
async function wait(dir, file) {
  const deadline = Date.now() + 600000;
  const done = path.join(dir, 'exit.json');
  while (!fs.existsSync(file)) {
    if (fs.existsSync(done)) {
      let exitInfo = '';
      let hint = '';
      try {
        const end = read(done);
        exitInfo = ` (status=${end.status}, signal=${end.signal})`;
        if (end.status === 0 && path.basename(file) === 'base.json') {
          hint = ' No post-emit trial ran. Check --compiler, the build plugin, NODE_OPTIONS and whether the compiler emitted assets.';
        }
      } catch {}
      throw Error(
        `Session ended before ${path.basename(file)} was written${exitInfo}.${hint} Inspect ${path.join(dir, 'build.log')}${tailLog(dir)}`,
      );
    }
    if (Date.now() >= deadline) {
      throw Error('Session timed out. Inspect ' + path.join(dir, 'build.log') + tailLog(dir));
    }
    await sleep(15);
  }
  return read(file);
}
async function next(dir) {
  const file = path.join(dir, 'request.json');
  const deadline = Date.now() + 600000;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      const request = read(file);
      fs.unlinkSync(file);
      if (request.id === 'close') return null;
      if (!/^[a-f0-9]{20}$/.test(request.id)) throw Error('Invalid request ID');
      return request;
    }
    await sleep(15);
  }
  return null;
}
module.exports = { publish, read, wait, next };
// A detached monitor retains the build exit code after the start command returns.
if (require.main === module) {
  const job = read(process.argv[2]);
  const child = require('node:child_process').spawnSync(job.cmd[0], job.cmd.slice(1), {
    cwd: job.project,
    stdio: 'inherit',
    env: {
      ...process.env,
      RSPACK_PAGE_JOB: process.argv[2],
      NODE_OPTIONS: [
        process.env.NODE_OPTIONS,
        (!job.configPlugin || job.core) && '--require=' + JSON.stringify(path.join(__dirname, 'probe.cjs')),
      ]
        .filter(Boolean)
        .join(' '),
    },
  });
  if (child.error) console.error(child.error);
  publish(path.join(job.dir, 'exit.json'), { status: child.status, signal: child.signal });
}
