import { ConflictException, Injectable, InternalServerErrorException } from '@nestjs/common';
import type { BankAccount, ExpenseChatAction, ExpenseChatProposal, Prisma, Transaction } from '@prisma/client';
import { PrismaService } from 'src/shared/database/prisma.service';
import { BankAccountsService } from '../bank-accounts/bank-accounts.service';
import { BankAccountType } from '../bank-accounts/entities/BankAccount';
import { categoryLabel, categoryMatchesName } from '../categories/default-categories';
import { TransactionType } from '../transactions/entities/Transaction';
import { TransactionsService } from '../transactions/transactions.service';
import { AccountChange, AccountValues, readActionPayload, TransactionChange, TransactionValues } from './chat-action-payload';
import { calendarFormatter, chatPeriod } from './chat-period';
import { literalSearch, money, notice, readFincheck } from './chat-queries';
import { resolveExpenseDate } from './expense-date';
import type { ModelExpenseIntent } from './expense-intent';
import { ImmediateProposalSink, type ProposalSink } from './proposal-quota';

type Action = Exclude<ExpenseChatAction, 'CREATE_EXPENSE' | 'DELETE_EXPENSE'>;
type PreviewField = { label: string; detail: string };
type ActionProposal = {
  kind: 'action_proposal';
  action: Action;
  proposalId: string;
  message: string;
  fields: PreviewField[];
};

const maxOptions = 5;
const accountLabels = { CHECKING: 'Checking account', CASH: 'Cash', INVESTMENT: 'Investment' };
const uiLabels = {
  show_amounts: 'Show amounts',
  hide_amounts: 'Hide amounts',
  open_filters: 'Open filters',
  sign_out: 'Sign out',
  sign_in: 'Sign out and open sign in',
  register: 'Sign out and open registration',
} as const;

function accountValues(account: BankAccount): AccountValues {
  return { name: account.name, initialBalance: account.initialBalance, type: BankAccountType[account.type], color: account.color };
}

function transactionValues(transaction: Transaction): TransactionValues {
  return {
    name: transaction.name, value: transaction.value, date: transaction.date.toISOString(),
    bankAccountId: transaction.bankAccountId, categoryId: transaction.categoryId, type: TransactionType[transaction.type],
  };
}

function sameValues<T extends object>(left: T, right: T) {
  return Object.keys(left).every(key => left[key] === right[key]);
}

