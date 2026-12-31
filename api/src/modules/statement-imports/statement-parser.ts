import type { StatementImportFormat, TransactionType } from '@prisma/client';
import { calendarFormatter, startOfLocalDay } from 'src/shared/dates/local-calendar';
import { MAX_OFX_NESTING_DEPTH, MAX_STATEMENT_ROWS, decodeStrictUtf8 } from './statement-envelope';
import { StatementParseError, assertSafeStatementText } from './statement-safety';

export const MAX_AMOUNT_CENTS = 2_147_483_647;

export interface ParsedStatementRow {
  rowNumber: number;
  day: string;
  signedAmountCents: number;
  description: string;
  type: TransactionType;
  fitId: string | null;
}

const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const FORBIDDEN_XML_DECL_REGEX = /<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST)\b/i;

export function validateIsoCalendarDay(day: string, rowNumber?: number): string {
  const match = ISO_DATE_REGEX.exec(day);
  if (!match) {
    throw new StatementParseError('INVALID_STATEMENT', 'Invalid date format.', rowNumber);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  if (month < 1 || month > 12 || date < 1 || date > 31) {
    throw new StatementParseError('INVALID_STATEMENT', 'Invalid calendar day.', rowNumber);
  }
  const utc = new Date(Date.UTC(year, month - 1, date));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== date
  ) {
    throw new StatementParseError('INVALID_STATEMENT', 'Impossible calendar day.', rowNumber);
  }
  return day;
}

export function assertLocalDayRoundTrip(
  day: string,
  formatter: Intl.DateTimeFormat,
  rowNumber?: number,
): Date {
  const instant = startOfLocalDay(day, formatter);
  if (formatter.format(instant) !== day) {
    throw new StatementParseError(
      'INVALID_STATEMENT',
      'Date failed local timezone round-trip.',
      rowNumber,
    );
  }
  return instant;
}

export function parseSignedAmountCents(
  raw: string,
  decimalSeparator: '.' | ',',
  rowNumber?: number,
): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new StatementParseError('INVALID_STATEMENT', 'Missing amount.', rowNumber);
  }

  const pattern =
    decimalSeparator === '.'
      ? /^([+-])?(\d+)(?:\.(\d{1,2}))?$/
      : /^([+-])?(\d+)(?:,(\d{1,2}))?$/;

  const match = pattern.exec(trimmed);
  if (!match) {
    throw new StatementParseError('INVALID_STATEMENT', 'Invalid amount syntax.', rowNumber);
  }

  const sign = match[1] === '-' ? -1n : 1n;
  const wholePart = BigInt(match[2]);
  const fracRaw = match[3] ?? '';
  const fracPart = BigInt(fracRaw.padEnd(2, '0'));
  const magnitude = wholePart * 100n + fracPart;

  if (magnitude < 1n || magnitude > BigInt(MAX_AMOUNT_CENTS)) {
    throw new StatementParseError('INVALID_STATEMENT', 'Amount out of allowed range.', rowNumber);
  }

  return Number(sign * magnitude);
}

function parseCsvRecords(text: string, delimiter: ',' | ';'): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;
  let justClosedQuote = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        justClosedQuote = true;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (justClosedQuote) {
      if (ch === delimiter) {
        row.push(field);
        field = '';
        fieldStarted = false;
        justClosedQuote = false;
        i += 1;
        continue;
      }
      if (ch === '\r') {
        if (i + 1 < text.length && text[i + 1] === '\n') {
          i += 2;
        } else {
          i += 1;
        }
        row.push(field);
        records.push(row);
        row = [];
        field = '';
        fieldStarted = false;
        justClosedQuote = false;
        continue;
      }
      if (ch === '\n') {
        row.push(field);
        records.push(row);
        row = [];
        field = '';
        fieldStarted = false;
        justClosedQuote = false;
        i += 1;
        continue;
      }
      throw new StatementParseError('INVALID_STATEMENT', 'Malformed CSV closing quote.');
    }

    if (!fieldStarted && ch === '"') {
      inQuotes = true;
      fieldStarted = true;
      i += 1;
      continue;
    }

    if (ch === '"') {
      throw new StatementParseError('INVALID_STATEMENT', 'Unexpected quote in unquoted CSV field.');
    }

    if (ch === delimiter) {
      row.push(field);
      field = '';
      fieldStarted = false;
      i += 1;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && i + 1 < text.length && text[i + 1] === '\n') {
        i += 2;
      } else {
        i += 1;
      }
      row.push(field);
      records.push(row);
      row = [];
      field = '';
      fieldStarted = false;
      continue;
    }

    field += ch;
    fieldStarted = true;
    i += 1;
  }

  if (inQuotes) {
    throw new StatementParseError('INVALID_STATEMENT', 'Unclosed CSV quote.');
  }

  if (fieldStarted || row.length > 0) {
    row.push(field);
    records.push(row);
  }

  return records;
}

