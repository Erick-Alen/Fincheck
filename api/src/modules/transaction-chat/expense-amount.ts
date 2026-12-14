function numericCents(value: string, allowZero = false): number | undefined {
  const separators = value.match(/[.,]/g) ?? [];
  const parts = value.split(/[.,]/);
  let normalized = value;
  if (separators.length) {
    const decimal = parts[parts.length - 1];
    const grouped = parts.slice(1).every(part => part.length === 3);
    if (grouped) normalized = parts.join('');
    else if (decimal.length <= 2 && parts.slice(1, -1).every(part => part.length === 3)) {
      normalized = parts.slice(0, -1).join('') + '.' + decimal;
    } else return undefined;
  }
  const cents = Math.round(Number(normalized) * 100);
  return Number.isSafeInteger(cents) && cents >= (allowZero ? 0 : 1) && cents <= 2_147_483_647 ? cents : undefined;
}

export function statedOpeningCents(message: string): number[] {
  const amounts: number[] = [];
  const add = (value: string, negative: boolean) => {
    const cents = numericCents(value, true);
    if (cents !== undefined) amounts.push(negative ? -cents : cents);
  };
  for (const match of message.matchAll(/(-?)R\$\s*(-?)(\d+(?:[.,]\d+)*)(?![\d/]|[.-]\d)/gi)) {
    if (match[1] && match[2]) continue;
    add(match[3], Boolean(match[1] || match[2]));
  }
  for (const match of message.matchAll(/\b(?:saldo(?:\s+inicial)?|opening\s+balance|balance)\s*(?:de|of|para|to)?\s*(-?)(\d+(?:[.,]\d+)*)(?![\d/]|[.-]\d)/gi)) {
    add(match[2], Boolean(match[1]));
  }
  return amounts;
}

export function statedAmountCents(message: string, amountReply = false): number[] {
  const amounts: number[] = [];
  const add = (value: string) => {
    const cents = numericCents(value);
    if (cents !== undefined) amounts.push(cents);
  };
  const number = '(\\d+(?:[.,]\\d+)*)(?![\\d/]|[.-]\\d)';
  for (const match of message.matchAll(new RegExp('R\\$\\s*' + number, 'gi'))) add(match[1]);
  for (const match of message.matchAll(new RegExp(number + '\\s*(?:reais|real|BRL)\\b', 'gi'))) add(match[1]);
  for (const match of message.matchAll(new RegExp('(?:\\b(?:gastei|paguei|recebi|spent|paid|received|foram|era)|\\b(?:valor|amount)\\s*(?:para|to|de|of)?)\\s+' + number, 'gi'))) add(match[1]);
  if (amountReply && /^\s*\d+(?:[.,]\d+)*\s*[.!]?\s*$/.test(message)) add(message.trim().replace(/[.!]$/, ''));
  return amounts;
}
