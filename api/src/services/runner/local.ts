import { execFileSync, execSync, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Driver, ExecJob, ExecResult, ExecRunOut, Lang } from './types';

/**
 * DEVELOPMENT ONLY runner: executes code as child processes on this machine with time limits.
 * It is NOT a security sandbox. Production must use RUNNER=judge0 (isolate sandbox, no network).
 */
const MAX_OUT = 64 * 1024;
const IS_WIN = process.platform === 'win32';

/** bash: on Windows use Git Bash (install "Git for Windows"), elsewhere the system bash. */
function findBash(): string {
  if (!IS_WIN) return 'bash';
  const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe') : undefined;
  const tries = [process.env.AEGIS_BASH, path.join(pf, 'Git', 'bin', 'bash.exe'), path.join(pf86, 'Git', 'bin', 'bash.exe'), local];
  for (const t of tries) if (t && existsSync(t)) return t;
  // Last resort: whatever `bash` is on PATH. Skip WSL's System32\bash.exe, which runs in a different filesystem.
  try {
    const found = execSync('where bash', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => s && !/\\System32\\/i.test(s));
    if (found) return found;
  } catch {
    /* not found */
  }
  return 'bash';
}
const BASH = findBash();

/**
 * Extra folders to put in front of PATH for the runner. Windows users often install MinGW/MSYS2, a JDK or
 * Python without adding them to PATH (or only to the *user* PATH of another terminal), which makes the API's
 * bash report "gcc: command not found". AEGIS_EXTRA_PATH lets an admin add folders explicitly.
 */
function extraPathDirs(): { front: string[]; fallback: string[] } {
  const sep = IS_WIN ? ';' : ':';
  const dirs = (process.env.AEGIS_EXTRA_PATH ?? '').split(sep).map((s) => s.trim()).filter(Boolean);
  // The node that runs the API is always usable for JavaScript.
  dirs.push(path.dirname(process.execPath));
  if (process.env.JAVA_HOME) dirs.push(path.join(process.env.JAVA_HOME, 'bin'));
  const fallback: string[] = [];
  if (IS_WIN) {
    const home = process.env.USERPROFILE ?? '';
    const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
    const bashRoot = path.resolve(path.dirname(BASH), '..');
    // Git Bash's own tools (find, mkdir, …) must win over C:\Windows\System32\find.exe.
    for (const d of [path.join(bashRoot, 'usr', 'bin'), path.join(bashRoot, 'mingw64', 'bin')]) if (existsSync(d)) dirs.push(d);
    // Guessed compiler folders go AFTER the user's PATH: a stale install (e.g. MinGW.org gcc 6.3 in C:\MinGW,
    // which rejects -std=c17) must not shadow the compiler the user actually put on PATH.
    const candidates = [
      'C:\\msys64\\ucrt64\\bin',
      'C:\\msys64\\mingw64\\bin',
      'C:\\msys64\\clang64\\bin',
      'C:\\MinGW\\bin',
      'C:\\mingw64\\bin',
      'C:\\TDM-GCC-64\\bin',
      'C:\\Strawberry\\c\\bin',
      'C:\\ProgramData\\mingw64\\mingw64\\bin',
      'C:\\ProgramData\\chocolatey\\bin',
      path.join(pf, 'mingw64', 'bin'),
      path.join(pf, 'CodeBlocks', 'MinGW', 'bin'),
      home && path.join(home, 'scoop', 'shims'),
      home && path.join(home, 'w64devkit', 'bin'),
      'C:\\w64devkit\\bin',
    ].filter(Boolean) as string[];
    for (const c of candidates) if (existsSync(c)) fallback.push(c);
  }
  return { front: dirs, fallback };
}

