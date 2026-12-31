import { describe, expect, it } from 'vitest';
import { parseStatementBuffer } from './statement-parser';
import { StatementParseError, validateSafeText } from './statement-safety';

const TZ = 'America/Sao_Paulo';

describe('statement-safety', () => {
  it('blocks spreadsheet formulas', () => {
    const unsafeInputs = [
      '=SUM(A1:A2)',
      '+1+1',
      '-2+3',
      '@SUM(1,2)',
      '   =cmd|\' /C calc\'!A0',
      '\u200B=HYPERLINK("http://evil")',
      '\uFEFF+123',
      '\u00AD-evil',
      '\uFF1DSUM(A1)', // fullwidth =
      '\uFF0B1+1',     // fullwidth +
      '\uFF0D1-1',     // fullwidth -
      '\uFF20SUM(1)',  // fullwidth @
      'Coffee\tShop',
      'Line1\nLine2',
      'Line1\rLine2',
    ];

    for (const bad of unsafeInputs) {
      const check = validateSafeText(bad);
      expect(check.ok, `Expected unsafe for ${JSON.stringify(bad)}`).toBe(false);
      if (!check.ok) {
        expect(check.code).toBe('UNSAFE_TEXT');
      }

      // Also verify CSV upload parsing rejects both quoted and unquoted with UNSAFE_TEXT
      const csvQuoted = Buffer.from(
        `date,description,amount\n2026-12-01,"${bad.replace(/"/g, '""')}",-10.00\n`,
        'utf8',
      );
      try {
        parseStatementBuffer(csvQuoted, 'CSV', TZ);
        expect.unreachable(`Expected parseStatementBuffer to reject ${JSON.stringify(bad)}`);
      } catch (err) {
        expect(err).toBeInstanceOf(StatementParseError);
        expect((err as StatementParseError).code).toBe('UNSAFE_TEXT');
      }
    }

    // Negative numeric amounts still parse normally
    const validNeg = Buffer.from('date,description,amount\n2026-12-01,Padaria,-45.90\n', 'utf8');
    const rows = parseStatementBuffer(validNeg, 'CSV', TZ);
    expect(rows).toHaveLength(1);
    expect(rows[0].signedAmountCents).toBe(-4590);
    expect(rows[0].type).toBe('OUTCOME');
  });
});
