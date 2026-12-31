/**
 * Arsvibe — agent execution loop.
 *
 * Drives a chat conversation with optional tool use:
 *   1. Stream a chat completion from the provider.
 *   2. If the model requests tool calls, execute them locally, emit events
 *      to the client (tool_call / tool_result), then re-issue the request with
 *      the tool results appended.
 *   3. Repeat until the model produces a final text answer.
 *
 * Events emitted to the client (via onEvent):
 *   { type: 'delta', content }
 *   { type: 'tool_call',  id, name, arguments }
 *   { type: 'tool_result', id, name, content }
 *   { type: 'usage', usage }
 *   { type: 'done', finishReason, usage }
 */
'use strict';

const { streamChat, completeChat, chatCompletion } = require('./llm');
const { TOOL_DEFINITIONS, executeTool } = require('./tools');

const MAX_TOOL_ROUNDS = 6;

async function runAgent({ baseUrl, apiKey, model, messages, toolsEnabled, onEvent, stream = true, signal }) {
  const workingMessages = messages.map((m) => ({ ...m }));
  const tools = toolsEnabled ? TOOL_DEFINITIONS : undefined;
  let usage = null;
  let finishReason = 'stop';

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const body = {
      model,
      messages: workingMessages,
      temperature: 0.7,
    };
    if (tools) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }

    if (!stream) {
      const result = await completeChat({ baseUrl, apiKey, body, signal });
      if (result.usage) usage = result.usage;
      if (result.toolCalls && result.toolCalls.length && tools) {
        for (const tc of result.toolCalls) {
          const id = tc.id || `call_${round}_${Math.random().toString(36).slice(2, 8)}`;
          onEvent({ type: 'tool_call', id, name: tc.function?.name || '', arguments: tc.function?.arguments || '{}' });
          const content = executeTool(tc.function?.name || '', tc.function?.arguments || '{}');
          onEvent({ type: 'tool_result', id, name: tc.function?.name || '', content });
          workingMessages.push({
            role: 'tool',
            tool_call_id: id,
            name: tc.function?.name || '',
            content,
          });
        }
        workingMessages.push({
          role: 'assistant',
          content: result.content || '',
          tool_calls: result.toolCalls.map((tc, i) => ({
            id: tc.id || `call_${round}_${i}`,
            type: 'function',
            function: { name: tc.function?.name || '', arguments: tc.function?.arguments || '{}' },
          })),
        });
        continue;
      }
      if (result.content) onEvent({ type: 'delta', content: result.content });
      finishReason = result.finishReason || 'stop';
      break;
    }

    // Streaming path
    let roundToolCalls = null;
    let roundUsage = null;
    const assistantMessage = { role: 'assistant', content: '', tool_calls: [] };

    for await (const event of chatCompletion({
      baseUrl, apiKey, body, signal,
      onUsage: (u) => { usage = u; roundUsage = u; },
    })) {
      if (event.type === 'delta') {
        assistantMessage.content += event.content;
        onEvent({ type: 'delta', content: event.content });
      } else if (event.type === 'tool_calls') {
        roundToolCalls = event.calls;
      } else if (event.type === 'usage') {
        if (event.usage) { usage = event.usage; roundUsage = event.usage; onEvent({ type: 'usage', usage: event.usage }); }
      }
    }

    if (roundToolCalls && roundToolCalls.length && tools) {
      // Record the assistant's tool-calling turn, then execute tools.
      assistantMessage.tool_calls = roundToolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
      }));
      workingMessages.push(assistantMessage);

      for (const tc of roundToolCalls) {
        onEvent({ type: 'tool_call', id: tc.id, name: tc.name, arguments: tc.arguments });
        const content = executeTool(tc.name, tc.arguments);
        onEvent({ type: 'tool_result', id: tc.id, name: tc.name, content });
        workingMessages.push({ role: 'tool', tool_call_id: tc.id, name: tc.name, content });
      }
      continue; // ask the model again with tool results
    }

    // No tool calls → final answer.
    finishReason = 'stop';
    if (roundUsage) usage = roundUsage;
    break;
  }

  onEvent({ type: 'done', finishReason, usage });
  return { finishReason, usage };
}

module.exports = { runAgent, MAX_TOOL_ROUNDS };
