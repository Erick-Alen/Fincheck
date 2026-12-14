const UNITS: Record<string, number> = {
  um: 1, uma: 1, dois: 2, duas: 2, tres: 3, 'três': 3, quatro: 4, cinco: 5,
  seis: 6, sete: 7, oito: 8, nove: 9,
};
const TEENS: Record<string, number> = {
  dez: 10, onze: 11, doze: 12, treze: 13, quatorze: 14, catorze: 14, quinze: 15,
  dezesseis: 16, dezessete: 17, dezoito: 18, dezenove: 19,
};
const TENS: Record<string, number> = {
  vinte: 20, trinta: 30, quarenta: 40, cinquenta: 50, 'cinqüenta': 50,
  sessenta: 60, setenta: 70, oitenta: 80, noventa: 90,
};
const HUNDREDS: Record<string, number> = {
  cem: 100, cento: 100, duzentos: 200, duzentas: 200, trezentos: 300, trezentas: 300,
  quatrocentos: 400, quatrocentas: 400, quinhentos: 500, quinhentas: 500,
  seiscentos: 600, seiscentas: 600, setecentos: 700, setecentas: 700,
  oitocentos: 800, oitocentas: 800, novecentos: 900, novecentas: 900,
};

const WORD_NAMES = [...Object.keys(HUNDREDS), ...Object.keys(TENS), ...Object.keys(TEENS), ...Object.keys(UNITS), 'mil'];
const NUM_TOKEN = `(?:\\d+|(?<![\\p{L}])(?:${WORD_NAMES.join('|')})(?![\\p{L}]))`;
const SPOKEN_SEQ = `(?<![\\d.,])(${NUM_TOKEN}(?:\\s+(?:e\\s+)?${NUM_TOKEN})*)(?![\\d/]|[.,]\\d)`;
const DECIMAL_NUM = '(?<![\\d.,])(\\d+(?:[.,]\\d+)*)(?![\\d/]|[.-]\\d)';
const VERB_PREFIX = '(?:\\b(?:gastei|paguei|recebi|spent|paid|received|foram|foi|era)|\\b(?:(?:saldo|valor)(?:\\s+inicial)?|opening\\s+balance|amount)\\s*(?:para|to|de|of)?)';
const MIL_COMMA_HUNDREDS = /\bmil,(?=\s*(?:cem|cento|duzent[oa]s|trezent[oa]s|quatrocent[oa]s|quinhent[oa]s|seiscent[oa]s|setecent[oa]s|oitocent[oa]s|novecent[oa]s|\d{3})\b)/gi;

type NumStage = 'start' | 'hundreds' | 'cem' | 'tens' | 'sub20' | 'scale' | 'digits';

function classifyToken(raw: string): { value: number; kind: Exclude<NumStage, 'start'> } | undefined {
  const token = raw.toLocaleLowerCase('pt-BR');
  if ( token === 'mil') return { value: 1000, kind: 'scale' };
  if (token === 'cem') return { value: 100, kind: 'cem' };
  if (token in HUNDREDS) return { value: HUNDREDS[token], kind: 'hundreds' };
  if (token in TENS) return { value: TENS[token], kind: 'tens' };
  if (token in TEENS) return { value: TEENS[token], kind: 'sub20' };
  if (token in UNITS) return { value: UNITS[token], kind: 'sub20' };
  if (/^\d+$/.test(token)) {
    const n = Number(token);
    if (!Number.isSafeInteger(n) || n <= 0) return undefined;
    if (n < 10) return { value: n, kind: 'sub20' };
    if (n < 20) return { value: n, kind: 'sub20' };
    if (n < 100 && n % 10 === 0) return { value: n, kind: 'tens' };
    if (n > 100 && n < 1000 && n % 100 === 0) return { value: n, kind: 'hundreds' };
    return { value: n, kind: 'digits' };
  }
  return undefined;
}

