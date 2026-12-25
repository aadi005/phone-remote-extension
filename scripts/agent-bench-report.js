#!/usr/bin/env node
// Prints the Markdown tables for logs/agent-bench/results.json (written by scripts/agent-bench.js).
import { readFileSync } from 'node:fs';
import { summarize, renderTable } from './agent-bench-lib.js';
import { PRICES } from '../extension/llm/prices.js';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const rows = read('../logs/agent-bench/results.json');
const tasks = read('../test/agent/bench-tasks.json');
const LABELS = { 'deepseek/deepseek-v4.1-flash-1017': 'DeepSeek V4.1 Flash', 'gemini-3.1-flash-lite': 'Gemini 3.1 Flash-Lite', 'gemini-3.5-flash-lite': 'Gemini 3.5 Flash-Lite' };
// Free-tier runs not listed in prices.js (no paid price checked for them).
const FREE = ['gemini-3.1-flash-lite'];
const models = [...new Set(rows.map((r) => r.model))].map((id) => {
  const p = PRICES[id];
  return { id, label: LABELS[id] ?? id, price: p && !p.freeTier ? [p.inputPerM, p.outputPerM] : null, free: !!p?.freeTier || FREE.includes(id) };
});
console.log(renderTable(summarize(rows, tasks, models)));
