import 'dotenv/config';
import { BankAccountType, PrismaClient, TransactionType } from '@prisma/client';
import { defaultCategories } from '../src/modules/categories/default-categories';
import { normalizeEmail } from '../src/shared/email';

export interface SeedAccount {
  name: string;
  type: BankAccountType;
  initialBalance: number;
  color: string;
}

export interface SeedTransaction {
  accountName: string;
  categoryName: string;
  categoryType: TransactionType;
  name: string;
  value: number;
  type: TransactionType;
  date: Date;
}

export interface SeedBudget {
  categoryName: string;
  monthlyLimit: number;
}

export interface SeedDemoResult {
  user: string;
  emailVerified: boolean;
  categoriesCreated: number;
  accountsCreated: number;
  transactionsCreated: number;
  budgetsCreated: number;
}

export const DEMO_ACCOUNTS: SeedAccount[] = [
  { name: 'Nubank', type: 'CHECKING', initialBalance: 4200, color: '#820AD1' },
  { name: 'Carteira', type: 'CASH', initialBalance: 450, color: '#2E7D32' },
  { name: 'AUVP Investimentos', type: 'INVESTMENT', initialBalance: 18500, color: '#1976D2' },
];

export const DEMO_BUDGETS: SeedBudget[] = [
  { categoryName: 'Home', monthlyLimit: 2600 },
  { categoryName: 'Groceries', monthlyLimit: 1100 },
  { categoryName: 'Food', monthlyLimit: 550 },
  { categoryName: 'Transport', monthlyLimit: 450 },
  { categoryName: 'Entertainment', monthlyLimit: 400 },
  { categoryName: 'Education', monthlyLimit: 500 },
];

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function monthDate(year: number, monthIndex: number, day: number): Date {
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const safeDay = Math.min(Math.max(1, day), daysInMonth);
  return new Date(Date.UTC(year, monthIndex, safeDay, 12, 0, 0, 0));
}

