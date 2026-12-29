// 在本机直接跑一个外部程序（tailscale.exe / adb.exe / kdeconnect-cli.exe …），带超时，不弹黑窗。
const { execFile, spawn } = require('child_process');
const fs = require('fs');

function run(file, args, { timeoutMs = 15000, input, env } = {}) {
  return new Promise((resolve) => {
    const opts = { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' };
    if (env) opts.env = env;
    const p = execFile(file, args, opts,
      (err, stdout, stderr) => {
        const out = (stdout || '') + (stderr ? (stdout ? '\n' : '') + stderr : '');
        if (err && err.killed) return resolve({ code: -1, out, timeout: true });
        if (err && typeof err.code === 'string') return resolve({ code: -2, out: err.message, missing: err.code === 'ENOENT' });
        resolve({ code: err ? (err.code || 1) : 0, out: out.replace(/\r/g, '') });
      });
    if (input != null) { p.stdin.end(input); }
  });
}

// 启动一个长期运行的程序（比如 scrcpy 投屏窗口），不等它结束。
function launch(file, args, cwd, env) {
  const opts = { cwd, detached: true, stdio: 'ignore', windowsHide: false };
  if (env) opts.env = env;
  const p = spawn(file, args, opts);
  p.on('error', () => {});
  p.unref();
  return p.pid;
}

const exists = (f) => { try { return !!f && fs.statSync(f).isFile(); } catch (e) { return false; } };

module.exports = { run, launch, exists };
