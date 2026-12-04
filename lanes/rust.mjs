#!/usr/bin/env node
/**
 * connectome-smoke — "rust" lane: verifies the Connectome stack's Rust crates
 * (`mcpl-core` and `chronicle`).
 *
 *   1. Probes `rustc` and `cargo` on PATH and records their versions.
 *   2. Clones each crate at `main` into `<work>/src/<name>` (or uses an
 *      existing local checkout tree when `--src-dir DIR` is supplied, enabling
 *      completely offline verification).
 *   3. Per crate: verifies `Cargo.toml` and `rust-version` floor, runs
 *      `cargo check --all-targets`, then `cargo test` (preserving failing Rust
 *      test names in step details via `failureMessage`).
 *
 * Options:
 *   --workdir DIR           Working directory (default: temp dir)
 *   --src-dir DIR           Use existing local checkouts instead of cloning
 *   --offline               Pass `--offline` to cargo commands
 *   --only mcpl-core,...    Verify a comma-separated subset of RUST_REPOS
 *   --org ORG               GitHub org to clone from (default: anima-research)
 *   --report FILE           Output path for report.json
 *   --summary FILE          Output path for summary.md
 *   --failure-summary FILE  Optional structured JSON failure summary path
 *
 * Exit 0 pass / 1 fail.
 */
import { mkdtempSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makeReport, sh, finish, parseArgs } from '../lib/common.mjs';
import { DEFAULT_ORG, RUST_REPOS, repoUrl } from '../lib/repos.mjs';
import {
  detectRustToolchain,
  parseCargoTomlMetadata,
  parseCargoTestSummary,
  runCargoCommand,
  rustMeetsCrateFloor,
} from '../lib/rust.mjs';

const { opt, flag } = parseArgs(process.argv.slice(2));
const WORK = opt('workdir') ? resolve(opt('workdir')) : mkdtempSync(join(tmpdir(), 'connectome-smoke-rust-'));
const REPORT = opt('report', join(WORK, 'report.json'));
const SUMMARY = opt('summary', join(WORK, 'summary.md'));
const FAILURE_SUMMARY = opt('failure-summary');
const ORG = opt('org', DEFAULT_ORG);
const SRC_DIR = opt('src-dir') ? resolve(opt('src-dir')) : null;
const OFFLINE = flag('offline');
const ONLY = opt('only') ? opt('only').split(',').map((s) => s.trim()).filter(Boolean) : null;
const SRC = SRC_DIR ?? join(WORK, 'src');

const selected = RUST_REPOS.filter((r) => !ONLY || ONLY.includes(r.repo));

const { report, step, log, t0 } = makeReport('rust', {
  workdir: WORK,
  rustc: null,
  cargo: null,
  heads: {},
  crates: {},
});

(async () => {
  mkdirSync(WORK, { recursive: true });
  if (!SRC_DIR) mkdirSync(SRC, { recursive: true });
  log(`workdir ${WORK}${SRC_DIR ? ` (local src-dir ${SRC_DIR})` : ''}${OFFLINE ? ' [offline]' : ''}`);

  const toolchainOk = await step('rust toolchain (rustc + cargo)', () => {
    const tc = detectRustToolchain();
    report.rustc = tc.rustc;
    report.cargo = tc.cargo;
    return `${tc.raw.rustc} · ${tc.raw.cargo}`;
  });
  if (!toolchainOk) return done();

  const sourceStepName = SRC_DIR ? 'locate local Rust checkouts' : 'clone main of Rust repos';
  const sourceOk = await step(sourceStepName, () => {
    if (selected.length === 0) throw new Error(`--only matched no Rust repos (known: ${RUST_REPOS.map((r) => r.repo).join(', ')})`);
    const lines = [];
    for (const r of selected) {
      const dst = join(SRC, r.dir);
      if (SRC_DIR) {
        if (!existsSync(join(dst, 'Cargo.toml'))) {
          throw new Error(`missing ${join(dst, 'Cargo.toml')}`);
        }
        const meta = parseCargoTomlMetadata(readFileSync(join(dst, 'Cargo.toml'), 'utf-8'));
        report.crates[r.repo] = { name: meta.name ?? r.repo, version: meta.version };
        const headRes = sh('git', ['log', '-1', '--format=%h %cs %s'], { cwd: dst, allowFail: true });
        report.heads[r.repo] = headRes.status === 0 ? headRes.stdout.trim() : 'local';
        lines.push(`${r.repo}: ${meta.name ?? r.repo}@${meta.version ?? '?'} (${report.heads[r.repo].slice(0, 60)})`);
      } else {
        sh('git', ['clone', '--quiet', '--depth', '1', '--branch', 'main', repoUrl(r, ORG), dst], { cwd: SRC, timeout: 300_000 });
        const head = sh('git', ['log', '-1', '--format=%h %cs %s'], { cwd: dst }).stdout.trim();
        report.heads[r.repo] = head;
        const meta = parseCargoTomlMetadata(readFileSync(join(dst, 'Cargo.toml'), 'utf-8'));
        report.crates[r.repo] = { name: meta.name ?? r.repo, version: meta.version };
        lines.push(`${r.repo}: ${head.slice(0, 80)}`);
      }
    }
    return lines.join('\n    ');
  });
  if (!sourceOk) return done();

  for (const r of selected) {
    const dir = join(SRC, r.dir);
    const manifestPath = join(dir, 'Cargo.toml');
    const floorOk = await step(`${r.repo}: rust-version floor`, () => rustMeetsCrateFloor(manifestPath, report.rustc));
    if (!floorOk) continue;

    const checkOk = await step(`${r.repo}: cargo check`, () => {
      runCargoCommand(dir, r.checkArgs ?? ['check', '--all-targets'], { label: r.repo, testOutput: false, offline: OFFLINE });
      return 'ok';
    });
    if (!checkOk) continue;

    await step(`${r.repo}: cargo test`, () => {
      const res = runCargoCommand(dir, r.testArgs ?? ['test'], { label: r.repo, testOutput: true, offline: OFFLINE });
      return parseCargoTestSummary(`${res.stdout}\n${res.stderr}`).summary;
    });
  }

  done();
})().catch((e) => {
  log(`FATAL ${e?.stack || e}`);
  report.fatal = String(e?.stack || e);
  done();
});

function done() {
  const h = (r) => (report.heads[r] ?? '—').split(' ')[0];
  finish({
    report,
    t0,
    reportPath: REPORT,
    summaryPath: SUMMARY,
    failureSummaryPath: FAILURE_SUMMARY,
    headline: `rust ${report.rustc ?? '?'} · ${selected.map((r) => `${r.repo} ${h(r.repo)}`).join(' · ')}`,
  });
}
