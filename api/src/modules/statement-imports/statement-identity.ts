import { createHash } from 'node:crypto';

export interface StatementIdentityRowInput {
  day: string;
  signedAmountCents: number;
  description: string;
  fitId?: string | null;
}

export interface ComputedStatementIdentity {
  sourceHash: string;
  kind: 'fitid-v1' | 'row-v1';
  inFileDuplicate: boolean;
}

export function normalizeFallbackDescription(description: string): string {
  return description.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function hashFitIdV1(
  userId: string,
  bankAccountId: string,
  fitId: string,
): string {
  const payload = JSON.stringify([
    'fitid-v1',
    userId.trim().toLowerCase(),
    bankAccountId.trim().toLowerCase(),
    fitId.trim(),
  ]);
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function hashFallbackRowV1(
  userId: string,
  bankAccountId: string,
  day: string,
  signedAmountCents: number,
  description: string,
  occurrence: number,
): string {
  const payload = JSON.stringify([
    'row-v1',
    userId.trim().toLowerCase(),
    bankAccountId.trim().toLowerCase(),
    day,
    signedAmountCents,
    normalizeFallbackDescription(description),
    occurrence,
  ]);
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function computeBatchRowIdentities(
  userId: string,
  bankAccountId: string,
  rows: StatementIdentityRowInput[],
): ComputedStatementIdentity[] {
  const seenFitIdHashes = new Set<string>();
  const fallbackTupleCounts = new Map<string, number>();

  return rows.map(row => {
    const trimmedFitId = row.fitId?.trim();
    if (trimmedFitId && trimmedFitId.length > 0) {
      const sourceHash = hashFitIdV1(userId, bankAccountId, trimmedFitId);
      const inFileDuplicate = seenFitIdHashes.has(sourceHash);
      seenFitIdHashes.add(sourceHash);
      return {
        sourceHash,
        kind: 'fitid-v1',
        inFileDuplicate,
      };
    }

    const normalizedDesc = normalizeFallbackDescription(row.description);
    const tupleKey = JSON.stringify([row.day, row.signedAmountCents, normalizedDesc]);
    const occurrence = (fallbackTupleCounts.get(tupleKey) ?? 0) + 1;
    fallbackTupleCounts.set(tupleKey, occurrence);

    const sourceHash = hashFallbackRowV1(
      userId,
      bankAccountId,
      row.day,
      row.signedAmountCents,
      row.description,
      occurrence,
    );
    return {
      sourceHash,
      kind: 'row-v1',
      inFileDuplicate: false,
    };
  });
}

export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}
