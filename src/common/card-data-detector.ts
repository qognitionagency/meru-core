/**
 * ADR 0026 §4 (adopted from ADR 0008 §2 D4) — the PAN detector.
 *
 * Generic, pack-neutral core: this module knows nothing about which vertical
 * or which field is calling it. Every caller decides its own enforcement
 * (`compliance.cardDataGuard.mode`, read from the tenant's pack) and its own
 * consequence on a hit; this file answers exactly one question — "does this
 * text contain something that looks like a card number" — and how to say so
 * without repeating it.
 *
 * **Luhn is necessary, not sufficient.** A bare `\d{13,19}` false-positives on
 * invoice references and IMO numbers at a rate that would get the guard
 * switched off, which is the same outcome as never building it. This
 * deliberately ships with no BIN/IIN range check (ADR 0026 §4) — that is the
 * first lever to pull if the false-positive rate proves too high in practice,
 * not a redesign of this file.
 *
 * **Never logs the matched text.** {@link scanForCardData} returns a redacted
 * string and a boolean; it never returns the original digits, and nothing in
 * this file writes them anywhere. A caller must log only `{ hit, detectorVersion,
 * length: input.length }` — never `input` and never the matched substring. This
 * module cannot enforce that on a caller that logs its own input before ever
 * calling in; it is enforced by review, per the ADR.
 */

/** Bumped whenever the regex or the Luhn logic changes. */
export const CARD_DATA_DETECTOR_VERSION = 'card-data-detector@2';

/**
 * What a redacted match is replaced with. Deliberately contains no digits —
 * an unmasked digit surviving in the redacted output is exactly the failure
 * the `card-data-detector.spec.ts` "redacted never itself Luhn-validates"
 * test exists to catch, and the surest way to make that test pass for the
 * right reason (rather than by accident of mask width) is to leave none of
 * the original digits in the output at all.
 */
const REDACTION_TOKEN = '[REDACTED-CARD-NUMBER]';

/**
 * A run of digits, spaces and hyphens, anchored on a digit at both ends.
 * Deliberately greedy and un-anchored to `\b`: `\d` itself is not a word
 * character shared with letters, so the match naturally stops at the first
 * non-digit-non-separator character on either side. Matching the WHOLE
 * contiguous run (rather than stopping at 19 digits) means a 25-digit
 * invoice number is considered, found to strip to a digit count outside
 * 13–19, and left alone as a single decision — never split into an
 * accidental 16-digit sub-run that happens to Luhn-validate.
 *
 * Up to 40 inner characters: a 19-digit PAN typed in groups (23 characters)
 * plus a trailing CVV and expiry (`123 12 27`, 10 more). At 25 the run was
 * cut mid-expiry and the tail survived redaction.
 */
const CANDIDATE_RUN = /\d[\d \-]{10,40}\d/g;

/**
 * The most groups that may trail a card number inside one run and still be
 * read as its CVV and/or expiry (`123`, `12 27`, `123 12 27`), and the
 * longest such group. A trailing group longer than four digits is not card
 * data shape, so the run is left to the whole-run decision alone.
 */
const MAX_TRAILING_GROUPS = 3;
const MAX_TRAILING_GROUP_DIGITS = 4;

export interface CardDataScanResult {
  /** True if at least one Luhn-valid 13–19 digit candidate was found. */
  hit: boolean;
  /**
   * `input` with every Luhn-valid candidate run replaced by
   * {@link REDACTION_TOKEN}. Everything that was not part of a Luhn-valid run
   * — including a digit run outside 13–19 digits, or one that does not
   * Luhn-validate — passes through unchanged.
   */
  redacted: string;
  /** {@link CARD_DATA_DETECTOR_VERSION} at scan time. */
  detectorVersion: string;
}

/**
 * The standard Luhn checksum, applied to a string of digits only (no
 * separators — strip those before calling).
 */
function isLuhnValid(digits: string): boolean {
  let sum = 0;
  let doubleNext = false;

  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48; // '0'.charCodeAt(0) === 48
    if (doubleNext) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    doubleNext = !doubleNext;
  }

  return sum % 10 === 0;
}

/**
 * Is this run a card number, either whole or followed by its CVV/expiry?
 *
 * The whole run is tried first, as before. If it fails (a PAN followed by
 * `123` is 19 digits that do not Luhn-validate; followed by `12 27` it is 20),
 * the run is split ONLY at the separators the person typed, and a leading
 * group sequence of 13–19 digits that Luhn-validates counts when what follows
 * it is at most {@link MAX_TRAILING_GROUPS} groups of at most
 * {@link MAX_TRAILING_GROUP_DIGITS} digits. Never split inside a group: an
 * unseparated long reference is still one decision, so an accidental
 * Luhn-valid sub-run inside an invoice number is not a hit.
 */
function isCardRun(match: string): boolean {
  const digits = match.replace(/[^\d]/g, '');
  if (digits.length >= 13 && digits.length <= 19 && isLuhnValid(digits)) {
    return true;
  }

  const groups = match.split(/[ \-]+/).filter((g) => g !== '');
  for (let cut = groups.length - 1; cut >= 1; cut--) {
    const trailing = groups.slice(cut);
    if (trailing.length > MAX_TRAILING_GROUPS) break;
    if (trailing.some((g) => g.length > MAX_TRAILING_GROUP_DIGITS)) continue;
    const lead = groups.slice(0, cut).join('');
    if (lead.length >= 13 && lead.length <= 19 && isLuhnValid(lead)) {
      return true;
    }
  }
  return false;
}

/**
 * Scan free text for a card-number-shaped, Luhn-valid candidate.
 *
 * Tolerates spaces and hyphens as group separators (`4111 1111 1111 1111`,
 * `4111-1111-1111-1111`), matching how a person actually types a card
 * number. CVV and expiry are deliberately NOT detected as independent
 * signals — ADR 0026 §4: "a bare three-digit number is not evidence of
 * anything". They are caught only when co-located: typed in the same digit
 * run straight after a Luhn-valid card number (see {@link isCardRun}), in
 * which case they are redacted with it.
 */
export function scanForCardData(input: string): CardDataScanResult {
  if (!input) {
    return {
      hit: false,
      redacted: input ?? '',
      detectorVersion: CARD_DATA_DETECTOR_VERSION,
    };
  }

  let hit = false;

  const redacted = input.replace(CANDIDATE_RUN, (match) => {
    if (!isCardRun(match)) return match;

    hit = true;
    return REDACTION_TOKEN;
  });

  return { hit, redacted, detectorVersion: CARD_DATA_DETECTOR_VERSION };
}
