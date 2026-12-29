import 'dotenv/config';
import { BankAccountType, PrismaClient, TransactionType } from '@prisma/client';
import { defaultCategories } from '../src/modules/categories/default-categories';
import { normalizeEmail } from '../src/shared/email';

interface SeedAccount {
  name: string;
  type: BankAccountType;
  initialBalance: number;
  color: string;
}

interface SeedTransaction {
  accountName: string;
  categoryName: string;
  categoryType: TransactionType;
  name: string;
  value: number;
  type: TransactionType;
  daysAgo: number;
}

const DEMO_ACCOUNTS: SeedAccount[] = [
  { name: 'Nubank', type: 'CHECKING', initialBalance: 4200, color: '#820AD1' },
  { name: 'Carteira', type: 'CASH', initialBalance: 450, color: '#2E7D32' },
  { name: 'AUVP Investimentos', type: 'INVESTMENT', initialBalance: 18500, color: '#1976D2' },
];

const DEMO_TRANSACTIONS: SeedTransaction[] = [
  {
    accountName: 'Nubank',
    categoryName: 'Salary',
    categoryType: 'INCOME',
    name: 'Salário mensal',
    value: 7500,
    type: 'INCOME',
    daysAgo: 20,
  },
  {
    accountName: 'Nubank',
    categoryName: 'Freelance',
    categoryType: 'INCOME',
    name: 'Projeto consultoria',
    value: 1450,
    type: 'INCOME',
    daysAgo: 12,
  },
  {
    accountName: 'Nubank',
    categoryName: 'Home',
    categoryType: 'OUTCOME',
    name: 'Aluguel apartamento',
    value: 2100,
    type: 'OUTCOME',
    daysAgo: 18,
  },
  {
    accountName: 'Nubank',
    categoryName: 'Groceries',
    categoryType: 'OUTCOME',
    name: 'Supermercado do mês',
    value: 685.4,
    type: 'OUTCOME',
    daysAgo: 10,
  },
  {
    accountName: 'Carteira',
    categoryName: 'Food',
    categoryType: 'OUTCOME',
    name: 'Almoço restaurante',
    value: 48.9,
    type: 'OUTCOME',
    daysAgo: 4,
  },
  {
    accountName: 'Carteira',
    categoryName: 'Transport',
    categoryType: 'OUTCOME',
    name: 'Uber centro',
    value: 32.5,
    type: 'OUTCOME',
    daysAgo: 2,
  },
  {
    accountName: 'AUVP Investimentos',
    categoryName: 'Other',
    categoryType: 'INCOME',
    name: 'Dividendos FIIs',
    value: 312.75,
    type: 'INCOME',
    daysAgo: 7,
  },
  {
    accountName: 'AUVP Investimentos',
    categoryName: 'Other',
    categoryType: 'OUTCOME',
    name: 'Taxa custódia',
    value: 19.9,
    type: 'OUTCOME',
    daysAgo: 5,
  },
];

async function main() {
  const emailArg = process.argv[2] ? normalizeEmail(process.argv[2]) : '';
  if (!emailArg) {
    console.error('Usage: npm --prefix api run seed:demo -- <user-email>');
    process.exit(1);
  }

  const prisma = new PrismaClient();
  try {
    const user = await prisma.user.findUnique({
      where: { email: emailArg },
      select: { id: true, email: true, name: true, deletedAt: true, emailVerifiedAt: true },
    });
    if (!user || user.deletedAt !== null) {
      console.error(`Active user not found for email: ${emailArg}`);
      process.exit(1);
    }
    if (!user.emailVerifiedAt) {
      await prisma.user.update({
        where: { id: user.id },
        data: { emailVerifiedAt: new Date() },
      });
    }

    const existingCategories = await prisma.category.findMany({
      where: { userId: user.id },
      select: { id: true, name: true, type: true },
    });
    const categoryKey = (name: string, type: TransactionType) => `${type}:${name.toLowerCase()}`;
    const categoryMap = new Map(existingCategories.map(c => [categoryKey(c.name, c.type), c.id]));

    for (const cat of defaultCategories) {
      const key = categoryKey(cat.name, cat.type);
      if (!categoryMap.has(key)) {
        const created = await prisma.category.create({
          data: { userId: user.id, name: cat.name, icon: cat.icon, type: cat.type },
          select: { id: true },
        });
        categoryMap.set(key, created.id);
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
      select: { name: true, bankAccountId: true, value: true, type: true },
    });
    const txSignature = new Set(
      existingTx.map(t => `${t.bankAccountId}:${t.type}:${t.name.toLowerCase()}:${t.value}`),
    );

    const anchorDay = new Date();
    anchorDay.setUTCHours(12, 0, 0, 0);

    let txCreated = 0;
    for (const item of DEMO_TRANSACTIONS) {
      const bankAccountId = accountMap.get(item.accountName.toLowerCase());
      const categoryId = categoryMap.get(categoryKey(item.categoryName, item.categoryType));
      if (!bankAccountId || !categoryId) continue;

      const sig = `${bankAccountId}:${item.type}:${item.name.toLowerCase()}:${item.value}`;
      if (txSignature.has(sig)) continue;

      const date = new Date(anchorDay.getTime() - item.daysAgo * 24 * 60 * 60 * 1000);
      await prisma.transaction.create({
        data: {
          userId: user.id,
          bankAccountId,
          categoryId,
          name: item.name,
          value: item.value,
          type: item.type,
          date,
        },
      });
      txSignature.add(sig);
      txCreated += 1;
    }

    console.log(
      JSON.stringify({
        user: user.email,
        accountsCreated,
        transactionsCreated: txCreated,
      }),
    );
  } finally {
    await prisma.$disconnect();
  }
}

void main();
