import { describe, expect, it } from 'vitest';
import { assertSafeGitRef, parseGitStatusPorcelainV2 } from '../../src/integrations/git/git-client.js';
import { isProtectedBranch } from '../../src/services/git-service.js';
import { analyzeMigrationSql, parseMigrationListOutput } from '../../src/integrations/supabase/supabase-client.js';
import { normalizeVercelState } from '../../src/integrations/vercel/vercel-client.js';

describe('Git parsing & branch protection', () => {
  it('parses porcelain v2 NUL-delimited output accurately', () => {
    const raw = [
      '# branch.oid 1234567890abcdef',
      '# branch.head feature/auth',
      '# branch.upstream origin/feature/auth',
      '# branch.ab +2 -1',
      '1 M. N... 100644 100644 100644 aaa bbb src/staged.ts',
      '1 .M N... 100644 100644 100644 aaa bbb src/unstaged.ts',
      '1 MM N... 100644 100644 100644 aaa bbb src/both.ts',
      '2 R. N... 100644 100644 100644 aaa bbb R100 src/new name.ts',
      'src/old name.ts',
      '? untracked file.txt',
      'u UU N... 100644 100644 100644 100644 aaa bbb ccc src/conflict.ts',
      ''
    ].join('\0');

    const status = parseGitStatusPorcelainV2(raw);
    expect(status.branch).toBe('feature/auth');
    expect(status.upstream).toBe('origin/feature/auth');
    expect(status.ahead).toBe(2);
    expect(status.behind).toBe(1);
    expect(status.detached).toBe(false);
    expect(status.staged.map((f) => f.path)).toEqual(['src/staged.ts', 'src/both.ts', 'src/new name.ts']);
    expect(status.staged[2]?.originalPath).toBe('src/old name.ts');
    expect(status.unstaged.map((f) => f.path)).toEqual(['src/unstaged.ts', 'src/both.ts']);
    expect(status.untracked).toEqual(['untracked file.txt']);
    expect(status.conflicts).toEqual(['src/conflict.ts']);
    expect(status.isDirty).toBe(true);
  });

  it('rejects unsafe Git refs and enforces protected branches', () => {
    expect(assertSafeGitRef('feature/my-branch', 'branch')).toBe('feature/my-branch');
    expect(() => assertSafeGitRef('--force', 'branch')).toThrow();
    expect(() => assertSafeGitRef('main..HEAD', 'ref')).toThrow();

    const cfg = {
      remote: 'origin',
      productionBranch: 'main',
      protectedBranches: ['release'],
      allowProtectedPush: false
    };
    expect(isProtectedBranch('main', cfg)).toBe(true);
    expect(isProtectedBranch('release', cfg)).toBe(true);
    expect(isProtectedBranch('feature/foo', cfg)).toBe(false);
  });
});

