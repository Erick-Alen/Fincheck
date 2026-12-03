import {
  BadRequestException, ConflictException, HttpException, HttpStatus, Injectable,
  InternalServerErrorException, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from 'src/shared/database/prisma.service';
import { TransactionType } from '../transactions/entities/Transaction';
import { TransactionsService } from '../transactions/transactions.service';
import { ChatDraft, ChatMessageDto } from './chat-message.dto';
import { resolveExpenseDate } from './expense-date';
import { ExpenseIntentExtractor, parseExpenseIntent } from './expense-intent';

const MINUTE = 60_000;
const PROPOSAL_TTL = 15 * MINUTE;
const RECEIPT_TTL = 24 * 60 * MINUTE;
const MESSAGES_PER_MINUTE = 10;
const itemFields = { id: true, name: true } as const;

type NamedItem = { id: string; name: string };

function candidates(items: NamedItem[], id?: string, name?: string): NamedItem[] {
  if (id) {
    return items.filter(item => item.id === id);
  }
  const normalizedName = name?.trim().toLocaleLowerCase('pt-BR');
  return normalizedName
    ? items.filter(item => item.name.trim().toLocaleLowerCase('pt-BR') === normalizedName)
    : [];
}

@Injectable()
export class TransactionChatService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TransactionChatService.name);
  private readonly limits = new Map<string, { until: number; count: number }>();
  private cleanupTimer: ReturnType<typeof setInterval>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly transactions: TransactionsService,
    private readonly extractor: ExpenseIntentExtractor,
  ) {}

  onModuleInit() {
    this.cleanupTimer = setInterval(() => {
      const now = new Date();
      for (const [userId, quota] of this.limits) {
        if (quota.until <= now.getTime()) {
          this.limits.delete(userId);
        }
      }
      this.removeExpired(now).catch(() => this.logger.warn('Expense proposal cleanup failed'));
    }, MINUTE).unref();
  }

  onModuleDestroy() {
    clearInterval(this.cleanupTimer);
  }

  removeExpired(now: Date) {
    return this.prisma.expenseChatProposal.deleteMany({
      where: {
        OR: [
          { transactionId: null, expiresAt: { lte: now } },
          { receiptExpiresAt: { lte: now } },
        ],
      },
    });
  }

  async prepare(userId: string, input: ChatMessageDto) {
    const message = input.message?.trim();
    const draft: ChatDraft = { ...input.draft };
    if (!message && !(input.draft && (draft.bankAccountId || draft.categoryId))) {
      throw new BadRequestException('Informe uma mensagem ou selecione uma opção.');
    }

    if (message) {
      this.consumeQuota(userId, Date.now());
      const { kind, name, amountCents, dateText, accountName, categoryName } = await this.interpret(message, input.missingField);
      if (kind === 'unsupported') {
        return { kind: 'unsupported', message: 'Posso registrar uma despesa por vez.' };
      }
      draft.name = name ?? draft.name;
      draft.amountCents = amountCents ?? draft.amountCents;
      draft.dateText = dateText ?? draft.dateText;
      if (accountName) {
        draft.accountName = accountName;
        delete draft.bankAccountId;
      }
      if (categoryName) {
        draft.categoryName = categoryName;
        delete draft.categoryId;
      }
    }

    const name = draft.name?.trim();
    if (!name) {
      return { kind: 'clarification', draft, field: 'name', message: 'Qual é a descrição da despesa?' };
    }
    if (!draft.amountCents) {
      return { kind: 'clarification', draft, field: 'amountCents', message: 'Qual foi o valor em reais?' };
    }
    const date = resolveExpenseDate(draft.dateText, input.timeZone, new Date());
    if (!date) {
      return { kind: 'clarification', draft, field: 'dateText', message: 'Em que data foi a despesa?' };
    }
    const displayDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: input.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
    draft.dateText = displayDate;
    const [accounts, categories] = await Promise.all([
      this.prisma.bankAccount.findMany({ where: { userId }, select: itemFields, orderBy: { name: 'asc' } }),
      this.prisma.category.findMany({
        where: { userId, type: TransactionType.OUTCOME }, select: itemFields, orderBy: { name: 'asc' },
      }),
    ]);
    const accountMatches = candidates(accounts, draft.bankAccountId, draft.accountName);
    if (accountMatches.length !== 1) {
      return {
        kind: 'clarification', draft, field: 'accountName',
        message: accounts.length ? 'Em qual conta devo registrar a despesa?' : 'Crie uma conta no painel para poder registrar a despesa.',
        options: accountMatches.length ? accountMatches : accounts,
      };
    }
    const account = accountMatches[0];
    draft.bankAccountId = account.id;

    const categoryMatches = candidates(categories, draft.categoryId, draft.categoryName);
    if (categoryMatches.length !== 1) {
      return {
        kind: 'clarification', draft, field: 'categoryName',
        message: 'Qual é a categoria da despesa?', options: categoryMatches.length ? categoryMatches : categories,
      };
    }
    const category = categoryMatches[0];

    const proposal = await this.prisma.expenseChatProposal.create({
      data: {
        userId, name, date, amountCents: draft.amountCents,
        bankAccountId: account.id, bankAccountName: account.name,
        categoryId: category.id, categoryName: category.name,
        expiresAt: new Date(Date.now() + PROPOSAL_TTL),
      },
    });
    return {
      kind: 'proposal',
      proposalId: proposal.id,
      preview: { name, amountCents: draft.amountCents, date: displayDate, account: account.name, category: category.name },
    };
  }

  async confirm(userId: string, proposalId: string) {
    return this.prisma.$transaction(async database => {
      const locked = await database.$queryRaw<{ id: string }[]>`
        SELECT id FROM expense_chat_proposals
        WHERE id = ${proposalId}::uuid AND user_id = ${userId}::uuid
        FOR UPDATE
      `;
      if (!locked.length) {
        throw new NotFoundException('Prévia não encontrada.');
      }
      const proposal = await database.expenseChatProposal.findUniqueOrThrow({ where: { id: proposalId } });
      const now = new Date();
      if (proposal.transactionId && proposal.receiptExpiresAt > now) {
        return { action: 'CREATE_EXPENSE', transactionId: proposal.transactionId };
      }
      if (proposal.expiresAt <= now || proposal.transactionId) {
        throw new ConflictException('A prévia expirou. Prepare a despesa novamente.');
      }

      const account = await database.$queryRaw<NamedItem[]>`
        SELECT id, name FROM bank_accounts
        WHERE id = ${proposal.bankAccountId}::uuid AND user_id = ${userId}::uuid
        FOR SHARE
      `;
      const category = await database.$queryRaw<NamedItem[]>`
        SELECT id, name FROM categories
        WHERE id = ${proposal.categoryId}::uuid AND user_id = ${userId}::uuid
          AND type = 'OUTCOME'
        FOR SHARE
      `;
      if (account[0]?.name !== proposal.bankAccountName || category[0]?.name !== proposal.categoryName) {
        throw new ConflictException('A conta ou categoria mudou. Prepare uma nova prévia.');
      }

      const transaction = await this.transactions.create(userId, {
        bankAccountId: proposal.bankAccountId,
        categoryId: proposal.categoryId,
        name: proposal.name,
        date: proposal.date,
        value: proposal.amountCents / 100,
        type: TransactionType.OUTCOME,
      }, database);
      await database.expenseChatProposal.update({
        where: { id: proposalId },
        data: { transactionId: transaction.id, receiptExpiresAt: new Date(now.getTime() + RECEIPT_TTL) },
      });

      return { action: 'CREATE_EXPENSE', transactionId: transaction.id };
    }).catch((error: unknown) => {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error('Expense confirmation failed');
      throw new InternalServerErrorException('Não foi possível confirmar a despesa.');
    });
  }

  private consumeQuota(userId: string, now: number) {
    const quota = this.limits.get(userId);
    if (!quota || quota.until <= now) {
      this.limits.set(userId, { until: now + MINUTE, count: 1 });
      return;
    }
    if (quota.count >= MESSAGES_PER_MINUTE) {
      throw new HttpException('Limite de mensagens atingido.', HttpStatus.TOO_MANY_REQUESTS);
    }
    quota.count += 1;
  }

  private async interpret(message: string, missingField?: ChatMessageDto['missingField']) {
    try {
      return parseExpenseIntent(await this.extractor.extract({ message, missingField }));
    } catch {
      throw new ServiceUnavailableException('Não consegui interpretar a mensagem. Tente novamente.');
    }
  }
}
