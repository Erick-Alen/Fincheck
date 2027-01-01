import { categoryNameAliases } from '../categories/default-categories';
import { accountChangesFromMessage } from './account-intent';
import { QueuedChatStepDto } from './chat-message.dto';
import { statedAmountCents, statedOpeningCents } from './expense-amount';
import { IntentKind, ModelExpenseIntent, ModelStepIntent, statedAccountName } from './expense-intent';

const DISALLOWED_BATCH_KINDS = new Set<IntentKind>(['unsupported', 'sign_out', 'sign_in', 'register']);

const FOREIGN_CURRENCY_RE = /\b(?:USD|EUR|GBP)\b|€|£|(?<![Rr])\$\s*\d/i;

const ANAPHORIC_ACCOUNT_RE =
  /\b(?:dali|nela|nele|nessa\s+conta|nesta\s+conta|na\s+mesma(?:\s+conta)?|dela|dele|ali|from\s+it|in\s+it|on\s+it|into\s+it|that\s+account|same\s+account|there)\b/i;

const ACTION_LEAD =
  '(?:crie|cria|criei|criar|cadastrei|cadastre|cadastra|anotei|anote|anota|anotar|tirei|tire|tira|tirar|lancei|lance|lan[çc]a|lan[çc]ar|registrei|registre|registra|registrar|paguei|pague|pagar|gastei|gaste|gastar|comprei|compre|comprar|pedi|pe[çc]a|pedir|recebi|receba|receber|ganhei|adicionei|adicione|adiciona|adicionar|apaguei|apague|apaga|apagar|exclu[ií]|exclua|exclui|excluir|removi|remova|remove|remover|editei|edite|edita|editar|alterei|altere|altera|alterar|mudei|mude|muda|mudar|atualizei|atualize|atualiza|renomeei|renomeie|renomeia|liste|listar|mostre|mostrar|exiba|exibe|esconda|esconde|oculte|oculta|abra|abre|abrir|qual|quanto|quais|quantos|quantas|create|created|add|added|record|recorded|log|logged|spend|spent|pay|paid|buy|bought|order|ordered|receive|received|earn|earned|delete|deleted|remove|removed|update|updated|edit|edited|change|changed|rename|renamed|list|show|hide|open|how\\s+much|how\\s+many|what|which)\\b';

const CLAUSE_HAS_ACTION_RE = new RegExp(`\\b${ACTION_LEAD}`, 'iu');

const TEMPORAL_LEAD = '(?:(?:hoje|ontem|anteontem|today|yesterday)\\s+)?';

const CLAUSE_SPLIT_RE = new RegExp(
  `\\s*(?:` +
    `;\\s*` +
    `|(?<!\\b(?:Dr|Dra|Sr|Sra|Av|Prof|Mr|Mrs|Ms|St))\\.\\s+(?=${TEMPORAL_LEAD}${ACTION_LEAD})` +
    `|,\\s+(?:(?:(?:e|and)\\s+)?(?:depois|em\\s+seguida|then)\\s+|(?:e|and)\\s+)?(?=${TEMPORAL_LEAD}${ACTION_LEAD})` +
    `|\\s+(?:(?:(?:e|and)\\s+)?(?:depois|em\\s+seguida|then)|e|and)\\s+(?=${TEMPORAL_LEAD}${ACTION_LEAD})` +
  `)`,
  'iu',
);

const INTER_CLAUSE_GAP_ONLY_RE =
  /^\s*(?:[;,.]\s*)?(?:(?:(?:e|and)\s+)?(?:depois|em\s+seguida|then)|e|and)?\s*(?:[;,.]\s*)?$/iu;

const INTER_CLAUSE_HAS_DELIMITER_RE = /[;,.]|\b(?:e|and|depois|em\s+seguida|then)\b/iu;

const SINGLE_CLAUSE_MODIFIER_AFTER_COMMA_RE =
  /^(?:categoria|category|com|sem|na|no|em|para|por|pelo|pela|de|do|da|dos|das|cor|color|colour|tipo|type|saldo|valor|nome|name|data|date|conta|account|opening|balance|digo|ou\s+seja|isto\s+[ée]|hoje|ontem|anteontem|today|yesterday|with|without|in|on|for|at|from|to|by|cem|cento|duzent[oa]s|trezent[oa]s|quatrocent[oa]s|quinhent[oa]s|seiscent[oa]s|setecent[oa]s|oitocent[oa]s|novecent[oa]s|vinte|trinta|quarenta|cinquenta|cinqüenta|sessenta|setenta|oitenta|noventa|dez|onze|doze|treze|quatorze|catorze|quinze|dezesseis|dezessete|dezoito|dezenove|um|uma|dois|duas|tr[êe]s|quatro|cinco|seis|sete|oito|nove)\b/iu;

