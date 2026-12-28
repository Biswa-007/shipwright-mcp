export interface GitHubRepoInspection {
  cliAvailable: boolean;
  authenticated: boolean;
  owner: string | null;
  name: string | null;
  nameWithOwner: string | null;
  defaultBranch: string | null;
  visibility: string | null;
  isPrivate: boolean | null;
  isArchived: boolean | null;
  isFork: boolean | null;
  description: string | null;
  url: string | null;
  sshUrl: string | null;
  primaryLanguage: string | null;
  viewerPermission: string | null;
  remoteUrl: string | null;
  pushedAt: string | null;
  updatedAt: string | null;
  warnings: string[];
}

export interface GitHubPullRequestSummary {
  number: number;
  title: string;
  state: string;
  author: string | null;
  baseBranch: string;
  headBranch: string;
  labels: string[];
  isDraft: boolean;
  reviewDecision: string | null;
  mergeable: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  url: string | null;
}

export interface GitHubCheckItem {
  name: string;
  bucket: 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel' | 'unknown';
  state: string;
  workflow: string | null;
  event: string | null;
  description: string | null;
  link: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface GitHubPullRequestDetail extends GitHubPullRequestSummary {
  body: string;
  headOid: string | null;
  baseOid: string | null;
  mergeStateStatus: string | null;
  additions: number;
  deletions: number;
  changedFilesCount: number;
  files: Array<{ path: string; additions: number; deletions: number }>;
  commits: Array<{ oid: string; messageHeadline: string; authoredDate: string | null; author: string | null }>;
  reviews: Array<{ author: string | null; state: string; submittedAt: string | null }>;
  checks: GitHubCheckItem[];
  mergedAt: string | null;
}

export interface GitHubCreatePullRequestInput {
  baseBranch: string;
  headBranch: string;
  title: string;
  body: string;
  draft?: boolean | undefined;
  labels?: readonly string[] | undefined;
  reviewers?: readonly string[] | undefined;
}

export interface GitHubCreatePullRequestResult {
  url: string;
  number: number | null;
  baseBranch: string;
  headBranch: string;
  title: string;
  details: GitHubPullRequestDetail | null;
}

export interface GitHubPrChecksSummary {
  number: number;
  overallStatus: 'passing' | 'failing' | 'pending' | 'unknown';
  reviewDecision: string | null;
  totalChecks: number;
  passedChecks: GitHubCheckItem[];
  failedChecks: GitHubCheckItem[];
  pendingChecks: GitHubCheckItem[];
  skippedChecks: GitHubCheckItem[];
}

export interface GitHubBranchCompareResult {
  source: 'github_api' | 'git_local';
  baseBranch: string;
  headBranch: string;
  status: string;
  aheadBy: number;
  behindBy: number;
  totalCommits: number;
  commits: Array<{ oid: string; subject: string; author: string | null; date: string | null }>;
  files: Array<{ path: string; status: string; additions: number | null; deletions: number | null }>;
  additions: number | null;
  deletions: number | null;
  warnings: string[];
}
