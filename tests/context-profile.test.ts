import { describe, expect, it } from 'vitest';
import { CODER_SKILLS, equippedProfile } from '../src/context/profile.ts';

describe('equippedProfile', () => {
  const config = {
    contextProfiles: {
      p: { skills: ['zeta', 'ponytail'], rules: ['docs/a.md'] },
    },
    flowContext: { build: 'p' },
  };

  it('merges a repository profile onto the baseline, baseline first, by name', () => {
    expect(equippedProfile(config, 'build', ['mine'])).toEqual({
      skills: [...CODER_SKILLS, 'mine', 'zeta'],
      rules: ['docs/a.md'],
    });
  });

  it('is the bare baseline for a Flow without a profile', () => {
    expect(equippedProfile(config, 'other', [])).toEqual({
      skills: [...CODER_SKILLS],
      rules: [],
    });
  });

  it('refuses an undeclared profile', () => {
    expect(() => equippedProfile(config, 'build', [], 'nope')).toThrow(/nope/);
  });
});