const INTERNAL_DELIMITER_RE = /,(?!\d)\s*|\s+\b(?:e|and|depois|em\s+seguida|then)\b\s+/giu;
const EXPENSE_CONTINUATION_RE = /^(?:(?:paguei|paid)\s+(?:R\$\s*)?|show\s+R\$\s*)\d[\d.,]*\s*(?:reais?|BRL)?[.!?]*$/iu;
const ACCOUNT_LEAD = '(?:(?:na|no|em|in|on|from)\\s+(?:[\\p{L}\\p{N}#-]+\\s+){1,5})?';
const ACTION_AT_START_RE = new RegExp(`^${TEMPORAL_LEAD}${ACCOUNT_LEAD}${ACTION_LEAD}`, 'iu');

const STATED_DATE_RE =
  /\b(?:the day before yesterday|hoje|ontem|anteontem|today|yesterday|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{4})?|\d{1,2}\s+de\s+(?:janeiro|fevereiro|março|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?:\s+de\s+\d{4})?|(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}(?:(?:,\s*|\s+)\d{4})?)\b/giu;

function matchSingleStatedDate(stated: string, candidate: string, strictExact = false): string | undefined {
  const lowerCandidate = candidate.trim().toLowerCase();
  if (/^\D+$/.test(stated) || /^\d{4}-\d{2}-\d{2}$/.test(stated)) {
    return !strictExact || stated === lowerCandidate ? stated : undefined;
  }

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(candidate);
  if (!iso) return stated === lowerCandidate ? candidate : undefined;
  const [, year, month, day] = iso;

  const numeric = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/.exec(stated);
  if (numeric) {
    const [, statedDay, statedMonth, statedYear] = numeric;
    return Number(statedDay) === Number(day) && Number(statedMonth) === Number(month) && (!statedYear || statedYear === year)
      ? candidate
      : undefined;
  }

  const date = new Date(`${candidate}T12:00:00Z`);
  if (!Number.isFinite(date.valueOf())) return undefined;
  const formatMonth = (locale: string) => new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' })
    .format(date).toLowerCase();
  const portuguese = `${Number(day)} de ${formatMonth('pt-BR')}`;
  const english = `${formatMonth('en-US')} ${Number(day)}`;
  return [portuguese, `${portuguese} de ${year}`, english, `${english}, ${year}`, `${english} ${year}`].includes(stated)
    ? candidate
    : undefined;
}

export function statedMatchingDate(clause: string, candidate?: string, allowMultiple = false): string | undefined {
  if (!candidate) return undefined;
  const trimmedCandidate = candidate.trim();
  if (!trimmedCandidate) return undefined;

  const dates = [...clause.matchAll(STATED_DATE_RE)].map(([date]) => date.toLowerCase());
  const distinctDates = [...new Set(dates)];

  if (!allowMultiple) {
    if (distinctDates.length !== 1) return undefined;
    return matchSingleStatedDate(distinctDates[0], trimmedCandidate, false);
  }

  if (/^\d{4}-\d{2}$/.test(trimmedCandidate) && locateWordPhrase(clause, trimmedCandidate)) {
    return trimmedCandidate;
  }
  for (const stated of distinctDates) {
    const matched = matchSingleStatedDate(stated, trimmedCandidate, distinctDates.length > 1);
    if (matched) return matched;
  }
  return undefined;
}

export function statedTransactionDate(clause: string, candidate?: string): string | undefined {
  return statedMatchingDate(clause, candidate, false);
}

export function groundTextField(clause: string, candidate?: string): string | undefined {
  const trimmed = candidate?.trim();
  if (!trimmed) return undefined;
  return locateWordPhrase(clause, trimmed) ? trimmed : undefined;
}

export function groundCategoryName(clause: string, candidate?: string): string | undefined {
  const trimmed = candidate?.trim();
  if (!trimmed) return undefined;
  return categoryNameAliases(trimmed).some(alias => locateWordPhrase(clause, alias))
    ? trimmed
    : undefined;
}

function containsMergedSubclause(clause: string): boolean {
  if (/;/.test(clause)) return true;
  if (/(?<!\b(?:Dr|Dra|Sr|Sra|Av|Prof|Mr|Mrs|Ms|St))\.\s+\p{L}/iu.test(clause)) return true;

  for (const match of clause.matchAll(/,(?!\d)\s*/g)) {
    const after = clause.slice(match.index! + match[0].length);
    if (!after) continue;
    if (!SINGLE_CLAUSE_MODIFIER_AFTER_COMMA_RE.test(after)) {
      return true;
    }
  }
  return false;
}

