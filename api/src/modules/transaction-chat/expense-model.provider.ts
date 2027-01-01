import { ExpenseIntentExtractor, expenseIntentSchema, expensePrompt, expenseUserMessage } from './expense-intent';

export const MODEL_REQUEST_TIMEOUT_MS = 60_000;

async function modelRequest(
  url: URL,
  body: object,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
) {
  const controller = new AbortController();
  const onExternalAbort = () => {
    controller.abort(signal?.reason);
  };
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    const err = new Error('Expense model request timed out');
    err.name = 'TimeoutError';
    controller.abort(err);
  }, MODEL_REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error('Expense model request failed');
    }
    return response.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

export class OllamaExpenseExtractor implements ExpenseIntentExtractor {
  constructor(private readonly url: URL, private readonly model: string) {}

  async extract({ message, missingField, localDate, creationKind, draft, signal }: Parameters<ExpenseIntentExtractor['extract']>[0]) {
    const result = await modelRequest(this.url, {
      model: this.model,
      stream: false,
      format: expenseIntentSchema,
      messages: [
        { role: 'system', content: expensePrompt(localDate) },
        { role: 'user', content: expenseUserMessage(message, missingField, creationKind, draft) },
      ],
      options: { temperature: 0, num_predict: 1024 },
    }, {}, signal);
    return JSON.parse(result.message.content);
  }
}

export class GeminiExpenseExtractor implements ExpenseIntentExtractor {
  constructor(private readonly model: string, private readonly apiKey: string) {}

  async extract({ message, missingField, localDate, creationKind, draft, signal }: Parameters<ExpenseIntentExtractor['extract']>[0]) {
    const endpoint = new URL(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`,
    );
    const result = await modelRequest(endpoint, {
      systemInstruction: { parts: [{ text: expensePrompt(localDate) }] },
      contents: [{ role: 'user', parts: [{ text: expenseUserMessage(message, missingField, creationKind, draft) }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseJsonSchema: expenseIntentSchema,
        temperature: 0,
      },
    }, { 'x-goog-api-key': this.apiKey }, signal);
    const parts = result.candidates?.[0]?.content?.parts;
    return JSON.parse(parts?.filter(part => !part.thought).map(part => part.text).join(''));
  }
}

export function configuredExpenseExtractor(): ExpenseIntentExtractor {
  const provider = process.env.EXPENSE_CHAT_LLM_PROVIDER;
  const model = process.env.EXPENSE_CHAT_LLM_MODEL?.trim();
  if (!provider) {
    return { async extract() { throw new Error('Expense chat model is disabled'); } };
  }
  if (!model) {
    throw new Error('EXPENSE_CHAT_LLM_MODEL is required');
  }
  switch (provider) {
    case 'ollama': {
      const url = new URL('/api/chat', process.env.EXPENSE_CHAT_OLLAMA_URL || 'http://127.0.0.1:11434');
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('EXPENSE_CHAT_OLLAMA_URL must be an HTTP(S) URL without credentials');
      }
      return new OllamaExpenseExtractor(url, model);
    }
    case 'gemini': {
      const key = process.env.EXPENSE_CHAT_GEMINI_API_KEY?.trim();
      if (!key) {
        throw new Error('EXPENSE_CHAT_GEMINI_API_KEY is required for Gemini');
      }
      return new GeminiExpenseExtractor(model, key);
    }
    default:
      throw new Error('EXPENSE_CHAT_LLM_PROVIDER must be ollama or gemini');
  }
}
