/**
 * Country cell -> ISO 3166-1 alpha-2, for the import `country_iso2` transform.
 *
 * The transform used to be `value.toUpperCase().slice(0, 2)`, which turned
 * Vietnam into "VI" (US Virgin Islands), Nepal into "NE" (Niger) and China
 * into "CH" (Switzerland): a wrong country that is itself a valid code, so
 * nothing downstream could tell. Now:
 *
 * - an alpha-2 code that names an ISO 3166-1 country is upper-cased;
 * - an English country name (case and surrounding space ignored) maps to its
 *   code, using the runtime's own CLDR region names (`Intl.DisplayNames`);
 * - anything else is returned as written, trimmed. Never truncated: an
 *   unmapped value a person can read and correct beats a confident wrong one.
 *
 * Country codes are an international standard, not vertical vocabulary.
 */

/**
 * Two-letter region codes ICU names that are not current ISO 3166-1 countries:
 * exceptional reservations, macro-regions, user-assigned and pseudo codes,
 * and withdrawn codes ICU still names. The withdrawn ones matter: ICU names
 * "SU" Russia and "YU" Serbia, and without this list "Russia" would map to
 * the Soviet Union's code.
 */
const NOT_ISO_COUNTRIES = new Set([
  // exceptional reservations, macro-regions, user-assigned, pseudo
  'AC', 'CP', 'CQ', 'DG', 'EA', 'EU', 'EZ', 'IC', 'QO', 'TA', 'UK', 'UN', 'XA', 'XB', 'XK', 'ZZ',
  // withdrawn
  'AN', 'BU', 'CS', 'DD', 'DY', 'FX', 'HV', 'NH', 'RH', 'SU', 'TP', 'VD', 'YD', 'YU', 'ZR',
]);

/** Common spellings CLDR's English short names do not match. */
const ALIASES: Record<string, string> = {
  uk: 'GB',
  'great britain': 'GB',
  usa: 'US',
  'united states of america': 'US',
  'viet nam': 'VN',
  'korea, republic of': 'KR',
  'republic of korea': 'KR',
  'russian federation': 'RU',
  'czech republic': 'CZ',
  "people's republic of china": 'CN',
};

let tablesCache: { byName: Map<string, string>; codes: Set<string> } | null = null;

function tables(): { byName: Map<string, string>; codes: Set<string> } {
  if (tablesCache) return tablesCache;
  const byName = new Map<string, string>();
  const codes = new Set<string>();
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames(['en'], { type: 'region' });
  } catch {
    // No ICU region data: every name is kept as written, which is safe.
  }
  for (let a = 65; a <= 90 && names; a++) {
    for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      if (NOT_ISO_COUNTRIES.has(code)) continue;
      let name: string | undefined;
      try {
        name = names.of(code);
      } catch {
        continue;
      }
      if (!name || name === code) continue;
      codes.add(code);
      byName.set(name.toLowerCase(), code);
    }
  }
  for (const [alias, code] of Object.entries(ALIASES)) byName.set(alias, code);
  tablesCache = { byName, codes };
  return tablesCache;
}

export function toCountryIso2(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  const t = tables();
  const upper = trimmed.toUpperCase();
  if (trimmed.length === 2 && t.codes.has(upper)) return upper;
  return t.byName.get(trimmed.toLowerCase().replace(/\s+/g, ' ')) ?? trimmed;
}
