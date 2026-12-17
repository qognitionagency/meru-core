/**
 * ADR 0035 D4/D14: identifier FORMATS, keyed by scheme code, beside the
 * import transforms (`phone_e164`, `country_iso2`). Core knows how to check a
 * number of a given scheme; which schemes a firm is asked for, their labels
 * and whether they are required come from the pack
 * (`firmSetup.registrationSchemes`). An unknown code in a pack fails the pack
 * load (`ConfigPackLoaderService.unknownRegistrationSchemes`).
 *
 * A format check says the number is well formed. It never says the number is
 * registered to this firm: nothing here asks a register, and a UI must not
 * show a passing check as "verified".
 */
export interface RegistrationFormat {
  /** The stored form: what documents print and what is compared. */
  normalise(raw: string): string;
  isValid(normalised: string): boolean;
}

const digitsOnly = (raw: string) => raw.replace(/\s+/g, '');

/** Weighted-sum checksum over an 11-digit business number (first digit less one, modulus 89). */
function au11(n: string): boolean {
  if (!/^\d{11}$/.test(n)) return false;
  const weights = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
  const digits = n.split('').map(Number);
  digits[0] -= 1;
  return digits.reduce((sum, d, i) => sum + d * weights[i], 0) % 89 === 0;
}

/** Weighted-sum check digit over a 9-digit company number (modulus 10 complement). */
function au9(n: string): boolean {
  if (!/^\d{9}$/.test(n)) return false;
  const d = n.split('').map(Number);
  const sum = d.slice(0, 8).reduce((s, x, i) => s + x * (8 - i), 0);
  return (10 - (sum % 10)) % 10 === d[8];
}

export const REGISTRATION_FORMATS: Readonly<Record<string, RegistrationFormat>> = Object.freeze({
  'AU-ABN': { normalise: digitsOnly, isValid: au11 },
  'AU-ACN': { normalise: digitsOnly, isValid: au9 },
});

export function isKnownRegistrationScheme(scheme: string): boolean {
  return Object.prototype.hasOwnProperty.call(REGISTRATION_FORMATS, scheme);
}

/** The normalised value, or `null` when core has no format for the scheme. */
export function normaliseRegistration(scheme: string, raw: string): string | null {
  if (!isKnownRegistrationScheme(scheme)) return null;
  return REGISTRATION_FORMATS[scheme].normalise(raw);
}

/** One scheme a pack asks a firm for (`firmSetup.registrationSchemes[]`). */
export interface RegistrationScheme {
  scheme: string;
  label: string;
  required: boolean;
}