function consumePortugueseInt(tokens: string[], start = 0): { value: number; next: number } | undefined {
  let thousands = 0;
  let group = 0;
  let stage: NumStage = 'start';
  let index = start;
  let consumed = false;

  while (index < tokens.length) {
    let hasE = false;
    let cursor = index;
    if (consumed && tokens[cursor].toLocaleLowerCase('pt-BR') === 'e') {
      hasE = true;
      cursor += 1;
      if (cursor >= tokens.length) break;
    }
    const piece = classifyToken(tokens[cursor]);
    if (!piece) break;

    if (piece.kind === 'scale') {
      if (hasE || (stage === 'scale')) break;
      thousands += (group || 1) * 1000;
      group = 0;
      stage = 'scale';
      consumed = true;
      index = cursor + 1;
      continue;
    }

    if (stage === 'start') {
      group = piece.value;
      stage = piece.kind;
    } else if (stage === 'scale') {
      if (piece.value >= 1000) break;
      group = piece.value;
      stage = piece.kind;
    } else if (stage === 'hundreds' && hasE && piece.value < 100) {
      group += piece.value;
      stage = piece.kind;
    } else if (stage === 'tens' && hasE && piece.value >= 1 && piece.value <= 9) {
      group += piece.value;
      stage = 'sub20';
    } else {
      break;
    }

    consumed = true;
    index = cursor + 1;
  }

  const total = thousands + group;
  return consumed && total > 0 ? { value: total, next: index } : undefined;
}

function parseExactPortugueseInt(phrase: string): number | undefined {
  const tokens = phrase.trim().split(/\s+/).filter(Boolean);
  const parsed = consumePortugueseInt(tokens, 0);
  return parsed && parsed.next === tokens.length ? parsed.value : undefined;
}

function parseInformalPairCents(phrase: string): number | undefined {
  const tokens = phrase.trim().split(/\s+/).filter(Boolean);
  const first = consumePortugueseInt(tokens, 0);
  if (!first || first.next >= tokens.length || tokens[first.next].toLocaleLowerCase('pt-BR') !== 'e') {
    return undefined;
  }
  const second = consumePortugueseInt(tokens, first.next + 1);
  if (!second || second.next !== tokens.length || second.value < 1 || second.value > 99) {
    return undefined;
  }
  const cents = first.value * 100 + second.value;
  return Number.isSafeInteger(cents) && cents <= 2_147_483_647 ? cents : undefined;
}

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

export function statedOpeningCents(rawMessage: string): number[] {
  const message = rawMessage.replace(MIL_COMMA_HUNDREDS, 'mil ');
  const amounts: number[] = [];
  const add = (value: string, negative: boolean) => {
    const cents = numericCents(value, true);
    if (cents !== undefined) amounts.push(negative ? -cents : cents);
  };
  for (const match of message.matchAll(/(-?)R\$\s*(-?)(\d+(?:[.,]\d+)*)(?![\d/]|[.-]\d)/gi)) {
    if (match[1] && match[2]) continue;
    add(match[3], Boolean(match[1] || match[2]));
  }
  const openingPrefix = '\\b(?:(?:saldo|valor)(?:\\s+inicial)?|opening\\s+balance|balance)\\s*(?:de|of|para|to)?';
  for (const match of message.matchAll(new RegExp(`${openingPrefix}\\s*(-|(?:menos|negativo)\\s+)?(\\d+(?:[.,]\\d+)*)(?![\\d/]|[.-]\\d)`, 'gi'))) {
    const after = message.slice(match.index! + match[0].length);
    if (/^\s*(?:mil\b|centavos?\b|(?:reais|real|BRL)\s+e\b)/i.test(after)) continue;
    add(match[2], Boolean(match[1]));
  }
  for (const match of message.matchAll(new RegExp(`${openingPrefix}\\s*(-|(?:menos|negativo)\\s+)?${SPOKEN_SEQ}`, 'giu'))) {
    const after = message.slice(match.index! + match[0].length);
    if (/^\s*(?:centavos?\b|(?:reais|real|BRL)\s+e\b)/i.test(after)) continue;
    const parsed = parseExactPortugueseInt(match[2]);
    if (parsed !== undefined) {
      const cents = parsed * 100;
      if (cents <= 2_147_483_647) amounts.push(match[1] ? -cents : cents);
    }
  }
  if (new RegExp(`${openingPrefix}\\s*zero\\b`, 'i').test(message) || /\bzero\s+(?:reais|real|BRL)\b/i.test(message)) {
    amounts.push(0);
  }
  for (const cents of statedAmountCents(message)) {
    if (!amounts.includes(-cents)) amounts.push(cents);
  }
  return [...new Set(amounts)];
}

