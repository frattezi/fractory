import { describe, expect, it } from 'vitest';
import { RunRecordSchema, runKey } from '../src/contracts/run.ts';
import { makeRun } from './trigger-helpers.ts';

describe('Run record', () => {
  it('still parses a record without activity or failure', () => {
    expect(RunRecordSchema.safeParse(makeRun({})).success).toBe(true);
  });

  it('parses the failure and activity fields at version 1', () => {
    const record = makeRun({
      failure: { kind: 'timeout', recovery: { attempt: 1, of: 2, spent: false } },
      activity: {
        name: 'testing',
        since: '2026-01-01T00:00:00.000Z',
        step: 1,
        steps: ['a', 'testing'],
      },
    });
    expect(RunRecordSchema.safeParse(record).success).toBe(true);
  });

  it('keys a recovery Trigger', () => {
    expect(runKey('github:o/r#1', { kind: 'recovery', runId: 'r1', attempt: 2 })).toBe(
      'github:o/r#1:recovery:r1:2',
    );
  });
});
