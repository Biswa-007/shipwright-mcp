import type { ReleaseProfileConfig } from '../config/schema.js';

export interface ResolvedReleaseProfile {
  name: string;
  source: 'project' | 'global' | 'builtin';
  profile: ReleaseProfileConfig;
  warnings: string[];
}
