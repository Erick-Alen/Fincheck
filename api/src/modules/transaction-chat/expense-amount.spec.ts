import { describe, expect, it } from 'vitest';
import { statedAmountCents, statedOpeningCents } from './expense-amount';

describe('Amounts stated by the user', () => {
  it.each([
    ['Gastei R$ 45,90 no almoço', 4590],
    ['I spent R$ 1,234.56', 123456],
    ['Recebi R$ 1.234,56', 123456],
    ['Paguei 30 no almoço', 3000],
    ['Foram 50 reais', 5000],
    ['Na verdade foram 50', 5000],
    ['Na verdade foram R$ 50,00.', 5000],
  ])('recognizes %s', (message, cents) => {
    expect(statedAmountCents(message)).toContain(cents);
  });

  it('accepts a bare number only as an amount reply', () => {
    expect(statedAmountCents('45,90', true)).toEqual([4590]);
    expect(statedAmountCents('45,90')).toEqual([]);
  });

  it.each(['Paguei o almoço hoje na Carteira.', 'Recebi Freelance hoje.', 'Almoço em 05/12/2026 na Conta 30'])('does not invent money from %s', message => {
    expect(statedAmountCents(message)).toEqual([]);
  });
});

describe('Opening balances stated by the user', () => {
  it('preserves explicit zero and signed balances', () => {
    expect(statedOpeningCents('Saldo inicial R$ 0.')).toEqual([0]);
    expect(statedOpeningCents('Saldo inicial R$ -14,50')).toEqual([-1450]);
    expect(statedOpeningCents('Opening balance of 175')).toEqual([17500]);
    expect(statedOpeningCents('Rename my account to Savings')).toEqual([]);
  });
});