function getStepAnchors(step: ModelStepIntent): string[] {
  const anchors: string[] = [];
  if (step.name?.trim()) anchors.push(step.name.trim());
  if (
    (step.kind === 'update_transaction' ||
      step.kind === 'update_account' ||
      step.kind === 'delete_account') &&
    step.targetName?.trim()
  ) {
    anchors.push(step.targetName.trim());
  }
  if (
    (step.kind === 'create_account' || step.kind === 'update_account' || step.kind === 'delete_account') &&
    step.accountName?.trim()
  ) {
    anchors.push(step.accountName.trim());
  }
  return anchors;
}

export function locateWordPhrase(haystack: string, phrase: string): { start: number; end: number } | undefined {
  const normalized = (value: string) => value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
  const cleanPhrase = phrase.trim();
  if (!cleanPhrase) return undefined;
  const words = cleanPhrase.split(/\s+/).map(w => normalized(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const normHaystack = normalized(haystack);
  const re = new RegExp(`(?:^|[^\\p{L}\\p{N}])(${words.join('\\s+')})(?=$|[^\\p{L}\\p{N}])`, 'u');
  const match = re.exec(normHaystack);
  if (!match) return undefined;
  const leadOffset = match[0].length - match[1].length;
  const start = match.index + leadOffset;
  return { start, end: start + match[1].length };
}

function hasAmbiguousInternalBoundary(clause: string, step: ModelStepIntent): boolean {
  const anchors = getStepAnchors(step);
  for (const delimiter of clause.matchAll(INTERNAL_DELIMITER_RE)) {
    const before = clause.slice(0, delimiter.index);
    const after = clause.slice(delimiter.index + delimiter[0].length);
    if (!CLAUSE_HAS_ACTION_RE.test(before)) continue;

    const anchorsBefore = anchors.some(anchor => locateWordPhrase(before, anchor));
    if (!anchors.length && CLAUSE_HAS_ACTION_RE.test(after) && statedAmountCents(before).length) {
      return true;
    }
    if (ACTION_AT_START_RE.test(after)) {
      // A bare payment or “jantar e show R$ 120” can complete the named expense.
      if (/^\s+(?:e|and)\s+$/iu.test(delimiter[0]) && step.kind === 'create_expense' && anchorsBefore && EXPENSE_CONTINUATION_RE.test(after)) {
        continue;
      }
      return true;
    }
    if (anchorsBefore || !anchors.some(anchor => locateWordPhrase(after, anchor))) continue;

    const accountChanges = accountChangesFromMessage(before, toSingleModelIntent(step));
    if (
      statedAmountCents(before).length ||
      statedOpeningCents(before).length ||
      accountChanges.color ||
      accountChanges.accountType
    ) {
      return true;
    }
  }
  return false;
}

function validatePartition(message: string, clauses: string[], steps: ModelStepIntent[]): boolean {
  if (clauses.length !== steps.length) return false;
  for (let i = 0; i < steps.length; i += 1) {
    const clause = clauses[i];
    const step = steps[i];
    if (!CLAUSE_HAS_ACTION_RE.test(clause)) return false;
    if (containsMergedSubclause(clause)) return false;
    for (const anchor of getStepAnchors(step)) {
      if (statedAccountName(message, anchor) && !statedAccountName(clause, anchor)) {
        return false;
      }
    }
    if (hasAmbiguousInternalBoundary(clause, step)) {
      return false;
    }
  }
  return true;
}

function locateClauseSlice(
  message: string,
  rawClause: string,
  fromIndex: number,
  stripLeadingConjunction: boolean,
): { start: number; end: number } | undefined {
  let trimmed = rawClause.trim().replace(/^[;,.\s]+|[;,.\s]+$/g, '').trim();
  if (stripLeadingConjunction) {
    trimmed = trimmed
      .replace(/^(?:(?:e|and)\s+(?:depois|em\s+seguida|then)|e|and|depois|em\s+seguida|then)\b\s*/iu, '')
      .replace(/^[;,.\s]+/, '')
      .trim();
  }
  if (!trimmed) return undefined;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (!words.length) return undefined;
  const pattern = words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  const slice = message.slice(fromIndex);
  const match = new RegExp(pattern, 'iu').exec(slice);
  if (!match) return undefined;
  return {
    start: fromIndex + match.index,
    end: fromIndex + match.index + match[0].length,
  };
}

function partitionFromModelClauses(
  message: string,
  steps: ModelStepIntent[],
): { status: 'not_applicable' } | { status: 'invalid' } | { status: 'ok'; clauses: string[] } {
  const rawClauses = steps.map(step => step.clause?.trim() ?? '');
  if (rawClauses.some(c => !c)) {
    return { status: 'not_applicable' };
  }
  const normalizedUnique = new Set(rawClauses.map(c => c.toLowerCase()));
  if (normalizedUnique.size < steps.length) {
    return { status: 'not_applicable' };
  }

  const spans: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (let i = 0; i < rawClauses.length; i += 1) {
    const found =
      (i > 0 ? locateClauseSlice(message, rawClauses[i], cursor, true) : undefined) ??
      locateClauseSlice(message, rawClauses[i], cursor, false);
    if (!found) {
      return { status: 'invalid' };
    }
    spans.push(found);
    cursor = found.end;
  }

  if (!/^\s*$/.test(message.slice(0, spans[0].start))) {
    return { status: 'invalid' };
  }
  if (!/^[\s.!?;,]*$/.test(message.slice(spans[spans.length - 1].end))) {
    return { status: 'invalid' };
  }

  for (let i = 0; i < spans.length - 1; i += 1) {
    const gap = message.slice(spans[i].end, spans[i + 1].start);
    if (!INTER_CLAUSE_GAP_ONLY_RE.test(gap) || !INTER_CLAUSE_HAS_DELIMITER_RE.test(gap)) {
      return { status: 'invalid' };
    }
  }

  const clauses = spans.map(span => message.slice(span.start, span.end).trim());
  return validatePartition(message, clauses, steps) ? { status: 'ok', clauses } : { status: 'invalid' };
}

function resolveClauses(message: string, steps: ModelStepIntent[]): string[] | undefined {
  const fromModel = partitionFromModelClauses(message, steps);
  if (fromModel.status === 'ok') {
    return fromModel.clauses;
  }
  if (fromModel.status === 'invalid') {
    return undefined;
  }

  const fallback = message
    .split(CLAUSE_SPLIT_RE)
    .map(part => part.trim())
    .filter(Boolean);
  return validatePartition(message, fallback, steps) ? fallback : undefined;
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

    const isMutatingTransaction =
      rawStep.kind === 'create_expense' ||
      rawStep.kind === 'create_income' ||
      rawStep.kind === 'delete_expense' ||
      rawStep.kind === 'delete_income' ||
      rawStep.kind === 'update_transaction';
    const isDeleteAccount = rawStep.kind === 'delete_account';
    const isTransactionUpdate = rawStep.kind === 'update_transaction';
    const name = rawStep.name ?? undefined;
    const dateText = rawStep.dateText ?? undefined;
    const categoryName = rawStep.categoryName ?? undefined;
    groundedSteps.push(
      stripNullishStepFields({
        kind: rawStep.kind,
        name: isMutatingTransaction || isDeleteAccount ? groundTextField(clause, name) : name,
        amountCents,
        dateText: isMutatingTransaction
          ? statedMatchingDate(clause, dateText, isTransactionUpdate)
          : dateText,
        accountName: resolvedAccountName,
        categoryName: isMutatingTransaction ? groundCategoryName(clause, categoryName) : categoryName,
        transactionType: rawStep.transactionType,
        targetName: isTransactionUpdate
          ? groundTextField(clause, rawStep.targetName)
          : isDeleteAccount
            ? statedAccountName(clause, rawStep.targetName)
            : rawStep.targetName,
        targetAccount: statedAccountName(clause, rawStep.targetAccount),
        targetDate: isTransactionUpdate
          ? statedMatchingDate(clause, rawStep.targetDate, true)
          : rawStep.targetDate,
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
): QueuedChatStepDto {
  if (FOREIGN_CURRENCY_RE.test(message)) return pendingStep;

  const replyChanges = accountChangesFromMessage(message, toSingleModelIntent(pendingStep));
  const directOpening = statedOpeningCents(message);
  const bareOpening = /^(?:-?\d[\d.,]*|zero)[.!]?$/iu.test(message)
    ? statedOpeningCents(`saldo inicial de ${message.replace(/[.!]$/, '')}`)
    : statedAmountCents(message, true);
  const amounts = directOpening.length ? directOpening : bareOpening;
  const openingCents = amounts.length === 1 ? amounts[0] : undefined;
  const explicitName = /^(?:nome(?:\s+da\s+conta)?|name)\s*(?:[:=]\s*|(?:é|is)\s+)/iu.exec(message);
  const nameText = message.slice(explicitName?.[0].length ?? 0).replace(/[.!?]+$/, '').trim();
  const needsName = !pendingStep.name && !pendingStep.accountName;
  const name = needsName && nameText.length <= 120 && /[\p{L}\p{N}]/u.test(nameText) &&
    (explicitName || (!amounts.length && !replyChanges.color && !replyChanges.accountType))
    ? nameText
    : undefined;

  return stripNullishStepFields({
    ...pendingStep,
    name: pendingStep.name ?? name,
    accountType: pendingStep.accountType ?? (name ? undefined : replyChanges.accountType),
    color: pendingStep.color ?? (name ? undefined : replyChanges.color),
    openingCents: pendingStep.openingCents ?? (name ? undefined : openingCents),
  });
}
