import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chat as gemini } from '../../extension/llm/gemini.js';
import { chat as openrouter } from '../../extension/llm/openrouter.js';
import { overloaded } from '../../extension/background/voice.js';

const KEY = 'test-key';
const tool = { name: 'get_time', description: 'Current time', parameters: { type: 'object', properties: { zone: { type: 'string' } } } };
const user = { role: 'user', text: 'time?' };
const reply = (body, status = 200) => {
  const fn = async (url, opts) => ((fn.url = url), (fn.opts = opts), (fn.body = JSON.parse(opts.body)), new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
  return fn;
};
const call = (chat, fetchImpl, messages = [user], extra = {}) => chat({ messages, tools: [tool], system: 'sys', model: 'm', key: KEY, fetchImpl, ...extra });
const gbody = (parts, extra) => ({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], ...extra });
const obody = (message, finish_reason = 'tool_calls', extra) => ({ choices: [{ message, finish_reason }], ...extra });
const fc = (name, args, id) => ({ functionCall: { name, ...(args && { args }), ...(id && { id }) } });

test('gemini chat: request shape, key only in header, signal passed', async () => {
  const f = reply(gbody([{ text: 'hi' }]));
  const signal = new AbortController().signal;
  await call(gemini, f, [user], { signal });
  assert.equal(f.url, 'https://generativelanguage.googleapis.com/v1beta/models/m:generateContent');
  assert.equal(f.opts.headers['x-goog-api-key'], KEY);
  assert.equal(f.opts.signal, signal);
  assert.ok(!f.opts.body.includes(KEY));
  assert.deepEqual(f.body, {
    systemInstruction: { parts: [{ text: 'sys' }] },
    contents: [{ role: 'user', parts: [{ text: 'time?' }] }],
    tools: [{ functionDeclarations: [tool] }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
    generationConfig: { thinkingConfig: { thinkingLevel: 'low' } },
  });
});

test('gemini chat: parses calls, then round-trips raw signatures and merges tool turns', async () => {
  const parts = [{ text: 'thinking', thought: true }, { text: 'ok' }, { ...fc('get_time', { zone: 'a' }, 'g1'), thoughtSignature: 'SIG' }, fc('get_time')];
  const r = await call(gemini, reply(gbody(parts, { usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, thoughtsTokenCount: 1 } })));
  assert.deepEqual(r, { text: 'ok', calls: [{ id: 'g1', name: 'get_time', args: { zone: 'a' } }, { id: 'call_1_1', name: 'get_time', args: {} }], raw: parts, usage: { inputTokens: 5, outputTokens: 3 } });
  const f = reply(gbody([{ text: 'done' }]));
  const results = r.calls.map((c) => ({ role: 'tool', callId: c.id, name: c.name, result: { ok: true } }));
  await call(gemini, f, [user, { role: 'assistant', ...r }, ...results]);
  assert.deepEqual(f.body.contents.slice(1), [
    { role: 'model', parts },
    { role: 'user', parts: [
      { functionResponse: { id: 'g1', name: 'get_time', response: { ok: true } } },
      { functionResponse: { name: 'get_time', response: { ok: true } } }, // the API sent no id for this one
    ] },
  ]);
});

test('gemini chat: a turn from the other provider gets the documented dummy signature', async () => {
  const f = reply(gbody([{ text: 'done' }]));
  const turn = { role: 'assistant', text: '', calls: [{ id: 'o1', name: 'get_time', args: {} }, { id: 'o2', name: 'get_time', argsError: 'x' }], raw: { role: 'assistant' } };
  await call(gemini, f, [user, turn, { role: 'tool', callId: 'o1', name: 'get_time', result: { ok: true } }]);
  assert.deepEqual(f.body.contents[1].parts, [
    { ...fc('get_time', {}, 'o1'), thoughtSignature: 'skip_thought_signature_validator' },
    fc('get_time', {}, 'o2'),
  ]);
  assert.equal(f.body.contents[2].parts[0].functionResponse.id, 'o1');
});

