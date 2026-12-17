import { scanForCardData, CARD_DATA_DETECTOR_VERSION } from './card-data-detector';

// Published test PANs — never a real card number. Visa (16), Amex (15),
// Mastercard (16), and a spaced/hyphenated form of the same Visa number.
const VALID_VISA = '4111111111111111';
const VALID_AMEX = '378282246310005';
const VALID_MASTERCARD = '5555555555554444';
const VALID_VISA_SPACED = '4111 1111 1111 1111';
const VALID_VISA_HYPHENATED = '4111-1111-1111-1111';

describe('scanForCardData', () => {
  describe('Luhn correctness', () => {
    it.each([VALID_VISA, VALID_AMEX, VALID_MASTERCARD])(
      'flags a known Luhn-valid test PAN: %s',
      (pan) => {
        const result = scanForCardData(`card on file: ${pan}`);
        expect(result.hit).toBe(true);
      },
    );

    it('tolerates spaces and hyphens as group separators', () => {
      expect(scanForCardData(VALID_VISA_SPACED).hit).toBe(true);
      expect(scanForCardData(VALID_VISA_HYPHENATED).hit).toBe(true);
    });

    it('does not flag a Luhn-INVALID 16-digit run', () => {
      // Last digit of VALID_VISA flipped so the checksum fails.
      const invalid = '4111111111111112';
      expect(scanForCardData(invalid).hit).toBe(false);
    });

    it('does not flag a digit run outside 13–19 digits even if it would Luhn-validate as a substring', () => {
      // 12 digits — one below the floor.
      expect(scanForCardData('411111111111').hit).toBe(false);
    });
  });

  // Owen's FIX (2026-12-17): a PAN typed straight after by its CVV or its
  // expiry, separated only by a space, formed one digit run that failed Luhn
  // (19 digits) or overran 19 digits, so the whole run — card number, CVV and
  // expiry together — was stored unflagged. The co-located CVV/expiry is the
  // most dangerous form of this text, not a reason to miss it.
  describe('a card number followed directly by its CVV or expiry', () => {
    it.each([
      ['CVV', `${VALID_VISA_SPACED} 123`],
      ['expiry', `${VALID_VISA_SPACED} 12 27`],
      ['CVV and expiry', `${VALID_VISA_SPACED} 123 12 27`],
      ['expiry with a slash', `${VALID_VISA_SPACED} 12/27`],
      ['unspaced PAN then CVV', `${VALID_VISA} 123`],
      ['four-digit Amex CID', `3782 822463 10005 1234`],
      ['hyphenated then CVV', `${VALID_VISA_HYPHENATED}-123`],
    ])('flags a PAN followed by its %s', (_label, input) => {
      const result = scanForCardData(`card: ${input} thanks`);
      expect(result.hit).toBe(true);
    });

    it('redacts the trailing CVV and expiry with the card number', () => {
      const result = scanForCardData(`card: ${VALID_VISA_SPACED} 123 12 27 thanks`);
      expect(result.redacted).toBe('card: [REDACTED-CARD-NUMBER] thanks');
      expect(result.redacted).not.toMatch(/\d/);
    });

    it('does not split a long run with no separators to find a Luhn-valid prefix', () => {
      // 19-digit-plus unseparated reference: considered whole, never split.
      expect(scanForCardData(`${VALID_VISA}123`).hit).toBe(false);
    });

    it('does not treat a long trailing group as a CVV or expiry', () => {
      // A valid PAN prefix followed by a 5-digit group is not card data shape.
      expect(scanForCardData(`${VALID_VISA_SPACED} 12345`).hit).toBe(false);
    });
  });

  describe('realistic false-positive candidates', () => {
    it('does not flag a bare three-digit CVV with no co-located card number', () => {
      expect(scanForCardData('CVV on file: 123').hit).toBe(false);
    });

    it('establishes the baseline against an IMO number (7 digits, well under the floor)', () => {
      expect(scanForCardData('IMO 9074729').hit).toBe(false);
    });

    it('a long case reference that does not Luhn-validate is not flagged', () => {
      expect(scanForCardData('Reference CS-2026-000481293').hit).toBe(false);
    });
  });

  describe('redaction', () => {
    it('replaces the matched run with a token containing no digits', () => {
      const result = scanForCardData(`Card: ${VALID_VISA}, thanks`);
      expect(result.redacted).not.toContain(VALID_VISA);
      expect(result.redacted).toBe('Card: [REDACTED-CARD-NUMBER], thanks');
    });

    it('leaves non-matching text untouched', () => {
      const result = scanForCardData('No card number here, just IMO 9074729.');
      expect(result.redacted).toBe('No card number here, just IMO 9074729.');
      expect(result.hit).toBe(false);
    });

    it('redacts multiple candidates in one input', () => {
      const result = scanForCardData(`${VALID_VISA} and also ${VALID_MASTERCARD}`);
      expect(result.hit).toBe(true);
      expect(result.redacted).not.toContain(VALID_VISA);
      expect(result.redacted).not.toContain(VALID_MASTERCARD);
    });

    // Deliberate trade-off, not an oversight: the whole contiguous digit run
    // is the candidate, so two real PANs typed back to back with NO separator
    // at all merge into one 32-digit span, fall outside 13–19, and are missed
    // entirely. The alternative — a sliding 13–19-digit window — would instead
    // risk finding an accidental Luhn-valid SUB-run inside a long invoice or
    // case number, which is the false-positive class this detector exists to
    // avoid. Two card numbers with no separator between them is not a realistic
    // typing pattern; a long reference number is.
    it('misses two PANs concatenated with no separator at all (documented trade-off)', () => {
      expect(scanForCardData(`${VALID_VISA}${VALID_MASTERCARD}`).hit).toBe(false);
    });

    it('never logs or returns the matched text itself — the redacted string is the only text-shaped output', () => {
      const result = scanForCardData(VALID_VISA);
      // The only fields on the result are hit / redacted / detectorVersion —
      // there is no field carrying the original input or the matched span.
      expect(Object.keys(result).sort()).toEqual(['detectorVersion', 'hit', 'redacted']);
      expect(result.redacted).not.toContain(VALID_VISA);
    });
  });

  // Required per ADR 0026 §4 / Luke's brief item 4 — a masking-width bug could
  // leave a DIFFERENT Luhn-valid run in the redacted output by coincidence on
  // adjacent digits, which a naive "the original digits are gone" test would
  // miss. Re-run the scanner itself against its own output and assert it never
  // reports a hit the second time.
  describe('required: redacted output never itself Luhn-validates', () => {
    it.each([
      VALID_VISA,
      VALID_AMEX,
      VALID_MASTERCARD,
      VALID_VISA_SPACED,
      VALID_VISA_HYPHENATED,
      `Please charge ${VALID_VISA} for the government fee`,
      `Card ${VALID_VISA}, second card ${VALID_AMEX}, please process both`,
    ])('re-scanning the redacted output of %s reports no hit', (input) => {
      const first = scanForCardData(input);
      expect(first.hit).toBe(true);

      const second = scanForCardData(first.redacted);
      expect(second.hit).toBe(false);
    });
  });

  it('reports the detector version on every scan, hit or not', () => {
    expect(scanForCardData('nothing here').detectorVersion).toBe(CARD_DATA_DETECTOR_VERSION);
    expect(scanForCardData(VALID_VISA).detectorVersion).toBe(CARD_DATA_DETECTOR_VERSION);
  });

  it('handles empty input without throwing', () => {
    expect(scanForCardData('')).toEqual({
      hit: false,
      redacted: '',
      detectorVersion: CARD_DATA_DETECTOR_VERSION,
    });
  });
});
