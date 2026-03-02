#!/usr/bin/env node
/**
 * cc-context — How does Claude's context window grow within a session?
 * Tracks total input token consumption per turn (input + cache reads).
 * Shows session size distribution and peak context usage.
 */

import { readdirSync } from 'fs';
import { createInterface } from 'readline';
import { createReadStream } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const args = process.argv.slice(2);
const jsonMode = args.includes('--json');
const showHelp = args.includes('--help') || args.includes('-h');

if (showHelp) {
  process.stdout.write(`cc-context — How does Claude's context window grow within a session?

Usage:
  npx cc-context          # Context window usage analysis
  npx cc-context --json   # JSON output

Metrics:
  - Peak context per session (input + cache_read tokens at peak turn)
  - Session size tiers: tiny / small / medium / large / huge
  - Median and max peak context across all sessions
  - Total tokens consumed (input + output) across all sessions
`);
  process.exit(0);
}

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m',
  blue: '\x1b[34m', purple: '\x1b[35m', red: '\x1b[31m',
  orange: '\x1b[38;5;208m',
};

function bar(pct, width = 22) {
  const filled = Math.round(pct * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function fmtK(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(0) + 'K';
  return Math.round(n).toString();
}

const claudeDir = join(homedir(), '.claude', 'projects');

// Context window tiers (total input tokens at peak)
const TINY   = 5_000;    // <5K: single-turn or very short
const SMALL  = 20_000;   // 5–20K: short session
const MEDIUM = 60_000;   // 20–60K: typical session
const LARGE  = 150_000;  // 60–150K: long session
// >150K = huge: near context limit (200K window)

async function processFile(filePath) {
  return new Promise((resolve) => {
    const rl = createInterface({
      input: createReadStream(filePath),
      crlfDelay: Infinity,
    });

    let peakContext = 0;  // max (input + cache_read) seen in this session
    let totalInput = 0;   // sum of all input_tokens
    let totalOutput = 0;  // sum of all output_tokens
    let totalCacheRead = 0;
    let totalCacheCreate = 0;
    let turns = 0;

    rl.on('line', (line) => {
      if (!line) return;
      let d;
      try { d = JSON.parse(line); } catch { return; }

      const msg = d.message || d;
      if (!msg || msg.role !== 'assistant') return;

      const u = msg.usage;
      if (!u) return;

      const inputTok = (u.input_tokens || 0);
      const cacheRead = (u.cache_read_input_tokens || 0);
      const cacheCreate = (u.cache_creation_input_tokens || 0);
      const outputTok = (u.output_tokens || 0);

      // Context at this turn = what was processed (fresh + cached)
      const contextThisTurn = inputTok + cacheRead + cacheCreate;
      if (contextThisTurn > peakContext) peakContext = contextThisTurn;

      totalInput += inputTok;
      totalOutput += outputTok;
      totalCacheRead += cacheRead;
      totalCacheCreate += cacheCreate;
      turns++;
    });

    rl.on('close', () => {
      if (turns === 0 || peakContext === 0) { resolve(null); return; }
      resolve({ peakContext, totalInput, totalOutput, totalCacheRead, totalCacheCreate, turns });
    });
  });
}

async function main() {
  let projectDirs;
  try {
    projectDirs = readdirSync(claudeDir);
  } catch {
    process.stderr.write(`Cannot read ${claudeDir}\n`);
    process.exit(1);
  }

  const allFiles = [];
  for (const pd of projectDirs) {
    const pdPath = join(claudeDir, pd);
    try {
      const files = readdirSync(pdPath).filter(f => f.endsWith('.jsonl'));
      for (const f of files) allFiles.push(join(pdPath, f));
    } catch {}
  }

  const sessions = [];
  const BATCH = 16;
  for (let i = 0; i < allFiles.length; i += BATCH) {
    const batch = allFiles.slice(i, i + BATCH);
    const results = await Promise.all(batch.map(f => processFile(f)));
    for (const r of results) {
      if (r) sessions.push(r);
    }
  }

  if (sessions.length === 0) {
    process.stderr.write('No sessions with usage data found.\n');
    process.exit(1);
  }

  const n = sessions.length;

  // Size tier counts
  const tiny   = sessions.filter(s => s.peakContext < TINY).length;
  const small  = sessions.filter(s => s.peakContext >= TINY   && s.peakContext < SMALL).length;
  const medium = sessions.filter(s => s.peakContext >= SMALL  && s.peakContext < MEDIUM).length;
  const large  = sessions.filter(s => s.peakContext >= MEDIUM && s.peakContext < LARGE).length;
  const huge   = sessions.filter(s => s.peakContext >= LARGE).length;

  // Peak context stats
  const peaks = sessions.map(s => s.peakContext).sort((a, b) => a - b);
  const medianPeak = peaks[Math.floor(n / 2)];
  const maxPeak = peaks[n - 1];
  const p90Peak = peaks[Math.floor(n * 0.9)];

  // Aggregates
  const totalInputAll = sessions.reduce((a, s) => a + s.totalInput, 0);
  const totalOutputAll = sessions.reduce((a, s) => a + s.totalOutput, 0);
  const totalCacheReadAll = sessions.reduce((a, s) => a + s.totalCacheRead, 0);
  const totalCacheCreateAll = sessions.reduce((a, s) => a + s.totalCacheCreate, 0);
  const grandTotal = totalInputAll + totalOutputAll + totalCacheReadAll + totalCacheCreateAll;

  // Top sessions by peak context
  const top = [...sessions].sort((a, b) => b.peakContext - a.peakContext).slice(0, 3);

  if (jsonMode) {
    process.stdout.write(JSON.stringify({
      sessionsAnalyzed: n,
      peakContext: {
        median: Math.round(medianPeak),
        p90: Math.round(p90Peak),
        max: Math.round(maxPeak),
      },
      tiers: { tiny, small, medium, large, huge },
      totalTokens: {
        input: totalInputAll,
        cacheRead: totalCacheReadAll,
        cacheCreate: totalCacheCreateAll,
        output: totalOutputAll,
        grand: grandTotal,
      },
    }, null, 2) + '\n');
    return;
  }

  // ── Pretty output ──────────────────────────────────────────────────────────
  process.stdout.write(`\n${C.bold}${C.cyan}cc-context${C.reset} — How does Claude's context window grow?\n\n`);
  process.stdout.write(`${C.bold}Sessions analyzed:${C.reset} ${n.toLocaleString()}\n\n`);

  // Peak context stats
  process.stdout.write(`${C.bold}Peak context per session${C.reset}  ${C.dim}(input + cache_read + cache_create at highest turn)${C.reset}\n`);
  process.stdout.write(`  median  ${C.bold}${C.green}${fmtK(medianPeak)}${C.reset} tokens\n`);
  process.stdout.write(`  p90     ${C.bold}${C.yellow}${fmtK(p90Peak)}${C.reset} tokens\n`);
  process.stdout.write(`  max     ${C.bold}${C.purple}${fmtK(maxPeak)}${C.reset} tokens\n\n`);

  // Size tiers
  process.stdout.write(`${C.bold}Session size tiers${C.reset}  ${C.dim}(by peak context tokens)${C.reset}\n`);
  const tiers = [
    ['tiny  ', tiny,   C.dim,    `<${fmtK(TINY)}   — single-turn or very short`],
    ['small ', small,  C.blue,   `${fmtK(TINY)}–${fmtK(SMALL)}   — short session`],
    ['medium', medium, C.green,  `${fmtK(SMALL)}–${fmtK(MEDIUM)}  — typical session`],
    ['large ', large,  C.yellow, `${fmtK(MEDIUM)}–${fmtK(LARGE)} — long session`],
    ['huge  ', huge,   C.purple, `${fmtK(LARGE)}+     — near context limit (200K window)`],
  ];
  for (const [label, count, color, desc] of tiers) {
    const pct = count / n;
    process.stdout.write(
      `  ${label}  ${color}${bar(pct, 22)}${C.reset}  ${C.bold}${(pct * 100).toFixed(0).padStart(3)}%${C.reset}  ${C.dim}(${count})  ${desc}${C.reset}\n`
    );
  }
  process.stdout.write('\n');

  // Total token consumption
  process.stdout.write(`${C.bold}Total token consumption${C.reset}  ${C.dim}(all sessions combined)${C.reset}\n`);
  process.stdout.write(`  input (fresh)    ${C.bold}${fmtK(totalInputAll)}${C.reset}\n`);
  process.stdout.write(`  cache reads      ${C.bold}${C.green}${fmtK(totalCacheReadAll)}${C.reset}  ${C.dim}(${Math.round(totalCacheReadAll / (totalCacheReadAll + totalInputAll + totalCacheCreateAll) * 100)}% of total input)${C.reset}\n`);
  process.stdout.write(`  cache written    ${C.bold}${fmtK(totalCacheCreateAll)}${C.reset}\n`);
  process.stdout.write(`  output           ${C.bold}${fmtK(totalOutputAll)}${C.reset}\n`);
  process.stdout.write(`  grand total      ${C.bold}${C.cyan}${fmtK(grandTotal)}${C.reset} tokens\n\n`);

  // Top sessions by peak context
  process.stdout.write(`${C.bold}Largest sessions${C.reset}  ${C.dim}(by peak context)${C.reset}\n`);
  for (let i = 0; i < top.length; i++) {
    const s = top[i];
    const pctOfWindow = Math.round(s.peakContext / 200_000 * 100);
    process.stdout.write(
      `  #${i + 1}  ${C.bold}${C.purple}${fmtK(s.peakContext)}${C.reset} tokens peak  ${C.dim}(${pctOfWindow}% of 200K window, ${s.turns} turns)${C.reset}\n`
    );
  }
  process.stdout.write('\n');

  // Insight
  process.stdout.write(`${C.dim}─────────────────────────────────────────────${C.reset}\n`);
  const hugePct = Math.round(huge / n * 100);
  const medPctOfWindow = Math.round(medianPeak / 200_000 * 100);
  process.stdout.write(`${C.bold}${C.cyan}Median session uses ${fmtK(medianPeak)} tokens (${medPctOfWindow}% of the 200K window).${C.reset}\n`);
  process.stdout.write(`${C.dim}${hugePct}% of sessions push past 150K tokens — approaching compaction territory.${C.reset}\n\n`);
}

main().catch(e => { process.stderr.write(e.message + '\n'); process.exit(1); });
