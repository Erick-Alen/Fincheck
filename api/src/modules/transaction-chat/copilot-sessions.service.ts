import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from 'src/shared/database/prisma.service';
import {
  type ChatSummaryV1,
  parseStoredSummary,
  sanitizeChatSummary,
  summaryToPrismaJson,
} from './copilot-summary';
import { assertPendingProposalCap } from './proposal-quota';

export interface ChatSessionDto {
  id: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChatTurnMessageDto extends ChatSummaryV1 {
  createdAt: string;
}

export interface ChatTurnDto {
  revision: number;
  user: ChatTurnMessageDto;
  assistant: ChatTurnMessageDto;
}

export interface ListChatSessionsResponse {
  items: ChatSessionDto[];
  page: number;
  pageSize: number;
  total: number;
}

export interface GetChatSessionResponse extends ChatSessionDto {
  turns: ChatTurnDto[];
  page: number;
  pageSize: number;
  total: number;
}

export class StaleSessionException extends ConflictException {
  constructor() {
    super({
      message: 'Session is out of date. Reload the conversation and try again.',
      code: 'STALE_SESSION',
    });
  }
}

export class StreamAbortedError extends Error {
  constructor() {
    super('Stream aborted before publication');
    this.name = 'StreamAbortedError';
  }
}

export async function assertOwnerActiveUnderLock(
  database: Prisma.TransactionClient,
  userId: string,
  now: Date = new Date(),
): Promise<void> {
  const users = await database.$queryRaw<
    Array<{ id: string; deleted_at: Date | null; scheduled_purge_at: Date | null }>
  >`
    SELECT id, deleted_at, scheduled_purge_at
    FROM users
    WHERE id = ${userId}::uuid
    FOR UPDATE
  `;
  const user = users[0];
  if (!user) {
    throw new UnauthorizedException('Invalid access token');
  }
  if (user.deleted_at !== null) {
    if (!user.scheduled_purge_at || user.scheduled_purge_at.getTime() <= now.getTime()) {
      throw new UnauthorizedException('Invalid access token');
    }
    throw new ForbiddenException({
      message: 'Account is scheduled for deletion (read-only mode). Reactivate your account to make changes.',
      code: 'ACCOUNT_PENDING_DELETION',
      scheduledPurgeAt: user.scheduled_purge_at,
    });
  }
}

function serializeSession(session: {
  id: string;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
}): ChatSessionDto {
  return {
    id: session.id,
    revision: session.revision,
    createdAt: session.createdAt.toISOString(),
    updatedAt: session.updatedAt.toISOString(),
  };
}

@Injectable()
export class CopilotSessionsService {
  constructor(private readonly prisma: PrismaService) {}

  async createSession(userId: string): Promise<ChatSessionDto> {
    const session = await this.prisma.chatSession.create({
      data: { userId, revision: 0 },
      select: { id: true, revision: true, createdAt: true, updatedAt: true },
    });
    return serializeSession(session);
  }