function monthKey(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function buildDemoTransactions(now: Date = new Date()): SeedTransaction[] {
  const transactions: SeedTransaction[] = [];
  const baseYear = now.getUTCFullYear();
  const baseMonth = now.getUTCMonth();

  for (let offset = 11; offset >= 0; offset -= 1) {
    const cursor = new Date(Date.UTC(baseYear, baseMonth - offset, 1, 12, 0, 0, 0));
    const year = cursor.getUTCFullYear();
    const monthIndex = cursor.getUTCMonth();
    const step = 11 - offset; // 0 (oldest) .. 11 (current month)

    const salary = step >= 6 ? 8200 : 7500;
    const dividends = roundMoney(260 + step * 18.5 + (step % 3) * 14.25);
    const rent = step >= 4 ? 2200 : 2100;
    const utilities = roundMoney(245 + (step % 4) * 28.4);
    const groceriesFirst = roundMoney(460 + (step % 5) * 34.5);
    const groceriesSecond = roundMoney(380 + ((step + 2) % 4) * 42.2);
    const foodLunch = roundMoney(240 + (step % 3) * 45);
    const foodDinner = step === 11 ? 390 : roundMoney(165 + (step % 4) * 35);
    const transport = roundMoney(220 + (step % 4) * 38.5);
    const entertainment = step === 11 ? 360 : roundMoney(180 + (step % 3) * 55);
    const education = step % 2 === 0 ? 320 : 290;

    transactions.push(
      {
        accountName: 'Nubank',
        categoryName: 'Salary',
        categoryType: 'INCOME',
        name: 'Salário mensal',
        value: salary,
        type: 'INCOME',
        date: monthDate(year, monthIndex, 5),
      },
      {
        accountName: 'AUVP Investimentos',
        categoryName: 'Other',
        categoryType: 'INCOME',
        name: 'Dividendos FIIs',
        value: dividends,
        type: 'INCOME',
        date: monthDate(year, monthIndex, 15),
      },
      {
        accountName: 'Nubank',
        categoryName: 'Home',
        categoryType: 'OUTCOME',
        name: 'Aluguel apartamento',
        value: rent,
        type: 'OUTCOME',
        date: monthDate(year, monthIndex, 6),
      },
      {
        accountName: 'Nubank',
        categoryName: 'Home',
        categoryType: 'OUTCOME',
        name: 'Energia e internet',
        value: utilities,
        type: 'OUTCOME',
        date: monthDate(year, monthIndex, 12),
      },
      {
        accountName: 'Nubank',
        categoryName: 'Groceries',
        categoryType: 'OUTCOME',
        name: 'Supermercado quinzena 1',
        value: groceriesFirst,
        type: 'OUTCOME',
        date: monthDate(year, monthIndex, 9),
      },
      {
        accountName: 'Nubank',
        categoryName: 'Groceries',
        categoryType: 'OUTCOME',
        name: 'Supermercado quinzena 2',
        value: groceriesSecond,
        type: 'OUTCOME',
        date: monthDate(year, monthIndex, 22),
      },
      {
        accountName: 'Carteira',
        categoryName: 'Food',
        categoryType: 'OUTCOME',
        name: 'Restaurantes e cafés',
        value: foodLunch,
        type: 'OUTCOME',
        date: monthDate(year, monthIndex, 14),
      },
      {
        accountName: 'Carteira',
        categoryName: 'Food',
        categoryType: 'OUTCOME',
        name: 'Jantar e delivery',
        value: foodDinner,
        type: 'OUTCOME',
        date: monthDate(year, monthIndex, 24),
      },
      {
        accountName: 'Carteira',
        categoryName: 'Transport',
        categoryType: 'OUTCOME',
        name: 'Uber e transporte',
        value: transport,
        type: 'OUTCOME',
        date: monthDate(year, monthIndex, 18),
      },
      {
        accountName: 'Nubank',
        categoryName: 'Entertainment',
        categoryType: 'OUTCOME',
        name: 'Streaming e lazer',
        value: entertainment,
        type: 'OUTCOME',
        date: monthDate(year, monthIndex, 20),
      },
      {
        accountName: 'Nubank',
        categoryName: 'Education',
        categoryType: 'OUTCOME',
        name: 'Cursos e livros',
        value: education,
        type: 'OUTCOME',
        date: monthDate(year, monthIndex, 16),
      },
      {
        accountName: 'AUVP Investimentos',
        categoryName: 'Other',
        categoryType: 'OUTCOME',
        name: 'Taxa custódia',
        value: 19.9,
        type: 'OUTCOME',
        date: monthDate(year, monthIndex, 25),
      },
    );

    // Periodic freelance income every other month
    if (step % 2 === 1) {
      transactions.push({
        accountName: 'Nubank',
        categoryName: 'Freelance',
        categoryType: 'INCOME',
        name: 'Projeto consultoria',
        value: roundMoney(1250 + (step % 3) * 350),
        type: 'INCOME',
        date: monthDate(year, monthIndex, 19),
      });
    }

    // Seasonal clothing & travel expenses
    if (step % 3 === 0) {
      transactions.push({
        accountName: 'Nubank',
        categoryName: 'Clothing',
        categoryType: 'OUTCOME',
        name: 'Roupas e calçados',
        value: roundMoney(310 + step * 15),
        type: 'OUTCOME',
        date: monthDate(year, monthIndex, 21),
      });
    }

    if (step === 2 || step === 8) {
      transactions.push({
        accountName: 'Nubank',
        categoryName: 'Travel',
        categoryType: 'OUTCOME',
        name: 'Viagem fim de semana',
        value: step === 2 ? 1280 : 1540,
        type: 'OUTCOME',
        date: monthDate(year, monthIndex, 26),
      });
    }
  }

  return transactions;
}

export async function seedDemoForUser(
  prisma: PrismaClient,
  rawEmail: string,
  now: Date = new Date(),
): Promise<SeedDemoResult> {
  const emailArg = normalizeEmail(rawEmail);
  const user = await prisma.user.findUnique({
    where: { email: emailArg },
    select: { id: true, email: true, name: true, deletedAt: true, emailVerifiedAt: true },
  });
  if (!user || user.deletedAt !== null) {
    throw new Error(`Active user not found for email: ${emailArg}`);
  }

  let emailVerified = false;
  if (!user.emailVerifiedAt) {
    await prisma.user.update({
      where: { id: user.id },
      data: { emailVerifiedAt: now },
    });
    emailVerified = true;
  }

  const existingCategories = await prisma.category.findMany({
    where: { userId: user.id },
    select: { id: true, name: true, type: true },
  });
  const categoryKey = (name: string, type: TransactionType) => `${type}:${name.toLowerCase()}`;
  const categoryMap = new Map(existingCategories.map(c => [categoryKey(c.name, c.type), c.id]));

  let categoriesCreated = 0;
  for (const cat of defaultCategories) {
    const key = categoryKey(cat.name, cat.type);
    if (!categoryMap.has(key)) {
      const created = await prisma.category.create({
        data: { userId: user.id, name: cat.name, icon: cat.icon, type: cat.type },
        select: { id: true },
      });
      categoryMap.set(key, created.id);
      categoriesCreated += 1;
    }
  }

  const existingAccounts = await prisma.bankAccount.findMany({
    where: { userId: user.id },
    select: { id: true, name: true },
  });
  const accountMap = new Map(existingAccounts.map(a => [a.name.toLowerCase(), a.id]));

  let accountsCreated = 0;
  for (const acc of DEMO_ACCOUNTS) {
    if (!accountMap.has(acc.name.toLowerCase())) {
      const created = await prisma.bankAccount.create({
        data: {
          userId: user.id,
          name: acc.name,
          type: acc.type,
          initialBalance: acc.initialBalance,
          color: acc.color,
        },
        select: { id: true },
      });
      accountMap.set(acc.name.toLowerCase(), created.id);
      accountsCreated += 1;
    }
  }

  const existingTx = await prisma.transaction.findMany({
    where: { userId: user.id },
    select: { name: true, bankAccountId: true, value: true, type: true, date: true },
  });
  const txSignature = new Set(
    existingTx.map(
      t => `${t.bankAccountId}:${t.type}:${t.name.toLowerCase()}:${roundMoney(t.value)}:${monthKey(t.date)}`,
    ),
  );

  const demoTransactions = buildDemoTransactions(now);
  let transactionsCreated = 0;
  for (const item of demoTransactions) {
    const bankAccountId = accountMap.get(item.accountName.toLowerCase());
    const categoryId = categoryMap.get(categoryKey(item.categoryName, item.categoryType));
    if (!bankAccountId || !categoryId) continue;

    const sig = `${bankAccountId}:${item.type}:${item.name.toLowerCase()}:${roundMoney(item.value)}:${monthKey(item.date)}`;
    if (txSignature.has(sig)) continue;

    await prisma.transaction.create({
      data: {
        userId: user.id,
        bankAccountId,
        categoryId,
        name: item.name,
        value: item.value,
        type: item.type,
        date: item.date,
      },
    });
    txSignature.add(sig);
    transactionsCreated += 1;
  }

  const existingBudgets = await prisma.categoryBudget.findMany({
    where: { userId: user.id },
    select: { categoryId: true },
  });
  const budgetedCategoryIds = new Set(existingBudgets.map(b => b.categoryId));

  let budgetsCreated = 0;
  for (const budget of DEMO_BUDGETS) {
    const categoryId = categoryMap.get(categoryKey(budget.categoryName, 'OUTCOME'));
    if (!categoryId || budgetedCategoryIds.has(categoryId)) continue;

    await prisma.categoryBudget.create({
      data: {
        userId: user.id,
        categoryId,
        monthlyLimit: budget.monthlyLimit,
      },
    });
    budgetedCategoryIds.add(categoryId);
    budgetsCreated += 1;
  }

  return {
    user: user.email,
    emailVerified,
    categoriesCreated,
    accountsCreated,
    transactionsCreated,
    budgetsCreated,
  };
}

async function main() {
  const emailArg = process.argv[2] ? normalizeEmail(process.argv[2]) : '';
  if (!emailArg) {
    console.error('Usage: npm --prefix api run seed:demo -- <user-email>');
    process.exit(1);
  }

  const prisma = new PrismaClient();
  try {
    const result = await seedDemoForUser(prisma, emailArg);
    console.log(JSON.stringify(result));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void main();
}
