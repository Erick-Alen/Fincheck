import {
  BadRequestException, ConflictException, HttpException, HttpStatus, Injectable,
  InternalServerErrorException, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException,
} from '@nestjs/common';
import type { ExpenseChatProposal, Prisma } from '@prisma/client';
import { PrismaService } from 'src/shared/database/prisma.service';
import { calendarFormatter } from 'src/shared/dates/local-calendar';
import { TransactionType } from '../transactions/entities/Transaction';
import { TransactionsService } from '../transactions/transactions.service';
import { categoryLabel, categoryMatchesName, defaultCategories } from '../categories/default-categories';
import { ChatDraft, ChatMessageDto, QueuedChatStepDto, StepProgressDto } from './chat-message.dto';
import { resolveExpenseDate } from './expense-date';
import {
  ExpenseIntentExtractor,
  MAX_COMBINED_STEPS,
  ModelExpenseIntent,
  parseChatPlan,
  parseExpenseIntent,
  statedAccountName,
} from './expense-intent';
import { prepareExpenseDeletion } from './prepare-expense-deletion';
import { ChatActionsService } from './chat-actions.service';
import { statedAmountCents } from './expense-amount';
import { accountChangesFromMessage } from './account-intent';
import { groundChatSteps, mergeAccountReplyIntoQueuedStep } from './multi-step-grounding';

const MINUTE = 60_000;
const PROPOSAL_TTL = 15 * MINUTE;
const RECEIPT_TTL = 24 * 60 * MINUTE;
const MESSAGES_PER_MINUTE = 10;
const CANCEL_PHRASE_RE = /^(?:cancel|cancelar|desistir|esquecer|deixa\s+pra\s+l[áa]|n[ãa]o\s+quero\s+mais)[.!]?$/i;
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