test('openrouter chat: request shape and history', async () => {
  const f = reply(obody({ content: 'done' }, 'stop'));
  const details = [{ type: 'reasoning.text', text: 't' }];
  await call(openrouter, f, [
    user,
    { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'get_time', args: { zone: 'a' } }, { id: 'c2', name: 'get_time', argsError: 'x' }], raw: { reasoning_details: details } },
    { role: 'tool', callId: 'c1', name: 'get_time', result: { ok: true } },
    { role: 'assistant', text: 'hm', calls: [], raw: [{ text: 'hm' }] },
  ]);
  assert.equal(f.opts.headers.authorization, `Bearer ${KEY}`);
  assert.ok(!f.opts.body.includes(KEY));
  assert.deepEqual(f.body.tools, [{ type: 'function', function: tool }]);
  assert.equal(f.body.tool_choice, 'auto');
  assert.deepEqual(f.body.provider, { require_parameters: true });
  assert.ok(!('stream' in f.body));
  const tc = (id, args) => ({ id, type: 'function', function: { name: 'get_time', arguments: args } });
  assert.deepEqual(f.body.messages, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'time?' },
    { role: 'assistant', content: '', tool_calls: [tc('c1', '{"zone":"a"}'), tc('c2', '{}')], reasoning_details: details },
    { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
    { role: 'assistant', content: 'hm' },
  ]);
});

test('openrouter chat: parses tool_calls, fills missing ids, flags bad arguments', async () => {
  const tc = (args, id) => ({ ...(id && { id }), type: 'function', function: { name: 'get_time', arguments: args } });
  const message = { content: null, tool_calls: [tc('{"zone":"a"}', 'x1'), tc('{nope'), tc('[1]'), tc('null'), tc(undefined)] };
  const r = await call(openrouter, reply(obody(message, 'tool_calls', { usage: { prompt_tokens: 4, completion_tokens: 2, cost: 0.5 } })), [user, { role: 'assistant', text: 'a', calls: [] }]);
  assert.equal(r.text, '');
  assert.equal(r.raw.tool_calls.length, 5);
  assert.deepEqual(r.usage, { inputTokens: 4, outputTokens: 2, costUsd: 0.5 });
  assert.deepEqual(r.calls[0], { id: 'x1', name: 'get_time', args: { zone: 'a' } });
  for (const [i, c] of r.calls.slice(1).entries()) assert.deepEqual(c, { id: `call_2_${i + 1}`, name: 'get_time', argsError: 'arguments are not a valid JSON object' });
});

test('chat: HTTP 429/503/400 keep the status, redact the key; only 429/503 count as overloaded', async () => {
  for (const chat of [gemini, openrouter]) {
    for (const status of [429, 503, 400]) {
      await assert.rejects(call(chat, reply(`bad ${KEY}`, status)), (e) => e.status === status && e.message.includes(`HTTP ${status}`) && !e.message.includes(KEY) && overloaded(e.message) === (status !== 400));
    }
  }
});

test('chat: errors inside a 200 reply, bad JSON, bad finish reason, fetch errors', async () => {
  for (const chat of [gemini, openrouter]) {
    await assert.rejects(call(chat, reply({ error: { code: 503, message: `down ${KEY}` } })), (e) => e.status === 503 && overloaded(e.message) && !e.message.includes(KEY));
    await assert.rejects(call(chat, reply('<html>')), /bad JSON response/);
    await assert.rejects(call(chat, reply({})), /finish_?[Rr]eason none/);
    await assert.rejects(call(chat, async () => { throw new TypeError(`Bearer ${KEY} is an invalid header value`); }), (e) => !e.message.includes(KEY) && /invalid header/.test(e.message) && !e.cause);
    await assert.rejects(call(chat, async () => { throw new DOMException('stop', 'AbortError'); }), { name: 'AbortError' });
    await assert.rejects(call(chat, reply({}), [user], { key: '' }), /apiKey/);
    await assert.rejects(call(chat, reply({}), [user], { model: '' }), /model/);
  }
  await assert.rejects(call(gemini, reply({ candidates: [{ finishReason: 'MAX_TOKENS' }] })), /MAX_TOKENS/);
  const bad = await call(gemini, reply({ candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }] }));
  assert.deepEqual(bad.calls.map((c) => c.argsError), ['malformed function call']);
  await assert.rejects(call(openrouter, reply(obody({ content: 'a' }, 'length'))), /length/);
});
