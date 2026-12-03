import { describe, expect, it } from 'vitest';
import { currencyStringToNumber } from './currencyStringToNumber';

describe('currencyStringToNumber', () => {
  it.each([
    ['45,90', 45.9],
    ['1.234,56', 1234.56],
    ['0,01', 0.01],
    [54.1, 54.1],
  ])('converts %s to the numeric amount %s sent by transaction forms', (input, amount) => {
    expect(currencyStringToNumber(input)).toBe(amount);
  });
});
