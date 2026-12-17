import { ServiceUnavailableException } from '@nestjs/common';
import { DocIntelEngine } from './doc-intel.engine';
import { AiService } from '../ai.service';

/**
 * ADR 0028 C11, Release 0, §7 row 42 — "F1 and F2 upload the same document:
 * no cross-tenant signal to F2".
 *
 * `DocIntelEngine` kept a process-lifetime `Set` of every document's SHA-256
 * and raised a `duplicate_document` fraud signal, severity `high`, worded
 * "cross-tenant duplicate detected", when a hash came round again. The set
 * had no tenant in its key, so it answered one firm's question with another
 * firm's upload: F2 learned that some other firm on the platform already
 * held this exact passport. That is a cross-tenant oracle, and a fraud flag
 * on an applicant who did nothing wrong.
 *
 * Removed, not re-keyed per firm (the ADR allows either): a per-process set
 * is not a duplicate check anyway — it is empty after every restart and
 * differs between instances — and keyed per firm it would become a
 * within-firm oracle across that firm's own clients.
 */
describe('DocIntelEngine — no cross-tenant duplicate signal (ADR 0028 row 42)', () => {
  const clientFor = jest
    .fn()
    .mockRejectedValue(new ServiceUnavailableException('AI is not configured'));

  const sameBytes = 'ZmFrZS1wYXNzcG9ydC1ieXRlcw==';
  const upload = (tenantId: string, documentId: string) => ({
    tenantId,
    documentId,
    kind: 'passport' as const,
    base64Image: sameBytes,
    mimeType: 'image/jpeg',
  });

  it('gives F2 no signal that F1 already submitted the same document', async () => {
    const engine = new DocIntelEngine({ clientFor } as unknown as AiService);

    await engine.process(upload('tenant-f1', 'doc-f1'));
    const f2 = await engine.process(upload('tenant-f2', 'doc-f2'));

    expect(f2.fraudSignals.map((s) => s.type)).not.toContain(
      'duplicate_document',
    );
    expect(JSON.stringify(f2)).not.toMatch(/cross-tenant|previously submitted/i);
  });

  it('scores F2 exactly as it would score a first-ever upload', async () => {
    const fresh = new DocIntelEngine({ clientFor } as unknown as AiService);
    const alone = await fresh.process(upload('tenant-f2', 'doc-f2'));

    const shared = new DocIntelEngine({ clientFor } as unknown as AiService);
    await shared.process(upload('tenant-f1', 'doc-f1'));
    const afterF1 = await shared.process(upload('tenant-f2', 'doc-f2'));

    expect(afterF1.fraudSignals).toEqual(alone.fraudSignals);
    expect(afterF1.fraudRisk).toBe(alone.fraudRisk);
  });
});
