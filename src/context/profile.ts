import { join } from 'node:path';
import type { MountConfig } from '@ai-hero/sandcastle';
import type { ContextProfile, RepoConfig } from '../contracts/repo-config.ts';

/** A Context Profile that cannot be honoured; its message is the question put to the owner. */
export class ContextProfileError extends Error {}

/** The profile the Flow maps to; `undefined` when the Flow has none. */
export const contextProfileFor = (
  config: Pick<RepoConfig, 'contextProfiles' | 'flowContext'>,
  flowName: string,
): ContextProfile | undefined => {
  const name = config.flowContext?.[flowName];
  if (name === undefined) return undefined;
  const profile = config.contextProfiles?.[name];
  if (!profile) {
    throw new ContextProfileError(
      `Flow "${flowName}" maps to Context Profile "${name}", which is not declared in contextProfiles`,
    );
  }
  return profile;
};

export interface ResolveSkillsDeps {
  repoPath: string;
  hostSkillsDir: string;
  exists: (path: string) => Promise<boolean>;
}

/**
 * One read-only mount per skill, from the repository's `.agents/skills/<name>` first and the host
 * skills directory second, sorted and deduplicated by name so a Run's mounts are reproducible.
 */
export const resolveSkills = async (
  profile: ContextProfile,
  { repoPath, hostSkillsDir, exists }: ResolveSkillsDeps,
): Promise<MountConfig[]> => {
  const mounts: MountConfig[] = [];
  for (const name of [...new Set(profile.skills)].sort()) {
    const own = join(repoPath, '.agents', 'skills', name);
    const host = join(hostSkillsDir, name);
    const hostPath = (await exists(own)) ? own : (await exists(host)) ? host : undefined;
    if (hostPath === undefined) {
      throw new ContextProfileError(
        `The Context Profile names the skill "${name}", but it is in neither ${own} nor ${host}. Install or write it in one of those places.`,
      );
    }
    mounts.push({ hostPath, sandboxPath: `~/.claude/skills/${name}`, readonly: true });
  }
  return mounts;
};
