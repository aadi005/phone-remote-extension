// USD per 1M tokens, for the benchmark. null = not verified.
export const PRICES = {
  'gemini-3.8-flash': {
    inputPerM: 0.75, // paid tier through 2026-12-31; 1.50 from 2027-01-01
    outputPerM: 3.75, // incl. thinking tokens; 7.50 from 2027-01-01
    freeTier: true,
    source: 'https://ai.google.dev/gemini-api/docs/pricing',
  },
  'gemini-3.5-flash-lite': {
    inputPerM: 0.3, // paid Standard tier, text/image/video/audio; no date-dependent change listed
    outputPerM: 2.5, // incl. thinking tokens
    freeTier: true, // input and output free of charge (no context caching)
    source: 'https://aistudio.google.com/docs/pricing', // ai.google.dev/gemini-api/docs/pricing redirects here
  },
  // Listed price; the provider OpenRouter actually routes to may differ (see usage.costUsd).
  'deepseek/deepseek-v4.1-flash-1017': {
    inputPerM: 0.045, // prompt 0.000000045 USD/token in the public models API
    outputPerM: 0.25, // completion 0.00000025 USD/token
    freeTier: false,
    source: 'https://openrouter.ai/api/v1/models',
  },
};