function parseCsvStatement(text: string, formatter: Intl.DateTimeFormat): ParsedStatementRow[] {
  const firstLineEnd = text.indexOf('\n');
  const rawHeader = (firstLineEnd === -1 ? text : text.slice(0, firstLineEnd)).replace(/\r$/, '');

  let delimiter: ',' | ';';
  let decimalSeparator: '.' | ',';

  if (rawHeader === 'date,description,amount') {
    delimiter = ',';
    decimalSeparator = '.';
  } else if (rawHeader === 'date;description;amount') {
    delimiter = ';';
    decimalSeparator = ',';
  } else {
    throw new StatementParseError('INVALID_STATEMENT', 'Unsupported CSV header.');
  }

  const records = parseCsvRecords(text, delimiter);
  if (records.length <= 1) {
    throw new StatementParseError('INVALID_STATEMENT', 'Statement contains no rows.');
  }

  const dataRecords = records.slice(1);
  if (dataRecords.length > MAX_STATEMENT_ROWS) {
    throw new StatementParseError('ROW_LIMIT', 'Statement exceeds 1,000 rows.');
  }

  const rows: ParsedStatementRow[] = [];
  for (let idx = 0; idx < dataRecords.length; idx += 1) {
    const rowNumber = idx + 1;
    const cols = dataRecords[idx];
    if (cols.length !== 3) {
      throw new StatementParseError('INVALID_STATEMENT', 'Ragged CSV row.', rowNumber);
    }

    const day = validateIsoCalendarDay(cols[0].trim(), rowNumber);
    assertLocalDayRoundTrip(day, formatter, rowNumber);
    const description = assertSafeStatementText(cols[1], rowNumber);
    const signedAmountCents = parseSignedAmountCents(cols[2], decimalSeparator, rowNumber);

    rows.push({
      rowNumber,
      day,
      signedAmountCents,
      description,
      type: signedAmountCents < 0 ? 'OUTCOME' : 'INCOME',
      fitId: null,
    });
  }

  return rows;
}

// --- OFX Tree (shared for XML 2.x and SGML 1.x) ---

interface OfxNode {
  tag: string;
  text: string;
  children: OfxNode[];
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        const codePoint = entity.startsWith('#x')
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);
        if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
          throw new StatementParseError('INVALID_STATEMENT', 'Invalid numeric character reference.');
        }
        return String.fromCodePoint(codePoint);
      }
    }
  });
}