  async listSessions(
    userId: string,
    page = 1,
    pageSize = 20,
  ): Promise<ListChatSessionsResponse> {
    const [total, rows] = await Promise.all([
      this.prisma.chatSession.count({ where: { userId } }),
      this.prisma.chatSession.findMany({
        where: { userId },
        select: { id: true, revision: true, createdAt: true, updatedAt: true },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);

    return {
      items: rows.map(serializeSession),
      page,
      pageSize,
      total,
    };
  }

  async getSession(
    userId: string,
    sessionId: string,
    page = 1,
    pageSize = 20,
    now: Date = new Date(),
  ): Promise<GetChatSessionResponse> {
    const session = await this.prisma.chatSession.findFirst({
      where: { id: sessionId, userId },
      select: { id: true, revision: true, createdAt: true, updatedAt: true },
    });
    if (!session) {
      throw new NotFoundException('Chat session not found.');
    }

    const totalMessages = await this.prisma.chatMessage.count({
      where: { sessionId, userId },
    });
    const totalTurns = Math.floor(totalMessages / 2);

    const descMessages = await this.prisma.chatMessage.findMany({
      where: { sessionId, userId },
      orderBy: { sequence: 'desc' },
      skip: (page - 1) * pageSize * 2,
      take: pageSize * 2,
      include: {
        proposals: {
          where: { userId },
          select: {
            expiresAt: true,
            transactionId: true,
          },
        },
      },
    });

    const ascMessages = [...descMessages].reverse();
    const turns: ChatTurnDto[] = [];

    for (let i = 0; i + 1 < ascMessages.length; i += 2) {
      const first = ascMessages[i];
      const second = ascMessages[i + 1];
      if (first.role !== 'USER' || second.role !== 'ASSISTANT') {
        continue;
      }

      const userSummary = parseStoredSummary(first.summary);
      const assistantSummary = parseStoredSummary(second.summary);

      if (assistantSummary.status === 'PENDING') {
        const hasActiveProposal = second.proposals.some(
          p => p.transactionId === null && p.expiresAt.getTime() > now.getTime(),
        );
        if (!hasActiveProposal) {
          assistantSummary.status = 'EXPIRED';
        }
      }

      turns.push({
        revision: Math.ceil(first.sequence / 2),
        user: {
          ...sanitizeChatSummary(userSummary),
          createdAt: first.createdAt.toISOString(),
        },
        assistant: {
          ...sanitizeChatSummary(assistantSummary),
          createdAt: second.createdAt.toISOString(),
        },
      });
    }

    return {
      ...serializeSession(session),
      turns,
      page,
      pageSize,
      total: totalTurns,
    };
  }

  async deleteSession(userId: string, sessionId: string): Promise<void> {
    await this.prisma.$transaction(async database => {
      await assertOwnerActiveUnderLock(database, userId);

      const lockedSessions = await database.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM chat_sessions
        WHERE id = ${sessionId}::uuid AND user_id = ${userId}::uuid
        FOR UPDATE
      `;
      if (!lockedSessions.length) {
        throw new NotFoundException('Chat session not found.');
      }

      // Lock linked proposals in stable ID order before cascading delete.
      await database.$queryRaw<Array<{ id: string }>>`
        SELECT p.id
        FROM expense_chat_proposals p
        INNER JOIN chat_messages m ON m.id = p.message_id AND m.user_id = p.user_id
        WHERE m.session_id = ${sessionId}::uuid AND p.user_id = ${userId}::uuid
        ORDER BY p.id ASC
        FOR UPDATE
      `;

      await database.chatSession.delete({
        where: { id: sessionId },
      });
    });
  }

  async cancelPendingPreview(
    userId: string,
    sessionId: string,
    expectedRevision?: number,
    now: Date = new Date(),
  ): Promise<{ sessionId: string; revision: number }> {
    return this.prisma.$transaction(async database => {
      await assertOwnerActiveUnderLock(database, userId, now);

      const lockedSessions = await database.$queryRaw<
        Array<{ id: string; revision: number }>
      >`
        SELECT id, revision FROM chat_sessions
        WHERE id = ${sessionId}::uuid AND user_id = ${userId}::uuid
        FOR UPDATE
      `;
      const lockedSession = lockedSessions[0];
      if (!lockedSession) {
        throw new NotFoundException('Chat session not found.');
      }
      if (expectedRevision !== undefined && lockedSession.revision !== expectedRevision) {
        throw new StaleSessionException();
      }

      await database.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM expense_chat_proposals
        WHERE user_id = ${userId}::uuid
        ORDER BY id ASC
        FOR UPDATE
      `;

      const priorAssistantMessages = await database.chatMessage.findMany({
        where: {
          sessionId,
          userId,
          role: 'ASSISTANT',
        },
        orderBy: { sequence: 'asc' },
        select: { id: true, summary: true },
      });

      const pendingMessageIds: string[] = [];
      let lastPendingSummary: ChatSummaryV1 | undefined;
      for (const msg of priorAssistantMessages) {
        const parsed = parseStoredSummary(msg.summary);
        if (parsed.status === 'PENDING') {
          pendingMessageIds.push(msg.id);
          lastPendingSummary = parsed;
          await database.chatMessage.update({
            where: { id: msg.id },
            data: {
              summary: summaryToPrismaJson({ ...parsed, status: 'SUPERSEDED' }),
            },
          });
        }
      }

      if (pendingMessageIds.length > 0) {
        await database.expenseChatProposal.deleteMany({
          where: {
            userId,
            messageId: { in: pendingMessageIds },
            transactionId: null,
          },
        });
      }

      const nextRevision = lockedSession.revision + 1;
      const userSequence = 2 * nextRevision - 1;
      const assistantSequence = 2 * nextRevision;

      const userSummary = sanitizeChatSummary({
        version: 1,
        intentKind: lastPendingSummary?.intentKind,
        status: 'CANCELLED',
      });
      const assistantSummary = sanitizeChatSummary({
        version: 1,
        intentKind: lastPendingSummary?.intentKind,
        replyKind: 'notice',
        action: lastPendingSummary?.action,
        status: 'CANCELLED',
      });

      await database.chatMessage.create({
        data: {
          userId,
          sessionId,
          sequence: userSequence,
          role: 'USER',
          summary: summaryToPrismaJson(userSummary),
        },
      });

      await database.chatMessage.create({
        data: {
          userId,
          sessionId,
          sequence: assistantSequence,
          role: 'ASSISTANT',
          summary: summaryToPrismaJson(assistantSummary),
        },
      });

      await database.chatSession.update({
        where: { id: sessionId },
        data: {
          revision: nextRevision,
          updatedAt: now,
        },
      });

      return {
        sessionId,
        revision: nextRevision,
      };
    });
  }

  async assertSessionReady(
    userId: string,
    sessionId: string,
    expectedRevision: number,
  ): Promise<void> {
    const session = await this.prisma.chatSession.findFirst({
      where: { id: sessionId, userId },
      select: { id: true, revision: true },
    });
    if (!session) {
      throw new NotFoundException('Chat session not found.');
    }
    if (session.revision !== expectedRevision) {
      throw new StaleSessionException();
    }
  }

  async publishTurn<TReply>(params: {
    userId: string;
    sessionId: string;
    expectedRevision: number;
    userSummary: ChatSummaryV1;
    assistantSummary: ChatSummaryV1;
    proposals: Array<Prisma.ExpenseChatProposalUncheckedCreateInput & { id: string }>;
    reply: TReply;
    signal?: AbortSignal;
    now?: Date;
  }): Promise<{
    sessionId: string;
    revision: number;
    proposalIds: string[];
    reply: TReply;
  }> {
    const now = params.now ?? new Date();

    return this.prisma.$transaction(async database => {
      if (params.signal?.aborted) {
        throw new StreamAbortedError();
      }

      await assertOwnerActiveUnderLock(database, params.userId, now);

      const lockedSessions = await database.$queryRaw<
        Array<{ id: string; revision: number }>
      >`
        SELECT id, revision FROM chat_sessions
        WHERE id = ${params.sessionId}::uuid AND user_id = ${params.userId}::uuid
        FOR UPDATE
      `;
      const lockedSession = lockedSessions[0];
      if (!lockedSession) {
        throw new NotFoundException('Chat session not found.');
      }
      if (lockedSession.revision !== params.expectedRevision) {
        throw new StaleSessionException();
      }

      if (params.signal?.aborted) {
        throw new StreamAbortedError();
      }

      // Lock existing proposals for this owner in stable ID order to serialize
      // pending-cap checks and superseding with zero deadlocks.
      await database.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM expense_chat_proposals
        WHERE user_id = ${params.userId}::uuid
        ORDER BY id ASC
        FOR UPDATE
      `;

      // Supersede prior unconfirmed previews in this session.
      const priorPendingMessages = await database.chatMessage.findMany({
        where: {
          sessionId: params.sessionId,
          userId: params.userId,
          role: 'ASSISTANT',
        },
        select: { id: true, summary: true },
      });

      const pendingMessageIds: string[] = [];
      for (const msg of priorPendingMessages) {
        const parsed = parseStoredSummary(msg.summary);
        if (parsed.status === 'PENDING') {
          pendingMessageIds.push(msg.id);
          await database.chatMessage.update({
            where: { id: msg.id },
            data: {
              summary: summaryToPrismaJson({ ...parsed, status: 'SUPERSEDED' }),
            },
          });
        }
      }

      if (pendingMessageIds.length > 0) {
        await database.expenseChatProposal.deleteMany({
          where: {
            userId: params.userId,
            messageId: { in: pendingMessageIds },
            transactionId: null,
          },
        });
      }

      // Enforce pending proposal cap including all incoming options.
      if (params.proposals.length > 0) {
        await assertPendingProposalCap(database, params.userId, params.proposals.length);
      }

      const nextRevision = lockedSession.revision + 1;
      const userSequence = 2 * nextRevision - 1;
      const assistantSequence = 2 * nextRevision;

      await database.chatMessage.create({
        data: {
          userId: params.userId,
          sessionId: params.sessionId,
          sequence: userSequence,
          role: 'USER',
          summary: summaryToPrismaJson(params.userSummary),
        },
      });

      const assistantMessage = await database.chatMessage.create({
        data: {
          userId: params.userId,
          sessionId: params.sessionId,
          sequence: assistantSequence,
          role: 'ASSISTANT',
          summary: summaryToPrismaJson(params.assistantSummary),
        },
        select: { id: true },
      });

      const proposalIds: string[] = [];
      for (const proposal of params.proposals) {
        await database.expenseChatProposal.create({
          data: {
            ...proposal,
            userId: params.userId,
            messageId: assistantMessage.id,
          },
        });
        proposalIds.push(proposal.id);
      }

      await database.chatSession.update({
        where: { id: params.sessionId },
        data: {
          revision: nextRevision,
          updatedAt: now,
        },
      });

      if (params.signal?.aborted) {
        throw new StreamAbortedError();
      }

      return {
        sessionId: params.sessionId,
        revision: nextRevision,
        proposalIds,
        reply: params.reply,
      };
    });
  }
}
