import { effectiveMaxTokens } from '../state/maxTokens';
import type { ApiProtocol, AppConfig, ChatMessage } from '../types';
import type { StreamHandlers } from './anthropic';
import { parseSseFrame } from './sse';

type ProxyChatMessage = {
  role: 'user' | 'assistant';
  content: string;
};

type ProxyStreamResult =
  | { kind: 'done'; finishReason: string | null }
  | { kind: 'aborted' }
  | { kind: 'error' };

const TRUNCATED_FINISH_REASONS = new Set([
  'length',
  'max_tokens',
  'MAX_TOKENS',
]);

const PREFILL_CONTINUATION_PROTOCOLS = new Set<ApiProtocol>(['anthropic']);
const MAX_TRUNCATION_CONTINUATIONS = 8;
const EXPLICIT_CONTINUATION_PROMPT = [
  'Continue exactly from where your previous response stopped.',
  'Do not repeat earlier text or add a preamble.',
  'If you were writing an artifact, continue the same artifact and close it normally.',
].join(' ');

export async function streamProxyEndpoint(
  endpoint: string,
  cfg: AppConfig,
  system: string,
  history: ChatMessage[],
  signal: AbortSignal,
  handlers: StreamHandlers,
): Promise<void> {
  if (!cfg.apiKey) {
    handlers.onError(new Error('Missing API key — open Settings and paste one in.'));
    return;
  }

  let acc = '';
  let requestMessages = history.map(toProxyChatMessage);
  let continuations = 0;

  try {
    while (true) {
      const result = await streamProxyAttempt({
        endpoint,
        cfg,
        system,
        messages: requestMessages,
        signal,
        handlers,
        onDelta: (text) => {
          acc += text;
          handlers.onDelta(text);
        },
      });

      if (result.kind === 'aborted' || result.kind === 'error') return;
      if (!isTruncatedFinishReason(result.finishReason)) {
        handlers.onDone(acc);
        return;
      }

      if (continuations >= MAX_TRUNCATION_CONTINUATIONS) {
        handlers.onError(new Error('Response was truncated repeatedly before the provider returned a final stop reason.'));
        return;
      }
      continuations += 1;
      requestMessages = buildContinuationMessages(requestMessages, acc, cfg.apiProtocol);
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError') return;
    handlers.onError(err instanceof Error ? err : new Error(String(err)));
  }
}

async function streamProxyAttempt({
  endpoint,
  cfg,
  system,
  messages,
  signal,
  handlers,
  onDelta,
}: {
  endpoint: string;
  cfg: AppConfig;
  system: string;
  messages: ProxyChatMessage[];
  signal: AbortSignal;
  handlers: StreamHandlers;
  onDelta: (text: string) => void;
}): Promise<ProxyStreamResult> {
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model: cfg.model,
      systemPrompt: system,
      messages,
      maxTokens: effectiveMaxTokens(cfg),
      apiVersion: cfg.apiVersion,
    }),
    signal,
  });

  if (!resp.ok || !resp.body) {
    const text = await resp.text().catch(() => '');
    handlers.onError(new Error(`proxy ${resp.status}: ${text || 'no body'}`));
    return { kind: 'error' };
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });

    while (true) {
      const match = buf.match(/\r?\n\r?\n/);
      if (!match || match.index === undefined) break;
      const frame = buf.slice(0, match.index);
      buf = buf.slice(match.index + match[0]!.length);

      const parsed = parseSseFrame(frame);
      if (!parsed || parsed.kind !== 'event') continue;

      if (parsed.event === 'delta') {
        const text = String(parsed.data.delta ?? parsed.data.text ?? '');
        if (text) {
          onDelta(text);
        }
        continue;
      }

      if (parsed.event === 'error') {
        handlers.onError(new Error(proxyErrorMessage(parsed.data)));
        return { kind: 'error' };
      }

      if (parsed.event === 'end') {
        return { kind: 'done', finishReason: finishReasonFromEndPayload(parsed.data) };
      }
    }
  }

  const tail = buf.trim();
  if (tail) {
    const parsed = parseSseFrame(tail);
    if (parsed?.kind === 'event') {
      if (parsed.event === 'delta') {
        const text = String(parsed.data.delta ?? parsed.data.text ?? '');
        if (text) onDelta(text);
      } else if (parsed.event === 'error') {
        handlers.onError(new Error(proxyErrorMessage(parsed.data)));
        return { kind: 'error' };
      } else if (parsed.event === 'end') {
        return { kind: 'done', finishReason: finishReasonFromEndPayload(parsed.data) };
      }
    }
  }

  return { kind: signal.aborted ? 'aborted' : 'done', finishReason: null };
}

