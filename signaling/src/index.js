// Signaling Worker entry (PLAN.md section 4.1). Logic lives in handler.js; the DO class is exported for wrangler.
import { handleRequest } from './handler.js';

export { Room } from './room.js';

export default { fetch: handleRequest };
