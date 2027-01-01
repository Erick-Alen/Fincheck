import {
  BadRequestException, ConflictException, HttpException, HttpStatus, Injectable,
  InternalServerErrorException, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, Optional, ServiceUnavailableException,
} from '@nestjs/common';
import type { ExpenseChatProposal, Prisma } from '@prisma/client';
import { PrismaService } from 'src/shared/database/prisma.service';
import { calendarFormatter } from 'src/shared/dates/local-calendar';
import type { AuditRequestContext } from 'src/shared/http/request-context';
import { AuditLogService } from '../audit-log/audit-log.service';
import { TransactionType } from '../transactions/entities/Transaction';
import { TransactionsService } from '../transactions/transactions.service';
import { categoryLabel, categoryMatchesName, categoryNameAliases, defaultCategories } from '../categories/default-categories';
import { parsePositiveIntEnv } from './audio-clip';
import { ChatDraft, ChatMessageDto, QueuedChatStepDto, StepProgressDto } from './chat-message.dto';
import { resolveExpenseDate } from './expense-date';
import {
  ExpenseIntentExtractor,
  type IntentKind,
  MAX_COMBINED_STEPS,
  ModelExpenseIntent,
  parseChatPlan,
  parseExpenseIntent,
  statedAccountName,
} from './expense-intent';
import { prepareExpenseDeletion } from './prepare-expense-deletion';
import {
  DeferredProposalSink,
  ImmediateProposalSink,
  PendingProposalLimitException,
  type ProposalSink,
} from './proposal-quota';
import { ChatActionsService } from './chat-actions.service';
import { statedAmountCents } from './expense-amount';
import { accountChangesFromMessage } from './account-intent';
import {
  groundCategoryName,
  groundChatSteps,
  groundTextField,
  locateWordPhrase,
  mergeAccountReplyIntoQueuedStep,
  statedMatchingDate,
  statedTransactionDate,
} from './multi-step-grounding';
import {
  assertOwnerActiveUnderLock,
  CopilotSessionsService,
  StreamAbortedError,
} from './copilot-sessions.service';
import {
  actionToIntentKind,
  type ChatMissingField,
  type ChatReplyKind,
  type ChatSummaryAction,
  type ChatSummaryV1,
  isPreviewReplyKind,
  parseStoredSummary,
  sanitizeChatSummary,
  summaryToPrismaJson,
} from './copilot-summary';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PROPOSAL_TTL = 15 * MINUTE;
const RECEIPT_TTL = 24 * 60 * MINUTE;
const DEFAULT_MESSAGES_PER_MINUTE = 10;
const DEFAULT_MESSAGES_PER_DAY = 200;
const DEFAULT_NON_LLM_ACTIONS_PER_MINUTE = 30;
const CANCEL_PHRASE_RE = /^(?:cancel|cancelar|desistir|esquecer|deixa\s+pra\s+l[áa]|n[ãa]o\s+quero\s+mais)[.!]?$/i;
const itemFields = { id: true, name: true } as const;

type NamedItem = { id: string; name: string };
type RateBucket = { until: number; count: number };

export interface PrepareOptions {
  audit?: AuditRequestContext;
  route?: string;
  signal?: AbortSignal;
  onAdmitted?: () => void | Promise<void>;
  now?: Date;
}

export interface SessionTurnResult<TReply = unknown> {
  sessionId: string;
  revision: number;
  reply: TReply;
  proposalIds?: string[];
}

export function groundUpdateTransactionAmounts(
  message: string,
  intent: Pick<ModelExpenseIntent, 'amountCents' | 'targetAmountCents'>,
): { amountCents: number | undefined; targetAmountCents: number | undefined } {
  const stated = statedAmountCents(message);
  const targetAmountCents =
    intent.targetAmountCents != null && stated.includes(intent.targetAmountCents)
      ? intent.targetAmountCents
      : undefined;

  let amountCents: number | undefined;
  if (intent.amountCents != null) {
    if (stated.includes(intent.amountCents)) {
      const sameAsTarget = targetAmountCents != null && intent.amountCents === targetAmountCents;
      const occurrences = stated.filter(value => value === intent.amountCents).length;
      if (!sameAsTarget || occurrences > 1) {
        amountCents = intent.amountCents;
      }
    } else if (stated.length === 1 && targetAmountCents == null) {
      amountCents = stated[0];
    }
  }

  return { amountCents, targetAmountCents };
}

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