function proxyErrorMessage(data: Record<string, unknown>): string {
  const nested = data.error;
  if (nested && typeof nested === 'object' && 'message' in nested) {
    const message = (nested as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return String(data.message ?? 'proxy error');
}

function finishReasonFromEndPayload(data: Record<string, unknown>): string | null {
  return typeof data.finishReason === 'string' && data.finishReason ? data.finishReason : null;
}

function isTruncatedFinishReason(reason: string | null): boolean {
  return reason !== null && TRUNCATED_FINISH_REASONS.has(reason);
}

function canContinueWithAssistantPrefill(protocol?: ApiProtocol): boolean {
  return protocol !== undefined && PREFILL_CONTINUATION_PROTOCOLS.has(protocol);
}

function buildContinuationMessages(
  messages: ProxyChatMessage[],
  assistantText: string,
  protocol?: ApiProtocol,
): ProxyChatMessage[] {
  if (canContinueWithAssistantPrefill(protocol)) {
    return appendContinuationAssistantMessage(messages, assistantText, protocol);
  }
  return appendExplicitContinuationRequest(messages, assistantText, protocol);
}

function toProxyChatMessage(message: ChatMessage): ProxyChatMessage {
  return {
    role: message.role,
    content: message.content,
  };
}

function appendContinuationAssistantMessage(
  messages: ProxyChatMessage[],
  assistantText: string,
  protocol?: ApiProtocol,
): ProxyChatMessage[] {
  const compacted = compactContinuationHistory(messages, protocol);
  const last = compacted[compacted.length - 1];
  if (last?.role === 'assistant') {
    return [
      ...compacted.slice(0, -1),
      { ...last, content: assistantText },
    ];
  }
  return [...compacted, { role: 'assistant', content: assistantText }];
}

function appendExplicitContinuationRequest(
  messages: ProxyChatMessage[],
  assistantText: string,
  protocol?: ApiProtocol,
): ProxyChatMessage[] {
  const compacted = compactContinuationHistory(messages, protocol);
  const last = compacted[compacted.length - 1];
  const previous = compacted[compacted.length - 2];
  if (
    last?.role === 'user'
    && last.content === EXPLICIT_CONTINUATION_PROMPT
    && previous?.role === 'assistant'
  ) {
    return [
      ...compacted.slice(0, -2),
      { ...previous, content: assistantText },
      last,
    ];
  }

  if (last?.role === 'assistant') {
    return [
      ...compacted.slice(0, -1),
      { ...last, content: assistantText },
      { role: 'user', content: EXPLICIT_CONTINUATION_PROMPT },
    ];
  }

  return [
    ...compacted,
    { role: 'assistant', content: assistantText },
    { role: 'user', content: EXPLICIT_CONTINUATION_PROMPT },
  ];
}

function compactContinuationHistory(
  messages: ProxyChatMessage[],
  protocol?: ApiProtocol,
): ProxyChatMessage[] {
  if (protocol === 'google') return messages;
  const compacted: ProxyChatMessage[] = [];
  for (const message of messages) {
    const previous = compacted[compacted.length - 1];
    if (previous?.role === message.role) {
      compacted[compacted.length - 1] = {
        ...previous,
        content: `${previous.content}\n\n${message.content}`,
      };
    } else {
      compacted.push(message);
    }
  }
  return compacted;
}
