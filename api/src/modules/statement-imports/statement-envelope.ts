import {
  BadRequestException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { StatementImportFormat } from '@prisma/client';
import { calendarFormatter } from 'src/shared/dates/local-calendar';

export const MAX_STATEMENT_FILE_BYTES = 5 * 1024 * 1024; // 5,242,880 bytes (5 MiB)
export const MAX_STATEMENT_ROWS = 1_000;
export const MAX_OFX_NESTING_DEPTH = 32;

const CSV_MIMES = new Set(['text/csv', 'application/vnd.ms-excel']);
const OFX_MIMES = new Set(['application/x-ofx', 'application/ofx', 'text/plain']);

const FORBIDDEN_XML_DECL_REGEX = /<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST)\b/i;

export function normalizeMimeType(raw?: string): string {
  if (!raw) {
    return '';
  }
  return raw.split(';')[0].trim().toLowerCase();
}

export function resolveFormatFromExtensionAndMime(
  filename?: string,
  mimetype?: string,
): StatementImportFormat {
  const cleanName = (filename ?? '').trim().toLowerCase();
  const mime = normalizeMimeType(mimetype);

  if (cleanName.endsWith('.csv') && CSV_MIMES.has(mime)) {
    return 'CSV';
  }
  if (cleanName.endsWith('.ofx') && OFX_MIMES.has(mime)) {
    return 'OFX';
  }
  throw new UnsupportedMediaTypeException(
    'Unsupported file extension or MIME type. Upload a .csv or .ofx statement.',
  );
}

export function validateIanaTimeZone(raw?: string): string {
  const tz = typeof raw === 'string' ? raw.trim() : '';
  if (!tz || tz.length > 100) {
    throw new BadRequestException('Invalid timeZone.');
  }
  try {
    calendarFormatter(tz).format(new Date('2026-12-01T12:00:00Z'));
    return tz;
  } catch {
    throw new BadRequestException('Invalid timeZone.');
  }
}

export function decodeStrictUtf8(buffer: Buffer): string {
  if (buffer.includes(0x00)) {
    throw new UnsupportedMediaTypeException('Binary or NUL-containing files are not supported.');
  }
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = decoder.decode(buffer);
    if (text.startsWith('\uFEFF')) {
      text = text.slice(1);
    }
    return text;
  } catch {
    throw new UnsupportedMediaTypeException('Statement file must be valid UTF-8 text.');
  }
}

export function validateStatementEnvelope(params: {
  buffer: Buffer;
  originalname?: string;
  mimetype?: string;
}): { format: StatementImportFormat; text: string } {
  const { buffer, originalname, mimetype } = params;

  if (!buffer || buffer.length === 0) {
    throw new BadRequestException('Statement file is empty.');
  }
  if (buffer.length > MAX_STATEMENT_FILE_BYTES) {
    throw new PayloadTooLargeException('Statement file exceeds the 5 MiB limit.');
  }

  const format = resolveFormatFromExtensionAndMime(originalname, mimetype);
  const text = decodeStrictUtf8(buffer);

  if (format === 'CSV') {
    const firstLineEnd = text.indexOf('\n');
    const rawFirstLine = (firstLineEnd === -1 ? text : text.slice(0, firstLineEnd)).replace(
      /\r$/,
      '',
    );
    if (
      rawFirstLine !== 'date,description,amount' &&
      rawFirstLine !== 'date;description;amount'
    ) {
      throw new UnsupportedMediaTypeException(
        'Unsupported CSV header. Expected date,description,amount or date;description;amount.',
      );
    }
    return { format, text };
  }

  // OFX signature validation
  if (FORBIDDEN_XML_DECL_REGEX.test(text)) {
    throw new UnsupportedMediaTypeException(
      'XML DTD and entity declarations are not allowed in OFX statements.',
    );
  }

  const trimmedStart = text.trimStart();
  const hasOfxHeader =
    /^OFXHEADER\s*:/i.test(trimmedStart) ||
    /^<\?xml\b/i.test(trimmedStart) ||
    /^<\?OFX\b/i.test(trimmedStart) ||
    /^<OFX[\s>]/i.test(trimmedStart);

  if (!hasOfxHeader || !/<OFX[\s>]/i.test(text)) {
    throw new UnsupportedMediaTypeException('File does not contain a valid OFX header or root.');
  }

  return { format, text };
}
