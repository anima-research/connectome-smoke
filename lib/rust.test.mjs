// Offline unit tests for Rust verification helpers (`lib/rust.mjs`) and the
// Rust smoke lane (`lanes/rust.mjs`). Run with `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { failureLines } from './common.mjs';
import { RUST_REPOS } from './repos.mjs';
import { parseSummaryMarkdown } from './failure-summary.mjs';
import {
  detectRustToolchain,
  parseCargoTestSummary,
  parseCargoTomlMetadata,
  parseRustVersionOutput,
  rustMeetsCrateFloor,
  verifyRustCrate,
} from './rust.mjs';

const RUST_LANE = fileURLToPath(new URL('../lanes/rust.mjs', import.meta.url));

test('RUST_REPOS lists mcpl-core and chronicle', () => {
  assert.deepEqual(RUST_REPOS.map((r) => r.repo), ['mcpl-core', 'chronicle']);
});

test('parseCargoTomlMetadata extracts [package] fields and ignores comments and other sections', () => {
  const toml = [
    '# top comment',
    '[package]',
    'name = "chronicle" # inline comment',
    'version = "0.1.0"',
    'edition = "2021"',
    'rust-version = "1.80"',
    '',
    '[dependencies]',
    'name = "should-be-ignored"',
    'version = "9.9.9"',
    '',
    '[workspace]',
    'members = ["."]',
  ].join('\n');

  assert.deepEqual(parseCargoTomlMetadata(toml), {
    name: 'chronicle',
    version: '0.1.0',
    edition: '2021',
    rustVersion: '1.80',
    hasWorkspace: true,
  });
});

