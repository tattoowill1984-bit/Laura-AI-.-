import crypto from 'node:crypto';

function generateSuffixedId(prefix: string): string {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  return `${prefix}_${ts}_${rand}`;
}

export function createCaseId(): string {
  return generateSuffixedId('nw_case');
}

export function createSignalId(): string {
  return generateSuffixedId('nw_sig');
}

export function createEventId(): string {
  return generateSuffixedId('nw_evt');
}

export function createPlaybookRunId(): string {
  return generateSuffixedId('nw_pb');
}

export function createQuarantineId(): string {
  return generateSuffixedId('nw_quar');
}

export function createSnapshotId(): string {
  return generateSuffixedId('nw_snap');
}

export function createPackageId(): string {
  return generateSuffixedId('nw_ev');
}

export function createCanaryId(): string {
  return generateSuffixedId('nw_can');
}

export function createFindingId(): string {
  return generateSuffixedId('nw_fnd');
}

export function createApprovalId(): string {
  return generateSuffixedId('nw_apr');
}

export function createVerificationId(): string {
  return generateSuffixedId('nw_ver');
}
