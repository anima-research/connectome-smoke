// Structured JSON failure summary writer and artifact parsers (manifest JSON
// and lane summary markdown). Run with `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FAILURE_SUMMARY_SCHEMA_VERSION,
  buildFailureSummary,
  parseManifest,
  parseSummaryMarkdown,
  writeFailureSummary,
} from './failure-summary.mjs';
import { failureMessage } from './common.mjs';

test('buildFailureSummary summarizes a passing report with zero failures', () => {
  const report = {
    lane: 'published',
    startedAt: '2026-10-01T00:00:00.000Z',
    finishedAt: '2026-10-01T00:01:00.000Z',
    node: 'v22.12.0',
    bun: '1.4.3',
    platform: 'linux-x64',
    pass: true,
    steps: [
      { name: 'npm install (published)', ok: true, ms: 1200, detail: 'ok' },
      { name: 'boot #1', ok: true, ms: 3400, detail: 'speech="SMOKE-REPLY"' },
    ],
  };
  const summary = buildFailureSummary(report);
  assert.equal(summary.schemaVersion, FAILURE_SUMMARY_SCHEMA_VERSION);
  assert.equal(summary.lane, 'published');
  assert.equal(summary.pass, true);
  assert.deepEqual(summary.runtime, { platform: 'linux-x64', node: 'v22.12.0', bun: '1.4.3' });
  assert.deepEqual(summary.counts, { total: 2, passed: 2, failed: 0 });
  assert.equal(summary.fatal, null);
  assert.deepEqual(summary.failures, []);
});

test('buildFailureSummary extracts failing test records, strips Error: prefix and stack frames, and caps headlines at 300 chars', () => {
  const noisy = Array.from({ length: 35 }, (_, i) => `(pass) handles error case ${i} [0.2ms]`);
  const msg = failureMessage('`npm test` in ./src/agent-framework exited 1', [
    'src/store.test.ts:',
    '(fail) store > reloads cleanly [1.2ms]',
    ...noisy,
    ' 1 fail',
  ], true);
  const stackDetail = `Error: ${msg}\n    at run (file:///work/lanes/source.mjs:47:11)\n    at async main (file:///work/lanes/source.mjs:106:9)`;
  const longHeadline = 'Error: ' + 'x'.repeat(400);

  const report = {
    lane: 'source',
    startedAt: '2026-10-01T00:00:00.000Z',
    finishedAt: '2026-10-01T00:02:00.000Z',
    node: 'v24.0.0',
    bun: '1.4.5',
    platform: 'darwin-arm64',
    pass: false,
    steps: [
      { name: 'voice-kit: test', ok: true, ms: 500, detail: '10 pass, 0 fail' },
      { name: 'agent-framework: test', ok: false, ms: 810, detail: stackDetail },
      { name: 'composed: typecheck', ok: false, ms: 200, detail: longHeadline },
    ],
  };

  const summary = buildFailureSummary(report);
  assert.equal(summary.pass, false);
  assert.deepEqual(summary.counts, { total: 3, passed: 1, failed: 2 });
  assert.equal(summary.failures.length, 2);

  const first = summary.failures[0];
  assert.equal(first.step, 'agent-framework: test');
  assert.equal(first.ms, 810);
  assert.equal(first.headline, '`npm test` in ./src/agent-framework exited 1');
  assert.deepEqual(first.lines.slice(0, 2), ['src/store.test.ts:', '(fail) store > reloads cleanly [1.2ms]']);
  assert.ok(first.lines.every((l) => !/^\s+at\s+/.test(l)), 'stack frames are stripped from extracted lines');

  const second = summary.failures[1];
  assert.equal(second.step, 'composed: typecheck');
  assert.equal(second.headline.length, 300);
  assert.ok(second.headline.endsWith('…'));
  assert.deepEqual(second.lines, [second.headline]);
});

test('buildFailureSummary captures fatal errors and optional rust toolchain fields', () => {
  const summary = buildFailureSummary({
    lane: 'rust',
    platform: 'linux-x64',
    node: 'v22.12.0',
    bun: null,
    rustc: '1.84.0',
    cargo: '1.84.0',
    steps: [],
    fatal: 'Error: unexpected crash\n    at lanes/rust.mjs:1:1',
  });
  assert.equal(summary.pass, false);
  assert.equal(summary.fatal, 'Error: unexpected crash');
  assert.deepEqual(summary.runtime, {
    platform: 'linux-x64',
    node: 'v22.12.0',
    bun: null,
    rustc: '1.84.0',
    cargo: '1.84.0',
  });
});

