import { accountChangesFromMessage } from './account-intent';
import { QueuedChatStepDto } from './chat-message.dto';
import { statedAmountCents, statedOpeningCents } from './expense-amount';
import { IntentKind, ModelExpenseIntent, ModelStepIntent, statedAccountName } from './expense-intent';

const DISALLOWED_BATCH_KINDS = new Set<IntentKind>(['unsupported', 'sign_out', 'sign_in', 'register']);

const FOREIGN_CURRENCY_RE = /\b(?:USD|EUR|GBP)\b|€|£|(?<![Rr])\$\s*\d/i;

const ANAPHORIC_ACCOUNT_RE =
  /\b(?:dali|nela|nele|nessa\s+conta|nesta\s+conta|na\s+mesma(?:\s+conta)?|dela|dele|ali|from\s+it|in\s+it|on\s+it|into\s+it|that\s+account|same\s+account|there)\b/i;

const CLAUSE_SPLIT_RE =
  /\s*(?:;\s*|\.\s+(?=\p{L})|\s+e\s+depois\s+|\s+e\s+em\s+seguida\s+|\s+em\s+seguida\s+|\s+depois\s+|\s+and\s+then\s+|\s+then\s+|,?\s+(?:e|and)?\s*(?=(?:crie|cria|criei|tire|tira|lance|lan[çc]a|registre|registra|paguei|pague|gastei|gaste|recebi|receba|adicione|adiciona|apague|apaga|exclua|exclui|edite|edita|altere|altera|mude|muda|liste|lista|mostre|mostra|esconda|oculte|abra|qual|quanto|quais|create|add|record|spend|spent|pay|paid|receive|received|delete|remove|update|edit|list|show|hide|open|how\s+much|what)\b))/iu;

function normalizeForSubstringCheck(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveClauses(message: string, steps: ModelStepIntent[]): string[] | undefined {
  const splitClauses = message.split(CLAUSE_SPLIT_RE).map(part => part.trim()).filter(Boolean);
  if (splitClauses.length === steps.length) return splitClauses;

  const normalizedMessage = normalizeForSubstringCheck(message);
  const clauses: string[] = [];
  let cursor = 0;
  for (const step of steps) {
    const clause = step.clause?.trim();
    if (!clause) return undefined;

    const normalizedClause = normalizeForSubstringCheck(clause).replace(/[.!?;,]+$/, '').trim();
    if (!normalizedClause) return undefined;

    const start = normalizedMessage.indexOf(normalizedClause, cursor);
    if (start < 0) return undefined;

    clauses.push(clause);
    cursor = start + normalizedClause.length;
  }
  return clauses;
}

function toSingleModelIntent(step: ModelStepIntent | QueuedChatStepDto): ModelExpenseIntent {
  return {
    ...step,
    scope: 'single',
  };
}

function stripNullishStepFields(step: QueuedChatStepDto): QueuedChatStepDto {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(step)) {
    if (value !== undefined && value !== null) {
      clean[key] = value;
    }
  }
  return clean as unknown as QueuedChatStepDto;
}