describe('Supabase SQL analysis and migration list parsing', () => {
  it('flags destructive and warning SQL while ignoring comments', () => {
    const sql = `
      -- DROP TABLE should_be_ignored;
      /* TRUNCATE also_ignored; */
      CREATE TABLE public.items (id uuid PRIMARY KEY);
      ALTER TABLE public.users DROP COLUMN legacy_flag;
      DROP TABLE public.old_logs;
      ALTER TABLE public.orders ALTER COLUMN total TYPE numeric(12,2);
      ALTER TABLE public.orders RENAME COLUMN note TO memo;
    `;
    const findings = analyzeMigrationSql('20260101000000_update.sql', sql);
    expect(findings.some((f) => f.snippet.includes('should_be_ignored'))).toBe(false);
    expect(findings.some((f) => f.snippet.includes('also_ignored'))).toBe(false);
    expect(findings.filter((f) => f.severity === 'destructive')).toHaveLength(2);
    expect(findings.filter((f) => f.severity === 'warning')).toHaveLength(2);
  });

  it('parses Supabase migration list table and JSON output', () => {
    const table = [
      '    Local          | Remote         | Time (UTC)',
      '  -----------------|----------------|---------------------',
      '   20260101000000  | 20260101000000 | 2026-01-01 00:00:00',
      '   20260102000000  |                | 2026-01-02 00:00:00'
    ].join('\n');
    const parsedTable = parseMigrationListOutput(table);
    expect(parsedTable).toEqual([
      { local: '20260101000000', remote: '20260101000000', applied: true, pending: false },
      { local: '20260102000000', remote: null, applied: false, pending: true }
    ]);

    const json = JSON.stringify([
      { local: '20260101000000', remote: '20260101000000' },
      { local: '20260103000000', remote: '' }
    ]);
    const parsedJson = parseMigrationListOutput(json);
    expect(parsedJson[0]?.applied).toBe(true);
    expect(parsedJson[1]?.pending).toBe(true);
  });

  it('parses four-digit sequential, timestamp-based, and mixed local/remote migration states', () => {
    const table = [
      '   Local          | Remote         | Time (UTC)',
      '  ----------------|----------------|---------------------',
      '   0001           | 0001           | 0001',
      '   0012           | 0012           | 0012',
      '   0013           |                |',
      '   20260101       | 20260101       | 2026-01-01',
      '   20260102000000 |                | 2026-01-02 00:00:00',
      '                  | 0099           | 0099',
      '   123456         | 123456         | invalid-length-ignored'
    ].join('\n');

    expect(parseMigrationListOutput(table)).toEqual([
      { local: '0001', remote: '0001', applied: true, pending: false },
      { local: '0012', remote: '0012', applied: true, pending: false },
      { local: '0013', remote: null, applied: false, pending: true },
      { local: '20260101', remote: '20260101', applied: true, pending: false },
      { local: '20260102000000', remote: null, applied: false, pending: true },
      { local: null, remote: '0099', applied: true, pending: false }
    ]);
  });

  it('extracts Supabase CLI 3.8.0 JSON preceded by preamble lines and handles malformed JSON safely', () => {
    const cli380Payload = JSON.stringify({
      migrations: [
        ...Array.from({ length: 12 }, (_, idx) => {
          const ver = String(idx + 1).padStart(4, '0');
          return { local: ver, remote: ver, time: ver };
        }),
        { local: '0013', remote: '', time: '0013' }
      ],
      message: 'Migrations listed',
      target: {
        kind: 'linked',
        project_ref: 'abcdefghijklmnopqrst',
        project_name: 'sample-staging',
        environment: 'production'
      }
    });

    const withPreamble = [
      'Target: project sample-staging (abcdefghijklmnopqrst) · production',
      'Initialising login role...',
      cli380Payload
    ].join('\n');

    const parsed = parseMigrationListOutput(withPreamble);
    expect(parsed).toHaveLength(13);
    expect(parsed.filter((e) => e.applied)).toHaveLength(12);
    expect(parsed.filter((e) => e.pending)).toEqual([
      { local: '0013', remote: null, applied: false, pending: true }
    ]);

    // Preamble containing unrelated braces/info JSON must not block migration JSON extraction.
    const noisyPreamble = [
      '{"status":"connecting"}',
      '[info] Target: project sample-staging (abcdefghijklmnopqrst)',
      'Initialising login role...',
      JSON.stringify({ migrations: [{ local: '20260101000000', remote: '20260101000000' }, { local: '0013', remote: '' }] })
    ].join('\n');
    expect(parseMigrationListOutput(noisyPreamble)).toEqual([
      { local: '20260101000000', remote: '20260101000000', applied: true, pending: false },
      { local: '0013', remote: null, applied: false, pending: true }
    ]);

    // Malformed JSON followed by irrelevant text returns empty list without crashing.
    expect(parseMigrationListOutput('Target: demo\n{malformed json\nSome irrelevant output')).toEqual([]);

    // Arbitrary informational JSON is not treated as migration data.
    expect(parseMigrationListOutput('{"message":"ok","count":5}')).toEqual([]);
    expect(parseMigrationListOutput('[{"foo":"bar"}]')).toEqual([]);
    expect(parseMigrationListOutput('Target: demo\nJust informational text')).toEqual([]);
  });

  it('normalizes backtick-wrapped, plain, and mixed pipe-delimited migration cells safely', () => {
    const table = [
      '',
      '   Local            | Remote           | Time (UTC) ',
      '  ------------------|------------------|------------',
      '   `0001`           | `0001`           | `0001`     ',
      '   ` 0002 `         | `0002`           | `0002`     ',
      '   `0012`           | 0012             | `0012`     ',
      '   0013             | ` `              | `0013`     ',
      '   `0014`           |                  | `0014`     ',
      '   `20260101`       | `20260101`       | `2026-01-01`',
      '   `20260102000000` |                  | `2026-01-02`',
      '                    | `0099`           | `0099`     ',
      '   ``0015``         | ``0015``         | double-backtick-invalid',
      '   `0016            | 0016`            | unmatched-backtick-invalid',
      '   `00`17`          | `00`17`          | internal-backtick-invalid',
      '   `123456`         | `123456`         | invalid-length',
      '   `info text`      | `not a version`  | ignored'
    ].join('\n');

    expect(parseMigrationListOutput(table)).toEqual([
      { local: '0001', remote: '0001', applied: true, pending: false },
      { local: '0002', remote: '0002', applied: true, pending: false },
      { local: '0012', remote: '0012', applied: true, pending: false },
      { local: '0013', remote: null, applied: false, pending: true },
      { local: '0014', remote: null, applied: false, pending: true },
      { local: '20260101', remote: '20260101', applied: true, pending: false },
      { local: '20260102000000', remote: null, applied: false, pending: true },
      { local: null, remote: '0099', applied: true, pending: false }
    ]);
  });
});

describe('Vercel state normalization', () => {
  it('maps Vercel deployment states cleanly', () => {
    expect(normalizeVercelState('QUEUED')).toBe('queued');
    expect(normalizeVercelState('INITIALIZING')).toBe('queued');
    expect(normalizeVercelState('BUILDING')).toBe('building');
    expect(normalizeVercelState('READY')).toBe('ready');
    expect(normalizeVercelState('ERROR')).toBe('failed');
    expect(normalizeVercelState('CANCELED')).toBe('canceled');
    expect(normalizeVercelState('WEIRD_STATE')).toBe('unknown');
    expect(normalizeVercelState(undefined)).toBe('unknown');
  });
});
