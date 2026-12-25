// The side panel's feed (docs/AGENT.md §3.2): the last runs with their full step JSON, kept in memory only. This is
// local to the laptop, the one place full tool JSON is sent. Callers pass data with API keys already removed.
export const MAX_RUNS = 5;
const ports = new Set();
const runs = [];
let seq = 0;

const send = (port, msg) => { try { port.postMessage(msg); } catch { ports.delete(port); } };
const broadcast = (msg) => { for (const port of ports) send(port, msg); };

export function connectPanel(port) {
  ports.add(port);
  port.onDisconnect.addListener(() => ports.delete(port));
  send(port, { kind: 'runs', runs });
}
export function startRun(info) {
  // The key stays unique across SW restarts, so a panel never merges an old run with a new one.
  const run = { ...info, key: `${Date.now()}-${++seq}`, startedAt: Date.now(), steps: [], tokens: { input: 0, output: 0 }, done: false };
  runs.push(run);
  runs.splice(0, runs.length - MAX_RUNS);
  broadcast({ kind: 'run', run });
  return run;
}
export function addStep(run, step) {
  run.steps.push(step);
  broadcast({ kind: 'step', key: run.key, step });
}
// Confirm step n got its answer (phone, panel, timeout or stop): the panel drops its buttons.
export function confirmed(run, n) {
  run.answered = n;
  broadcast({ kind: 'confirmed', key: run.key, n });
}
export function endRun(run, end) {
  Object.assign(run, end, { done: true, ms: Date.now() - run.startedAt });
  broadcast({ kind: 'run', run });
}
