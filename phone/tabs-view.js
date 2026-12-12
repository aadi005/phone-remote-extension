// Pure helpers for the Tabs tab (T18); unit-tested without a DOM.
export const fmtZoom = (z) => `${Math.round((Number.isFinite(z) ? z : 1) * 100)}%`;

// Validate an ack.info from tab.list -> {tabs:[{id,title,active,audible}], zoom} (never trust the wire shape).
export function parseTabList(info) {
  const tabs = Array.isArray(info?.tabs) ? info.tabs : [];
  return {
    zoom: Number.isFinite(info?.zoom) ? info.zoom : 1,
    tabs: tabs.filter((t) => t && Number.isSafeInteger(t.id)).map((t) => ({
      id: t.id,
      title: typeof t.title === 'string' && t.title ? t.title : 'Untitled',
      active: t.active === true,
      audible: t.audible === true,
    })),
  };
}

// Runs load() one at a time. A request that arrives while a load is in flight queues exactly one more run afterwards
// (the result being fetched may predate the change that caused the request). -> request()
export function createRefresher(load) {
  let busy = false;
  let again = false;
  const request = async () => {
    if (busy) { again = true; return; }
    busy = true;
    try {
      do { again = false; await load(); } while (again);
    } finally { busy = false; }
  };
  return request;
}