test('writeFailureSummary creates parent dirs and writes valid trailing-newline JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-fail-summary-'));
  try {
    const outPath = join(dir, 'nested', 'dir', 'failure-summary.json');
    const written = writeFailureSummary(outPath, {
      lane: 'rust',
      platform: 'linux-x64',
      node: 'v22.12.0',
      bun: '1.4.3',
      rustc: '1.84.0',
      cargo: '1.84.0',
      pass: false,
      steps: [
        {
          name: 'chronicle: cargo test',
          ok: false,
          ms: 420,
          detail: 'Error: `cargo test` in chronicle exited 101\ntest store::reloads ... FAILED\ntest result: FAILED. 5 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out',
        },
      ],
    });
    const raw = readFileSync(outPath, 'utf-8');
    assert.ok(raw.endsWith('\n'));
    const parsed = JSON.parse(raw);
    assert.deepEqual(parsed, written);
    assert.equal(parsed.failures[0].lines[0], 'test store::reloads ... FAILED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseManifest validates manifest JSON and computes packageCount and newestModified', () => {
  const json = JSON.stringify({
    generatedAt: '2026-10-05T12:00:00.000Z',
    hash: '0123456789abcdef',
    packages: {
      '@animalabs/chronicle': { latest: '0.4.1', modified: '2026-10-01T00:00:00.000Z' },
      '@animalabs/membrane': { latest: '0.9.0', modified: '2026-10-04T18:30:00.000Z' },
      '@animalabs/mcpl-core': { latest: '0.5.2', modified: '2026-10-02T09:15:00.000Z' },
    },
  });
  const parsed = parseManifest(json);
  assert.equal(parsed.hash, '0123456789abcdef');
  assert.equal(parsed.packageCount, 3);
  assert.equal(parsed.newestModified, '2026-10-04T18:30:00.000Z');
  assert.equal(parsed.packages['@animalabs/membrane'].latest, '0.9.0');
});

test('parseManifest rejects malformed manifest inputs', () => {
  assert.throws(() => parseManifest('not json'), SyntaxError);
  assert.throws(() => parseManifest('[]'), /expected a JSON object/);
  assert.throws(() => parseManifest({ hash: 'short', packages: {} }), /invalid or missing 16-hex hash/);
  assert.throws(() => parseManifest({ hash: '0123456789abcdef', packages: {} }), /packages map is empty/);
  assert.throws(
    () => parseManifest({ hash: '0123456789abcdef', packages: { '@animalabs/a': { latest: '', modified: '2026-10-01T00:00:00.000Z' } } }),
    /missing a latest version/,
  );
  assert.throws(
    () => parseManifest({ hash: '0123456789abcdef', packages: { '@animalabs/a': { latest: '1.0.0', modified: 'not-a-date' } } }),
    /invalid modified timestamp/,
  );
});

test('parseSummaryMarkdown parses lane header, headline, steps, lag, nested copies, and fatal lines', () => {
  const md = [
    '**connectome-smoke · published** — ❌ FAIL (42s, linux-x64, node v22.12.0, bun 1.4.3)',
    'host 0.9.1 · af 0.8.0 · cm 0.7.0 · membrane 0.6.0 · chronicle 0.4.1 · mcpl-core 0.5.0',
    'lag vs latest: membrane 0.6.0→0.6.1, chronicle 0.4.1→0.4.2',
    'nested copies: connectome-host → membrane',
    '✓ registry: latest dist-tags',
    '✓ npm install (published)',
    '✗ boot #1 — MCPL server trouble: {"type":"mcpl:server-connect-failed"}',
    'fatal: unexpected exit',
  ].join('\n');

  const parsed = parseSummaryMarkdown(md);
  assert.equal(parsed.lane, 'published');
  assert.equal(parsed.pass, false);
  assert.equal(parsed.meta, '42s, linux-x64, node v22.12.0, bun 1.4.3');
  assert.equal(parsed.steps.length, 3);
  assert.equal(parsed.failedSteps.length, 1);
  assert.deepEqual(parsed.failedSteps[0], {
    ok: false,
    name: 'boot #1',
    detail: 'MCPL server trouble: {"type":"mcpl:server-connect-failed"}',
  });
  assert.deepEqual(parsed.lag, ['membrane 0.6.0→0.6.1', 'chronicle 0.4.1→0.4.2']);
  assert.deepEqual(parsed.nested, ['connectome-host → membrane']);
  assert.equal(parsed.fatal, 'unexpected exit');
});

test('parseSummaryMarkdown rejects empty text and malformed headers', () => {
  assert.throws(() => parseSummaryMarkdown('   '), /summary markdown is empty/);
  assert.throws(() => parseSummaryMarkdown('not a smoke summary'), /unrecognized summary header/);
});
