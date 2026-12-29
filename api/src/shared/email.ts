import { Transform } from 'class-transformer';

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function NormalizeEmail(): PropertyDecorator {
  return Transform(({ value }) => (typeof value === 'string' ? normalizeEmail(value) : value));
}
