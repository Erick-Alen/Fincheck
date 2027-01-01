import { HttpException, HttpStatus } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import * as crypto from 'node:crypto';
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

export type ProposalCreateInput = Omit<Prisma.ExpenseChatProposalUncheckedCreateInput, 'id' | 'messageId'> & {
  id?: string;
};

export interface ProposalSink {
  assertCapacity(incomingCount: number): Promise<void>;
  enqueue(data: ProposalCreateInput): Promise<{ id: string }>;
}

export class ImmediateProposalSink implements ProposalSink {
  constructor(
    private readonly prisma: PrismaService,
    private readonly userId: string,
  ) {}

  async assertCapacity(incomingCount: number): Promise<void> {
    await assertPendingProposalCap(this.prisma, this.userId, incomingCount);
  }

  async enqueue(data: ProposalCreateInput): Promise<{ id: string }> {
    const created = await this.prisma.expenseChatProposal.create({
      data,
      select: { id: true },
    });
    return created;
  }
}

export class DeferredProposalSink implements ProposalSink {
  readonly items: Array<Prisma.ExpenseChatProposalUncheckedCreateInput & { id: string }> = [];

  async assertCapacity(_incomingCount: number): Promise<void> {
    // Checked atomically under lock during session turn publication.
  }

  async enqueue(data: ProposalCreateInput): Promise<{ id: string }> {
    const id = data.id ?? crypto.randomUUID();
    this.items.push({ ...data, id });
    return { id };
  }
}

export async function assertPendingProposalCap(
  prisma: PrismaService | Prisma.TransactionClient,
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
