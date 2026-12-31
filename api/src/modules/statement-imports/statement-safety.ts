export type StatementFailureCode =
  | 'INVALID_STATEMENT'
  | 'ROW_LIMIT'
  | 'UNSAFE_TEXT'
  | 'PROCESSING_FAILED'
  | 'EXPIRED'
  | 'ACCOUNT_INACTIVE';

export class StatementParseError extends Error {
  constructor(
    public readonly code: Extract<
      StatementFailureCode,
      'INVALID_STATEMENT' | 'ROW_LIMIT' | 'UNSAFE_TEXT'
    >,
    message: string,
    public readonly rowNumber?: number,
  ) {
    super(message);
    this.name = 'StatementParseError';
  }
}

// ASCII C0 controls (including \t, \r, \n, NUL), DEL, and C1 controls.
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F-\u009F]/;

// Leading whitespace and invisible Unicode formatting characters (Cf, soft hyphen, BOM, zero-width, bidi).
const LEADING_IGNORABLE_REGEX = /^[\s\p{Cf}\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]+/u;

const FORMULA_MARKER_REGEX = /^[=+\-@]/;

export const MIN_DESCRIPTION_LENGTH = 1;
export const MAX_DESCRIPTION_LENGTH = 200;

export interface SafeTextValidationResult {
  ok: boolean;
  value?: string;
  code?: 'UNSAFE_TEXT' | 'INVALID_STATEMENT';
  reason?: string;
}

export function validateSafeText(raw: string): SafeTextValidationResult {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'INVALID_STATEMENT', reason: 'Text value is missing.' };
  }

  const normalized = raw.normalize('NFKC');

  if (CONTROL_CHAR_REGEX.test(normalized)) {
    return {
      ok: false,
      code: 'UNSAFE_TEXT',
      reason: 'Text contains disallowed control characters.',
    };
  }

  const strippedPrefix = normalized.replace(LEADING_IGNORABLE_REGEX, '');
  if (FORMULA_MARKER_REGEX.test(strippedPrefix)) {
    return {
      ok: false,
      code: 'UNSAFE_TEXT',
      reason: 'Text starts with a disallowed spreadsheet formula marker.',
    };
  }

  const trimmed = normalized.trim();
  if (trimmed.length < MIN_DESCRIPTION_LENGTH) {
    return {
      ok: false,
      code: 'INVALID_STATEMENT',
      reason: 'Text must not be empty.',
    };
  }
  if (trimmed.length > MAX_DESCRIPTION_LENGTH) {
    return {
      ok: false,
      code: 'INVALID_STATEMENT',
      reason: `Text exceeds maximum length of ${MAX_DESCRIPTION_LENGTH} characters.`,
    };
  }

  return { ok: true, value: trimmed };
}

export function assertSafeStatementText(raw: string, rowNumber?: number): string {
  const result = validateSafeText(raw);
  if (!result.ok || result.value === undefined) {
    throw new StatementParseError(
      result.code ?? 'INVALID_STATEMENT',
      result.reason ?? 'Invalid text.',
      rowNumber,
    );
  }
  return result.value;
}