@Injectable()
export class ChatActionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accounts: BankAccountsService,
    private readonly transactions: TransactionsService,
  ) {}

  async prepare(
    userId: string,
    timeZone: string,
    intent: ModelExpenseIntent,
    expiresAt: Date,
    sink: ProposalSink = new ImmediateProposalSink(this.prisma, userId),
  ) {
    switch (intent.kind) {
      case 'list_accounts':
      case 'get_balance':
      case 'list_categories':
      case 'list_transactions':
      case 'view_profile':
        return readFincheck(this.prisma, this.accounts, userId, timeZone, intent);
      case 'show_amounts':
      case 'hide_amounts':
      case 'open_filters':
      case 'sign_out':
      case 'sign_in':
      case 'register':
        return { kind: 'ui_action' as const, action: intent.kind, message: uiLabels[intent.kind] };
      case 'create_account':
      case 'update_account':
      case 'delete_account':
        return this.prepareAccounts(userId, intent.kind, intent, expiresAt, sink);
      case 'create_income':
        return this.prepareIncome(userId, timeZone, intent, expiresAt, sink);
      case 'update_transaction':
      case 'delete_income':
        return this.prepareTransactions(userId, timeZone, intent.kind, intent, expiresAt, sink);
    }
  }

  async apply(proposal: ExpenseChatProposal, database: Prisma.TransactionClient) {
    const { userId, action, payload } = proposal;
    if (action === 'CREATE_ACCOUNT') {
      return (await this.accounts.create(userId, readActionPayload(AccountValues, payload), database)).id;
    }
    if (action === 'UPDATE_ACCOUNT' || action === 'DELETE_ACCOUNT') {
      const change = readActionPayload(AccountChange, payload);
      await database.$queryRaw`SELECT id FROM bank_accounts WHERE id = ${change.id}::uuid AND user_id = ${userId}::uuid FOR UPDATE`;
      const account = await database.bankAccount.findFirst({ where: { id: change.id, userId } });
      if (!account || !sameValues(accountValues(account), change.before)) {
        throw new ConflictException('The account changed. Start a new request.');
      }
      if (action === 'UPDATE_ACCOUNT' && change.next) {
        await this.accounts.update(userId, account.id, change.next, database);
        return account.id;
      }
      if (action === 'DELETE_ACCOUNT' && change.linkedIds) {
        const linked = await database.$queryRaw<{ id: string }[]>`
          SELECT id FROM transactions WHERE bank_account_id = ${account.id}::uuid ORDER BY id FOR UPDATE
        `;
        if (linked.length !== change.linkedIds.length || linked.some((row, index) => row.id !== change.linkedIds[index])) {
          throw new ConflictException('The linked transactions changed. Review the account again.');
        }
        await this.accounts.remove(userId, account.id, database);
        return account.id;
      }
    }
    if (action === 'CREATE_INCOME') {
      const values = readActionPayload(TransactionValues, payload);
      await this.lockTransactionReferences(database, userId, values);
      return (await this.transactions.create(userId, { ...values, date: new Date(values.date) }, database)).id;
    }
    if (action === 'UPDATE_TRANSACTION' || action === 'DELETE_INCOME') {
      const change = readActionPayload(TransactionChange, payload);
      if (action === 'UPDATE_TRANSACTION' && change.next) {
        await this.lockTransactionReferences(database, userId, change.next);
      }
      await database.$queryRaw`SELECT id FROM transactions WHERE id = ${change.id}::uuid AND user_id = ${userId}::uuid FOR UPDATE`;
      const target = await database.transaction.findFirst({ where: { id: change.id, userId } });
      if (!target || !sameValues(transactionValues(target), change.before)) {
        throw new ConflictException('The transaction changed. Start a new request.');
      }
      if (action === 'UPDATE_TRANSACTION' && change.next) {
        await this.transactions.update(userId, target.id, { ...change.next, date: new Date(change.next.date) }, database);
        return target.id;
      }
      if (action === 'DELETE_INCOME' && target.type === 'INCOME') {
        await this.transactions.remove(userId, target.id, { database, expected: { type: 'INCOME' } });
        return target.id;
      }
    }
    throw new InternalServerErrorException('Invalid chat proposal.');
  }

  private async lockTransactionReferences(database: Prisma.TransactionClient, userId: string, values: TransactionValues) {
    const accounts = await database.$queryRaw<{ id: string; name: string }[]>`
      SELECT id, name FROM bank_accounts WHERE id = ${values.bankAccountId}::uuid AND user_id = ${userId}::uuid FOR SHARE
    `;
    if (!accounts.length || (values.bankAccountName && accounts[0].name !== values.bankAccountName)) {
      throw new ConflictException('The account changed. Start a new request.');
    }
    if (values.categoryId) {
      const categories = await database.$queryRaw<{ id: string; name: string }[]>`
        SELECT id, name FROM categories WHERE id = ${values.categoryId}::uuid AND user_id = ${userId}::uuid
          AND type::text = ${values.type} FOR SHARE
      `;
      if (!categories.length || (values.categoryName && categories[0].name !== values.categoryName)) {
        throw new ConflictException('The category changed. Start a new request.');
      }
    }
  }

  private async propose(
    userId: string, action: Action, payload: Prisma.InputJsonObject, expiresAt: Date, message: string, fields: PreviewField[],
    sink: ProposalSink,
  ): Promise<ActionProposal> {
    const { id } = await sink.enqueue({ userId, action, expiresAt, payload });
    return { kind: 'action_proposal', action, proposalId: id, message, fields };
  }

  private async prepareAccounts(
    userId: string, action: 'create_account' | 'update_account' | 'delete_account', intent: ModelExpenseIntent, expiresAt: Date,
    sink: ProposalSink,
  ) {
    const name = intent.name?.trim();
    const openingCents = intent.openingCents ?? intent.amountCents;
    const changes = {
      name: name || undefined,
      initialBalance: openingCents == null ? undefined : openingCents / 100,
      type: intent.accountType ? BankAccountType[intent.accountType] : undefined,
      color: intent.color ?? undefined,
    };
    if (action === 'create_account') {
      const accountName = name || intent.accountName?.trim();
      if (!accountName) return notice('Include a name for the new account.');
      if (changes.initialBalance === undefined) {
        return notice('Include the opening balance for the new account (for example, R$ 0,00).');
      }
      if (!changes.color) {
        return notice('Include a color for the new account (for example, green or #12B886).');
      }
      const initialBalance = changes.initialBalance;
      const color = changes.color;
      if (changes.type) {
        await sink.assertCapacity(1);
        const account = { name: accountName, initialBalance, type: changes.type, color };
        return this.propose(userId, 'CREATE_ACCOUNT', account, expiresAt, 'Review the new account.', this.accountFields(account), sink);
      }
      await sink.assertCapacity(3);
      const options = await Promise.all(
        [BankAccountType.CHECKING, BankAccountType.INVESTMENT, BankAccountType.CASH].map(accountType => {
          const account = { name: accountName, initialBalance, type: accountType, color };
          return this.propose(userId, 'CREATE_ACCOUNT', account, expiresAt, 'Review the new account.', this.accountFields(account), sink);
        }),
      );
      return { kind: 'action_options' as const, message: 'Which account type should I use?', options };
    }

    const targetName = intent.accountName?.trim() || intent.targetName?.trim() || (action === 'delete_account' ? name : undefined);
    if (!targetName) return notice('Include the name of the account you want to change.');
    if (action === 'update_account' && Object.values(changes).every(value => value === undefined)) {
      return notice('Include the new name, account type, opening balance, or color.');
    }
    const matches = await this.prisma.bankAccount.findMany({
      where: { userId, name: { equals: targetName, mode: 'insensitive' } },
      take: maxOptions + 1, orderBy: { id: 'asc' },
    });
    if (!matches.length) return notice('No matching accounts.');
    if (matches.length > maxOptions) return notice('Too many accounts share that name. Pick an account from the dashboard.');
    await sink.assertCapacity(matches.length);
    const options = await Promise.all(matches.map(async account => {
      const before = accountValues(account);
      if (action === 'delete_account') {
        const linked = await this.prisma.transaction.findMany({
          where: { bankAccountId: account.id }, select: { id: true }, orderBy: { id: 'asc' },
        });
        return this.propose(userId, 'DELETE_ACCOUNT', { id: account.id, before: { ...before }, linkedIds: linked.map(row => row.id) },
          expiresAt, 'Deleting this account will also delete its linked transactions.', [
            ...this.accountFields(before), { label: 'Linked transactions', detail: String(linked.length) },
          ], sink);
      }
      const next = { ...before };
      if (changes.name !== undefined) next.name = changes.name;
      if (changes.initialBalance !== undefined) next.initialBalance = changes.initialBalance;
      if (changes.type !== undefined) next.type = changes.type;
      if (changes.color !== undefined) next.color = changes.color;
      return this.propose(userId, 'UPDATE_ACCOUNT', { id: account.id, before: { ...before }, next: { ...next } },
        expiresAt, 'Review the account changes.', [
          { label: 'Current account', detail: `${before.name} · ${accountLabels[before.type]} · ${money(before.initialBalance)}` },
          ...this.accountFields(next),
        ], sink);
    }));
    return this.choose(options);
  }

  private async prepareIncome(userId: string, timeZone: string, intent: ModelExpenseIntent, expiresAt: Date, sink: ProposalSink) {
    const { name, amountCents, dateText } = intent;
    const date = resolveExpenseDate(dateText, timeZone, new Date());
    if (!name?.trim() || !amountCents || !date) {
      return notice('Include the income description, amount in BRL, and a specific date.');
    }
    const accounts = await this.findAccounts(userId, intent.accountName);
    if (!accounts.length) return notice('Choose an existing account for this income or create one first.');
    if (accounts.length > maxOptions) return notice('Include the account name to narrow the selection.');
    const categories = await this.findCategories(userId, TransactionType.INCOME, intent.categoryName);
    if (intent.categoryName?.trim() && !categories.length) return notice('No matching income categories.');
    const choices = categories.length ? categories : [null];
    if (accounts.length * choices.length > maxOptions) return notice('Include the account and income category to narrow the selection.');

    await sink.assertCapacity(accounts.length * choices.length);
    const options = await Promise.all(accounts.flatMap(account => choices.map(category => {
      const values: TransactionValues = {
        name: name.trim(), value: amountCents / 100, date: date.toISOString(), type: TransactionType.INCOME,
        bankAccountId: account.id, categoryId: category?.id ?? null, bankAccountName: account.name,
        categoryName: category?.name,
      };
      const payload = { ...values, categoryName: values.categoryName ?? null };
      return this.propose(userId, 'CREATE_INCOME', payload, expiresAt, 'Review the new income.', this.transactionFields(timeZone, values, category && categoryLabel(category)), sink);
    })));
    return this.choose(options);
  }

  private async prepareTransactions(
    userId: string, timeZone: string, action: 'update_transaction' | 'delete_income', intent: ModelExpenseIntent, expiresAt: Date,
    sink: ProposalSink,
  ) {
    const editing = action === 'update_transaction';
    const name = (editing ? intent.targetName : intent.name)?.trim();
    const dateText = editing ? intent.targetDate : intent.dateText;
    const accountName = (editing ? intent.targetAccount : intent.accountName)?.trim();
    const targetAmount = editing ? intent.targetAmountCents : intent.amountCents;
    if (!name && !dateText && !accountName && !targetAmount) {
      return notice('Include the existing transaction description, date, or account.');
    }
    const period = dateText ? chatPeriod(dateText, undefined, timeZone) : undefined;
    if (dateText && !period?.where) return notice('Include a specific transaction date or month.');
    const where: Prisma.TransactionWhereInput = {
      userId, type: editing ? intent.transactionType ?? undefined : 'INCOME', date: period?.where,
      name: name ? { contains: literalSearch(name), mode: 'insensitive' } : undefined,
      bankAccount: accountName ? { name: { equals: accountName, mode: 'insensitive' } } : undefined,
    };
    if (targetAmount) {
      where.value = { gte: (targetAmount - 0.5) / 100, lt: (targetAmount + 0.5) / 100 };
    }
    if (!editing && intent.categoryName) {
      const categories = await this.findCategories(userId, TransactionType.INCOME, intent.categoryName);
      where.categoryId = { in: categories.map(category => category.id) };
    }
    const matches = await this.prisma.transaction.findMany({
      where, take: maxOptions + 1, orderBy: [{ date: 'desc' }, { id: 'asc' }], include: { bankAccount: true, category: true },
    });
    if (!matches.length) return notice('No matching transactions.');
    if (matches.length > maxOptions) return notice('Several transactions match. Include another detail.');
    if (!editing) {
      await sink.assertCapacity(matches.length);
      const options = await Promise.all(matches.map(target => {
        const before = transactionValues(target);
        return this.propose(userId, 'DELETE_INCOME', { id: target.id, before: { ...before } }, expiresAt, 'Review the income to delete.',
          this.transactionFields(timeZone, { ...before, bankAccountName: target.bankAccount.name }, target.category && categoryLabel(target.category)), sink);
      }));
      return this.choose(options);
    }

    if (!intent.name?.trim() && !intent.amountCents && !intent.dateText && !intent.accountName?.trim() && !intent.categoryName?.trim()) {
      return notice('Include the new description, amount, date, account, or category.');
    }
    const newDate = intent.dateText && resolveExpenseDate(intent.dateText, timeZone, new Date());
    if (intent.dateText && !newDate) return notice('Include a valid new date.');
    const destination = intent.accountName?.trim() ? await this.findAccounts(userId, intent.accountName) : undefined;
    if (destination && destination.length !== 1) return notice('Use a unique destination account name.');
    await sink.assertCapacity(matches.length);
    const options = await Promise.all(matches.map(async target => {
      const before = transactionValues(target);
      const account = destination?.[0] ?? target.bankAccount;
      const categories = intent.categoryName?.trim()
        ? await this.findCategories(userId, before.type, intent.categoryName)
        : [target.category];
      if (categories.length !== 1) return undefined;
      const category = categories[0];
      const next: TransactionValues = {
        ...before, name: intent.name?.trim() || before.name,
        value: intent.amountCents == null ? before.value : intent.amountCents / 100,
        date: newDate ? newDate.toISOString() : before.date, bankAccountId: account.id,
        bankAccountName: account.name, categoryId: category?.id ?? null, categoryName: category?.name ?? null,
      };
      return this.propose(userId, 'UPDATE_TRANSACTION', { id: target.id, before: { ...before }, next: { ...next } },
        expiresAt, 'Review the transaction changes.', [
          { label: 'Current transaction', detail: `${before.name} · ${money(before.value)} · ${calendarFormatter(timeZone).format(target.date)} · ${target.bankAccount.name} · ${target.type === 'INCOME' ? 'Income' : 'Expense'}` },
          ...this.transactionFields(timeZone, next, category && categoryLabel(category)),
        ], sink);
    }));
    const validOptions = options.filter(option => option !== undefined);
    if (!validOptions.length) return notice('Choose a category that matches the transaction type.');
    return this.choose(validOptions);
  }

  private findAccounts(userId: string, name?: string) {
    return this.prisma.bankAccount.findMany({
      where: { userId, name: name?.trim() ? { equals: name.trim(), mode: 'insensitive' } : undefined },
      take: maxOptions + 1, orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  private async findCategories(userId: string, type: TransactionType, name?: string) {
    const categories = await this.prisma.category.findMany({ where: { userId, type }, orderBy: { name: 'asc' } });
    return name?.trim() ? categories.filter(category => categoryMatchesName(category, name)) : categories;
  }

  private choose(options: ActionProposal[]) {
    return options.length === 1 ? options[0] : { kind: 'action_options', message: 'Choose one match to review.', options };
  }

  private accountFields(account: AccountValues) {
    return [
      { label: 'Account', detail: account.name },
      { label: 'Type', detail: accountLabels[account.type] },
      { label: 'Opening balance', detail: money(account.initialBalance) },
      { label: 'Color', detail: account.color },
    ];
  }

  private transactionFields(timeZone: string, values: TransactionValues, category: string | null) {
    return [
      { label: 'Transaction', detail: values.name },
      { label: 'Type', detail: values.type === TransactionType.INCOME ? 'Income' : 'Expense' },
      { label: 'Amount', detail: money(values.value) },
      { label: 'Date', detail: calendarFormatter(timeZone).format(new Date(values.date)) },
      { label: 'Account', detail: values.bankAccountName },
      { label: 'Category', detail: category ?? 'Uncategorized' },
    ];
  }
}
