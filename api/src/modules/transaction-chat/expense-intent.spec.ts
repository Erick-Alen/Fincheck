import { describe, expect, it } from 'vitest';
import { parseExpenseIntent, statedAccountName } from './expense-intent';

describe('Whole-request interpretation', () => {
  it('rejects repeated operations instead of accepting the first expense', () => {
    const result = parseExpenseIntent({
      scope: 'multiple', kind: 'create_expense',
      name: 'Almoço', amountCents: 3000,
    });
    expect(result.kind).toBe('unsupported');
  });

  it('rejects a read combined with a write', () => {
    expect(parseExpenseIntent({
      scope: 'multiple', kind: 'create_expense',
    }).kind).toBe('unsupported');
  });

  it('accepts several field changes within one operation', () => {
    expect(parseExpenseIntent({
      scope: 'single', kind: 'update_transaction',
      name: 'Almoço', amountCents: 5000, dateText: '2026-12-05',
    }).kind).toBe('update_transaction');
  });

  it('normalizes a 6-digit hex color without a leading hash', () => {
    expect(parseExpenseIntent({
      scope: 'single', kind: 'create_account',
      name: 'Mercado Pago', accountType: 'CASH', openingCents: 605546, color: 'FFFF00',
    }).color).toBe('#FFFF00');
  });

  it.each([
    {},
    { kind: 'create_expense' },
    { scope: 'unknown', kind: 'create_expense' },
  ])('does not accept an absent or invalid request scope: %j', output => {
    expect(() => parseExpenseIntent(output)).toThrow();
  });
});

describe('Account references in the user message', () => {
  it('does not borrow an account from a prompt example', () => {
    expect(statedAccountName('Gastei R$ 30 no almoço.', 'Carteira')).toBeUndefined();
    expect(statedAccountName('Paguei no mercado', 'A')).toBeUndefined();
  });

  it('matches literal names without treating punctuation as a regular expression', () => {
    expect(statedAccountName('Paguei na Reserve (BRL)', 'Reserve (BRL)')).toBe('Reserve (BRL)');
    expect(statedAccountName('Paguei na poupanca', 'Poupança')).toBe('Poupança');
  });
});