/** Child environment. On Windows the PATH key is often spelled `Path`; keep exactly one PATH key. */
function buildEnv(): NodeJS.ProcessEnv {
  const sep = IS_WIN ? ';' : ':';
  const basePath = Object.entries(process.env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '/usr/local/bin:/usr/bin:/bin';
  const parts: string[] = [];
  const { front, fallback } = extraPathDirs();
  for (const d of [...front, ...basePath.split(sep), ...fallback]) if (d && !parts.includes(d)) parts.push(d);
  const env: NodeJS.ProcessEnv = {};
  if (IS_WIN) {
    for (const [k, v] of Object.entries(process.env)) if (k.toUpperCase() !== 'PATH') env[k] = v;
    // Bash run with `-c` is not a login shell; tell MSYS it is the MinGW environment so paths convert correctly.
    env.MSYSTEM ??= 'MINGW64';
    env.CHERE_INVOKING = '1';
  }
  env.PATH = parts.join(sep);
  env.LANG = 'C.UTF-8';
  env.LC_ALL = 'C.UTF-8';
  env.PYTHONDONTWRITEBYTECODE = '1';
  env.PYTHONIOENCODING = 'utf-8';
  return env;
}
const BASE_ENV = buildEnv();

/**
 * Python command. `python3` on Windows is usually the Microsoft Store alias in WindowsApps, which prints
 * "Python was not found" instead of running anything. Probe candidates inside the runner's own bash and keep
 * the first one that really is Python 3, using its absolute executable path.
 */
let PY = 'python3';
function detectPython(): void {
  const probe = 'import sys; print(sys.version_info[0], sys.executable)';
  const cands = IS_WIN ? ['python3', 'python', 'py -3'] : ['python3', 'python'];
  for (const c of cands) {
    try {
      const out = execFileSync(BASH, ['-c', `${c} -c '${probe}'`], { env: BASE_ENV, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
      const m = /^3 (.+)$/m.exec(out);
      if (!m) continue;
      const exe = m[1]!.trim();
      // Forward slashes work in Git Bash and avoid backslash escaping; spaces are handled by the harness quoting.
      PY = IS_WIN ? exe.replace(/\\/g, '/') : c;
      return;
    } catch {
      /* try the next one */
    }
  }
}
detectPython();
BASE_ENV.PY = PY;

function run(cmd: string, cwd: string, stdin: string, timeoutMs: number): Promise<ExecRunOut> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(BASH, ['-c', cmd], {
      cwd,
      env: { ...BASE_ENV, HOME: cwd },
      detached: !IS_WIN,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const cap = (cur: string, chunk: Buffer) => (cur.length >= MAX_OUT ? cur : (cur + chunk.toString('utf8')).slice(0, MAX_OUT));
    child.stdout.on('data', (d: Buffer) => (stdout = cap(stdout, d)));
    child.stderr.on('data', (d: Buffer) => (stderr = cap(stderr, d)));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (IS_WIN) execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' });
        else process.kill(-child.pid!, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: timedOut ? null : code, timeMs: Date.now() - started, timedOut });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: stderr + String(e), exitCode: -1, timeMs: Date.now() - started, timedOut });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdin);
  });
}

/** Every spelling of the temp folder a tool might print: native, forward-slash, MSYS (/c/...), and resolved. */
function dirVariants(dir: string): string[] {
  const out = new Set<string>([dir]);
  try {
    out.add(realpathSync.native(dir));
  } catch {
    /* ignore */
  }
  for (const d of [...out]) {
    out.add(d.replace(/\\/g, '/'));
    const m = /^([A-Za-z]):[\\/](.*)$/.exec(d);
    if (m) out.add(`/${m[1]!.toLowerCase()}/${m[2]!.replace(/\\/g, '/')}`);
  }
  // Longest first so "/private/var/x" is removed before "/var/x".
  return [...out].sort((a, b) => b.length - a.length);
}

