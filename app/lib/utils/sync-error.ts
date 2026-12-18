export type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

export interface FormatSyncErrorOptions {
  autoRetry?: boolean;
}

const NETWORK_ERROR_PATTERNS = [
  'error sending request',
  'client error (connect)',
  'client error (sendrequest)',
  'tcp connect error',
  'connection closed',
  'connection reset',
  'connection refused',
  'connection abort',
  'broken pipe',
  'unexpected eof',
  'incomplete message',
  'error decoding response body',
  'request or response body error',
  'timed out',
  'deadline has elapsed',
  'dns error',
  'failed to lookup address information',
  'temporary failure in name resolution',
  'nodename nor servname',
  'network is unreachable',
  'no route to host',
  'network down',
  'network reset',
  'host is down',
];

const TLS_CERTIFICATE_ERROR_PATTERNS = [
  'invalid peer certificate',
  'certificate verify failed',
  'unknownissuer',
  'certexpired',
  'notvalidforname',
  'certificate for this server is invalid',
  'certificate authority is invalid',
  'target principal name is incorrect',
  'self signed certificate',
  'self-signed certificate',
  'handshakefailure',
  'protocolversion',
  'invalid certificate',
  'bad certificate',
  'untrusted cert',
  'cert expired',
  'untrusted root',
  'no root cert',
  'cert not yet valid',
  'host name mismatch',
  'hostname mismatch',
  '此服务器的证书无效',
  '证书已过期',
  'certificate has expired',
  'certificate is revoked',
  'unknownca',
  'certificateexpired',
  'certificaterevoked',
  'certificateunknown',
  'badcertificate',
];

const LOCAL_RACE_ERROR_PATTERNS = [
  'local file changed while syncing',
  'local file changed during transfer',
  'local file changed while reading',
  'remote file disappeared while waiting for a strong etag',
  'remote file changed while waiting for a strong etag',
];

const MISSING_STRONG_ETAG_PATTERNS = [
  'cannot safely replace remote file without a strong etag',
  'cannot safely delete remote file without a strong etag',
];

const WEBDAV_HTTP_METHODS =
  '(?:PROPFIND|PROPPATCH|MKCOL|GET|PUT|DELETE|HEAD|OPTIONS|MOVE|COPY|LOCK|UNLOCK|POST|PATCH|REPORT)';
const WEBDAV_HTTP_STATUS_RE = new RegExp(
  `\\bWebDAV\\s+(?:${WEBDAV_HTTP_METHODS}\\s+)+(?:returned|failed with HTTP)\\s+([345]\\d{2})(?!\\.)\\b|\\bdoes not answer as a WebDAV folder\\s*\\(HTTP\\s+([345]\\d{2})\\)`,
  'i',
);
const TRANSIENT_HTTP_STATUS_RE = new RegExp(
  `\\bWebDAV\\s+(?:${WEBDAV_HTTP_METHODS}\\s+)+(?:returned|failed with HTTP)\\s+(?:429|502|503|504)(?!\\.)\\b|\\bdoes not answer as a WebDAV folder\\s*\\(HTTP\\s+(?:429|502|503|504)\\)`,
  'i',
);

/** Permanent TLS/SSL certificate or handshake verification failure. */
export function isTlsCertificateSyncError(problem: string): boolean {
  const text = problem.toLowerCase();
  return TLS_CERTIFICATE_ERROR_PATTERNS.some((pattern) => text.includes(pattern));
}

/** Network transport, DNS resolution, timeout, or connection-drop failure. */
function isNetworkSyncError(problem: string): boolean {
  if (isTlsCertificateSyncError(problem)) return false;
  const text = problem.toLowerCase();
  return NETWORK_ERROR_PATTERNS.some((pattern) => text.includes(pattern));
}

/** Transient WebDAV HTTP status (rate limit or gateway/service unavailability). */
function isTransientHttpSyncError(problem: string): boolean {
  return TRANSIENT_HTTP_STATUS_RE.test(problem);
}

/** Local edit or weak-ETag timing race during sync that resolves on the next pass. */
function isLocalRaceSyncError(problem: string): boolean {
  const text = problem.toLowerCase();
  return LOCAL_RACE_ERROR_PATTERNS.some((pattern) => text.includes(pattern));
}

/** Server refused to supply a strong ETag needed to safely replace or delete. */
function isMissingStrongEtagError(problem: string): boolean {
  const text = problem.toLowerCase();
  return MISSING_STRONG_ETAG_PATTERNS.some((pattern) => text.includes(pattern));
}

/** Whether a sync error indicates project encryption is locked or missing a valid password. */
export function isEncryptionLockedSyncError(problem: string): boolean {
  return (
    problem.includes('Project encryption is locked')
    || problem.includes('project_encryption_password_required')
    || problem.includes('project_encryption_password_invalid')
    || problem.includes('This project requires end-to-end encryption')
  );
}

/** Whether a sync error is transient and expected to clear on automatic retry. */
export function isTransientSyncError(problem: string): boolean {
  return (
    isNetworkSyncError(problem)
    || isTransientHttpSyncError(problem)
    || isLocalRaceSyncError(problem)
  );
}