function parseOfxXml(text: string): OfxNode {
  const stack: OfxNode[] = [];
  let root: OfxNode | null = null;
  let i = 0;

  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt === -1) {
      const trailing = text.slice(i);
      if (stack.length === 0) {
        if (trailing.trim().length > 0) {
          throw new StatementParseError('INVALID_STATEMENT', 'Unexpected trailing text in XML.');
        }
      } else {
        stack[stack.length - 1].text += decodeXmlEntities(trailing);
      }
      break;
    }

    if (lt > i) {
      const chunk = text.slice(i, lt);
      if (stack.length === 0) {
        if (chunk.trim().length > 0) {
          throw new StatementParseError('INVALID_STATEMENT', 'Unexpected text outside root element.');
        }
      } else {
        stack[stack.length - 1].text += decodeXmlEntities(chunk);
      }
    }

    // Processing instruction <?...?>
    if (text.startsWith('<?', lt)) {
      const endPi = text.indexOf('?>', lt + 2);
      if (endPi === -1) {
        throw new StatementParseError('INVALID_STATEMENT', 'Unclosed XML processing instruction.');
      }
      i = endPi + 2;
      continue;
    }

    // Comment <!--...-->
    if (text.startsWith('<!--', lt)) {
      const endComment = text.indexOf('-->', lt + 4);
      if (endComment === -1) {
        throw new StatementParseError('INVALID_STATEMENT', 'Unclosed XML comment.');
      }
      i = endComment + 3;
      continue;
    }

    // Disallow any <! declarations (DTD, ENTITY, CDATA not needed or reject DTD)
    if (text.startsWith('<!', lt)) {
      throw new StatementParseError('INVALID_STATEMENT', 'Disallowed XML declaration.');
    }

    const gt = text.indexOf('>', lt + 1);
    if (gt === -1) {
      throw new StatementParseError('INVALID_STATEMENT', 'Unclosed XML tag.');
    }

    const tagContent = text.slice(lt + 1, gt).trim();
    if (!tagContent) {
      throw new StatementParseError('INVALID_STATEMENT', 'Empty XML tag.');
    }

    if (tagContent.startsWith('/')) {
      const closeName = tagContent.slice(1).trim().toUpperCase();
      const top = stack.pop();
      if (!top || top.tag !== closeName) {
        throw new StatementParseError('INVALID_STATEMENT', 'Mismatched XML closing tag.');
      }
      i = gt + 1;
      continue;
    }

    const selfClosing = tagContent.endsWith('/');
    const cleanContent = selfClosing ? tagContent.slice(0, -1).trim() : tagContent;
    const tagNameMatch = /^([A-Za-z_][A-Za-z0-9_.-]*)/.exec(cleanContent);
    if (!tagNameMatch) {
      throw new StatementParseError('INVALID_STATEMENT', 'Invalid XML tag name.');
    }
    const tagName = tagNameMatch[1].toUpperCase();

    const node: OfxNode = { tag: tagName, text: '', children: [] };
    const nextDepth = stack.length + 1;
    if (nextDepth > MAX_OFX_NESTING_DEPTH) {
      throw new StatementParseError('INVALID_STATEMENT', 'OFX nesting depth exceeds limit.');
    }

    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      if (root !== null) {
        throw new StatementParseError('INVALID_STATEMENT', 'Multiple root elements in OFX.');
      }
      root = node;
    }

    if (!selfClosing) {
      stack.push(node);
    }
    i = gt + 1;
  }

  if (stack.length > 0 || !root || root.tag !== 'OFX') {
    throw new StatementParseError('INVALID_STATEMENT', 'Invalid OFX XML structure.');
  }
  return root;
}

const SGML_LEAF_TAGS = new Set([
  'CODE',
  'SEVERITY',
  'MESSAGE',
  'DTSERVER',
  'LANGUAGE',
  'ORG',
  'FID',
  'TRNUID',
  'CURDEF',
  'BANKID',
  'BRANCHID',
  'ACCTID',
  'ACCTTYPE',
  'DTSTART',
  'DTEND',
  'TRNTYPE',
  'DTPOSTED',
  'DTUSER',
  'TRNAMT',
  'FITID',
  'CORRECTFITID',
  'CORRECTACTION',
  'CHECKNUM',
  'REFNUM',
  'SIC',
  'PAYEEID',
  'NAME',
  'MEMO',
  'BALAMT',
  'DTASOF',
]);

function stripSgmlTrailingLineBreak(text: string): string {
  return text.replace(/(?:\r\n|\r|\n)[ \t]*$/, '');
}

