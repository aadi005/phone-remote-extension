// Offscreen document entry (reason WEB_RTC). Only chrome.runtime is available here (PLAN 2.1).
// Holds the port to the service worker, reconnecting whenever the SW restarts, and runs the controller.
import { createController } from './controller.js';
import { createSignaling } from './signaling-client.js';
import { createHost } from './rtc-host.js';
import { createDcAuth } from './dc-auth.js';
import { portRetryDelay } from './backoff.js';

let port = null;
let connectedAt = 0;
let retryTimer = null;

function connect() {
  retryTimer = null;
  if (port) return;
  const p = chrome.runtime.connect({ name: 'offscreen' });
  port = p;
  connectedAt = Date.now();
  p.onMessage.addListener((m) => controller.onSwMessage(m));
  p.onDisconnect.addListener(() => {
    void chrome.runtime.lastError; // SW went away; reconnecting wakes it
    if (port !== p) return;
    port = null;
    retryTimer = setTimeout(connect, portRetryDelay(Date.now() - connectedAt));
  });
  p.postMessage({ kind: 'hello' }); // SW answers with init; the DataChannel is untouched by this
}

function send(msg) {
  if (!port && retryTimer === null) connect();
  try { port?.postMessage(msg); } catch { /* disconnect handler reconnects */ }
}

const controller = createController({ send, createSignaling, createHost, createDcAuth });
connect();