export function groundChatSteps(
  message: string,
  steps: ModelStepIntent[],
): { kind: 'unsupported' } | { kind: 'steps'; steps: QueuedChatStepDto[] } {
  if (FOREIGN_CURRENCY_RE.test(message) || steps.some(step => DISALLOWED_BATCH_KINDS.has(step.kind))) {
    return { kind: 'unsupported' };
  }

  const clauses = resolveClauses(message, steps);
  if (!clauses) return { kind: 'unsupported' };
  const priorAccountNames: string[] = [];
  const groundedSteps: QueuedChatStepDto[] = [];

  for (let index = 0; index < steps.length; index += 1) {
    const rawStep = steps[index];
    const clause = clauses[index];

    const intent = toSingleModelIntent(rawStep);

    if (rawStep.kind === 'create_account' || rawStep.kind === 'update_account') {
      const accountChanges = accountChangesFromMessage(clause, intent);
      const targetAccountName =
        rawStep.kind === 'update_account'
          ? statedAccountName(clause, rawStep.accountName)
          : accountChanges.accountName;
      const declaredAccount =
        rawStep.kind === 'create_account'
          ? accountChanges.name ?? accountChanges.accountName
          : accountChanges.name ?? targetAccountName;
      if (declaredAccount) {
        priorAccountNames.push(declaredAccount);
      }

      groundedSteps.push(
        stripNullishStepFields({
          kind: rawStep.kind,
          name: accountChanges.name,
          accountName: targetAccountName,
          accountType: accountChanges.accountType,
          color: accountChanges.color,
          openingCents: accountChanges.openingCents,
          targetName: statedAccountName(clause, rawStep.targetName),
        }),
      );
      continue;
    }

    const clauseAmounts = statedAmountCents(clause);
    const amountCents =
      rawStep.amountCents != null && clauseAmounts.includes(rawStep.amountCents)
        ? rawStep.amountCents
        : rawStep.amountCents != null && clauseAmounts.length === 1
          ? clauseAmounts[0]
          : undefined;

    const targetAmountCents =
      rawStep.targetAmountCents != null && clauseAmounts.includes(rawStep.targetAmountCents)
        ? rawStep.targetAmountCents
        : undefined;

    const explicitClauseAccount = statedAccountName(clause, rawStep.accountName);
    let resolvedAccountName = explicitClauseAccount;
    if (!resolvedAccountName && priorAccountNames.length > 0 && ANAPHORIC_ACCOUNT_RE.test(clause)) {
      const matchedPrior = rawStep.accountName
        ? priorAccountNames.find(
            prior => prior.trim().localeCompare(rawStep.accountName!.trim(), 'pt-BR', { sensitivity: 'base' }) === 0,
          )
        : undefined;
      resolvedAccountName = matchedPrior ?? priorAccountNames[priorAccountNames.length - 1];
    }
    if (explicitClauseAccount) {
      priorAccountNames.push(explicitClauseAccount);
    }

    groundedSteps.push(
      stripNullishStepFields({
        kind: rawStep.kind,
        name: rawStep.name ?? undefined,
        amountCents,
        dateText: rawStep.dateText ?? undefined,
        accountName: resolvedAccountName,
        categoryName: rawStep.categoryName ?? undefined,
        transactionType: rawStep.transactionType,
        targetName: rawStep.targetName,
        targetAccount: statedAccountName(clause, rawStep.targetAccount),
        targetDate: rawStep.targetDate,
        targetAmountCents,
        endDate: rawStep.endDate,
      }),
    );
  }

  return { kind: 'steps', steps: groundedSteps };
}

export function mergeAccountReplyIntoQueuedStep(
  message: string,
  pendingStep: QueuedChatStepDto,
  interpreted?: ModelExpenseIntent,
): QueuedChatStepDto {
  const syntheticIntent: ModelExpenseIntent = {
    ...toSingleModelIntent(pendingStep),
    kind: 'create_account',
    name: pendingStep.name ?? interpreted?.name,
    accountName: pendingStep.accountName ?? interpreted?.accountName,
    accountType: pendingStep.accountType ?? interpreted?.accountType,
    color: pendingStep.color ?? interpreted?.color,
    openingCents: pendingStep.openingCents ?? interpreted?.openingCents ?? interpreted?.amountCents ?? undefined,
  };

  const replyChanges = accountChangesFromMessage(message, syntheticIntent);
  const directOpening = statedOpeningCents(message);
  const replyAmount = directOpening.length === 1 ? directOpening[0] : statedAmountCents(message, true)[0];

  return stripNullishStepFields({
    ...pendingStep,
    name: pendingStep.name ?? replyChanges.name,
    accountName: pendingStep.accountName ?? replyChanges.accountName,
    accountType: pendingStep.accountType ?? replyChanges.accountType,
    color: pendingStep.color ?? replyChanges.color,
    openingCents:
      pendingStep.openingCents !== undefined
        ? pendingStep.openingCents
        : replyChanges.openingCents !== undefined
          ? replyChanges.openingCents
          : replyAmount,
  });
}
