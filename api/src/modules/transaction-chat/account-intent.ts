import { statedOpeningCents } from './expense-amount';
import { ModelExpenseIntent, statedAccountName } from './expense-intent';

const accountTypes = [
  ['CHECKING', /\b(checking|corrente)\b/i],
  ['INVESTMENT', /\b(investments?|investimentos?)\b/i],
  ['CASH', /\b(cash|dinheiro|esp[ée]cie)\b/i],
] as const;

const paletteColors: readonly [string, RegExp][] = [
  ['#868E96', /\b(gr[ae]y|cinza)\b/i],
  ['#FA5252', /\b(red|vermelh[oa])\b/i],
  ['#E64980', /\b(pink|rosa)\b/i],
  ['#BE4BDB', /\b(magenta|lil[áa]s)\b/i],
  ['#7950F2', /\b(purple|violet|rox[oa]|violeta)\b/i],
  ['#4C6EF5', /\b(indigo|[íi]ndigo|azul[- ]escuro)\b/i],
  ['#228BE6', /\b(blue|azul(?![- ]escuro))\b/i],
  ['#15AABF', /\b(cyan|ciano)\b/i],
  ['#12B886', /\b(teal|turquesa|verde[- ][áa]gua)\b/i],
  ['#40C057', /\b(green|verde(?![- ](?:[áa]gua|claro)))\b/i],
  ['#82C91E', /\b(lime|lima|verde[- ]claro)\b/i],
  ['#FAB005', /\b(yellow|gold|amarel[oa]|dourad[oa])\b/i],
  ['#FD7E14', /\b(orange|laranja)\b/i],
  ['#212529', /\b(black|pret[oa])\b/i],
  ['#FFFFFF', /\b(white|branc[oa])\b/i],
];

const trailingLowerColor = /\s+(?:gr[ae]y|cinza|red|vermelh[oa]|pink|rosa|magenta|lil[áa]s|purple|violet|rox[oa]|violeta|indigo|[íi]ndigo|blue|azul|cyan|ciano|teal|turquesa|green|verde|lime|lima|yellow|gold|amarel[oa]|dourad[oa]|orange|laranja|black|pret[oa]|white|branc[oa])$/u;

export function accountChangesFromMessage(message: string, intent: ModelExpenseIntent) {
  const hasColorKeyword = /\b(color|colour|cor)\b/i.test(message);
  const stripTrailingColor = (value?: string) =>
    intent.kind === 'create_account' && !hasColorKeyword && value
      ? value.replace(trailingLowerColor, '').trim() || value
      : value;
  const name = stripTrailingColor(statedAccountName(message, intent.name));
  const accountName = stripTrailingColor(statedAccountName(message, intent.accountName));
  const accountLabel = name ?? accountName;
  const mentionedTypes = accountTypes.filter(([, expression]) => expression.test(message));
  const type = mentionedTypes.length === 1 ? mentionedTypes[0][0] : mentionedTypes.find(([value]) => value === intent.accountType)?.[0];
  const changingType = intent.kind === 'create_account' || /\b(type|tipo)\b|\bconta\s+(?:de\s+)?(?:investimentos?|dinheiro|esp[ée]cie|corrente)\b|\b(?:checking|investment|cash)\s+account\b/i.test(message);
  const colors = message.match(/#[0-9a-f]{6}\b/gi) ?? [];
  const colorSearchText = accountLabel
    ? message.replace(new RegExp(accountLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ')
    : message;
  const matchedPalette = (hasColorKeyword || intent.kind === 'create_account')
    ? paletteColors.filter(([, expression]) => expression.test(hasColorKeyword ? message : colorSearchText))
    : [];
  const color = colors.length === 1
    ? colors[0]
    : matchedPalette.length === 1
      ? matchedPalette[0][0]
      : intent.color && (matchedPalette.length > 1 || colors.some(value => value.toLowerCase() === intent.color!.toLowerCase()))
        ? intent.color
        : undefined;
  const statedOpening = statedOpeningCents(message);
  const candidateOpening = intent.openingCents ?? intent.amountCents;
  const hasExplicitOpening = /\b(?:(?:saldo|valor)(?:\s+inicial)?|opening\s+balance)\b/i.test(message);
  const openingCents = candidateOpening != null && statedOpening.includes(candidateOpening)
    ? candidateOpening
    : statedOpening.length === 1 && (candidateOpening != null || (intent.kind === 'create_account' && hasExplicitOpening))
      ? statedOpening[0]
      : undefined;
  return {
    name,
    ...(intent.kind === 'create_account' ? { accountName } : {}),
    accountType: changingType ? type : undefined,
    color,
    openingCents,
    amountCents: undefined,
  };
}