export function stripDir(text: string, variants: string[]): string {
  let s = text;
  for (const v of variants) {
    s = s.split(v + '/').join('').split(v + '\\').join('');
    // A bare mention of the folder itself (e.g. "cd /tmp/aegis-run-x") becomes ".".
    s = s.split(v).join('.');
  }
  // `find .` prefixes files with "./"; students only know the plain file names.
  return s.replace(/(^|[\s'"`(])\.\/(?=[\w.-])/g, '$1');
}

const TOOL_FOR: Record<string, string> = { gcc: 'C', 'g++': 'C++', javac: 'Java', java: 'Java', node: 'JavaScript', python3: 'Python 3', python: 'Python 3', py: 'Python 3' };

/** "bash: line 1: gcc: command not found" → a sentence a teacher can act on. */
export function explainMissingTool(output: string, exitCode: number | null): string | null {
  if (exitCode !== 127 && !/command not found|is not recognized/i.test(output)) return null;
  const m = /(?:^|\s)([\w.+-]+): command not found/m.exec(output);
  const tool = m?.[1];
  if (!tool || tool.startsWith('__aegis')) return null;
  const lang = TOOL_FOR[tool] ?? tool;
  const hint = IS_WIN
    ? 'On Windows install MSYS2/MinGW-w64 (C/C++), a JDK (Java) or Python 3, add its bin folder to PATH or to AEGIS_EXTRA_PATH in api/.env, then restart the API.'
    : 'Install it on the API server (or use RUNNER=judge0), then restart the API.';
  return `The API server cannot find "${tool}", which ${lang} needs. ${hint}`;
}

export const localDriver: Driver = {
  name: 'local',
  async exec(job: ExecJob): Promise<ExecResult> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aegis-run-'));
    const variants = dirVariants(dir);
    try {
      for (const [p, content] of Object.entries(job.files)) {
        const safe = path.normalize(p);
        if (safe.startsWith('..') || path.isAbsolute(safe)) continue;
        const full = path.join(dir, safe);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, content, 'utf8');
      }
      let compile: ExecResult['compile'] = { ok: true, output: '' };
      if (job.compile) {
        const c = await run(job.compile, dir, '', 60_000);
        const raw = c.stdout + c.stderr;
        const missing = c.exitCode !== 0 ? explainMissingTool(raw, c.exitCode) : null;
        compile = { ok: c.exitCode === 0 && !c.timedOut, output: missing ?? stripDir(raw, variants), timedOut: c.timedOut };
        if (!compile.ok) return { compile, runs: [] };
      }
      const runs: ExecRunOut[] = [];
      for (const r of job.runs) {
        const out = await run(r.cmd, dir, r.stdin, r.timeoutMs);
        const missing = out.exitCode === 127 ? explainMissingTool(out.stderr, out.exitCode) : null;
        out.stderr = missing ?? stripDir(out.stderr, variants);
        runs.push(out);
      }
      return { compile, runs };
    } catch (e) {
      return { compile: { ok: false, output: '' }, runs: [], internalError: String(e) };
    } finally {
      fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  },
  async health() {
    const checks: [Lang, string, string][] = [
      ['java', 'Java', 'javac -version && java -version'],
      ['python', 'Python 3', `"${PY}" --version`],
      ['c', 'C', 'gcc --version'],
      ['cpp', 'C++', 'g++ --version'],
      ['javascript', 'JavaScript', 'node --version'],
    ];
    const results = await Promise.all(checks.map(([, , cmd]) => run(`${cmd} >/dev/null 2>&1`, os.tmpdir(), '', 15_000)));
    const ok: string[] = [];
    const missing: string[] = [];
    const langs: Partial<Record<Lang, boolean>> = {};
    checks.forEach(([id, name], i) => {
      const good = results[i]!.exitCode === 0;
      langs[id] = good;
      (good ? ok : missing).push(name);
    });
    return {
      ok: ok.length > 0,
      langs,
      detail: ok.length ? `Ready: ${ok.join(', ')}${missing.length ? ` · missing: ${missing.join(', ')}` : ''}` : 'No language runtimes installed on the server',
    };
  },
};
