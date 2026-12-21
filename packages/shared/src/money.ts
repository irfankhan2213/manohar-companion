import { Paise } from './types.js';

export function rupeesToPaise(rupees: number): Paise {
  return Math.round(rupees * 100);
}

export function paiseToRupees(paise: Paise): number {
  return paise / 100;
}

export interface FormatINROptions {
  showDecimals?: boolean | 'auto';
  drCr?: boolean;
  symbol?: boolean;
}

/**
 * Format a paise integer into Indian currency string: e.g. ₹18,42,300 or ₹18,42,300.50
 * Handles Dr/Cr suffix when enabled.
 */
export function formatINR(paise: Paise, options: FormatINROptions = {}): string {
  const { showDecimals = false, drCr = false, symbol = true } = options;

  const isCredit = paise < 0;
  const absPaise = Math.abs(paise);
  const rupees = absPaise / 100;

  let shouldShowDecimals = false;
  if (showDecimals === true) {
    shouldShowDecimals = true;
  } else if (showDecimals === 'auto') {
    shouldShowDecimals = absPaise % 100 !== 0;
  }

  const formatter = new Intl.NumberFormat('en-IN', {
    minimumFractionDigits: shouldShowDecimals ? 2 : 0,
    maximumFractionDigits: shouldShowDecimals ? 2 : 0,
  });

  const formattedNum = formatter.format(rupees);
  const prefix = symbol ? '₹' : '';

  if (drCr) {
    const suffix = isCredit ? ' Cr' : ' Dr';
    return `${prefix}${formattedNum}${suffix}`;
  }

  const sign = isCredit ? '-' : '';
  return `${sign}${prefix}${formattedNum}`;
}

/**
 * Format a per-unit rate (e.g. ₹4.70 / pcs or ₹5 / pcs)
 * If rate has paise, shows exact 2 decimals. If whole rupees, shows clean integer.
 */
export function formatRate(ratePaise: Paise, options: { symbol?: boolean } = {}): string {
  const { symbol = true } = options;
  const hasPaise = Math.abs(ratePaise) % 100 !== 0;
  return formatINR(ratePaise, { showDecimals: hasPaise, symbol });
}

/**
 * Convert paise amount to formal Indian currency words: e.g. "Rupees Eighty Four Thousand Two Hundred Only"
 */
export function numberToIndianWords(paise: Paise): string {
  if (typeof paise !== 'number' || !Number.isFinite(paise)) {
    return 'Rupees Zero Only';
  }
  const rupees = Math.floor(Math.abs(paise) / 100);
  if (rupees === 0) return 'Rupees Zero Only';

  const ones = [
    '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
    'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen',
    'Seventeen', 'Eighteen', 'Nineteen'
  ];
  const tens = [
    '', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'
  ];

  function convertTwoDigits(num: number): string {
    if (num === 0) return '';
    if (num < 20) return ones[num]!;
    const t = Math.floor(num / 10);
    const o = num % 10;
    return tens[t]! + (o > 0 ? ' ' + ones[o] : '');
  }

  function convertThreeDigits(num: number): string {
    const h = Math.floor(num / 100);
    const rest = num % 100;
    let res = '';
    if (h > 0) {
      res += ones[h] + ' Hundred';
      if (rest > 0) res += ' ';
    }
    if (rest > 0) {
      res += convertTwoDigits(rest);
    }
    return res;
  }

  function convertIndianInteger(num: number): string {
    if (num === 0) return '';
    const crore = Math.floor(num / 10000000);
    const lakh = Math.floor((num % 10000000) / 100000);
    const thousand = Math.floor((num % 100000) / 1000);
    const hundredAndBelow = num % 1000;

    const parts: string[] = [];
    if (crore > 0) {
      parts.push(`${convertIndianInteger(crore)} Crore`);
    }
    if (lakh > 0) {
      parts.push(`${convertTwoDigits(lakh)} Lakh`);
    }
    if (thousand > 0) {
      parts.push(`${convertTwoDigits(thousand)} Thousand`);
    }
    if (hundredAndBelow > 0) {
      parts.push(convertThreeDigits(hundredAndBelow));
    }
    return parts.join(' ');
  }

  return `Rupees ${convertIndianInteger(rupees)} Only`;
}

export interface RoundOffResult {
  subtotalWithTaxPaise: number;
  roundOffPaise: number;
  grandTotalPaise: number;
}

/**
 * Given subtotal and tax in paise, rounds to the nearest ₹1 (100 paise)
 * and calculates the round-off adjustment paise (+/-).
 */
export function calculateRoundOff(
  subtotalPaise: number,
  taxPaise: number = 0
): RoundOffResult {
  const rawTotalPaise = Math.round(subtotalPaise + taxPaise);
  const grandTotalPaise = Math.round(rawTotalPaise / 100) * 100;
  const roundOffPaise = grandTotalPaise - rawTotalPaise;
  return {
    subtotalWithTaxPaise: rawTotalPaise,
    roundOffPaise,
    grandTotalPaise,
  };
}


