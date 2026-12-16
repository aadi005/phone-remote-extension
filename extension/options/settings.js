// Voice settings: pure validation, shared by the options page and tests. Keys are never logged or echoed in errors.
export const PROVIDERS = Object.freeze(['gemini', 'openrouter']);
const KEY_RE = /^[A-Za-z0-9._~+\-]{8,256}$/; // sane charset and length, not provider-specific
const MODEL_RE = /^[A-Za-z0-9._:\/-]{1,100}$/;

// input: unknown. Returns {ok:true, value:{provider, geminiKey, openrouterKey, model?}} or {ok:false, error}.
// A key of '' means "no key".
export function cleanVoiceSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'settings must be an object' };
  const { provider, geminiKey = '', openrouterKey = '', model = '' } = input;
  if (!PROVIDERS.includes(provider)) return { ok: false, error: 'provider must be gemini or openrouter' };
  const out = { provider };
  for (const [name, raw] of [['geminiKey', geminiKey], ['openrouterKey', openrouterKey]]) {
    if (typeof raw !== 'string') return { ok: false, error: `${name} must be text` };
    const k = raw.trim();
    if (k && !KEY_RE.test(k)) return { ok: false, error: `${name} looks wrong (8-256 letters, digits or . _ ~ + -)` };
    out[name] = k;
  }
  if (typeof model !== 'string') return { ok: false, error: 'model must be text' };
  const m = model.trim();
  if (m) {
    if (!MODEL_RE.test(m)) return { ok: false, error: 'model looks wrong (up to 100 letters, digits or . _ : / -)' };
    out.model = m;
  }
  return { ok: true, value: out };
}
