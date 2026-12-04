/**
 * Offline-testable Rust verification helpers for the Connectome stack's
 * Rust crates (`mcpl-core` and `chronicle`).
 *
 * Mirrors `lib/common.mjs` conventions:
 *   - zero external dependencies (Node built-ins only)
 *   - floor checks fail closed on unreadable manifests or versions
 *   - command failures format output through `failureMessage()` so failing
 *     Rust test names stay within `DETAIL_MAX`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { failureMessage } from './common.mjs';

/**
 * Extract top-level `[package]` metadata (`name`, `version`, `edition`,
 * `rust-version`) and `[workspace]` presence from a `Cargo.toml` string.
 */
export function parseCargoTomlMetadata(tomlText) {
  const lines = String(tomlText ?? '').split(/\r?\n/);
  let section = null;
  const pkg = {
    name: null,
    version: null,
    edition: null,
    rustVersion: null,
    hasWorkspace: false,
  };
  for (const rawLine of lines) {
    // Strip inline comments outside double-quoted strings.
    let line = '';
    let inQuotes = false;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      if (ch === '"' && rawLine[i - 1] !== '\\') inQuotes = !inQuotes;
      if (ch === '#' && !inQuotes) break;
      line += ch;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sec = /^\[([^\]]+)\]$/.exec(trimmed);
    if (sec) {
      section = sec[1].trim();
      if (section === 'workspace') pkg.hasWorkspace = true;
      continue;
    }
    if (section !== 'package') continue;
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"$/.exec(trimmed);
    if (!kv) continue;
    const [, key, val] = kv;
    if (key === 'name') pkg.name = val;
    else if (key === 'version') pkg.version = val;
    else if (key === 'edition') pkg.edition = val;
    else if (key === 'rust-version') pkg.rustVersion = val;
  }
  return pkg;
}

/**
 * Parse `rustc --version` or `cargo --version` output into a structured
 * semver tuple.
 */
export function parseRustVersionOutput(output, tool = 'rustc') {
  const raw = String(output ?? '').trim();
  const re = new RegExp(`^${tool}\\s+(\\d+)\\.(\\d+)\\.(\\d+)(-[^\\s(]+)?\\b`);
  const m = re.exec(raw);
  if (!m) {
    throw new Error(`${tool} --version gave ${JSON.stringify(raw)}, which isn't a ${tool} version`);
  }
  return {
    tool,
    version: `${m[1]}.${m[2]}.${m[3]}${m[4] ?? ''}`,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? null,
    raw,
  };
}

function defaultRunCmd(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...(opts.env ?? {}) },
    encoding: 'utf-8',
    timeout: opts.timeout ?? 900_000,
    maxBuffer: 64 << 20,
  });
  return {
    status: r.status,
    signal: r.signal ?? null,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: r.error ?? null,
  };
}

/**
 * Detect `rustc` and `cargo` versions on PATH (or via an injected `runCmd`).
 */
export function detectRustToolchain({ runCmd = defaultRunCmd, env = {} } = {}) {
  const probe = (tool) => {
    const r = runCmd(tool, ['--version'], { env, timeout: 30_000 });
    if (r.error) {
      throw new Error(`${tool} is unavailable: ${r.error.message ?? r.error}`);
    }
    if (r.status !== 0) {
      const detail = `${r.stdout}\n${r.stderr}`.trim().split('\n')[0] || `exit ${r.status}`;
      throw new Error(`${tool} --version failed (${detail})`);
    }
    return parseRustVersionOutput(r.stdout, tool);
  };
  const rustc = probe('rustc');
  const cargo = probe('cargo');
  return {
    rustc: rustc.version,
    cargo: cargo.version,
    raw: { rustc: rustc.raw, cargo: cargo.raw },
  };
}

/**
 * Check whether `rustcVersion` satisfies the `rust-version` floor declared in
 * `cargoTomlPath`. Mirrors `bunMeetsHostFloor()` in `lib/common.mjs`: Cargo
 * accepts `X.Y` or `X.Y.Z`, prereleases sort below their release, and
 * unreadable files or unsupported version formats fail closed.
 */
