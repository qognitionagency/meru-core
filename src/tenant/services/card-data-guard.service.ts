import { Injectable, Logger } from '@nestjs/common';
import { VerticalPackService } from './vertical-pack.service';

export type CardDataGuardMode = 'off' | 'warn' | 'block';

export interface CardDataGuardConfig {
  mode: CardDataGuardMode;
  redactExtraction: boolean;
}

/** Same TTL as `PolicyGuard.VERTICAL_CACHE_TTL_MS` — same shape of problem. */
const CACHE_TTL_MS = 5 * 60_000;

/**
 * ADR 0026 §4 / §15 — one place that resolves `compliance.cardDataGuard` for
 * a tenant+vertical, with an in-process 5-minute TTL cache, so the several
 * call sites that read this on every comment, thread message and VAC write
 * (`CommentService`, `ThreadService`, `VacService`, and `DocumentHubService`'s
 * extraction path) do not each cost a DB round trip per message. Same cache
 * shape as `PolicyGuard.verticalCache` — one `Map`, one TTL, no eviction
 * beyond overwrite-on-refresh, which is adequate for a tenant count this
 * small and consistent with the guard's own precedent.
 *
 * **An explicit `mode` in a loaded pack always wins.** The one thing this
 * service infers on the caller's behalf is the no-pack-loaded fallback
 * (ADR 0026 §15, MARS decision, 2026-09-17): production has run with
 * `SKIP_CONFIG_PACK_LOADER=true` and a stale/absent `config_packs` table
 * before (workspace CLAUDE.md §16), and an immigration tenant in that state
 * must not silently behave as if the PAN guard were off just because nothing
 * has loaded yet. So: **no pack at all** for `vertical === 'immigration'`
 * resolves to `mode: 'warn'` (never `'block'` — a fallback must not be able
 * to refuse a write on behalf of a pack nobody has actually authored) and
 * logs once per cache window, never per message and never with the matched
 * text. **Every other vertical** (`grc`/GovX, `labour`) with no pack stays
 * `'off'` — this is the one piece of this ADR that is vertical-specific by
 * name, and it must never leak into GovX's behaviour.
 */
@Injectable()
export class CardDataGuardService {
  private readonly logger = new Logger(CardDataGuardService.name);
  private readonly cache = new Map<
    string,
    { config: CardDataGuardConfig; expires: number }
  >();
  /** Last time the no-pack-loaded fallback was logged, per cache key. */
  private readonly fallbackLoggedAt = new Map<string, number>();

  constructor(private readonly packs: VerticalPackService) {}

  async resolve(
    tenantId: string,
    vertical: string | null,
  ): Promise<CardDataGuardConfig> {
    const key = `${tenantId}:${vertical ?? 'null'}`;
    const cached = this.cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.config;

    const config = await this.resolveUncached(vertical, key);
    this.cache.set(key, { config, expires: Date.now() + CACHE_TTL_MS });
    return config;
  }

  private async resolveUncached(
    vertical: string | null,
    cacheKey: string,
  ): Promise<CardDataGuardConfig> {
    const { pack, section } = await this.packs.sectionWithPack<{
      cardDataGuard?: {
        mode?: CardDataGuardMode;
        redactExtraction?: boolean;
      };
    }>(vertical, 'compliance');

    // A pack is loaded and declares an explicit mode — that always wins,
    // regardless of vertical.
    if (pack && section?.cardDataGuard?.mode) {
      return {
        mode: section.cardDataGuard.mode,
        redactExtraction: section.cardDataGuard.redactExtraction ?? false,
      };
    }

    // No pack loaded at all (`pack === null`, distinct from "pack loaded but
    // `compliance`/`cardDataGuard` absent", which falls through to `off`
    // below like any other unauthored key) — the immigration-only fallback.
    if (!pack && vertical === 'immigration') {
      this.logFallbackOnce(cacheKey);
      return { mode: 'warn', redactExtraction: false };
    }

    return { mode: 'off', redactExtraction: false };
  }

  /**
   * At most once per cache window per tenant+vertical — never once per
   * message, and never the matched text (there is none to log here; this
   * fires on the absence of a pack, not on a scan result).
   */
  private logFallbackOnce(cacheKey: string): void {
    const now = Date.now();
    const last = this.fallbackLoggedAt.get(cacheKey);
    if (last !== undefined && now - last < CACHE_TTL_MS) return;
    this.fallbackLoggedAt.set(cacheKey, now);
    this.logger.warn('card guard on fallback: no pack loaded');
  }
}
