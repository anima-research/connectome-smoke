/**
 * Structured JSON failure summary writer and artifact parsers (manifest JSON
 * and lane summary markdown).
 *
 * Respects connectome-smoke's failure-records conventions:
 *   - headlines are capped to 300 characters (matching `summary-*.md` and `scripts/notify.mjs`)
 *   - failing test records are extracted with `failureLines()` within `DETAIL_MAX`
 *   - output is deterministic, well-formed JSON suitable for machine triage.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DETAIL_MAX, failureLines } from './common.mjs';

export const FAILURE_SUMMARY_SCHEMA_VERSION = 1;
const HEADLINE_LIMIT = 300;

function capLine(line, limit = HEADLINE_LIMIT) {
  const s = String(line ?? '').trim();
  return s.length > limit ? `${s.slice(0, limit - 1)}…` : s;
}

function stripErrorPrefix(line) {
  return line.replace(/^Error:\s*/, '');
}

/**
 * Drop trailing Node/V8 stack trace frames (`    at ...`) from a step's error
 * detail so failure-record extraction operates on the command/test output lines.
 */
function stripTrailingStackFrames(lines) {
  let end = lines.length;
  while (end > 0 && /^\s+at\s+/.test(lines[end - 1])) end--;
  return lines.slice(0, end);
}

/**
 * Build a structured, machine-readable JSON failure summary object from a
 * lane report (`makeReport` / `report-*.json` shape).
 */
export function buildFailureSummary(report) {
  if (!report || typeof report !== 'object') {
    throw new TypeError('buildFailureSummary: expected a report object');
  }
  const steps = Array.isArray(report.steps) ? report.steps : [];
  const failedSteps = steps.filter((s) => !s.ok);
  const passedCount = steps.length - failedSteps.length;
  const fatal = report.fatal ? capLine(String(report.fatal).split('\n')[0]) : null;
  const pass = typeof report.pass === 'boolean'
    ? report.pass
    : (steps.length > 0 && failedSteps.length === 0 && !fatal);

  const runtime = {
    platform: report.platform ?? null,
    node: report.node ?? null,
    bun: report.bun ?? null,
  };
  if (report.rustc !== undefined) runtime.rustc = report.rustc;
  if (report.cargo !== undefined) runtime.cargo = report.cargo;

  const failures = failedSteps.map((s) => {
    const rawLines = String(s.detail ?? '').split('\n');
    const withoutStack = stripTrailingStackFrames(rawLines);
    const nonEmpty = withoutStack.filter((l) => l.length > 0);
    const headline = nonEmpty.length ? capLine(stripErrorPrefix(nonEmpty[0])) : '';
    const bodyLines = nonEmpty.length > 1 ? withoutStack.slice(1) : [];
    const lines = bodyLines.length
      ? failureLines(bodyLines, DETAIL_MAX, true)
      : (headline ? [headline] : []);
    return {
      step: String(s.name ?? ''),
      ms: typeof s.ms === 'number' ? s.ms : 0,
      headline,
      lines,
    };
  });

  return {
    schemaVersion: FAILURE_SUMMARY_SCHEMA_VERSION,
    lane: report.lane ?? null,
    pass,
    startedAt: report.startedAt ?? null,
    finishedAt: report.finishedAt ?? null,
    runtime,
    counts: {
      total: steps.length,
      passed: passedCount,
      failed: failedSteps.length,
    },
    fatal,
    failures,
  };
}

/**
 * Serialize and write a structured failure summary JSON file to `filePath`,
 * creating parent directories if needed. Returns the written summary object.
 */
export function writeFailureSummary(filePath, report) {
  const summary = buildFailureSummary(report);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(summary, null, 2) + '\n', 'utf-8');
  return summary;
}

/**
 * Parse and validate a registry manifest JSON string (or already-parsed
 * object) emitted by `scripts/manifest.mjs`.
 *
 * Returns `{ generatedAt, hash, packages, packageCount, newestModified }`.
 */
export function parseManifest(input) {
  const raw = typeof input === 'string' ? JSON.parse(input) : input;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('manifest: expected a JSON object');
  }
  if (typeof raw.hash !== 'string' || !/^[0-9a-f]{16}$/i.test(raw.hash)) {
    throw new Error(`manifest: invalid or missing 16-hex hash (${JSON.stringify(raw.hash)})`);
  }
  if (!raw.packages || typeof raw.packages !== 'object' || Array.isArray(raw.packages)) {
    throw new Error('manifest: missing packages map');
  }
  const entries = Object.entries(raw.packages);
  if (entries.length === 0) {
    throw new Error('manifest: packages map is empty');
  }
  const packages = {};
  let newestModified = null;
  let newestMs = -Infinity;
  for (const [name, info] of entries) {
    if (!info || typeof info !== 'object' || typeof info.latest !== 'string' || !info.latest) {
      throw new Error(`manifest: package ${name} is missing a latest version`);
    }
    if (typeof info.modified !== 'string' || Number.isNaN(Date.parse(info.modified))) {
      throw new Error(`manifest: package ${name} has invalid modified timestamp (${JSON.stringify(info.modified)})`);
    }
    packages[name] = { latest: info.latest, modified: info.modified };
    const ms = Date.parse(info.modified);
    if (ms > newestMs) {
      newestMs = ms;
      newestModified = info.modified;
    }
  }
  return {
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : null,
    hash: raw.hash,
    packages,
    packageCount: entries.length,
    newestModified,
  };
}

/**
 * Parse a lane's `summary-<lane>-<runtime>.md` file (the format emitted by
 * `finish()` in `lib/common.mjs` and read by `scripts/notify.mjs`).
 */
export function parseSummaryMarkdown(markdown) {
  const text = String(markdown ?? '').trim();
  if (!text) {
    throw new Error('summary markdown is empty');
  }
  const lines = text.split('\n');
  const header = lines[0];
  const headerMatch = /^\*\*connectome-smoke · ([^*]+)\*\* — (✅ PASS|❌ FAIL)(?: \(([^)]*)\))?$/.exec(header);
  if (!headerMatch) {
    throw new Error(`unrecognized summary header: ${JSON.stringify(header)}`);
  }
  const lane = headerMatch[1].trim();
  const pass = headerMatch[2] === '✅ PASS';
  const meta = headerMatch[3] ?? '';
  const headline = lines[1] ?? '';

  const steps = [];
  const lag = [];
  const nested = [];
  let fatal = null;

  for (const line of lines.slice(2)) {
    if (line.startsWith('✓ ')) {
      steps.push({ ok: true, name: line.slice(2), detail: '' });
    } else if (line.startsWith('✗ ')) {
      const rest = line.slice(2);
      const sep = rest.indexOf(' — ');
      if (sep === -1) {
        steps.push({ ok: false, name: rest, detail: '' });
      } else {
        steps.push({ ok: false, name: rest.slice(0, sep), detail: rest.slice(sep + 3) });
      }
    } else if (line.startsWith('lag vs latest: ')) {
      lag.push(...line.slice('lag vs latest: '.length).split(', ').filter(Boolean));
    } else if (line.startsWith('nested copies: ')) {
      nested.push(...line.slice('nested copies: '.length).split(', ').filter(Boolean));
    } else if (line.startsWith('fatal: ')) {
      fatal = line.slice('fatal: '.length);
    }
  }

  return {
    lane,
    pass,
    meta,
    header,
    headline,
    steps,
    failedSteps: steps.filter((s) => !s.ok),
    lag,
    nested,
    fatal,
  };
}
