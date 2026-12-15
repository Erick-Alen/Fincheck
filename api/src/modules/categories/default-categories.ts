import { TransactionType } from '@prisma/client';

const { INCOME, OUTCOME } = TransactionType;

const defaults = [
  { name: 'Salary', legacyName: 'Salário', icon: 'salary', type: INCOME },
  { name: 'Freelance', legacyName: 'Freelance', icon: 'freelance', type: INCOME },
  { name: 'Other', legacyName: 'Outro', icon: 'other', type: INCOME },
  { name: 'Home', legacyName: 'Casa', icon: 'home', type: OUTCOME },
  { name: 'Food', legacyName: 'Alimentação', icon: 'food', type: OUTCOME },
  { name: 'Education', legacyName: 'Educação', icon: 'education', type: OUTCOME },
  { name: 'Entertainment', legacyName: 'Lazer', icon: 'fun', type: OUTCOME },
  { name: 'Groceries', legacyName: 'Mercado', icon: 'grocery', type: OUTCOME },
  { name: 'Clothing', legacyName: 'Roupas', icon: 'clothes', type: OUTCOME },
  { name: 'Transport', legacyName: 'Transporte', icon: 'transport', type: OUTCOME },
  { name: 'Travel', legacyName: 'Viagem', icon: 'travel', type: OUTCOME },
  { name: 'Other', legacyName: 'Outro', icon: 'other', type: OUTCOME },
];

export const defaultCategories = defaults.map(({ name, icon, type }) => ({ name, icon, type }));

type CategoryLabel = { name: string; icon: string };

function normalizedName(name: string) {
  return name.trim().normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

function matchingDefault(category: CategoryLabel) {
  const name = normalizedName(category.name);
  return defaults.find(item => item.icon === category.icon
    && (normalizedName(item.name) === name || normalizedName(item.legacyName) === name));
}

export function categoryLabel(category: CategoryLabel) {
  return matchingDefault(category)?.name ?? category.name;
}

export function categoryMatchesName(category: CategoryLabel, input: string) {
  if (!input) {
    return false;
  }
  const name = normalizedName(input);
  const builtin = matchingDefault(category);
  return name === normalizedName(category.name)
    || (builtin !== undefined && [builtin.name, builtin.legacyName].some(alias => normalizedName(alias) === name));
}

export function categoryNameAliases(input: string): string[] {
  const normalized = normalizedName(input);
  const builtin = defaults.find(({ name, legacyName }) =>
    [name, legacyName].some(alias => normalizedName(alias) === normalized),
  );
  return builtin ? [builtin.name, builtin.legacyName] : [input];
}
