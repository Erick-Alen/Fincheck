import { describe, expect, it } from 'vitest';
import {
  computeBatchRowIdentities,
  hashFallbackRowV1,
  hashFitIdV1,
} from './statement-identity';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ACCOUNT_ID = '00000000-0000-4000-8000-000000000002';

describe('statement-identity', () => {
  it('matches v1 vectors', () => {
    // Exact spec C2 vectors
    expect(hashFitIdV1(USER_ID, ACCOUNT_ID, ' Ab9 ')).toBe(
      'e44568c400daca1d0cf1d9d9484b84600357dbcc1afa6b550bdbcf2165ddd451',
    );
    expect(
      hashFallbackRowV1(USER_ID, ACCOUNT_ID, '2026-12-01', -1234, ' CAFÉ  Central ', 1),
    ).toBe('a36396d23116ac3f92ba67e23e6b13a71ea849fa645a23d261d8af5fc632fac4');

    // Canonical lowercase UUIDs
    expect(
      hashFitIdV1(USER_ID.toUpperCase(), ACCOUNT_ID.toUpperCase(), 'Ab9'),
    ).toBe('e44568c400daca1d0cf1d9d9484b84600357dbcc1afa6b550bdbcf2165ddd451');

    // Composition (NFD vs NFC), whitespace collapse, case insensitivity for fallback
    const nfdCafe = 'CAFE\u0301   central';
    expect(
      hashFallbackRowV1(USER_ID, ACCOUNT_ID, '2026-12-01', -1234, nfdCafe, 1),
    ).toBe('a36396d23116ac3f92ba67e23e6b13a71ea849fa645a23d261d8af5fc632fac4');

    // Case sensitivity of FITID
    expect(hashFitIdV1(USER_ID, ACCOUNT_ID, 'ab9')).not.toBe(
      hashFitIdV1(USER_ID, ACCOUNT_ID, 'Ab9'),
    );

    // Sign, date, occurrence, user, and account inequality
    const baseFallback = hashFallbackRowV1(
      USER_ID,
      ACCOUNT_ID,
      '2026-12-01',
      -1234,
      'CAFÉ Central',
      1,
    );
    expect(
      hashFallbackRowV1(USER_ID, ACCOUNT_ID, '2026-12-01', 1234, 'CAFÉ Central', 1),
    ).not.toBe(baseFallback);
    expect(
      hashFallbackRowV1(USER_ID, ACCOUNT_ID, '2026-12-02', -1234, 'CAFÉ Central', 1),
    ).not.toBe(baseFallback);
    expect(
      hashFallbackRowV1(USER_ID, ACCOUNT_ID, '2026-12-01', -1234, 'CAFÉ Central', 2),
    ).not.toBe(baseFallback);
    expect(
      hashFallbackRowV1(
        '00000000-0000-4000-8000-000000000099',
        ACCOUNT_ID,
        '2026-12-01',
        -1234,
        'CAFÉ Central',
        1,
      ),
    ).not.toBe(baseFallback);
    expect(
      hashFallbackRowV1(
        USER_ID,
        '00000000-0000-4000-8000-000000000099',
        '2026-12-01',
        -1234,
        'CAFÉ Central',
        1,
      ),
    ).not.toBe(baseFallback);

    // Unrelated row ordering invariance and occurrence counting
    const orderA = computeBatchRowIdentities(USER_ID, ACCOUNT_ID, [
      { day: '2026-12-01', signedAmountCents: -1234, description: 'CAFÉ Central' },
      { day: '2026-12-02', signedAmountCents: -500, description: 'Padaria' },
      { day: '2026-12-01', signedAmountCents: -1234, description: 'CAFÉ Central' },
    ]);
    const orderB = computeBatchRowIdentities(USER_ID, ACCOUNT_ID, [
      { day: '2026-12-02', signedAmountCents: -500, description: 'Padaria' },
      { day: '2026-12-01', signedAmountCents: -1234, description: 'CAFÉ Central' },
      { day: '2026-12-01', signedAmountCents: -1234, description: 'CAFÉ Central' },
    ]);
    expect(orderA[0].sourceHash).toBe(orderB[1].sourceHash);
    expect(orderA[2].sourceHash).toBe(orderB[2].sourceHash);
    expect(orderA[0].sourceHash).not.toBe(orderA[2].sourceHash);
    expect(orderA[0].inFileDuplicate).toBe(false);
    expect(orderA[2].inFileDuplicate).toBe(false);

    // Repeated FITID in-file: first wins, second flagged duplicate
    const fitIds = computeBatchRowIdentities(USER_ID, ACCOUNT_ID, [
      { day: '2026-12-01', signedAmountCents: -100, description: 'A', fitId: ' Ab9 ' },
      { day: '2026-12-01', signedAmountCents: -100, description: 'A', fitId: 'Ab9' },
    ]);
    expect(fitIds[0].sourceHash).toBe(fitIds[1].sourceHash);
    expect(fitIds[0].inFileDuplicate).toBe(false);
    expect(fitIds[1].inFileDuplicate).toBe(true);
  });
});