export function rustMeetsCrateFloor(cargoTomlPath, rustcVersion) {
  let text;
  try {
    text = readFileSync(cargoTomlPath, 'utf-8');
  } catch (error) {
    throw new Error(`Cargo.toml at ${cargoTomlPath} can't be read: ${error?.message ?? error}`);
  }
  const meta = parseCargoTomlMetadata(text);
  const label = meta.name ?? cargoTomlPath;
  const version = String(rustcVersion ?? '').trim();
  const have = /^(\d+)\.(\d+)\.(\d+)(-[^+\s]+)?(\+\S*)?$/.exec(version);
  if (!have) {
    throw new Error(`rustc version ${JSON.stringify(rustcVersion)} isn't a valid semver version`);
  }
  if (meta.rustVersion === null) {
    return `${label} declares no rust-version floor; rustc ${version}`;
  }
  const floor = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(meta.rustVersion.trim());
  if (!floor) {
    throw new Error(
      `${label} declares rust-version ${JSON.stringify(meta.rustVersion)}, which this check reads only as X.Y or X.Y.Z (${cargoTomlPath})`,
    );
  }
  const floorTuple = [Number(floor[1]), Number(floor[2]), Number(floor[3] ?? '0')];
  const haveTuple = [Number(have[1]), Number(have[2]), Number(have[3])];
  const order = [0, 1, 2].map((i) => haveTuple[i] - floorTuple[i]).find((d) => d !== 0) ?? (have[4] ? -1 : 0);
  if (order < 0) {
    throw new Error(
      `this lane runs rustc ${version}, below ${label}'s rust-version floor of ${meta.rustVersion} (${cargoTomlPath})`,
    );
  }
  return `rustc ${version} meets ${label}'s rust-version ${meta.rustVersion}`;
}

/**
 * Parse `cargo test` output across all test binaries/doc-test suites in a run.
 */
export function parseCargoTestSummary(output) {
  const lines = String(output ?? '').split(/\r?\n/);
  let passed = 0;
  let failed = 0;
  let ignored = 0;
  let measured = 0;
  let filteredOut = 0;
  let suites = 0;
  let anyFailed = false;
  const failingTests = [];

  for (const line of lines) {
    const failedTest = /^test (.+) \.\.\. FAILED$/.exec(line);
    if (failedTest) {
      failingTests.push(failedTest[1]);
      anyFailed = true;
      continue;
    }
    const res = /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out/.exec(line);
    if (res) {
      suites++;
      if (res[1] === 'FAILED') anyFailed = true;
      passed += Number(res[2]);
      failed += Number(res[3]);
      ignored += Number(res[4]);
      measured += Number(res[5]);
      filteredOut += Number(res[6]);
    }
  }

  const ok = !anyFailed && failed === 0;
  const summary = suites > 0
    ? `${passed} passed, ${failed} failed${ignored ? `, ${ignored} ignored` : ''} (${suites} suite${suites === 1 ? '' : 's'})`
    : (ok ? 'ok' : `${failingTests.length} failed`);

  return {
    ok,
    passed,
    failed,
    ignored,
    measured,
    filteredOut,
    suites,
    failingTests,
    summary,
  };
}

function withOffline(args, offline) {
  if (!offline || args.includes('--offline')) return [...args];
  return [...args, '--offline'];
}

/**
 * Run a single Cargo subcommand step and raise a `failureMessage`-formatted
 * error on non-zero exit (preserving Rust failing test lines when `testOutput`
 * is true).
 */
export function runCargoCommand(dir, args, { label = dir, testOutput = false, offline = false, runCmd = defaultRunCmd, env = {}, timeout = 900_000 } = {}) {
  const fullArgs = withOffline(args, offline);
  const r = runCmd('cargo', fullArgs, {
    cwd: dir,
    timeout,
    env: { CARGO_TERM_COLOR: 'never', ...env },
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const out = `${r.stdout}\n${r.stderr}`.trim().split('\n');
    const head = `\`cargo ${fullArgs.join(' ')}\` in ${label} exited ${r.status}${r.signal ? ' ' + r.signal : ''}`;
    throw new Error(failureMessage(head, out, testOutput));
  }
  return r;
}

/**
 * Verify a Rust crate directory end-to-end: Cargo.toml metadata check,
 * optional `rust-version` floor verification, `cargo check`, and `cargo test`.
 */
export function verifyRustCrate({
  dir,
  name,
  checkArgs = ['check', '--all-targets'],
  testArgs = ['test'],
  rustcVersion = null,
  offline = false,
  runCmd = defaultRunCmd,
  env = {},
  timeout = 900_000,
}) {
  const manifestPath = join(dir, 'Cargo.toml');
  if (!existsSync(manifestPath)) {
    throw new Error(`missing Cargo.toml in ${dir}`);
  }
  const meta = parseCargoTomlMetadata(readFileSync(manifestPath, 'utf-8'));
  const crateName = meta.name ?? name ?? dir;
  if (rustcVersion) {
    rustMeetsCrateFloor(manifestPath, rustcVersion);
  }
  runCargoCommand(dir, checkArgs, { label: crateName, testOutput: false, offline, runCmd, env, timeout });
  const testResult = runCargoCommand(dir, testArgs, { label: crateName, testOutput: true, offline, runCmd, env, timeout });
  const parsed = parseCargoTestSummary(`${testResult.stdout}\n${testResult.stderr}`);
  return {
    crateName,
    version: meta.version,
    edition: meta.edition,
    rustVersion: meta.rustVersion,
    check: 'ok',
    test: parsed,
  };
}
