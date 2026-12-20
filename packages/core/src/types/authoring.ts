/** Read-only IO capability used by canonical authoring readers. Not an OS sandbox. */
export interface AuthoringIO {
  readText(path: string): Promise<string>;
  exists(path: string): Promise<boolean>;
  list(path: string): Promise<Array<{ name: string; directory: boolean }>>;
}

/** Exact file bytes, relative to the CNOS root; links and file modes are unsupported. */
export interface AuthoringFile {
  path: string;
  bytes: Uint8Array;
}

/** Caller-selected limits may only tighten the library's hard ceilings. */
export interface AuthoringPolicy {
  maxFiles?: number;
  maxBytes?: number;
  maxCombinations?: number;
}

/** Locations are input array indexes, never reflected filenames or candidate values. */
export interface AuthoringIssue {
  code: 'input' | 'limit' | 'unsupported' | 'inline-secret' | 'semantic' | 'cancelled';
  file?: number;
}

/** A validation report, not a publication authorization or production attestation. */
export interface AuthoringReport {
  version: 1;
  semantic: 'valid' | 'invalid' | 'not-evaluated';
  hostedPolicy: 'eligible' | 'ineligible';
  secretDetection: 'not-guaranteed';
  filesInspected: number;
  coverage: Array<{ workspace: string; profile: string; usePrivate: boolean; valid: boolean }>;
  issues: AuthoringIssue[];
}
