import { statedOpeningCents } from './expense-amount';
import { ModelExpenseIntent, statedAccountName } from './expense-intent';

const accountTypes = [
  ['CHECKING', /\b(checking|corrente)\b/i],
  ['INVESTMENT', /\b(investments?|investimentos?)\b/i],
  ['CASH', /\b(cash|dinheiro|espécie)\b/i],
] as const;

export function accountChangesFromMessage(message: string, intent: ModelExpenseIntent) {
  const mentionedTypes = accountTypes.filter(([, expression]) => expression.test(message));
  const type = mentionedTypes.length === 1 ? mentionedTypes[0][0] : mentionedTypes.find(([value]) => value === intent.accountType)?.[0];
  const changingType = intent.kind === 'create_account' || /\b(type|tipo)\b|\bconta\s+(?:de\s+)?(?:investimentos?|dinheiro|espécie|corrente)\b|\b(?:checking|investment|cash)\s+account\b/i.test(message);
  const colors = message.match(/#[0-9a-f]{6}\b/gi) ?? [];
  const namedColor = /\b(color|colour|cor)\b/i.test(message) && /\b(red|blue|green|yellow|purple|pink|black|white|orange|gray|grey|vermelh[oa]|azul|verde|amarel[oa]|rox[oa]|rosa|pret[oa]|branc[oa]|laranja|cinza)\b/i.test(message);
  const color = colors.length === 1 ? colors[0] :
    intent.color && (namedColor || colors.some(value => value.toLowerCase() === intent.color.toLowerCase())) ? intent.color : undefined;
  return {
    name: statedAccountName(message, intent.name),
    accountType: changingType ? type : undefined,
    color,
    openingCents: intent.openingCents != null && statedOpeningCents(message).includes(intent.openingCents) ? intent.openingCents : undefined,
    amountCents: undefined,
  };
}
