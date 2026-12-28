export type GitFileStatusCode =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typechange'
  | 'unmerged'
  | 'untracked';

export interface GitFileChange {
  path: string;
  originalPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  category: GitFileStatusCode;
}

export interface GitStatus {
  branch: string | null;
  headOid: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  detached: boolean;
  staged: GitFileChange[];
  unstaged: GitFileChange[];
  untracked: string[];
  conflicts: string[];
  isDirty: boolean;
  isClean: boolean;
}

export interface GitBranchInfo {
  name: string;
  current: boolean;
  upstream: string | null;
  commitShort: string;
}

export interface GitLogEntry {
  hash: string;
  shortHash: string;
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  subject: string;
}

export interface GitRemoteInfo {
  name: string;
  fetchUrl: string | null;
  pushUrl: string | null;
}

export interface GitDiffResult {
  staged: boolean;
  statOnly: boolean;
  paths: string[];
  output: string;
  truncated: boolean;
  hasChanges: boolean;
}
