import type { Prisma } from '@prisma/client';
import { PrismaService } from 'src/shared/database/prisma.service';
import { BankAccountsService } from '../bank-accounts/bank-accounts.service';
import { categoryLabel, categoryMatchesName } from '../categories/default-categories';
import { calendarFormatter, chatPeriod } from './chat-period';
import type { ModelExpenseIntent } from './expense-intent';

const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
export const money = (value: number) => brl.format(value);
export const notice = (message: string) => ({ kind: 'notice', message } as const);

function result(message: string, rows: { label: string; detail?: string }[] = []) {
  return { kind: 'result', message, rows } as const;
}

export async function readFincheck(
  prisma: PrismaService, accountsService: BankAccountsService, userId: string, timeZone: string, intent: ModelExpenseIntent,
) {
  switch (intent.kind) {
    case 'get_balance':
    case 'list_accounts': {
      const accounts = (await accountsService.findAllByUserId(userId))
        .filter(account => !intent.accountName || account.name.toLowerCase() === intent.accountName.trim().toLowerCase())
        .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
      if (!accounts.length) return notice('No matching accounts.');
      const total = accounts.reduce((sum, account) => sum + Math.round(account.currentBalance * 100), 0);
      return result(`Current balance: ${money(total / 100)}`, accounts.map(account => ({
        label: account.name, detail: `${account.type} · ${money(account.currentBalance)}`,
      })));
    }
    case 'list_categories': {
      const categories = await prisma.category.findMany({
        where: { userId, type: intent.transactionType ?? undefined },
        orderBy: [{ type: 'asc' }, { name: 'asc' }],
      });
      return result(categories.length ? 'Categories' : 'No categories found.', categories.map(category => ({
        label: categoryLabel(category), detail: category.type === 'INCOME' ? 'Income' : 'Expense',
      })));
    }
    case 'view_profile': {
      const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true, email: true } });
      return result('Signed-in profile', [{ label: user.name, detail: user.email }]);
    }
    case 'list_transactions': {
      const period = chatPeriod(intent.dateText, intent.endDate, timeZone);
      if (!period) return notice('Use a valid date, month, or date range.');
      const where: Prisma.TransactionWhereInput = { userId, date: period.where, type: intent.transactionType ?? undefined };
      if (intent.accountName?.trim()) {
        where.bankAccount = { name: { equals: intent.accountName.trim(), mode: 'insensitive' } };
      }
      if (intent.categoryName?.trim()) {
        const categories = await prisma.category.findMany({ where: { userId, type: intent.transactionType ?? undefined } });
        where.categoryId = { in: categories.filter(row => categoryMatchesName(row, intent.categoryName)).map(row => row.id) };
      }
      if (intent.name?.trim()) {
        where.name = { contains: literalSearch(intent.name), mode: 'insensitive' };
      }
      const summarize = (type: 'INCOME' | 'OUTCOME') => prisma.transaction.aggregate({
        where: { AND: [where, { type }] }, _sum: { value: true }, _count: { _all: true },
      });
      const [income, expenses, rows] = await prisma.$transaction([
        summarize('INCOME'),
        summarize('OUTCOME'),
        prisma.transaction.findMany({
          where, take: 20, orderBy: [{ date: 'desc' }, { id: 'asc' }],
          select: { name: true, value: true, type: true, date: true, bankAccount: { select: { name: true } } },
        }),
      ], { isolationLevel: 'RepeatableRead' });
      if (!rows.length) return result(`No matching transactions for ${period.label}.`);
      const format = calendarFormatter(timeZone);
      const count = income._count._all + expenses._count._all;
      const amounts = [
        income._count._all ? `Income ${money(income._sum.value ?? 0)}` : undefined,
        expenses._count._all ? `Expenses ${money(expenses._sum.value ?? 0)}` : undefined,
      ].filter(amount => amount !== undefined);
      const showing = count > rows.length ? ` · Showing ${rows.length} of ${count}` : '';
      return result(`${period.label} · ${amounts.join(' · ')}${showing}`, rows.map(row => ({
        label: row.name, detail: `${format.format(row.date)} · ${row.bankAccount.name} · ${row.type === 'OUTCOME' ? '−' : '+'}${money(row.value)}`,
      })));
    }
  }
}

export function literalSearch(value: string) {
  return value.trim().replace(/[\\%_]/g, '\\$&');
}
