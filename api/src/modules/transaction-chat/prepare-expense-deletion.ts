import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/shared/database/prisma.service';
import { categoryLabel, categoryMatchesName } from '../categories/default-categories';
import { resolveExpenseDate } from './expense-date';
import { ExpenseDraft } from './expense-intent';
import { ImmediateProposalSink, type ProposalSink } from './proposal-quota';

const maxChoices = 5;
const formatBrl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const formatCriteria = new Intl.ListFormat('en');

type DeleteSearch = { draft: ExpenseDraft } | { expenseId: string };

export async function prepareExpenseDeletion(
  prisma: PrismaService, userId: string, timeZone: string, search: DeleteSearch, expiresAt: Date,
  sink: ProposalSink = new ImmediateProposalSink(prisma, userId),
) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const where: Prisma.TransactionWhereInput = { userId, type: 'OUTCOME' };
  const criteria: string[] = [];
  let day: string | undefined;

  if ('expenseId' in search) {
    where.id = search.expenseId;
  } else {
    const { amountCents, dateText } = search.draft;
    const name = search.draft.name?.trim();
    const accountName = search.draft.accountName?.trim();
    const categoryName = search.draft.categoryName?.trim();
    if (!name && !amountCents && !dateText?.trim() && !accountName && !categoryName) {
      return { kind: 'notice', message: 'Which expense should I delete? Include its description, amount, or date.' };
    }
    if (dateText?.trim()) {
      const date = resolveExpenseDate(dateText, timeZone, new Date());
      if (!date) {
        return { kind: 'notice', message: 'Include a specific expense date and try again.' };
      }
      day = formatter.format(date);
      // Search a UTC window containing the local day, then check the exact day below.
      const utcMidnight = Date.parse(`${day}T00:00:00Z`);
      where.date = { gte: new Date(utcMidnight - 86_400_000), lt: new Date(utcMidnight + 2 * 86_400_000) };
    }
    if (name) {
      where.name = { contains: name.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' };
      criteria.push(`description “${name}”`);
    }
    if (amountCents) {
      where.value = { gte: (amountCents - 0.5) / 100, lt: (amountCents + 0.5) / 100 };
      criteria.push(`amount ${formatBrl.format(amountCents / 100)}`);
    }
    if (day) {
      criteria.push(`date ${day}`);
    }
    if (accountName) {
      where.bankAccount = { name: { equals: accountName, mode: 'insensitive' } };
      criteria.push(`account “${accountName}”`);
    }
    if (categoryName) {
      const categories = await prisma.category.findMany({ where: { userId, type: 'OUTCOME' } });
      where.categoryId = { in: categories.filter(category => categoryMatchesName(category, categoryName)).map(category => category.id) };
      criteria.push(`category “${categoryName}”`);
    }
  }

  const results = await prisma.transaction.findMany({
    where,
    select: {
      id: true, name: true, date: true, value: true,
      bankAccount: { select: { id: true, name: true } },
      category: { select: { id: true, name: true, icon: true } },
    },
    orderBy: [{ date: 'desc' }, { id: 'asc' }],
    take: day ? undefined : maxChoices + 1,
  });
  const matches = day ? results.filter(expense => formatter.format(expense.date) === day) : results;
  if (!matches.length) {
    const message = criteria.length
      ? `No expense matched ${formatCriteria.format(criteria)}. Check those details or try fewer filters.`
      : 'That expense is no longer available. Try a new search.';
    return { kind: 'notice', message };
  }
  if (matches.length > maxChoices) {
    return { kind: 'notice', message: 'Several expenses match. Include another detail such as the date, amount, or account.' };
  }
  if (matches.length > 1) {
    return {
      kind: 'expense_selection', message: 'Which expense should I delete?',
      options: matches.map(expense => ({
        id: expense.id, name: expense.name, amountCents: Math.round(expense.value * 100),
        date: formatter.format(expense.date), account: expense.bankAccount.name,
      })),
    };
  }

  const expense = matches[0];
  await sink.assertCapacity(1);
  const amountCents = Math.round(expense.value * 100);
  const proposal = await sink.enqueue({
    userId, action: 'DELETE_EXPENSE', targetId: expense.id, targetValue: expense.value,
    name: expense.name, date: expense.date, expiresAt,
    bankAccountId: expense.bankAccount.id, bankAccountName: expense.bankAccount.name,
    categoryId: expense.category?.id, categoryName: expense.category?.name,
  });
  return {
    kind: 'proposal' as const, action: 'DELETE_EXPENSE' as const, proposalId: proposal.id,
    preview: {
      name: expense.name, amountCents, date: formatter.format(expense.date),
      account: expense.bankAccount.name, bankAccountId: expense.bankAccount.id,
      category: expense.category && categoryLabel(expense.category), categoryId: expense.category?.id ?? null,
    },
  };
}
