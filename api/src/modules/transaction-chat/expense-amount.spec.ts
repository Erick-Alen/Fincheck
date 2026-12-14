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

  it('recognizes spoken and transcribed Portuguese BRL amounts', () => {
    expect(statedAmountCents('Gastei 45 reais e 90 centavos no almoço hoje na Carteira.')).toEqual([4590]);
    expect(statedAmountCents('Gastei 40 e 5 reais e noventa centavos no almoço.')).toEqual([4590]);
    expect(statedAmountCents('RCB88 reais e trinta e cinco centavos no dia vinte e nove de Fevereiro de 2024.')).toEqual([8835]);
    expect(statedAmountCents('Recebi mil duzentos e cinquenta reais e vinte centavos pelo freelance.')).toEqual([125020]);
    expect(statedAmountCents('Foi um real e cinco centavos no doce.')).toEqual([105]);

    expect(statedAmountCents('Foram 59 centavos.')).toEqual([59]);
    expect(statedAmountCents('Foram 59 centavos.', true)).toEqual([59]);
    expect(statedAmountCents('Foram cinquenta e nove centavos.', true)).toEqual([59]);
    expect(statedAmountCents('59 centavos', true)).toEqual([59]);

    expect(statedAmountCents('Paguei trinta reais pelo estacionamento ontem.')).toEqual([3000]);
    expect(statedAmountCents('Foram dois mil reais de aluguel hoje, na conta Casa.')).toEqual([200000]);
    expect(statedAmountCents('Recebi duzentos e vinte reais de Freelance hoje na Reserva.')).toEqual([22000]);
    expect(statedAmountCents('Paguei cem reais no mercado anteontem na Carteira.')).toEqual([10000]);
    expect(statedAmountCents('Muda só o valor para cinquenta e dois reais.')).toEqual([5200]);
    expect(statedAmountCents('Paguei 15, digo, cinquenta reais no mercado.')).toEqual([1500, 5000]);

    expect(statedAmountCents('Gastei nove e cinquenta no café na Carteira.')).toEqual([950]);
    expect(statedAmountCents('Paguei quarenta e cinco e noventa no almoço ontem.')).toEqual([4590]);
    expect(statedAmountCents('Gastei 9 e 50 no café.')).toEqual([950]);

    expect(statedAmountCents('Paguei setenta reais na conta Número Dois pelo gás.')).toEqual([7000]);
    expect(statedAmountCents('Comprei dois ingressos por sessenta reais no total.')).toEqual([6000]);
    expect(statedAmountCents('No dia vinte e nove de fevereiro de dois mil e vinte e quatro.')).toEqual([]);
    expect(statedAmountCents('Não gastei nenhum real hoje.')).toEqual([]);
  });
});

describe('Opening balances stated by the user', () => {
  it('preserves explicit zero and signed balances', () => {
    expect(statedOpeningCents('Saldo inicial R$ 0.')).toEqual([0]);
    expect(statedOpeningCents('Saldo inicial de zero reais.')).toEqual([0]);
    expect(statedOpeningCents('Valor inicial zero')).toEqual([0]);
    expect(statedOpeningCents('Saldo inicial R$ -14,50')).toEqual([-1450]);
    expect(statedOpeningCents('Saldo inicial de menos cem reais')).toEqual([-10000]);
    expect(statedOpeningCents('Opening balance of 175')).toEqual([17500]);
    expect(statedOpeningCents('Crie uma conta chamada PicPay com um valor inicial de 16 mil reais.')).toEqual([1600000]);
    expect(statedOpeningCents('Saldo inicial de dezesseis mil')).toEqual([1600000]);
    expect(statedOpeningCents('Saldo inicial de 50 centavos')).toEqual([50]);
    expect(statedOpeningCents('Saldo inicial de 6 mil e 505 reais')).toEqual([650500]);
    expect(statedOpeningCents(
      'Criei uma conta nova pra mim chamada Mercado Pago com a cor amarela com saldo inicial de seis mil e quinhentos e cinco reais e quarenta e seis centavos.',
    )).toEqual([650546]);
    expect(statedOpeningCents(
      'Crie uma conta Mercado Pago com saldo inicial de seis mil, quinhentos e cinco reais e quarenta e seis centavos.',
    )).toEqual([650546]);
    expect(statedOpeningCents('Rename my account to Savings')).toEqual([]);
  });
});