export function statedAmountCents(rawMessage: string, amountReply = false): number[] {
  const message = rawMessage.replace(MIL_COMMA_HUNDREDS, 'mil ');
  const hits: { start: number; end: number; cents: number }[] = [];
  const overlaps = (start: number, end: number) => hits.some(hit => start < hit.end && end > hit.start);
  const record = (start: number, end: number, cents?: number) => {
    if (cents !== undefined && cents >= 1 && cents <= 2_147_483_647 && !overlaps(start, end)) {
      hits.push({ start, end, cents });
    }
  };

  for (const match of message.matchAll(new RegExp('R\\$\\s*' + DECIMAL_NUM, 'gi'))) {
    record(match.index!, match.index! + match[0].length, numericCents(match[1]));
  }

  const compoundRe = new RegExp(`${SPOKEN_SEQ}\\s*(?:reais|real|BRL)\\s+e\\s+${SPOKEN_SEQ}\\s*centavos?\\b`, 'giu');
  for (const match of message.matchAll(compoundRe)) {
    const reais = parseExactPortugueseInt(match[1]);
    const centavos = parseExactPortugueseInt(match[2]);
    if (reais !== undefined && centavos !== undefined && centavos >= 1 && centavos <= 99) {
      record(match.index!, match.index! + match[0].length, reais * 100 + centavos);
    }
  }

  const centsOnlyRe = new RegExp(`${SPOKEN_SEQ}\\s*centavos?\\b`, 'giu');
  for (const match of message.matchAll(centsOnlyRe)) {
    const centavos = parseExactPortugueseInt(match[1]);
    if (centavos !== undefined && centavos >= 1 && centavos <= 99) {
      record(match.index!, match.index! + match[0].length, centavos);
    }
  }

  for (const match of message.matchAll(new RegExp(`${SPOKEN_SEQ}\\s*(?:reais|real|BRL)\\b`, 'giu'))) {
    const reais = parseExactPortugueseInt(match[1]);
    if (reais !== undefined) {
      record(match.index!, match.index! + match[0].length, reais * 100);
    }
  }

  for (const match of message.matchAll(new RegExp(DECIMAL_NUM + '\\s*(?:reais|real|BRL)\\b', 'gi'))) {
    record(match.index!, match.index! + match[0].length, numericCents(match[1]));
  }

  const informalRe = new RegExp(`${VERB_PREFIX}\\s+${SPOKEN_SEQ}`, 'giu');
  for (const match of message.matchAll(informalRe)) {
    const after = message.slice(match.index! + match[0].length);
    if (/^\s*(?:reais|real|BRL|centavos?)\b/i.test(after)) continue;
    const cents = parseInformalPairCents(match[1]);
    if (cents !== undefined) {
      record(match.index!, match.index! + match[0].length, cents);
    }
  }

  for (const match of message.matchAll(new RegExp(`${VERB_PREFIX}\\s+${DECIMAL_NUM}`, 'gi'))) {
    const after = message.slice(match.index! + match[0].length);
    if (/^\s*(?:mil\b|centavos?\b|(?:reais|real|BRL)\s+e\b)/i.test(after)) continue;
    record(match.index!, match.index! + match[0].length, numericCents(match[1]));
  }

  if (amountReply && hits.length === 0) {
    const trimmed = message.trim().replace(/[.!?]+$/, '').trim();
    if (/^\d+(?:[.,]\d+)*$/.test(trimmed)) {
      record(0, message.length, numericCents(trimmed));
    } else {
      const pair = parseInformalPairCents(trimmed);
      if (pair !== undefined) {
        record(0, message.length, pair);
      } else {
        const whole = parseExactPortugueseInt(trimmed);
        if (whole !== undefined) record(0, message.length, whole * 100);
      }
    }
  }

  hits.sort((a, b) => a.start - b.start);
  return [...new Set(hits.map(hit => hit.cents))];
}
