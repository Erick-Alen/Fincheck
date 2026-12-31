import { describe, expect, it } from 'vitest';
import { MAX_AMOUNT_CENTS, parseStatementBuffer } from './statement-parser';
import { StatementParseError } from './statement-safety';

const TZ = 'America/Sao_Paulo';

function makeSgmlOfx(transactionsXml: string, curDef = 'BRL'): string {
  return [
    'OFXHEADER:100',
    'DATA:OFXSGML',
    'VERSION:102',
    'SECURITY:NONE',
    'ENCODING:UTF-8',
    '',
    '<OFX>',
    '<BANKMSGSRSV1>',
    '<STMTTRNRS>',
    '<STMTRS>',
    `<CURDEF>${curDef}`,
    '<BANKACCTFROM>',
    '<BANKID>001',
    '<ACCTID>12345',
    '<ACCTTYPE>CHECKING',
    '</BANKACCTFROM>',
    '<BANKTRANLIST>',
    transactionsXml,
    '</BANKTRANLIST>',
    '</STMTRS>',
    '</STMTTRNRS>',
    '</BANKMSGSRSV1>',
    '</OFX>',
  ].join('\n');
}

function makeXmlOfx(transactionsXml: string, curDef = 'BRL'): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>',
    '<OFX>',
    '  <BANKMSGSRSV1>',
    '    <STMTTRNRS>',
    '      <STMTRS>',
    `        <CURDEF>${curDef}</CURDEF>`,
    '        <BANKACCTFROM><BANKID>001</BANKID><ACCTID>12345</ACCTID><ACCTTYPE>CHECKING</ACCTTYPE></BANKACCTFROM>',
    '        <BANKTRANLIST>',
    transactionsXml,
    '        </BANKTRANLIST>',
    '      </STMTRS>',
    '    </STMTTRNRS>',
    '  </BANKMSGSRSV1>',
    '</OFX>',
  ].join('\n');
}

