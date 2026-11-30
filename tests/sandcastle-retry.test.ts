import { describe, expect, it } from 'vitest';
import { retrySandboxSetup } from '../src/runner/sandcastle.ts';

const setupFailure = new Error(
  'Command failed (exit 128): git config --global user.name "x"\nfatal: unknown error occurred while reading the configuration files',
);

describe('retrySandboxSetup', () => {
  it('retries once when sandbox setup fails', async () => {
    let calls = 0;
    const result = await retrySandboxSetup(async () => {
      calls++;
      if (calls === 1) throw setupFailure;
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(calls).toBe(2);
  });

  it('fails the Run when the retry fails too', async () => {
    let calls = 0;
    await expect(
      retrySandboxSetup(async () => {
        calls++;
        throw setupFailure;
      }),
    ).rejects.toBe(setupFailure);
    expect(calls).toBe(2);
  });

  it('does not retry any other failure', async () => {
    let calls = 0;
    await expect(
      retrySandboxSetup(async () => {
        calls++;
        throw new Error('agent crashed');
      }),
    ).rejects.toThrow('agent crashed');
    expect(calls).toBe(1);
  });
});
