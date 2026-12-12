import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

interface ExecOutcome {
  exitCode: number;
  stderr: string;
}

async function runMain(env: Record<string, string | undefined>): Promise<ExecOutcome> {
  return execFileAsync(process.execPath, ['--import', 'tsx', 'src/server/main.ts'], {
    cwd: repoRoot,
    env,
  }).then(
    () => ({ exitCode: 0, stderr: '' }),
    (error: { code?: number; stderr?: string }) => ({
      exitCode: error.code ?? -1,
      stderr: error.stderr ?? '',
    }),
  );
}

describe('main.ts startup', () => {
  it('prints one stderr line per problem and exits with code 1', async () => {
    const canary = 'canary-never-logged-0123';
    const env: Record<string, string | undefined> = {
      ...process.env,
      BASE_URL: 'https://wiki.example.com',
      SECRET_KEY: canary,
    };
    delete env.DATABASE_URL;

    const outcome = await runMain(env);

    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain('DATABASE_URL: required');
    expect(outcome.stderr).toContain('SECRET_KEY: must be at least 32 characters');
    expect(outcome.stderr).not.toContain(canary);
  }, 30_000);
});