function parseOfxSgml(text: string): OfxNode {
  const ofxStart = text.search(/<OFX[\s>]/i);
  if (ofxStart === -1) {
    throw new StatementParseError('INVALID_STATEMENT', 'Missing <OFX> root.');
  }

  const body = text.slice(ofxStart);
  const stack: OfxNode[] = [];
  let root: OfxNode | null = null;
  let i = 0;

  while (i < body.length) {
    const lt = body.indexOf('<', i);
    if (lt === -1) {
      const trailing = body.slice(i);
      if (stack.length > 0) {
        stack[stack.length - 1].text += decodeXmlEntities(trailing);
      } else if (trailing.trim().length > 0) {
        throw new StatementParseError('INVALID_STATEMENT', 'Unexpected trailing text after </OFX>.');
      }
      break;
    }

    if (lt > i && stack.length > 0) {
      const chunk = body.slice(i, lt);
      if (chunk.length > 0) {
        stack[stack.length - 1].text += decodeXmlEntities(chunk);
      }
    }

    if (body.startsWith('<!--', lt)) {
      const endComment = body.indexOf('-->', lt + 4);
      if (endComment === -1) {
        throw new StatementParseError('INVALID_STATEMENT', 'Unclosed OFX comment.');
      }
      i = endComment + 3;
      continue;
    }

    if (body.startsWith('<!', lt)) {
      throw new StatementParseError('INVALID_STATEMENT', 'Disallowed OFX declaration.');
    }

    const gt = body.indexOf('>', lt + 1);
    if (gt === -1) {
      throw new StatementParseError('INVALID_STATEMENT', 'Unclosed OFX tag.');
    }

    const rawTag = body.slice(lt + 1, gt).trim();
    if (!rawTag) {
      throw new StatementParseError('INVALID_STATEMENT', 'Empty OFX tag.');
    }

    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim().toUpperCase();
      // Pop any unclosed SGML leaf elements until we match closeName
      let matched = false;
      while (stack.length > 0) {
        const top = stack.pop()!;
        if (top.tag === closeName) {
          if (top.children.length === 0 && SGML_LEAF_TAGS.has(top.tag)) {
            top.text = stripSgmlTrailingLineBreak(top.text);
          }
          matched = true;
          break;
        }
        // If a popped node had children, it wasn't a leaf, so structure is malformed
        if (top.children.length > 0) {
          throw new StatementParseError('INVALID_STATEMENT', 'Mismatched OFX container closing tag.');
        }
        top.text = stripSgmlTrailingLineBreak(top.text);
      }
      if (!matched) {
        throw new StatementParseError('INVALID_STATEMENT', 'Unexpected OFX closing tag.');
      }
      i = gt + 1;
      continue;
    }

    const tagNameMatch = /^([A-Za-z_][A-Za-z0-9_.-]*)/.exec(rawTag);
    if (!tagNameMatch) {
      throw new StatementParseError('INVALID_STATEMENT', 'Invalid OFX tag name.');
    }
    const tagName = tagNameMatch[1].toUpperCase();

    // In SGML OFX, if the current top of stack is a known leaf or has non-whitespace text and no children,
    // it was a leaf element whose value ended before this next tag.
    if (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (
        top.children.length === 0 &&
        (SGML_LEAF_TAGS.has(top.tag) || top.text.trim().length > 0)
      ) {
        top.text = stripSgmlTrailingLineBreak(top.text);
        stack.pop();
      }
    }

    const node: OfxNode = { tag: tagName, text: '', children: [] };
    const nextDepth = stack.length + 1;
    if (nextDepth > MAX_OFX_NESTING_DEPTH) {
      throw new StatementParseError('INVALID_STATEMENT', 'OFX nesting depth exceeds limit.');
    }

    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      if (root !== null) {
        throw new StatementParseError('INVALID_STATEMENT', 'Multiple root elements in OFX.');
      }
      root = node;
    }
    stack.push(node);
    i = gt + 1;
  }

  if (!root || root.tag !== 'OFX' || stack.length > 0) {
    throw new StatementParseError('INVALID_STATEMENT', 'Invalid OFX SGML structure.');
  }
  return root;
}

function findAllNodes(node: OfxNode, tag: string, out: OfxNode[] = []): OfxNode[] {
  if (node.tag === tag) {
    out.push(node);
  }
  for (const child of node.children) {
    findAllNodes(child, tag, out);
  }
  return out;
}

function findDirectChild(node: OfxNode, tag: string): OfxNode | undefined {
  return node.children.find(c => c.tag === tag);
}

function parseOfxDatePosted(raw: string, rowNumber: number): string {
  const trimmed = raw.trim();
  const match = /^(\d{4})(\d{2})(\d{2})/.exec(trimmed);
  if (!match) {
    throw new StatementParseError('INVALID_STATEMENT', 'Invalid OFX DTPOSTED value.', rowNumber);
  }
  return validateIsoCalendarDay(`${match[1]}-${match[2]}-${match[3]}`, rowNumber);
}

