const DEFAULT_MINOR_UNIT_EXPONENT = 2;

const CURRENCY_MINOR_UNITS: Record<string, number> = {
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  BHD: 3,
  JOD: 3,
  KWD: 3,
  OMR: 3,
  TND: 3,
};

function resolveExponent(currencyOrDecimals: string | number): number {
  if (typeof currencyOrDecimals === "number") {
    if (!Number.isInteger(currencyOrDecimals) || currencyOrDecimals < 0 || currencyOrDecimals > 9) {
      throw new RangeError("Minor-unit exponent must be an integer between 0 and 9.");
    }
    return currencyOrDecimals;
  }

  const code = currencyOrDecimals.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) {
    throw new TypeError(`Invalid currency code: ${currencyOrDecimals}`);
  }
  return CURRENCY_MINOR_UNITS[code] ?? DEFAULT_MINOR_UNIT_EXPONENT;
}

/**
 * Convert a major-unit amount (e.g. NGN "500.00") to integer minor units
 * (e.g. 50000 kobo). Storage and arithmetic should always use minor units.
 */
export function toMinorUnits(amount: string | number | bigint, currency: string | number): number {
  const exponent = resolveExponent(currency);
  const raw = typeof amount === "bigint" ? amount.toString() : String(amount).trim();
  if (!/^[+-]?(?:\d+|\d+\.\d*|\.\d+)$/.test(raw)) {
    throw new TypeError(`Invalid monetary amount: ${String(amount)}`);
  }

  const sign = raw.startsWith("-") ? -1n : 1n;
  const unsigned = raw.replace(/^[+-]/, "");
  const [integerPartRaw, fractionPart = ""] = unsigned.split(".");
  const integerPart = integerPartRaw === "" ? "0" : integerPartRaw;

  if (fractionPart.length > exponent) {
    throw new RangeError(
      `Amount ${String(amount)} has more precision than ${exponent} minor-unit decimal place(s).`,
    );
  }

  const paddedFraction = fractionPart.padEnd(exponent, "0");
  const minor = BigInt(`${integerPart}${paddedFraction}` || "0") * sign;

  if (minor > BigInt(Number.MAX_SAFE_INTEGER) || minor < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError("Minor-unit amount exceeds Number.MAX_SAFE_INTEGER.");
  }

  return Number(minor);
}

/**
 * Convert integer minor units (e.g. 50000 kobo) to a major-unit decimal string
 * (e.g. "500.00" NGN) for retrieval/display without floating-point rounding.
 */
export function fromMinorUnits(amount: number | bigint | string, currency: string | number): string {
  const exponent = resolveExponent(currency);
  let minor: bigint;
  if (typeof amount === "bigint") {
    minor = amount;
  } else if (typeof amount === "number") {
    if (!Number.isInteger(amount) || !Number.isSafeInteger(amount)) {
      throw new TypeError("Minor-unit amount must be a safe integer.");
    }
    minor = BigInt(amount);
  } else {
    const raw = amount.trim();
    if (!/^[+-]?\d+$/.test(raw)) {
      throw new TypeError(`Invalid minor-unit amount: ${amount}`);
    }
    minor = BigInt(raw);
  }

  const sign = minor < 0n ? "-" : "";
  const absolute = minor < 0n ? -minor : minor;

  if (exponent === 0) {
    return `${sign}${absolute.toString()}`;
  }

  const factor = 10n ** BigInt(exponent);
  const whole = absolute / factor;
  const fraction = absolute % factor;
  return `${sign}${whole.toString()}.${fraction.toString().padStart(exponent, "0")}`;
}

export function getMinorUnitExponent(currency: string): number {
  return resolveExponent(currency);
}