function isAbortError(error: unknown): boolean {
  if (error instanceof StreamAbortedError) return true;
  if (error instanceof Error) {
    return error.name === 'AbortError' || error.name === 'TimeoutError';
  }
  return false;
}

function inferMissingFieldFromReply(reply: Record<string, unknown>): ChatMissingField | undefined {
  if (reply.kind === 'clarification' && typeof reply.field === 'string') {
    return reply.field as ChatMissingField;
  }
  if (reply.kind === 'action_options' && Array.isArray(reply.options)) {
    const first = reply.options[0] as Record<string, unknown> | undefined;
    if (first?.action === 'CREATE_ACCOUNT') {
      return 'accountType';
    }
  }
  if (reply.kind === 'notice' && typeof reply.message === 'string') {
    if (reply.message.includes('Include a name for the new account')) return 'name';
    if (reply.message.includes('Include the opening balance for the new account')) return 'openingCents';
    if (reply.message.includes('Include a color for the new account')) return 'color';
  }
  return undefined;
}

function buildTurnSummaries(
  reply: Record<string, unknown>,
  detectedIntentKind?: IntentKind,
): { userSummary: ChatSummaryV1; assistantSummary: ChatSummaryV1 } {
  const replyKind = typeof reply.kind === 'string' ? (reply.kind as ChatReplyKind) : 'notice';
  let action: ChatSummaryAction | undefined;
  if (typeof reply.action === 'string') {
    action = reply.action as ChatSummaryAction;
  } else if (replyKind === 'action_options' && Array.isArray(reply.options) && reply.options.length > 0) {
    const first = reply.options[0] as Record<string, unknown>;
    if (typeof first.action === 'string') {
      action = first.action as ChatSummaryAction;
    }
  }

  const preview =
    replyKind === 'proposal' && reply.preview && typeof reply.preview === 'object'
      ? (reply.preview as Record<string, unknown>)
      : undefined;
  const draft =
    replyKind === 'clarification' && reply.draft && typeof reply.draft === 'object'
      ? (reply.draft as Record<string, unknown>)
      : undefined;

  const amountCents =
    typeof preview?.amountCents === 'number'
      ? preview.amountCents
      : typeof draft?.amountCents === 'number'
        ? draft.amountCents
        : undefined;

  const localDate =
    typeof preview?.date === 'string'
      ? preview.date
      : typeof draft?.dateText === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(draft.dateText)
        ? draft.dateText
        : undefined;

  const intentKind: IntentKind | undefined =
    detectedIntentKind ??
    actionToIntentKind(action) ??
    (draft?.kind === 'create_income'
      ? 'create_income'
      : replyKind === 'clarification'
        ? 'create_expense'
        : replyKind === 'expense_selection'
          ? 'delete_expense'
          : replyKind === 'unsupported'
            ? 'unsupported'
            : undefined);

  const missingField = inferMissingFieldFromReply(reply);

  const userSummary = sanitizeChatSummary({
    version: 1,
    intentKind,
    amountCents,
    localDate,
    status: 'ANSWERED',
  });

  const assistantSummary = sanitizeChatSummary({
    version: 1,
    intentKind,
    replyKind,
    action,
    missingField,
    amountCents,
    localDate,
    status: isPreviewReplyKind(replyKind) ? 'PENDING' : 'ANSWERED',
  });

  return { userSummary, assistantSummary };
}