function parseOfxStatement(text: string, formatter: Intl.DateTimeFormat): ParsedStatementRow[] {
  if (FORBIDDEN_XML_DECL_REGEX.test(text)) {
    throw new StatementParseError('INVALID_STATEMENT', 'Disallowed XML declaration.');
  }

  const trimmedStart = text.trimStart();
  const isXml =
    /^<\?xml\b/i.test(trimmedStart) ||
    /^<\?OFX\b/i.test(trimmedStart) ||
    /^<OFX[\s>]/i.test(trimmedStart);

  const root = isXml ? parseOfxXml(text) : parseOfxSgml(text);

  const stmtNodes = [
    ...findAllNodes(root, 'STMTRS'),
    ...findAllNodes(root, 'CCSTMTRS'),
  ];
  if (stmtNodes.length !== 1) {
    throw new StatementParseError(
      'INVALID_STATEMENT',
      'OFX statement must contain exactly one bank statement.',
    );
  }

  const stmt = stmtNodes[0];
  const accounts = [
    ...findAllNodes(root, 'BANKACCTFROM'),
    ...findAllNodes(root, 'CCACCTFROM'),
  ];
  if (accounts.length > 1) {
    throw new StatementParseError('INVALID_STATEMENT', 'Multiple accounts are not supported.');
  }

  const curDef = findDirectChild(stmt, 'CURDEF')?.text.trim().toUpperCase();
  if (curDef !== 'BRL') {
    throw new StatementParseError('INVALID_STATEMENT', 'Only BRL OFX statements are supported.');
  }

  const tranLists = findAllNodes(stmt, 'BANKTRANLIST');
  if (tranLists.length !== 1) {
    throw new StatementParseError('INVALID_STATEMENT', 'Missing or duplicate BANKTRANLIST.');
  }

  const trnNodes = tranLists[0].children.filter(c => c.tag === 'STMTTRN');
  if (trnNodes.length === 0) {
    throw new StatementParseError('INVALID_STATEMENT', 'OFX statement contains no transactions.');
  }
  if (trnNodes.length > MAX_STATEMENT_ROWS) {
    throw new StatementParseError('ROW_LIMIT', 'OFX statement exceeds 1,000 rows.');
  }

  const rows: ParsedStatementRow[] = [];
  for (let idx = 0; idx < trnNodes.length; idx += 1) {
    const rowNumber = idx + 1;
    const trn = trnNodes[idx];

    const dtPosted = findDirectChild(trn, 'DTPOSTED')?.text;
    const trnAmt = findDirectChild(trn, 'TRNAMT')?.text;
    const nameRaw = findDirectChild(trn, 'NAME')?.text ?? '';
    const memoRaw = findDirectChild(trn, 'MEMO')?.text ?? '';
    const fitIdRaw = findDirectChild(trn, 'FITID')?.text;

    if (!dtPosted || !trnAmt) {
      throw new StatementParseError('INVALID_STATEMENT', 'Missing required STMTTRN field.', rowNumber);
    }

    const day = parseOfxDatePosted(dtPosted, rowNumber);
    assertLocalDayRoundTrip(day, formatter, rowNumber);
    const signedAmountCents = parseSignedAmountCents(trnAmt, '.', rowNumber);

    const chosenDescription = nameRaw.trim().length > 0 ? nameRaw : memoRaw;
    const description = assertSafeStatementText(chosenDescription, rowNumber);

    let fitId: string | null = null;
    if (fitIdRaw !== undefined) {
      const trimmedFitId = fitIdRaw.trim();
      if (trimmedFitId.length > 0) {
        if (/[\u0000-\u001F\u007F-\u009F]/.test(trimmedFitId)) {
          throw new StatementParseError('UNSAFE_TEXT', 'FITID contains control characters.', rowNumber);
        }
        fitId = trimmedFitId;
      }
    }

    rows.push({
      rowNumber,
      day,
      signedAmountCents,
      description,
      type: signedAmountCents < 0 ? 'OUTCOME' : 'INCOME',
      fitId,
    });
  }

  return rows;
}

export function parseStatementBuffer(
  buffer: Buffer,
  format: StatementImportFormat,
  timeZone: string,
): ParsedStatementRow[] {
  let text: string;
  try {
    text = decodeStrictUtf8(buffer);
  } catch {
    throw new StatementParseError('INVALID_STATEMENT', 'Invalid UTF-8 statement content.');
  }

  const formatter = calendarFormatter(timeZone);
  if (format === 'CSV') {
    return parseCsvStatement(text, formatter);
  }
  return parseOfxStatement(text, formatter);
}
