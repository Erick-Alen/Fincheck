import { describe, expect, it, vi } from 'vitest';
import {
  MAX_LLM_CALLS_PER_BATCH,
  MAX_LLM_ROWS_PER_CALL,
  suggestCategoriesByKeywords,
  suggestCategoriesWithOllama,
  type CategorizableRow,
  type OwnedCategory,
} from './statement-categorizer';
import { resolveStatementImportConfig } from './statement-import.config';

const CAT_GROCERIES: OwnedCategory = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  name: 'Groceries',
  icon: 'grocery',
  type: 'OUTCOME',
};
const CAT_LEGACY_GROCERIES: OwnedCategory = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  name: 'Mercado',
  icon: 'grocery',
  type: 'OUTCOME',
};
const CAT_SALARY: OwnedCategory = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
  name: 'Salary',
  icon: 'salary',
  type: 'INCOME',
};
const CAT_FOOD: OwnedCategory = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
  name: 'Food',
  icon: 'food',
  type: 'OUTCOME',
};

describe('statement-categories', () => {
  it('grounds keyword suggestions', () => {
    const owned = [CAT_GROCERIES, CAT_SALARY, CAT_FOOD];
    const rows: CategorizableRow[] = [
      { rowNumber: 1, description: 'Compra Mercado Central', type: 'OUTCOME', duplicate: false },
      { rowNumber: 2, description: 'Pagamento Salário Mensal', type: 'INCOME', duplicate: false },
      // Incompatible type (Mercado on INCOME) -> null
      { rowNumber: 3, description: 'Estorno Mercado', type: 'INCOME', duplicate: false },
      // Ambiguous (matches both Mercado and Food) -> null
      { rowNumber: 4, description: 'Mercado Food Hall', type: 'OUTCOME', duplicate: false },
      // Unknown -> null
      { rowNumber: 5, description: 'Pix Loja Desconhecida', type: 'OUTCOME', duplicate: false },
      // Duplicate -> skipped, no suggestion
      { rowNumber: 6, description: 'Mercado Central', type: 'OUTCOME', duplicate: true },
    ];

    const result = suggestCategoriesByKeywords(rows, owned);
    expect(result.get(1)).toEqual({ categoryId: CAT_GROCERIES.id, suggestionSource: 'KEYWORD' });
    expect(result.get(2)).toEqual({ categoryId: CAT_SALARY.id, suggestionSource: 'KEYWORD' });
    expect(result.get(3)).toEqual({ categoryId: null, suggestionSource: 'NONE' });
    expect(result.get(4)).toEqual({ categoryId: null, suggestionSource: 'NONE' });
    expect(result.get(5)).toEqual({ categoryId: null, suggestionSource: 'NONE' });
    expect(result.get(6)).toEqual({ categoryId: null, suggestionSource: 'NONE' });

    // Legacy Portuguese category name still matches English alias
    const legacyResult = suggestCategoriesByKeywords(
      [{ rowNumber: 1, description: 'Groceries downtown', type: 'OUTCOME', duplicate: false }],
      [CAT_LEGACY_GROCERIES],
    );
    expect(legacyResult.get(1)).toEqual({
      categoryId: CAT_LEGACY_GROCERIES.id,
      suggestionSource: 'KEYWORD',
    });
  });

  it('bounds local suggestions', async () => {
    // Reject non-loopback Ollama URLs
    expect(() =>
      resolveStatementImportConfig({
        STATEMENT_IMPORT_LLM: 'ollama',
        STATEMENT_IMPORT_OLLAMA_MODEL: 'llama3.2',
        STATEMENT_IMPORT_OLLAMA_URL: 'https://api.openai.com',
      }),
    ).toThrow(/loopback/);

    expect(() =>
      resolveStatementImportConfig({
        STATEMENT_IMPORT_LLM: 'ollama',
        STATEMENT_IMPORT_OLLAMA_MODEL: 'llama3.2',
        STATEMENT_IMPORT_OLLAMA_URL: 'http://user:pass@127.0.0.1:11434',
      }),
    ).toThrow(/loopback/);

    // 101 unmatched rows -> capped at 5 calls of 20 rows (row 101 never sent)
    const rows: CategorizableRow[] = Array.from({ length: 101 }, (_, idx) => ({
      rowNumber: idx + 1,
      description: `Merchant Alpha user${idx}@example.com 1234567890 11111111-1111-4111-8111-111111111111`,
      type: 'OUTCOME',
      duplicate: false,
    }));

    const capturedRequests: Array<{ url: string; init: RequestInit; parsedUser: { categories: unknown[]; rows: Array<{ row: number; merchant: string }> } }> = [];
    let callIndex = 0;

    const fakeFetch: typeof fetch = vi.fn(async (input, init) => {
      callIndex += 1;
      const body = JSON.parse(String(init?.body ?? '{}'));
      const parsedUser = JSON.parse(body.messages[1].content);
      capturedRequests.push({
        url: String(input),
        init: init ?? {},
        parsedUser,
      });

      if (callIndex === 1) {
        // Valid assignment for row 1, duplicate row 2 (ignored), out-of-range index for row 3, extraneous row 999
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                assignments: [
                  { row: 1, categoryIndex: 0 },
                  { row: 2, categoryIndex: 0 },
                  { row: 2, categoryIndex: 1 },
                  { row: 3, categoryIndex: 99 },
                  { row: 999, categoryIndex: 0 },
                ],
              }),
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (callIndex === 2) {
        // Malformed JSON content -> affected rows stay null
        return new Response(JSON.stringify({ message: { content: '{not-json' } }), { status: 200 });
      }
      if (callIndex === 3) {
        // HTTP 500 error -> affected rows stay null
        return new Response('error', { status: 500 });
      }
      if (callIndex === 4) {
        // Network/timeout failure -> affected rows stay null
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      // Call 5: valid assignment for row 81
      return new Response(
        JSON.stringify({
          message: {
            content: JSON.stringify({
              assignments: [{ row: 81, categoryIndex: 1 }],
            }),
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const suggestions = await suggestCategoriesWithOllama(rows, [CAT_GROCERIES, CAT_FOOD, CAT_SALARY], {
      url: new URL('http://127.0.0.1:11434/api/chat'),
      model: 'llama3.2',
      fetchImpl: fakeFetch,
      timeoutMs: 5_000,
    });

    expect(capturedRequests).toHaveLength(MAX_LLM_CALLS_PER_BATCH);
    for (const req of capturedRequests) {
      expect(req.init.redirect).toBe('error');
      expect(req.parsedUser.rows.length).toBeLessThanOrEqual(MAX_LLM_ROWS_PER_CALL);
      // Only OUTCOME categories (2 of them), no INCOME categories
      expect(req.parsedUser.categories).toHaveLength(2);
      // Scrubbed merchant text: no emails, no digits, no UUIDs
      for (const r of req.parsedUser.rows) {
        expect(r.merchant).not.toContain('@');
        expect(r.merchant).not.toMatch(/\d/);
        expect(r.merchant).not.toContain('11111111');
      }
    }

    expect(suggestions.get(1)).toEqual({ categoryId: CAT_GROCERIES.id, suggestionSource: 'MODEL' });
    expect(suggestions.get(2)).toBeUndefined(); // duplicate in model output rejected
    expect(suggestions.get(3)).toBeUndefined(); // out-of-range categoryIndex rejected
    expect(suggestions.get(999)).toBeUndefined(); // extraneous row rejected
    expect(suggestions.get(81)).toEqual({ categoryId: CAT_FOOD.id, suggestionSource: 'MODEL' });
    expect(suggestions.get(101)).toBeUndefined(); // beyond 5 calls cap
  });
});