@Injectable()
export class TransactionChatService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TransactionChatService.name);
  private readonly limits = new Map<string, RateBucket>();
  private readonly dailyLimits = new Map<string, RateBucket>();
  private readonly nonLlmLimits = new Map<string, RateBucket>();
  private cleanupTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly transactions: TransactionsService,
    private readonly extractor: ExpenseIntentExtractor,
    private readonly actions: ChatActionsService,
    @Optional() private readonly auditLog?: AuditLogService,
    @Optional() private readonly sessions?: CopilotSessionsService,
  ) {}

  onModuleInit() {
    this.cleanupTimer = setInterval(() => {
      const now = new Date();
      for (const [userId, quota] of this.limits) {
        if (quota.until <= now.getTime()) {
          this.limits.delete(userId);
        }
      }
      for (const [userId, quota] of this.dailyLimits) {
        if (quota.until <= now.getTime()) {
          this.dailyLimits.delete(userId);
        }
      }
      for (const [userId, quota] of this.nonLlmLimits) {
        if (quota.until <= now.getTime()) {
          this.nonLlmLimits.delete(userId);
        }
      }
      this.removeExpired(now).catch(() => this.logger.warn('Expense proposal cleanup failed'));
    }, MINUTE).unref();
  }

  onModuleDestroy() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
  }

  resetRateLimits(userId?: string) {
    if (userId) {
      this.limits.delete(userId);
      this.dailyLimits.delete(userId);
      this.nonLlmLimits.delete(userId);
      return;
    }
    this.limits.clear();
    this.dailyLimits.clear();
    this.nonLlmLimits.clear();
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

  async prepare(
    userId: string,
    input: ChatMessageDto,
    audit?: AuditRequestContext,
    options?: PrepareOptions,
  ) {
    const route = options?.route ?? '/transaction-chat/messages';
    const auditCtx = options?.audit ?? audit;
    const now = options?.now ?? new Date();
    const message = input.message?.trim();

    const hasSessionId = input.sessionId !== undefined;
    const hasExpectedRevision = input.expectedRevision !== undefined;
    if (hasSessionId !== hasExpectedRevision) {
      throw new BadRequestException('Supply both sessionId and expectedRevision together.');
    }
    const sessionMode = hasSessionId && hasExpectedRevision;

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
    if (input.deleteExpenseId && (message || input.draft || input.missingField || input.queuedStep)) {
      throw new BadRequestException('Select the expense separately.');
    }
    if (input.queuedStep && (input.draft || input.missingField || input.correction)) {
      throw new BadRequestException('Do not combine queuedStep with draft clarifications.');
    }
    if (input.queuedStep && message && input.queuedStep.kind !== 'create_account') {
      throw new BadRequestException('queuedStep only accepts a message when completing account details.');
    }
    if (
      !input.deleteExpenseId &&
      !input.queuedStep &&
      !message &&
      !(input.draft && (input.draft.bankAccountId || input.draft.categoryId))
    ) {
      throw new BadRequestException('Enter a message or select an option.');
    }

    if (sessionMode) {
      if (!this.sessions) {
        throw new InternalServerErrorException('Chat sessions are unavailable.');
      }
      await this.sessions.assertSessionReady(userId, input.sessionId!, input.expectedRevision!);
    }

    // L6: Meter LLM/draft prepare paths separately from non-LLM queue/delete/cancel actions
    // so queuedStep resumes still succeed when LLM message quota is exhausted.
    const isNonLlmAction = Boolean(
      input.deleteExpenseId || input.queuedStep || (message && CANCEL_PHRASE_RE.test(message)),
    );
    if (isNonLlmAction) {
      this.consumeNonLlmQuota(userId, now.getTime(), auditCtx, route);
    } else {
      this.consumeQuota(userId, now.getTime(), auditCtx, route);
    }

    if (options?.onAdmitted) {
      await options.onAdmitted();
    }

    const sink: ProposalSink = sessionMode
      ? new DeferredProposalSink()
      : new ImmediateProposalSink(this.prisma, userId);

    let detectedIntentKind: IntentKind | undefined;

    try {
      const reply = await this.executePrepare(
        userId,
        input,
        message,
        sessionMode,
        sink,
        now,
        options?.signal,
        kind => {
          detectedIntentKind = kind;
        },
      );

      if (!sessionMode) {
        return reply;
      }

      const deferred = sink as DeferredProposalSink;
      const { userSummary, assistantSummary } = buildTurnSummaries(
        reply as Record<string, unknown>,
        detectedIntentKind,
      );

      const published = await this.sessions!.publishTurn({
        userId,
        sessionId: input.sessionId!,
        expectedRevision: input.expectedRevision!,
        userSummary,
        assistantSummary,
        proposals: deferred.items,
        reply,
        signal: options?.signal,
        now,
      });

      return {
        sessionId: published.sessionId,
        revision: published.revision,
        reply: published.reply,
      };
    } catch (error) {
      if (error instanceof PendingProposalLimitException) {
        this.recordChatRejection(userId, 'pending_proposals_limit', auditCtx, route);
      }
      throw error;
    }
  }

  private async executePrepare(
    userId: string,
    input: ChatMessageDto,
    message: string | undefined,
    sessionMode: boolean,
    sink: ProposalSink,
    now: Date,
    signal: AbortSignal | undefined,
    onIntentKind: (kind: IntentKind) => void,
  ) {
    const expiresAt = new Date(now.getTime() + PROPOSAL_TTL);

    if (input.deleteExpenseId) {
      onIntentKind('delete_expense');
      const deletionReply = await prepareExpenseDeletion(
        this.prisma,
        userId,
        input.timeZone,
        { expenseId: input.deleteExpenseId },
        expiresAt,
        sink,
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
      let stepToRun = input.queuedStep;
      if (message) {
        stepToRun = mergeAccountReplyIntoQueuedStep(message, input.queuedStep);
      }
      onIntentKind(stepToRun.kind);
      const stepReply = await this.prepareGroundedStep(userId, input.timeZone, stepToRun, sessionMode, sink, now);
      return attachQueueMetadata(stepReply, stepToRun, input.stepProgress, input.remainingSteps);
    }

    const draft: ChatDraft = { ...input.draft };

    if (message) {
      const inActiveDraftOrQueue = Boolean(
        input.missingField || input.correction || input.draft || (input.stepProgress && input.stepProgress.total > 1),
      );
      if (!inActiveDraftOrQueue) {
        const plan = await this.interpretPlan(message, input.timeZone, now, signal);
        if (plan.kind === 'too_many_steps') {
          return {
            kind: 'notice' as const,
            message: `You can combine at most ${MAX_COMBINED_STEPS} actions in one message. Split the request into smaller batches.`,
          };
        }
        if (plan.kind === 'multiple') {
          const grounded = groundChatSteps(message, plan.steps);
          if (grounded.kind === 'unsupported') {
            onIntentKind('unsupported');
            return { kind: 'unsupported' as const, message: 'Try one request about your accounts, transactions, or dashboard.' };
          }
          const [firstStep, ...restSteps] = grounded.steps;
          onIntentKind(firstStep.kind);
          const progress: StepProgressDto = { current: 1, total: grounded.steps.length };
          const firstReply = await this.prepareGroundedStep(userId, input.timeZone, firstStep, sessionMode, sink, now);
          return attachQueueMetadata(firstReply, firstStep, progress, restSteps);
        }
        onIntentKind(plan.step.kind);
        const singleReply = await this.prepareSingleMessageIntent(
          userId,
          input,
          message,
          draft,
          plan.step,
          sessionMode,
          sink,
          now,
        );
        return attachQueueMetadata(singleReply, undefined, input.stepProgress, input.remainingSteps);
      }

      const intent = await this.interpret(message, input.timeZone, input.missingField, input.draft, now, signal);
      onIntentKind(intent.kind);
      const reply = await this.prepareSingleMessageIntent(
        userId,
        input,
        message,
        draft,
        intent,
        sessionMode,
        sink,
        now,
      );
      return attachQueueMetadata(reply, undefined, input.stepProgress, input.remainingSteps);
    }

    onIntentKind(draft.kind ?? 'create_expense');
    const draftReply = await this.resolveTransactionDraft(
      userId,
      input.timeZone,
      draft,
      Boolean(input.stepProgress && input.stepProgress.total > 1),
      sessionMode,
      sink,
      now,
    );
    return attachQueueMetadata(draftReply, undefined, input.stepProgress, input.remainingSteps);
  }

  private async prepareGroundedStep(
    userId: string,
    timeZone: string,
    step: QueuedChatStepDto,
    sessionMode: boolean,
    sink: ProposalSink,
    now: Date,
  ) {
    const expiresAt = new Date(now.getTime() + PROPOSAL_TTL);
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
        expiresAt,
        sink,
      );
    }
    if (step.kind !== 'create_expense' && step.kind !== 'create_income') {
      return sessionMode
        ? this.actions.prepare(userId, timeZone, intent, expiresAt, sink)
        : this.actions.prepare(userId, timeZone, intent, expiresAt);
    }
    const draft: ChatDraft = {
      ...(step.kind === 'create_income' ? { kind: 'create_income' as const } : {}),
      name: step.name ?? undefined,
      amountCents: step.amountCents ?? undefined,
      dateText: step.dateText ?? undefined,
      accountName: step.accountName ?? undefined,
      categoryName: step.categoryName ?? undefined,
    };
    return this.resolveTransactionDraft(userId, timeZone, draft, true, sessionMode, sink, now);
  }

  private async prepareSingleMessageIntent(
    userId: string,
    input: ChatMessageDto,
    message: string,
    initialDraft: ChatDraft,
    intent: ModelExpenseIntent,
    sessionMode: boolean,
    sink: ProposalSink,
    now: Date,
  ) {
    const expiresAt = new Date(now.getTime() + PROPOSAL_TTL);
    let draft = initialDraft;
    if (input.missingField && input.draft && intent.kind === (input.draft.kind ?? 'create_expense')) {
      if (input.missingField !== 'name' && input.draft.name) intent.name = undefined;
      if (input.missingField !== 'amountCents' && input.draft.amountCents != null) intent.amountCents = undefined;
      if (input.missingField !== 'dateText' && input.draft.dateText) intent.dateText = undefined;
      if (input.missingField !== 'accountName' && (input.draft.accountName || input.draft.bankAccountId)) intent.accountName = undefined;
      if (input.missingField !== 'categoryName' && (input.draft.categoryName || input.draft.categoryId)) intent.categoryName = undefined;
    }

    const rawName = intent.name;
    const rawDateText = intent.dateText;
    const rawCategoryName = intent.categoryName;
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
      return prepareExpenseDeletion(
        this.prisma,
        userId,
        input.timeZone,
        {
          draft: {
            name: groundTextField(message, rawName),
            amountCents,
            dateText: statedTransactionDate(message, rawDateText),
            accountName,
            categoryName: groundCategoryName(message, rawCategoryName),
          },
        },
        expiresAt,
        sink,
      );
    }
    if (kind !== 'create_expense' && kind !== 'create_income') {
      if (kind === 'create_account') {
        const accountStep = { kind, ...accountChangesFromMessage(message, intent) };
        const reply = await this.prepareGroundedStep(userId, input.timeZone, accountStep, sessionMode, sink, now);
        return attachQueueMetadata(reply, accountStep);
      }
      if (kind === 'update_account') {
        Object.assign(intent, accountChangesFromMessage(message, intent));
      }
      if (kind === 'delete_account') {
        intent.name = groundTextField(message, intent.name);
        intent.targetName = statedAccountName(message, intent.targetName);
      }
      if (kind === 'update_transaction') {
        const groundedAmounts = groundUpdateTransactionAmounts(message, intent);
        intent.amountCents = groundedAmounts.amountCents;
        intent.targetAmountCents = groundedAmounts.targetAmountCents;
        intent.name = groundTextField(message, intent.name);
        intent.dateText = statedMatchingDate(message, intent.dateText, true);
        intent.categoryName = groundCategoryName(message, intent.categoryName);
        intent.targetName = groundTextField(message, intent.targetName);
        intent.targetAccount = statedAccountName(message, intent.targetAccount);
        intent.targetDate = statedMatchingDate(message, intent.targetDate, true);
      }
      if (kind === 'delete_income') {
        intent.amountCents = amountCents;
        intent.name = groundTextField(message, intent.name);
        intent.dateText = statedTransactionDate(message, intent.dateText);
        intent.categoryName = groundCategoryName(message, intent.categoryName);
      }
      return sessionMode
        ? this.actions.prepare(userId, input.timeZone, intent, expiresAt, sink)
        : this.actions.prepare(userId, input.timeZone, intent, expiresAt);
    }

    if (input.draft && (draft.kind ?? 'create_expense') !== kind) draft = {};
    if (kind === 'create_income') draft.kind = kind;

    // S2: In session mode, apply deterministic evidence checks for name, dateText, and categoryName
    // so fabricated extractor values never survive into draft, summary, or proposal.
    const name = sessionMode && rawName
      ? (locateWordPhrase(message, rawName) ? rawName : undefined)
      : rawName;
    const dateText = sessionMode && rawDateText
      ? statedTransactionDate(message, rawDateText)
      : rawDateText;
    const categoryName = sessionMode && rawCategoryName
      ? (categoryNameAliases(rawCategoryName).some(alias => locateWordPhrase(message, alias))
          ? rawCategoryName
          : undefined)
      : rawCategoryName;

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
    return this.resolveTransactionDraft(
      userId,
      input.timeZone,
      draft,
      Boolean(input.stepProgress && input.stepProgress.total > 1),
      sessionMode,
      sink,
      now,
    );
  }

  private async resolveTransactionDraft(
    userId: string,
    timeZone: string,
    draft: ChatDraft,
    queued: boolean,
    sessionMode: boolean,
    sink: ProposalSink,
    now: Date,
  ) {
    const expiresAt = new Date(now.getTime() + PROPOSAL_TTL);
    const name = draft.name?.trim();
    if (!name) {
      return { kind: 'clarification' as const, draft, field: 'name' as const, message: draft.kind === 'create_income' ? 'What was this income for?' : 'What did you pay for?' };
    }
    if (!draft.amountCents) {
      return { kind: 'clarification' as const, draft, field: 'amountCents' as const, message: draft.kind === 'create_income' ? 'How much did you receive in BRL?' : 'How much did you spend in BRL?' };
    }
    const date = resolveExpenseDate(draft.dateText, timeZone, now);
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

    // S2: Never silently auto-select a single account in session mode or queued mode.
    const accountMatches = !sessionMode && !queued && !draft.bankAccountId && !draft.accountName && accounts.length === 1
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

    if (isIncome && !queued && !sessionMode) {
      return this.actions.prepare(userId, timeZone, {
        kind: 'create_income', scope: 'single', name, amountCents: draft.amountCents,
        dateText: displayDate, accountName: account.name, categoryName: draft.categoryName,
      }, expiresAt);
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
      const incomeIntent = {
        kind: 'create_income' as const, scope: 'single' as const, name, amountCents: draft.amountCents,
        dateText: displayDate, accountName: account.name, categoryName: category.name,
      };
      return sessionMode
        ? this.actions.prepare(userId, timeZone, incomeIntent, expiresAt, sink)
        : this.actions.prepare(userId, timeZone, incomeIntent, expiresAt);
    }

    await sink.assertCapacity(1);
    const proposal = await sink.enqueue({
      userId, name, date, amountCents: draft.amountCents,
      bankAccountId: account.id, bankAccountName: account.name,
      categoryId: category.id, categoryName: category.name,
      expiresAt,
    });
    return {
      kind: 'proposal' as const,
      action: 'CREATE_EXPENSE' as const,
      proposalId: proposal.id,
      preview: {
        name, amountCents: draft.amountCents, date: displayDate,
        account: account.name, bankAccountId: account.id,
        category: categoryLabel(category), categoryId: category.id,
      },
    };
  }

  async confirm(userId: string, proposalId: string, now: Date = new Date()) {
    // Resolve linked session before locking so lock order is always owner -> session -> proposals.
    const preLookup = await this.prisma.expenseChatProposal.findFirst({
      where: { id: proposalId, userId },
      select: {
        id: true,
        messageId: true,
        message: { select: { sessionId: true } },
      },
    });
    const linkedSessionId = preLookup?.message?.sessionId ?? null;

    return this.prisma.$transaction(async database => {
      await assertOwnerActiveUnderLock(database, userId, now);

      if (linkedSessionId) {
        const lockedSession = await database.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM chat_sessions
          WHERE id = ${linkedSessionId}::uuid AND user_id = ${userId}::uuid
          FOR UPDATE
        `;
        if (!lockedSession.length) {
          throw new NotFoundException('Expense preview not found.');
        }
      }

      const locked = await database.$queryRaw<{ id: string; message_id: string | null }[]>`
        SELECT id, message_id FROM expense_chat_proposals
        WHERE id = ${proposalId}::uuid AND user_id = ${userId}::uuid
        FOR UPDATE
      `;
      if (!locked.length) {
        throw new NotFoundException('Expense preview not found.');
      }

      const messageId = locked[0].message_id;
      if (messageId) {
        // Lock sibling proposals in stable ID order to serialize competing option confirms.
        await database.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM expense_chat_proposals
          WHERE message_id = ${messageId}::uuid AND user_id = ${userId}::uuid
          ORDER BY id ASC
          FOR UPDATE
        `;
      }

      const proposal = await database.expenseChatProposal.findFirst({
        where: { id: proposalId, userId },
      });
      if (!proposal) {
        throw new NotFoundException('Expense preview not found.');
      }

      if (proposal.transactionId && proposal.receiptExpiresAt && proposal.receiptExpiresAt > now) {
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

      if (proposal.messageId) {
        // Verify linked message still exists and mark its summary CONFIRMED atomically.
        const linkedMessage = await database.chatMessage.findFirst({
          where: { id: proposal.messageId, userId },
          select: { id: true, summary: true },
        });
        if (!linkedMessage) {
          throw new NotFoundException('Expense preview not found.');
        }
        const parsed = parseStoredSummary(linkedMessage.summary);
        await database.chatMessage.update({
          where: { id: linkedMessage.id },
          data: {
            summary: summaryToPrismaJson({ ...parsed, status: 'CONFIRMED' }),
          },
        });

        // Invalidate pending sibling options for the same assistant message.
        await database.expenseChatProposal.deleteMany({
          where: {
            userId,
            messageId: proposal.messageId,
            id: { not: proposal.id },
            transactionId: null,
          },
        });
      }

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

  private consumeQuota(userId: string, now: number, audit?: AuditRequestContext, route = '/transaction-chat/messages') {
    const messagesPerMinute = parsePositiveIntEnv(
      process.env.EXPENSE_CHAT_MESSAGES_PER_MINUTE,
      DEFAULT_MESSAGES_PER_MINUTE,
    );
    const minuteQuota = this.limits.get(userId);
    const activeMinute = minuteQuota && minuteQuota.until > now ? minuteQuota : { until: now + MINUTE, count: 0 };
    if (activeMinute.count >= messagesPerMinute) {
      this.recordChatRejection(userId, 'rate_limited', audit, route);
      throw new HttpException('Message limit reached.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const messagesPerDay = parsePositiveIntEnv(
      process.env.EXPENSE_CHAT_MESSAGES_PER_DAY,
      DEFAULT_MESSAGES_PER_DAY,
    );
    const dayQuota = this.dailyLimits.get(userId);
    const activeDay = dayQuota && dayQuota.until > now ? dayQuota : { until: now + DAY, count: 0 };
    if (activeDay.count >= messagesPerDay) {
      this.recordChatRejection(userId, 'daily_quota', audit, route);
      throw new HttpException('Daily chat message limit reached.', HttpStatus.TOO_MANY_REQUESTS);
    }

    activeMinute.count += 1;
    activeDay.count += 1;
    this.limits.set(userId, activeMinute);
    this.dailyLimits.set(userId, activeDay);
  }

  private consumeNonLlmQuota(userId: string, now: number, audit?: AuditRequestContext, route = '/transaction-chat/messages') {
    const actionsPerMinute = parsePositiveIntEnv(
      process.env.EXPENSE_CHAT_NON_LLM_ACTIONS_PER_MINUTE,
      DEFAULT_NON_LLM_ACTIONS_PER_MINUTE,
    );
    const minuteQuota = this.nonLlmLimits.get(userId);
    const activeMinute = minuteQuota && minuteQuota.until > now ? minuteQuota : { until: now + MINUTE, count: 0 };
    if (activeMinute.count >= actionsPerMinute) {
      this.recordChatRejection(userId, 'rate_limited', audit, route);
      throw new HttpException('Message limit reached.', HttpStatus.TOO_MANY_REQUESTS);
    }
    activeMinute.count += 1;
    this.nonLlmLimits.set(userId, activeMinute);
  }

  private recordChatRejection(
    userId: string,
    reason: string,
    audit?: AuditRequestContext,
    route = '/transaction-chat/messages',
  ) {
    if (!this.auditLog) return;
    void this.auditLog
      .record({
        userId,
        action: 'CHAT_MESSAGE_REJECTED',
        outcome: 'FAILURE',
        resourceType: 'chat_message',
        clientIp: audit?.clientIp,
        userAgent: audit?.userAgent,
        metadata: {
          reason,
          route,
        },
      })
      .catch(() => {});
  }

  private async interpret(
    message: string,
    timeZone: string,
    missingField?: ChatMessageDto['missingField'],
    draft?: ChatDraft,
    now: Date = new Date(),
    signal?: AbortSignal,
  ) {
    try {
      const localDate = calendarFormatter(timeZone).format(now);
      return parseExpenseIntent(
        await this.extractor.extract({
          message,
          missingField,
          localDate,
          creationKind: draft?.kind,
          draft,
          signal,
        }),
      );
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      throw new ServiceUnavailableException('Could not interpret the message. Try again.');
    }
  }

  private async interpretPlan(
    message: string,
    timeZone: string,
    now: Date = new Date(),
    signal?: AbortSignal,
  ) {
    try {
      const localDate = calendarFormatter(timeZone).format(now);
      return parseChatPlan(await this.extractor.extract({ message, localDate, signal }));
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      throw new ServiceUnavailableException('Could not interpret the message. Try again.');
    }
  }
}
