import { HttpException, HttpStatus } from '@nestjs/common';
import { PrismaService } from 'src/shared/database/prisma.service';
import { parsePositiveIntEnv } from './audio-clip';

export const DEFAULT_MAX_PENDING_PROPOSALS = 25;

export function getMaxPendingProposals(): number {
  return parsePositiveIntEnv(
    process.env.EXPENSE_CHAT_MAX_PENDING_PROPOSALS,
    DEFAULT_MAX_PENDING_PROPOSALS,
  );
}

export class PendingProposalLimitException extends HttpException {
  constructor() {
    super(
      'Too many pending chat previews. Confirm or wait for existing previews to expire.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

export async function assertPendingProposalCap(
  prisma: PrismaService,
  userId: string,
  incomingCount = 1,
): Promise<void> {
  const maxPending = getMaxPendingProposals();
  const activeCount = await prisma.expenseChatProposal.count({
    where: {
      userId,
      transactionId: null,
      expiresAt: { gt: new Date() },
    },
  });
  if (activeCount + incomingCount > maxPending) {
    throw new PendingProposalLimitException();
  }
}