function attachQueueMetadata<T extends { kind: string }>(
  reply: T,
  activeStep: QueuedChatStepDto | undefined,
  stepProgress?: StepProgressDto,
  remainingSteps?: QueuedChatStepDto[],
) {
  if (reply.kind === 'unsupported') return reply;
  const pendingAccountStep =
    (reply.kind === 'notice' || reply.kind === 'action_options') && activeStep?.kind === 'create_account'
      ? activeStep
      : undefined;
  const queue = stepProgress && stepProgress.total > 1 ? { stepProgress, remainingSteps: remainingSteps ?? [] } : undefined;
  return pendingAccountStep || queue ? { ...reply, ...queue, ...(pendingAccountStep ? { pendingAccountStep } : {}) } : reply;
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
    private readonly actions: ChatActionsService,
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
    if (input.stepProgress && input.stepProgress.current > input.stepProgress.total) {
      throw new BadRequestException('Invalid stepProgress bounds.');
    }
    if (
      input.stepProgress &&
      input.remainingSteps &&
      input.stepProgress.current + input.remainingSteps.length > input.stepProgress.total
    ) {
      throw new BadRequestException('remainingSteps exceeds stepProgress total.');
    }
    if (input.correction && (!input.draft || input.missingField || input.draft.kind === 'create_income')) {
      throw new BadRequestException('Supply the pending expense draft to correct.');
    }
    if (input.deleteExpenseId) {
      if (message || input.draft || input.missingField || input.queuedStep) {
        throw new BadRequestException('Select the expense separately.');
      }
      const deletionReply = await prepareExpenseDeletion(
        this.prisma,
        userId,
        input.timeZone,
        { expenseId: input.deleteExpenseId },
        new Date(Date.now() + PROPOSAL_TTL),
      );
      return attachQueueMetadata(deletionReply, undefined, input.stepProgress, input.remainingSteps);
    }

    if (message && CANCEL_PHRASE_RE.test(message)) {
      return {
        kind: 'notice' as const,
        message: input.stepProgress && input.stepProgress.total > 1 ? 'Canceled remaining actions.' : 'Canceled.',
      };
    }

    if (input.queuedStep) {
      if (input.draft || input.missingField || input.correction) {
        throw new BadRequestException('Do not combine queuedStep with draft clarifications.');
      }
      let stepToRun = input.queuedStep;
      if (message) {
        if (input.queuedStep.kind !== 'create_account') {
          throw new BadRequestException('queuedStep only accepts a message when completing account details.');
        }
        stepToRun = mergeAccountReplyIntoQueuedStep(message, input.queuedStep);
      }
      const stepReply = await this.prepareGroundedStep(userId, input.timeZone, stepToRun);
      return attachQueueMetadata(stepReply, stepToRun, input.stepProgress, input.remainingSteps);
    }

    let draft: ChatDraft = { ...input.draft };
    if (!message && !(input.draft && (draft.bankAccountId || draft.categoryId))) {
      throw new BadRequestException('Enter a message or select an option.');
    }

    if (message) {
      this.consumeQuota(userId, Date.now());

      const inActiveDraftOrQueue = Boolean(
        input.missingField || input.correction || input.draft || (input.stepProgress && input.stepProgress.total > 1),
      );
      if (!inActiveDraftOrQueue) {
        const plan = await this.interpretPlan(message, input.timeZone);
        if (plan.kind === 'too_many_steps') {
          return {
            kind: 'notice' as const,
            message: `You can combine at most ${MAX_COMBINED_STEPS} actions in one message. Split the request into smaller batches.`,
          };
        }
        if (plan.kind === 'multiple') {
          const grounded = groundChatSteps(message, plan.steps);
          if (grounded.kind === 'unsupported') {
            return { kind: 'unsupported' as const, message: 'Try one request about your accounts, transactions, or dashboard.' };
          }
          const [firstStep, ...restSteps] = grounded.steps;
          const progress: StepProgressDto = { current: 1, total: grounded.steps.length };
          const firstReply = await this.prepareGroundedStep(userId, input.timeZone, firstStep);
          return attachQueueMetadata(firstReply, firstStep, progress, restSteps);
        }
        const singleReply = await this.prepareSingleMessageIntent(userId, input, message, draft, plan.step);
        return attachQueueMetadata(singleReply, undefined, input.stepProgress, input.remainingSteps);
      }

      const intent = await this.interpret(message, input.timeZone, input.missingField, input.draft);
      const reply = await this.prepareSingleMessageIntent(userId, input, message, draft, intent);
      return attachQueueMetadata(reply, undefined, input.stepProgress, input.remainingSteps);
    }

    const draftReply = await this.resolveTransactionDraft(userId, input.timeZone, draft, Boolean(input.stepProgress && input.stepProgress.total > 1));
    return attachQueueMetadata(draftReply, undefined, input.stepProgress, input.remainingSteps);
  }

  private async prepareGroundedStep(userId: string, timeZone: string, step: QueuedChatStepDto) {
    const intent: ModelExpenseIntent = { ...step, scope: 'single' };
    if (step.kind === 'unsupported') {
      return { kind: 'unsupported' as const, message: 'Try one request about your accounts, transactions, or dashboard.' };
    }
    if (step.kind === 'delete_expense') {
      return prepareExpenseDeletion(
        this.prisma,
        userId,
        timeZone,
        {
          draft: {
            name: step.name,
            amountCents: step.amountCents ?? undefined,
            dateText: step.dateText,
            accountName: step.accountName,
            categoryName: step.categoryName,
          },
        },
        new Date(Date.now() + PROPOSAL_TTL),
      );
    }
    if (step.kind !== 'create_expense' && step.kind !== 'create_income') {
      return this.actions.prepare(userId, timeZone, intent, new Date(Date.now() + PROPOSAL_TTL));
    }
    const draft: ChatDraft = {
      ...(step.kind === 'create_income' ? { kind: 'create_income' as const } : {}),
      name: step.name ?? undefined,
      amountCents: step.amountCents ?? undefined,
      dateText: step.dateText ?? undefined,
      accountName: step.accountName ?? undefined,
      categoryName: step.categoryName ?? undefined,
    };
    return this.resolveTransactionDraft(userId, timeZone, draft, true);
  }

  private async prepareSingleMessageIntent(
    userId: string,
    input: ChatMessageDto,
    message: string,
    initialDraft: ChatDraft,
    intent: ModelExpenseIntent,
  ) {
    let draft = initialDraft;
    if (input.missingField && input.draft && intent.kind === (input.draft.kind ?? 'create_expense')) {
      if (input.missingField !== 'name' && input.draft.name) intent.name = undefined;
      if (input.missingField !== 'amountCents' && input.draft.amountCents != null) intent.amountCents = undefined;
      if (input.missingField !== 'dateText' && input.draft.dateText) intent.dateText = undefined;
      if (input.missingField !== 'accountName' && (input.draft.accountName || input.draft.bankAccountId)) intent.accountName = undefined;
      if (input.missingField !== 'categoryName' && (input.draft.categoryName || input.draft.categoryId)) intent.categoryName = undefined;
    }
    const { name, dateText, categoryName } = intent;
    const extractedAccountName = intent.accountName;
    const accountName = statedAccountName(message, extractedAccountName);
    intent.accountName = accountName;
    const statedAmounts = statedAmountCents(message, input.missingField === 'amountCents');
    const amountCents = intent.amountCents && statedAmounts.includes(intent.amountCents)
      ? intent.amountCents
      : intent.amountCents && statedAmounts.length === 1
        ? statedAmounts[0]
        : undefined;
    const kind = input.correction && intent.scope === 'single'
      ? (intent.kind === 'create_expense' || intent.kind === 'update_transaction' ? 'create_expense' : 'unsupported')
      : intent.kind;
    if (kind === 'unsupported') {
      return { kind: 'unsupported' as const, message: 'Try one request about your accounts, transactions, or dashboard.' };
    }
    if (kind === 'delete_expense') {
      return prepareExpenseDeletion(this.prisma, userId, input.timeZone, {
        draft: { name, amountCents, dateText, accountName, categoryName },
      }, new Date(Date.now() + PROPOSAL_TTL));
    }
    if (kind !== 'create_expense' && kind !== 'create_income') {
      if (kind === 'create_account') {
        const accountStep = { kind, ...accountChangesFromMessage(message, intent) };
        const reply = await this.prepareGroundedStep(userId, input.timeZone, accountStep);
        return attachQueueMetadata(reply, accountStep);
      }
      if (kind === 'update_account') {
        Object.assign(intent, accountChangesFromMessage(message, intent));
      }
      return this.actions.prepare(userId, input.timeZone, intent, new Date(Date.now() + PROPOSAL_TTL));
    }
    if (input.draft && (draft.kind ?? 'create_expense') !== kind) draft = {};
    if (kind === 'create_income') draft.kind = kind;
    const sameLabel = (left?: string | null, right?: string | null) => Boolean(left && right &&
      left.trim().localeCompare(right.trim(), 'pt-BR', { sensitivity: 'base' }) === 0);
    const category = categoryName ?? draft.categoryName;
    const nameIsCategory = sameLabel(name, category) || Boolean(name && category && defaultCategories.some(item =>
      categoryMatchesName(item, name) && categoryMatchesName(item, category)));
    const categoryHint = message.replace(/(\d),(?=\d)/g, '$1.').split(/,|\b(?:categoria|category)\b/i).slice(1).join(' ');
    const ambiguousName = input.missingField !== 'name' &&
      (sameLabel(name, extractedAccountName ?? draft.accountName) ||
        (kind === 'create_expense' && nameIsCategory && Boolean(statedAccountName(categoryHint, name))));
    draft.name = ambiguousName ? draft.name : name ?? draft.name;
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
    return this.resolveTransactionDraft(userId, input.timeZone, draft, Boolean(input.stepProgress && input.stepProgress.total > 1));
  }

  private async resolveTransactionDraft(userId: string, timeZone: string, draft: ChatDraft, queued: boolean) {
    const name = draft.name?.trim();
    if (!name) {
      return { kind: 'clarification' as const, draft, field: 'name' as const, message: draft.kind === 'create_income' ? 'What was this income for?' : 'What did you pay for?' };
    }
    if (!draft.amountCents) {
      return { kind: 'clarification' as const, draft, field: 'amountCents' as const, message: draft.kind === 'create_income' ? 'How much did you receive in BRL?' : 'How much did you spend in BRL?' };
    }
    const date = resolveExpenseDate(draft.dateText, timeZone, new Date());
    if (!date) {
      return { kind: 'clarification' as const, draft, field: 'dateText' as const, message: draft.kind === 'create_income' ? 'When did you receive this income?' : 'When was the expense?' };
    }
    const displayDate = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
    draft.dateText = displayDate;
    const isIncome = draft.kind === 'create_income';
    const [accounts, categories] = await Promise.all([
      this.prisma.bankAccount.findMany({ where: { userId }, select: itemFields, orderBy: { name: 'asc' } }),
      this.prisma.category.findMany({
        where: { userId, type: isIncome ? TransactionType.INCOME : TransactionType.OUTCOME }, select: { ...itemFields, icon: true }, orderBy: { name: 'asc' },
      }),
    ]);
    const accountMatches = !queued && !draft.bankAccountId && !draft.accountName && accounts.length === 1
      ? accounts
      : candidates(accounts, draft.bankAccountId, draft.accountName);
    if (accountMatches.length !== 1) {
      return {
        kind: 'clarification' as const, draft, field: 'accountName' as const,
        message: accounts.length ? 'Which account should I use?' : 'Create an account to continue with this expense.',
        options: accountMatches.length ? accountMatches : accounts,
        ...(accounts.length === 0 ? { action: 'create_account' as const } : {}),
      };
    }
    const account = accountMatches[0];
    draft.bankAccountId = account.id;

    if (isIncome && !queued) {
      return this.actions.prepare(userId, timeZone, {
        kind: 'create_income', scope: 'single', name, amountCents: draft.amountCents,
        dateText: displayDate, accountName: account.name, categoryName: draft.categoryName,
      }, new Date(Date.now() + PROPOSAL_TTL));
    }

    const categoryMatches = draft.categoryId
      ? categories.filter(category => category.id === draft.categoryId)
      : categories.filter(category => categoryMatchesName(category, draft.categoryName));
    if (categoryMatches.length !== 1) {
      return {
        kind: 'clarification' as const, draft, field: 'categoryName' as const,
        message: isIncome ? 'Which category fits this income?' : 'Which category fits this expense?',
        options: (categoryMatches.length ? categoryMatches : categories)
          .map(category => ({ id: category.id, name: categoryLabel(category) })),
      };
    }
    const category = categoryMatches[0];
    if (isIncome) {
      return this.actions.prepare(userId, timeZone, {
        kind: 'create_income', scope: 'single', name, amountCents: draft.amountCents,
        dateText: displayDate, accountName: account.name, categoryName: category.name,
      }, new Date(Date.now() + PROPOSAL_TTL));
    }

    const proposal = await this.prisma.expenseChatProposal.create({
      data: {
        userId, name, date, amountCents: draft.amountCents,
        bankAccountId: account.id, bankAccountName: account.name,
        categoryId: category.id, categoryName: category.name,
        expiresAt: new Date(Date.now() + PROPOSAL_TTL),
      },
    });
    return {
      kind: 'proposal' as const,
      action: proposal.action,
      proposalId: proposal.id,
      preview: {
        name, amountCents: draft.amountCents, date: displayDate,
        account: account.name, bankAccountId: account.id,
        category: categoryLabel(category), categoryId: category.id,
      },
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
        throw new NotFoundException('Expense preview not found.');
      }
      const proposal = await database.expenseChatProposal.findUniqueOrThrow({ where: { id: proposalId } });
      const now = new Date();
      if (proposal.transactionId && proposal.receiptExpiresAt > now) {
        return this.receipt(proposal.action, proposal.transactionId);
      }
      if (proposal.expiresAt <= now || proposal.transactionId) {
        throw new ConflictException('The preview expired. Submit the expense again.');
      }

      const transactionId = await this.applyProposal(proposal, database);
      await database.expenseChatProposal.update({
        where: { id: proposalId },
        data: { transactionId, receiptExpiresAt: new Date(now.getTime() + RECEIPT_TTL) },
      });

      return this.receipt(proposal.action, transactionId);
    }).catch((error: unknown) => {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error('Expense confirmation failed');
      throw new InternalServerErrorException('Could not confirm the expense.');
    });
  }

  private async applyProposal(proposal: ExpenseChatProposal, database: Prisma.TransactionClient) {
    if (proposal.action !== 'CREATE_EXPENSE' && proposal.action !== 'DELETE_EXPENSE') {
      return this.actions.apply(proposal, database);
    }
    const { userId, bankAccountId, categoryId, bankAccountName, categoryName } = proposal;
    if (proposal.action === 'DELETE_EXPENSE') {
      if (!proposal.targetId || proposal.targetValue == null) {
        throw new InternalServerErrorException('Invalid expense deletion proposal.');
      }
      await this.transactions.remove(userId, proposal.targetId, {
        database,
        expected: {
          type: TransactionType.OUTCOME, name: proposal.name, date: proposal.date,
          value: proposal.targetValue, bankAccountId, categoryId,
          bankAccount: { name: bankAccountName },
          category: categoryId && categoryName !== null ? { name: categoryName } : undefined,
        },
      });
      return proposal.targetId;
    }

    if (!categoryId || proposal.amountCents == null) {
      throw new InternalServerErrorException('Invalid expense creation proposal.');
    }
    const account = await database.$queryRaw<NamedItem[]>`
      SELECT id, name FROM bank_accounts
      WHERE id = ${bankAccountId}::uuid AND user_id = ${userId}::uuid
      FOR SHARE
    `;
    const category = await database.$queryRaw<NamedItem[]>`
      SELECT id, name FROM categories
      WHERE id = ${categoryId}::uuid AND user_id = ${userId}::uuid AND type = 'OUTCOME'
      FOR SHARE
    `;
    if (account[0]?.name !== bankAccountName || category[0]?.name !== categoryName) {
      throw new ConflictException('The account or category changed. Submit the expense again.');
    }

    const transaction = await this.transactions.create(userId, {
      bankAccountId, categoryId, name: proposal.name, date: proposal.date,
      value: proposal.amountCents / 100, type: TransactionType.OUTCOME,
    }, database);
    return transaction.id;
  }

  private receipt(action: ExpenseChatProposal['action'], id: string) {
    return action.endsWith('_ACCOUNT') ? { action, bankAccountId: id } : { action, transactionId: id };
  }

  private consumeQuota(userId: string, now: number) {
    const quota = this.limits.get(userId);
    if (!quota || quota.until <= now) {
      this.limits.set(userId, { until: now + MINUTE, count: 1 });
      return;
    }
    if (quota.count >= MESSAGES_PER_MINUTE) {
      throw new HttpException('Message limit reached.', HttpStatus.TOO_MANY_REQUESTS);
    }
    quota.count += 1;
  }

  private async interpret(message: string, timeZone: string, missingField?: ChatMessageDto['missingField'], draft?: ChatDraft) {
    try {
      const localDate = calendarFormatter(timeZone).format(new Date());
      return parseExpenseIntent(await this.extractor.extract({ message, missingField, localDate, creationKind: draft?.kind, draft }));
    } catch {
      throw new ServiceUnavailableException('Could not interpret the message. Try again.');
    }
  }

  private async interpretPlan(message: string, timeZone: string) {
    try {
      const localDate = calendarFormatter(timeZone).format(new Date());
      return parseChatPlan(await this.extractor.extract({ message, localDate }));
    } catch {
      throw new ServiceUnavailableException('Could not interpret the message. Try again.');
    }
  }
}
