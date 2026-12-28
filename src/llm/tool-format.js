function sanitizeToolName(name) {
  const cleaned = String(name || 'tool')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned || 'tool';
}

function normalizeParameters(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { type: 'object', properties: {} };
  }
  if (!params.type) {
    return { type: 'object', properties: {}, ...params };
  }
  if (params.type === 'object' && !params.properties) {
    return { ...params, properties: {} };
  }
  return params;
}

export function prepareToolSpecs(tools = []) {
  const origToSafe = new Map();
  const safeToOrig = new Map();
  const openAiTools = [];
  const anthropicTools = [];

  for (const t of Array.isArray(tools) ? tools : []) {
    if (!t || typeof t.name !== 'string') continue;
    let safeName = sanitizeToolName(t.name);
    let idx = 2;
    while (safeToOrig.has(safeName)) {
      const suffix = `_${idx}`;
      safeName = `${sanitizeToolName(t.name).slice(0, 64 - suffix.length)}${suffix}`;
      idx += 1;
    }
    origToSafe.set(t.name, safeName);
    safeToOrig.set(safeName, t.name);

    const parameters = normalizeParameters(t.parameters);
    const description = String(t.description || '').slice(0, 1024);

    openAiTools.push({
      type: 'function',
      function: {
        name: safeName,
        description,
        parameters,
      },
    });

    anthropicTools.push({
      name: safeName,
      description,
      input_schema: parameters,
    });
  }

  return { openAiTools, anthropicTools, origToSafe, safeToOrig };
}

export function buildOpenAiMessages(systemPrompt, messages = [], origToSafe = new Map(), providerId = null) {
  const chatMessages = [];
  if (systemPrompt && systemPrompt.trim()) {
    chatMessages.push({ role: 'system', content: systemPrompt });
  }

  for (const msg of Array.isArray(messages) ? messages : []) {
    if (msg.role === 'assistant' && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      chatMessages.push({
        role: 'assistant',
        content: msg.content ? String(msg.content) : null,
        tool_calls: msg.toolCalls.map((tc) => ({
          // Gemini attaches a signature to each call and rejects the next step without it. Only its sender gets it back.
          ...(providerId && tc.extra?.providerId === providerId ? tc.extra.fields : {}),
          id: tc.id,
          type: 'function',
          function: {
            name: origToSafe.get(tc.name) || sanitizeToolName(tc.name),
            arguments: JSON.stringify(tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {}),
          },
        })),
      });
    } else if (msg.role === 'tool' && msg.toolCallId) {
      chatMessages.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: String(msg.content ?? ''),
      });
    } else if (msg.role === 'tool') {
      chatMessages.push({
        role: 'user',
        content: `[TOOL RESULT]\n${msg.content}`,
      });
    } else {
      const role = msg.role === 'assistant' ? 'assistant' : 'user';
      chatMessages.push({ role, content: String(msg.content ?? '') });
    }
  }

  return chatMessages;
}

export function parseOpenAiToolCalls(choiceMessage, safeToOrig = new Map(), providerId = null) {
  const rawCalls = choiceMessage?.tool_calls;
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) return [];
  const parsed = [];
  for (let i = 0; i < rawCalls.length; i += 1) {
    const tc = rawCalls[i];
    const safeName = tc?.function?.name;
    if (!safeName) continue;
    let args = {};
    if (typeof tc.function.arguments === 'string' && tc.function.arguments.trim()) {
      try {
        const obj = JSON.parse(tc.function.arguments);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) args = obj;
      } catch {
        args = {};
      }
    } else if (tc.function.arguments && typeof tc.function.arguments === 'object') {
      args = tc.function.arguments;
    }
    const { id: _id, type: _type, function: _function, index: _index, ...fields } = tc;
    parsed.push({
      ...(providerId && Object.keys(fields).length > 0 ? { extra: { providerId, fields } } : {}),
      id: tc.id || `call_${Date.now()}_${i}`,
      name: safeToOrig.get(safeName) || safeName,
      arguments: args,
    });
  }
  return parsed;
}
