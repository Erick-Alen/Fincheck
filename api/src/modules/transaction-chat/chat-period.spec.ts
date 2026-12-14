import { describe, expect, it } from 'vitest';
import { chatPeriod } from './chat-period';

const now = new Date('2027-01-01T01:30:00.000Z');

describe('Chat calendar periods', () => {
  it.each([
    ['today', '2026-12-31', '2026-12-31T03:00:00Z', '2027-01-01T03:00:00Z'],
    ['ontem', '2026-12-30', '2026-12-30T03:00:00Z', '2026-12-31T03:00:00Z'],
    ['anteontem', '2026-12-29', '2026-12-29T03:00:00Z', '2026-12-30T03:00:00Z'],
    ['this week', '2026-12-28 to 2027-01-03', '2026-12-28T03:00:00Z', '2027-01-04T03:00:00Z'],
    ['last month', '2026-11-01 to 2026-11-30', '2026-11-01T03:00:00Z', '2026-12-01T03:00:00Z'],
    ['02', '2026-02-01 to 2026-02-28', '2026-02-01T03:00:00Z', '2026-03-01T03:00:00Z'],
    ['2024', '2024-01-01 to 2024-12-31', '2024-01-01T03:00:00Z', '2025-01-01T03:00:00Z'],
  ])('resolves %s from the local calendar', (input, label, start, end) => {
    expect(chatPeriod(input, undefined, 'America/Sao_Paulo', now)).toEqual({
      label, where: { gte: new Date(start), lt: new Date(end) },
    });
  });

  it('uses distinct local midnight offsets on a daylight-saving transition', () => {
    expect(chatPeriod('2024-03-10', undefined, 'America/Los_Angeles', now)?.where).toEqual({
      gte: new Date('2024-03-10T08:00:00Z'), lt: new Date('2024-03-11T07:00:00Z'),
    });
  });

  it('validates leap days and rejects a reversed range', () => {
    expect(chatPeriod('2024-02-29', '2024-03-01', 'Pacific/Kiritimati', now)?.where).toEqual({
      gte: new Date('2024-02-28T10:00:00Z'), lt: new Date('2024-03-01T10:00:00Z'),
    });
    expect(chatPeriod('2025-02-29', undefined, 'UTC', now)).toBeUndefined();
    expect(chatPeriod('2027-01-02', '2027-01-01', 'UTC', now)).toBeUndefined();
  });
});