test('parseRustVersionOutput parses stable and prerelease versions and rejects invalid strings', () => {
  assert.deepEqual(parseRustVersionOutput('rustc 1.84.0 (9fc6b4312 2025-01-07)\n', 'rustc'), {
    tool: 'rustc',
    version: '1.84.0',
    major: 1,
    minor: 84,
    patch: 0,
    prerelease: null,
    raw: 'rustc 1.84.0 (9fc6b4312 2025-01-07)',
  });
  assert.equal(parseRustVersionOutput('cargo 1.85.0-nightly (abc123 2025-02-01)', 'cargo').version, '1.85.0-nightly');
  assert.throws(() => parseRustVersionOutput('not a version', 'rustc'), /isn't a rustc version/);
});

test('detectRustToolchain returns rustc and cargo versions and surfaces missing binaries', () => {
  const ok = detectRustToolchain({
    runCmd: (cmd) => ({
      status: 0,
      signal: null,
      stdout: cmd === 'rustc' ? 'rustc 1.84.0 (9fc6b4312 2025-01-07)\n' : 'cargo 1.84.0 (66221abde 2024-11-19)\n',
      stderr: '',
      error: null,
    }),
  });
  assert.equal(ok.rustc, '1.84.0');
  assert.equal(ok.cargo, '1.84.0');

  assert.throws(
    () => detectRustToolchain({
      runCmd: () => ({ status: null, signal: null, stdout: '', stderr: '', error: new Error('spawnSync rustc ENOENT') }),
    }),
    /rustc is unavailable: spawnSync rustc ENOENT/,
  );
});

test('rustMeetsCrateFloor enforces X.Y and X.Y.Z floors, prerelease ordering, and fails closed on bad manifests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-rust-floor-'));
  try {
    const writeManifest = (name, body) => {
      const p = join(dir, name);
      writeFileSync(p, body);
      return p;
    };
    const twoPart = writeManifest('a.toml', '[package]\nname = "mcpl-core"\nrust-version = "1.80"\n');
    assert.equal(rustMeetsCrateFloor(twoPart, '1.80.0'), "rustc 1.80.0 meets mcpl-core's rust-version 1.80");
    assert.equal(rustMeetsCrateFloor(twoPart, '1.84.1'), "rustc 1.84.1 meets mcpl-core's rust-version 1.80");
    assert.throws(() => rustMeetsCrateFloor(twoPart, '1.79.0'), /below mcpl-core's rust-version floor of 1\.80/);
    assert.throws(() => rustMeetsCrateFloor(twoPart, '1.80.0-nightly'), /below mcpl-core's rust-version floor of 1\.80/);

    const noFloor = writeManifest('b.toml', '[package]\nname = "chronicle"\nversion = "0.1.0"\n');
    assert.equal(rustMeetsCrateFloor(noFloor, '1.75.0'), 'chronicle declares no rust-version floor; rustc 1.75.0');

    const badFloor = writeManifest('c.toml', '[package]\nname = "bad"\nrust-version = ">=1.80"\n');
    assert.throws(() => rustMeetsCrateFloor(badFloor, '1.84.0'), /reads only as X\.Y or X\.Y\.Z/);

    assert.throws(() => rustMeetsCrateFloor(join(dir, 'missing.toml'), '1.84.0'), /can't be read/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCargoTestSummary sums multiple suites and extracts failing test names', () => {
  const out = [
    'running 2 tests',
    'test codec::encodes ... ok',
    'test codec::rejects_bad_frame ... FAILED',
    'test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s',
    '',
    'running 3 tests',
    'test transport::handshake ... ok',
    'test transport::keepalive ... ok',
    'test transport::slow ... ignored',
    'test result: ok. 2 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.02s',
  ].join('\n');

  const parsed = parseCargoTestSummary(out);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.passed, 3);
  assert.equal(parsed.failed, 1);
  assert.equal(parsed.ignored, 1);
  assert.equal(parsed.suites, 2);
  assert.deepEqual(parsed.failingTests, ['codec::rejects_bad_frame']);
  assert.equal(parsed.summary, '3 passed, 1 failed, 1 ignored (2 suites)');
});

test('failureLines surfaces Cargo `test ... FAILED` lines ahead of noisy passing lines', () => {
  const out = [
    'running 40 tests',
    'test store::tests::reloads_cleanly ... FAILED',
    ...Array.from({ length: 35 }, (_, i) => `test store::tests::handles_error_case_${i} ... ok`),
    'test result: FAILED. 35 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out',
  ];
  const kept = failureLines(out);
  assert.equal(kept[0], 'test store::tests::reloads_cleanly ... FAILED');
  assert.equal(kept[1], '[other lines that look like an error:]');
  assert.equal(kept.at(-1), 'test result: FAILED. 35 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out');
});

test('verifyRustCrate runs cargo check and cargo test with --offline and reports failing tests cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-verify-rust-'));
  try {
    writeFileSync(join(dir, 'Cargo.toml'), '[package]\nname = "mcpl-core"\nversion = "0.1.0"\nedition = "2021"\nrust-version = "1.80"\n');

    const calls = [];
    const ok = verifyRustCrate({
      dir,
      rustcVersion: '1.84.0',
      offline: true,
      runCmd: (cmd, args) => {
        calls.push([cmd, ...args]);
        if (args[0] === 'test') {
          return {
            status: 0,
            signal: null,
            stdout: 'test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.04s\n',
            stderr: '',
            error: null,
          };
        }
        return { status: 0, signal: null, stdout: '', stderr: '', error: null };
      },
    });
    assert.deepEqual(calls, [
      ['cargo', 'check', '--all-targets', '--offline'],
      ['cargo', 'test', '--offline'],
    ]);
    assert.equal(ok.crateName, 'mcpl-core');
    assert.equal(ok.test.passed, 12);

    assert.throws(
      () => verifyRustCrate({
        dir,
        offline: true,
        runCmd: (_cmd, args) => {
          if (args[0] === 'test') {
            return {
              status: 101,
              signal: null,
              stdout: 'test manifest::digest ... FAILED\ntest result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out\n',
              stderr: '',
              error: null,
            };
          }
          return { status: 0, signal: null, stdout: '', stderr: '', error: null };
        },
      }),
      /test manifest::digest \.\.\. FAILED/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lanes/rust.mjs runs offline against local mcpl-core + chronicle checkouts and writes report, summary, and failure-summary JSON', () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-rust-lane-'));
  try {
    const bin = join(root, 'bin');
    const src = join(root, 'src');
    const workPass = join(root, 'work-pass');
    const workFail = join(root, 'work-fail');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(src, 'mcpl-core'), { recursive: true });
    mkdirSync(join(src, 'chronicle'), { recursive: true });

    writeFileSync(join(src, 'mcpl-core', 'Cargo.toml'), '[package]\nname = "mcpl-core"\nversion = "0.1.0"\nedition = "2021"\nrust-version = "1.80"\n');
    writeFileSync(join(src, 'chronicle', 'Cargo.toml'), '[package]\nname = "chronicle"\nversion = "0.1.0"\nedition = "2021"\n');

    writeFileSync(join(bin, 'rustc'), '#!/bin/sh\necho "rustc 1.84.0 (9fc6b4312 2025-01-07)"\n');
    writeFileSync(join(bin, 'cargo'), [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then',
      '  echo "cargo 1.84.0 (66221abde 2024-11-19)"',
      '  exit 0',
      'fi',
      'if [ "$1" = "test" ] && [ "$FAKE_FAIL_CRATE" = "$(basename "$PWD")" ]; then',
      '  echo "running 2 tests"',
      '  echo "test store::tests::opens ... ok"',
      '  echo "test store::tests::reloads_cleanly ... FAILED"',
      '  echo "test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s"',
      '  exit 101',
      'fi',
      'if [ "$1" = "test" ]; then',
      '  echo "running 4 tests"',
      '  echo "test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s"',
      'fi',
      'exit 0',
      '',
    ].join('\n'));
    chmodSync(join(bin, 'rustc'), 0o755);
    chmodSync(join(bin, 'cargo'), 0o755);

    const baseEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}` };

    // 1. Passing offline run
    const passSummaryJson = join(workPass, 'failure-summary.json');
    const passRes = spawnSync(process.execPath, [
      RUST_LANE,
      '--src-dir', src,
      '--offline',
      '--workdir', workPass,
      '--failure-summary', passSummaryJson,
    ], { encoding: 'utf-8', env: baseEnv });
    assert.equal(passRes.status, 0, passRes.stdout + passRes.stderr);

    const passReport = JSON.parse(readFileSync(join(workPass, 'report.json'), 'utf-8'));
    assert.equal(passReport.pass, true);
    assert.equal(passReport.rustc, '1.84.0');
    assert.equal(passReport.cargo, '1.84.0');

    const passMd = parseSummaryMarkdown(readFileSync(join(workPass, 'summary.md'), 'utf-8'));
    assert.equal(passMd.lane, 'rust');
    assert.equal(passMd.pass, true);
    assert.equal(passMd.failedSteps.length, 0);

    const passFailJson = JSON.parse(readFileSync(passSummaryJson, 'utf-8'));
    assert.equal(passFailJson.pass, true);
    assert.deepEqual(passFailJson.failures, []);

    // 2. Failing offline run (chronicle cargo test fails)
    const failSummaryJson = join(workFail, 'failure-summary.json');
    const failRes = spawnSync(process.execPath, [
      RUST_LANE,
      '--src-dir', src,
      '--offline',
      '--workdir', workFail,
      '--failure-summary', failSummaryJson,
    ], { encoding: 'utf-8', env: { ...baseEnv, FAKE_FAIL_CRATE: 'chronicle' } });
    assert.equal(failRes.status, 1, failRes.stdout + failRes.stderr);

    const failMd = parseSummaryMarkdown(readFileSync(join(workFail, 'summary.md'), 'utf-8'));
    assert.equal(failMd.pass, false);
    assert.equal(failMd.failedSteps.length, 1);
    assert.equal(failMd.failedSteps[0].name, 'chronicle: cargo test');

    const failJson = JSON.parse(readFileSync(failSummaryJson, 'utf-8'));
    assert.equal(failJson.pass, false);
    assert.equal(failJson.counts.failed, 1);
    assert.equal(failJson.failures[0].step, 'chronicle: cargo test');
    assert.equal(failJson.failures[0].lines[0], 'test store::tests::reloads_cleanly ... FAILED');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