/** Translate raw Rust WebDAV/sync error strings into user-facing localized messages. */
export function formatSyncError(
  rawError: string,
  t: TranslateFn,
  options: FormatSyncErrorOptions = {},
): string {
  if (!rawError || !rawError.trim()) return rawError;

  if (rawError.includes('\n')) {
    const lines = rawError
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    return formatSyncErrors(lines, t, options).join('\n');
  }

  // 2. Encrypted sync locked (must precede generic authentication checks).
  if (isEncryptionLockedSyncError(rawError)) {
    return t('sync.action.encryptionLocked');
  }

  // 3. Project identity / legacy WebDAV migration (must precede generic size limits).
  if (rawError.includes('another device already moved the legacy WebDAV folder')) {
    return t('sync.error.legacyMoved');
  }
  if (rawError.includes('Legacy WebDAV data exists at')) {
    return t('sync.error.legacyUnverified');
  }
  if (
    rawError.includes('Sync identity conflict:')
    || rawError.includes('Sync project identity changed')
    || rawError.includes('Remote project identity changed')
    || rawError.includes('Sync project identity exceeds its size limit')
    || rawError.includes('Invalid sync project identity')
    || rawError.includes('Invalid or unsupported sync project identity')
    || rawError.includes('Sync identity is missing from a non-empty remote namespace')
    || rawError.includes('Project identity is missing')
    || rawError.includes('Project identity changed')
  ) {
    return t('sync.error.identityConflict');
  }

  // 4. Cloud account / keychain credentials (must precede generic size limits).
  if (
    rawError.includes('No cloud account is connected on this device')
    || rawError.includes('stored cloud password is unreadable')
    || rawError.includes('cloud account record is unreadable')
    || rawError.includes('Cloud account record exceeds its size limit')
    || rawError.includes('system keychain could not store or read')
    || rawError.includes('Secure credential storage is not available')
    || rawError.includes('linked to another cloud account')
    || rawError.includes('This device has no stored cloud password')
    || rawError.includes('The stored cloud password belongs to another server or user')
    || rawError.includes('This project is linked to the cloud account')
    || rawError.includes('The cloud account was changed or disconnected')
  ) {
    return t('sync.error.accountReconnect');
  }

  // 5. Local file edit / weak-ETag self-race, and missing strong ETag protection.
  if (isLocalRaceSyncError(rawError)) {
    return t('sync.error.localChanged');
  }
  if (isMissingStrongEtagError(rawError)) {
    return t('sync.error.missingStrongEtag');
  }

  // 6. WebDAV HTTP status codes.
  const statusMatch = WEBDAV_HTTP_STATUS_RE.exec(rawError);
  if (statusMatch) {
    const status = statusMatch[1] ?? statusMatch[2];
    if (status === '301' || status === '302' || status === '303' || status === '307' || status === '308') {
      return t('sync.error.redirectRejected');
    }
    if (status === '401' || status === '403') {
      return t('sync.error.authFailed');
    }
    if (status === '507') {
      return t('sync.error.quotaExceeded');
    }
    if (status === '413') {
      return t('sync.error.fileTooLarge');
    }
    if (status === '429' || status === '502' || status === '503' || status === '504') {
      return options.autoRetry
        ? t('sync.error.serverBusyRetrying')
        : t('sync.error.serverUnavailable', { status });
    }
    return t('sync.error.httpStatus', { status });
  }

  // 7. Explicit auth / local blockers / size / filename / WebDAV endpoint errors.
  if (
    /\bauthentication failed\b/i.test(rawError)
    || rawError.includes('The server rejected the user name or app password')
    || rawError.includes('The server refused access to this folder')
  ) {
    return t('sync.error.authFailed');
  }
  if (rawError.includes('File is evicted to iCloud Drive')) {
    return t('sync.error.icloudEvicted');
  }
  if (rawError.includes('this filename cannot be synced to WebDAV')) {
    return t('sync.error.invalidFilename');
  }
  if (rawError.includes('Project sync does not follow symlinks')) {
    return t('sync.error.symlinkUnsupported');
  }
  if (rawError.includes('exceeds its size limit')) {
    return t('sync.error.fileTooLarge');
  }
  if (rawError.includes("exceeds the server's 255-byte limit")) {
    return t('sync.error.nameTooLong');
  }
  if (rawError.includes('The server redirected to another address')) {
    return t('sync.error.redirectRejected');
  }
  if (
    rawError.includes('No WebDAV folder exists at this URL')
    || rawError.includes('does not answer as a WebDAV folder')
    || rawError.includes('is a file, not a WebDAV folder')
    || rawError.includes('The WebDAV path already exists but is not a collection')
    || rawError.includes('Invalid WebDAV listing XML')
    || rawError.includes('WebDAV listing contains a failed resource')
    || rawError.includes('Incomplete WebDAV listing')
    || rawError.includes('WebDAV listing escaped requested depth')
    || rawError.includes("The server's WebDAV answer is invalid")
    || rawError.includes("The server's WebDAV answer escaped the requested folder")
    || rawError.includes('Invalid or unsafe WebDAV path')
  ) {
    return t('sync.error.invalidWebdav');
  }

  // 8. TLS/SSL certificate failures (must precede network transport checks).
  if (isTlsCertificateSyncError(rawError)) {
    return t('sync.error.tlsCertificate');
  }

  // 9. Network / DNS / Timeout / Connection failure.
  if (isNetworkSyncError(rawError)) {
    return t(options.autoRetry ? 'sync.error.networkRetrying' : 'sync.error.networkFailed');
  }

  // 10. Fallback for unknown or already-localized strings.
  return rawError;
}

/** Format and deduplicate sync errors while preserving order. */
export function formatSyncErrors(
  errors: readonly string[],
  t: TranslateFn,
  options: FormatSyncErrorOptions = {},
): string[] {
  return [...new Set(errors.map((error) => formatSyncError(error, t, options)))];
}