describe('statement-parser', () => {
  it('parses supported statements', () => {
    const csvComma = Buffer.from(
      '\uFEFFdate,description,amount\r\n' +
        '2026-12-01,"Mercado ""Central"", SP",-12.34\r\n' +
        '2026-12-02,Salário,5000\r\n',
      'utf8',
    );
    const csvSemicolon = Buffer.from(
      'date;description;amount\n' +
        '2026-12-01;"Mercado ""Central"", SP";-12,34\n' +
        '2026-12-02;Salário;5000,00\n',
      'utf8',
    );
    const ofxSgml = Buffer.from(
      makeSgmlOfx(
        [
          '<STMTTRN>',
          '<TRNTYPE>DEBIT',
          '<DTPOSTED>20261201120000[-3:BRT]',
          '<TRNAMT>-12.34',
          '<FITID>FIT-1',
          '<NAME>Mercado "Central", SP',
          '</STMTTRN>',
          '<STMTTRN>',
          '<TRNTYPE>CREDIT',
          '<DTPOSTED>20261202',
          '<TRNAMT>5000.0',
          '<NAME>',
          '<MEMO>Salário',
          '</STMTTRN>',
        ].join('\n'),
      ),
      'utf8',
    );
    const ofxXml = Buffer.from(
      makeXmlOfx(
        [
          '<STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20261201000000</DTPOSTED><TRNAMT>-12.34</TRNAMT><FITID>FIT-1</FITID><NAME>Mercado &quot;Central&quot;, SP</NAME></STMTTRN>',
          '<STMTTRN><TRNTYPE>CREDIT</TRNTYPE><DTPOSTED>20261202</DTPOSTED><TRNAMT>+5000.00</TRNAMT><MEMO>Salário</MEMO></STMTTRN>',
        ].join('\n'),
      ),
      'utf8',
    );

    const rComma = parseStatementBuffer(csvComma, 'CSV', TZ);
    const rSemi = parseStatementBuffer(csvSemicolon, 'CSV', TZ);
    const rSgml = parseStatementBuffer(ofxSgml, 'OFX', TZ);
    const rXml = parseStatementBuffer(ofxXml, 'OFX', TZ);

    for (const rows of [rComma, rSemi, rSgml, rXml]) {
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        rowNumber: 1,
        day: '2026-12-01',
        signedAmountCents: -1234,
        description: 'Mercado "Central", SP',
        type: 'OUTCOME',
      });
      expect(rows[1]).toMatchObject({
        rowNumber: 2,
        day: '2026-12-02',
        signedAmountCents: 500000,
        description: 'Salário',
        type: 'INCOME',
      });
    }
    expect(rSgml[0].fitId).toBe('FIT-1');
    expect(rSgml[1].fitId).toBeNull();
    expect(rXml[0].fitId).toBe('FIT-1');
    expect(rXml[1].fitId).toBeNull();

    // Bounds: 1 row, 1000 rows, ±1 cent, ±2,147,483,647 cents, 1-char & 200-char names
    const name1 = 'A';
    const name200 = 'B'.repeat(200);
    const boundsCsv = Buffer.from(
      [
        'date,description,amount',
        `2026-12-01,${name1},-0.01`,
        `2026-12-01,${name200},0.01`,
        '2026-12-01,MaxPos,21474836.47',
        '2026-12-01,MaxNeg,-21474836.47',
      ].join('\n'),
      'utf8',
    );
    const boundsRows = parseStatementBuffer(boundsCsv, 'CSV', TZ);
    expect(boundsRows[0].signedAmountCents).toBe(-1);
    expect(boundsRows[0].description).toBe(name1);
    expect(boundsRows[1].signedAmountCents).toBe(1);
    expect(boundsRows[1].description).toBe(name200);
    expect(boundsRows[2].signedAmountCents).toBe(MAX_AMOUNT_CENTS);
    expect(boundsRows[3].signedAmountCents).toBe(-MAX_AMOUNT_CENTS);

    // Exactly 1,000 rows succeeds
    const thousandLines = ['date,description,amount'];
    for (let i = 1; i <= 1000; i += 1) {
      thousandLines.push(`2026-12-01,Row ${i},-1.00`);
    }
    const thousandRows = parseStatementBuffer(Buffer.from(thousandLines.join('\n'), 'utf8'), 'CSV', TZ);
    expect(thousandRows).toHaveLength(1000);

    // Exactly 32 levels of XML nesting succeeds, 33 fails
    // <OFX>(1) -> <BANKMSGSRSV1>(2) -> <STMTTRNRS>(3) -> <STMTRS>(4) -> <EXTRA>(5..32)
    const openExtras = (count: number) =>
      Array.from({ length: count }, (_, idx) => `<E${idx}>`).join('');
    const closeExtras = (count: number) =>
      Array.from({ length: count }, (_, idx) => `</E${count - 1 - idx}>`).join('');

    const depth32Xml = Buffer.from(
      makeXmlOfx(
        '<STMTTRN><DTPOSTED>20261201</DTPOSTED><TRNAMT>-1.00</TRNAMT><NAME>Ok</NAME></STMTTRN>',
      ).replace('</STMTRS>', `${openExtras(28)}${closeExtras(28)}</STMTRS>`),
      'utf8',
    );
    expect(parseStatementBuffer(depth32Xml, 'OFX', TZ)).toHaveLength(1);

    const depth33Xml = Buffer.from(
      makeXmlOfx(
        '<STMTTRN><DTPOSTED>20261201</DTPOSTED><TRNAMT>-1.00</TRNAMT><NAME>Ok</NAME></STMTTRN>',
      ).replace('</STMTRS>', `${openExtras(29)}${closeExtras(29)}</STMTRS>`),
      'utf8',
    );
    expect(() => parseStatementBuffer(depth33Xml, 'OFX', TZ)).toThrowError(StatementParseError);
  });
});
