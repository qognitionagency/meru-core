import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The mail flows (invite, re-invite, password reset, signup invite) log by
 * recipient. A raw address in a log line is personal data in a place with no
 * access control and long retention. Every logger call in these files that
 * interpolates an address must wrap it in `maskEmail(...)`.
 *
 * A source scan, like `no-credentials-in-logs.spec.ts`: these lines sit deep
 * in flows whose specs mock the logger away.
 */
const FILES = [
  'src/core/mail/mail.service.ts',
  'src/iam/iam.service.ts',
  'src/iam/tenant-provisioning.service.ts',
];

describe('mail-flow log lines carry no raw recipient address', () => {
  it.each(FILES)('%s', (file) => {
    const source = readFileSync(join(__dirname, '..', '..', '..', file), 'utf8');
    const offenders = source
      .split('\n')
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => /logger\.(log|warn|error|debug|verbose)\(/.test(line))
      .filter(({ line }) =>
        /\$\{\s*(?![^}]*maskEmail)[^}]*\b(email|to|recipient|address)\b[^}]*\}/i.test(line),
      )
      .map(({ line, n }) => `${file}:${n}: ${line.trim()}`);
    expect(offenders).toEqual([]);
  });
});
