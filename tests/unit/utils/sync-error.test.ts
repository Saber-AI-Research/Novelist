import { beforeAll, describe, expect, it } from 'vitest';
import { i18n } from '$lib/i18n';
import {
  formatSyncError,
  formatSyncErrors,
  isEncryptionLockedSyncError,
  isTlsCertificateSyncError,
  isTransientSyncError,
} from '$lib/utils/sync-error';

const trZh = (k: string, p?: Record<string, string | number>) => i18n.tIn('zh-CN', k, p);
const trEn = (k: string, p?: Record<string, string | number>) => i18n.tIn('en', k, p);

beforeAll(async () => {
  await i18n.preloadAll();
});

const MACALFRED_DNS_ERROR =
  'Project identity: WebDAV GET failed: error sending request: client error (Connect): dns error: failed to lookup address information: nodename nor servname provided, or not known';

describe('[precision] sync error classification', () => {
  it('classifies transport, DNS, timeout, transient HTTP, and local race errors as transient', () => {
    const transientCases = [
      MACALFRED_DNS_ERROR,
      'Remote discovery: WebDAV PROPFIND failed: error sending request: client error (Connect): dns error: failed to lookup address information: nodename nor servname provided, or not known',
      'Remote discovery: WebDAV PROPFIND failed: error sending request: client error (SendRequest): connection closed before message completed',
      'WebDAV GET failed: error sending request: connection reset by peer',
      'WebDAV PROPFIND failed: operation timed out',
      'Remote discovery: WebDAV PROPFIND body failed: error decoding response body: request or response body error: operation timed out',
      'Sync chapter.md: WebDAV GET failed: error sending request: client error (Connect): tcp connect error: deadline has elapsed',
      'Sync chapter.md: WebDAV GET failed: error sending request: client error (Connect): tcp connect error: Connection refused (os error 61)',
      'WebDAV PUT failed with HTTP 429',
      'WebDAV GET returned 502 Bad Gateway',
      'WebDAV PROPFIND returned 503 Service Unavailable',
      'WebDAV PUT returned 504 Gateway Timeout',
      'Sync 《北京战争》：十丈黄尘千尺雪.md: Local file changed while syncing',
      'Sync chapter.md: Local file changed during transfer',
      'Sync chapter.md: Local file changed while reading',
      'Sync chapter.md: Remote file disappeared while waiting for a strong ETag',
      'Sync chapter.md: Remote file changed while waiting for a strong ETag',
      'This URL does not answer as a WebDAV folder (HTTP 503)',
    ];
    for (const err of transientCases) {
      expect.soft(isTransientSyncError(err), err).toBe(true);
    }
  });

  it('classifies conflicts, permanent HTTP statuses, strong-ETag blocks, and unknown errors as non-transient', () => {
    const permanentCases = [
      'Sync a.md: Conflict: local and remote differ without a common unchanged version',
      'Sync 《北京战争》：十丈黄尘千尺雪.md: Cannot safely replace remote file without a strong ETag',
      'Sync chapter.md: Cannot safely delete remote file without a strong ETag',
      'WebDAV PROPFIND returned 301 Moved Permanently',
      'WebDAV PROPFIND failed with HTTP 401',
      'WebDAV GET returned 403 Forbidden',
      'WebDAV GET returned 404 Not Found',
      'WebDAV PUT returned 500 Internal Server Error',
      'WebDAV PUT returned 507 Insufficient Storage',
      'Project encryption is locked, invalid, or authentication failed; no plaintext was sent',
      'project_encryption_password_invalid',
      'Sync identity conflict: remote namespace belongs to a different project; no project files were transferred',
      'Remote listing failed',
    ];
    for (const err of permanentCases) {
      expect.soft(isTransientSyncError(err), err).toBe(false);
    }
  });

  it('classifies OpenSSL, SecureTransport, Schannel, and rustls certificate failures as permanent TLS errors', () => {
    const tlsErrors = [
      'WebDAV GET failed: error sending request: client error (Connect): invalid peer certificate: UnknownIssuer',
      'WebDAV PROPFIND failed: error sending request: error:1416F086:SSL routines:tls_process_server_certificate:certificate verify failed',
      'error sending request: client error (Connect): CertExpired',
      'error sending request: client error (Connect): NotValidForName',
      'The certificate for this server is invalid.',
      'The certificate authority is invalid or incorrect',
      'The target principal name is incorrect',
      'self signed certificate in certificate chain',
      'Self-signed certificate rejected',
      'TLS handshakeFailure: protocolVersion',
      'Invalid certificate presented',
      'bad certificate from peer',
      'Untrusted cert root',
      // SecureTransport / Apple
      'NSURLErrorDomain: cert expired',
      'NSURLErrorDomain: untrusted root',
      'NSURLErrorDomain: no root cert',
      'NSURLErrorDomain: cert not yet valid',
      'TLS host name mismatch',
      'TLS hostname mismatch',
      '此服务器的证书无效',
      '此服务器的证书已过期',
      // Schannel / Windows
      'Schannel: The certificate has expired',
      'Schannel: The certificate is revoked',
      // rustls alerts
      'rustls alert received: UnknownCa',
      'rustls alert received: CertificateExpired',
      'rustls alert received: CertificateRevoked',
      'rustls alert received: CertificateUnknown',
      'rustls alert received: BadCertificate',
    ];
    for (const err of tlsErrors) {
      expect.soft(isTlsCertificateSyncError(err), err).toBe(true);
      expect.soft(isTransientSyncError(err), err).toBe(false);
    }
    expect(isTlsCertificateSyncError('WebDAV GET failed: error sending request: connection reset by peer')).toBe(false);
  });

  it('detects all locked or invalid project-encryption error signatures', () => {
    for (const err of [
      'Project encryption is locked, invalid, or authentication failed; no plaintext was sent',
      'project_encryption_password_required',
      'project_encryption_password_invalid',
      'This project requires end-to-end encryption; restore its encryption key and policy before syncing',
    ]) {
      expect.soft(isEncryptionLockedSyncError(err), err).toBe(true);
    }
    expect(isEncryptionLockedSyncError('WebDAV PROPFIND failed with HTTP 401')).toBe(false);
  });

  it('does not treat filenames containing HTTP-like words as WebDAV status errors', () => {
    for (const filenameErr of [
      'Sync WebDAV returned 200.md: Unknown error',
      'Sync WebDAV returned 301.md: Unknown error',
      'Sync WebDAV returned 503.md: Unknown error',
      'Sync WebDAV GET returned 503.md: Unknown error',
    ]) {
      expect.soft(isTransientSyncError(filenameErr), filenameErr).toBe(false);
      expect.soft(formatSyncError(filenameErr, trEn), filenameErr).toBe(filenameErr);
    }
  });
});

describe('[precision] formatSyncError and formatSyncErrors', () => {
  it('formats network and DNS errors for auto-retry and manual sync in zh-CN and en', () => {
    expect(formatSyncError(MACALFRED_DNS_ERROR, trZh, { autoRetry: true }))
      .toBe('网络暂时不可用，正在自动重试。');
    expect(formatSyncError(MACALFRED_DNS_ERROR, trZh, { autoRetry: false }))
      .toBe('无法连接同步服务器，请检查网络后重试。');
    expect(formatSyncError(MACALFRED_DNS_ERROR, trEn, { autoRetry: true }))
      .toBe('Network is temporarily unavailable. Retrying automatically.');
    expect(formatSyncError(MACALFRED_DNS_ERROR, trEn, { autoRetry: false }))
      .toBe('Could not reach the sync server. Check your network connection and retry.');
  });

  it('formats TLS certificate errors in zh-CN and en regardless of autoRetry', () => {
    const tlsSamples = [
      'WebDAV GET failed: error sending request: client error (Connect): invalid peer certificate: UnknownIssuer',
      '此服务器的证书无效',
      'rustls alert received: CertificateExpired',
    ];
    for (const err of tlsSamples) {
      expect.soft(formatSyncError(err, trZh, { autoRetry: true }), err)
        .toBe('服务器 HTTPS 证书无效或不受信任，请检查同步地址或服务器证书配置。');
      expect.soft(formatSyncError(err, trZh, { autoRetry: false }), err)
        .toBe('服务器 HTTPS 证书无效或不受信任，请检查同步地址或服务器证书配置。');
      expect.soft(formatSyncError(err, trEn, { autoRetry: true }), err)
        .toBe('The server HTTPS certificate is invalid or untrusted. Check the WebDAV URL or server certificate.');
      expect.soft(formatSyncError(err, trEn, { autoRetry: false }), err)
        .toBe('The server HTTPS certificate is invalid or untrusted. Check the WebDAV URL or server certificate.');
    }
  });

  it('formats locked or invalid project-encryption errors', () => {
    for (const err of [
      'Project encryption is locked, invalid, or authentication failed; no plaintext was sent',
      'project_encryption_password_required',
      'project_encryption_password_invalid',
      'This project requires end-to-end encryption; restore its encryption key and policy before syncing',
    ]) {
      expect.soft(formatSyncError(err, trZh), err).toBe('加密同步待解锁。请在 设置 → 同步 中输入同步密码。');
      expect.soft(formatSyncError(err, trEn), err).toBe('Encrypted sync is locked. Enter the sync password in Settings → Sync.');
    }
  });

  it('formats legacy migration and project identity conflict errors with precedence over generic size limits', () => {
    expect(formatSyncError('Project identity: another device already moved the legacy WebDAV folder novelist/book to novelist-sync/id', trZh))
      .toBe('另一台设备已迁移旧版同步目录，请在 设置 → 同步 中加入现有空间。');
    expect(formatSyncError('Legacy WebDAV data exists at novelist/book, but its project identity cannot be verified.', trZh))
      .toBe('检测到旧版 WebDAV 目录且无法核验项目标识，请在 设置 → 同步 中查看处理说明。');

    for (const err of [
      'Sync identity conflict: remote namespace belongs to a different project',
      'Sync project identity exceeds its size limit',
      "Invalid sync project identity; restore the project's original .novelist/sync-identity.json instead of replacing its ID",
      'Invalid or unsupported sync project identity',
      'Sync identity is missing from a non-empty remote namespace.',
      'Remote project identity changed; editor sync stopped',
      'Project identity is missing',
      'Project identity changed',
    ]) {
      expect.soft(formatSyncError(err, trZh), err).toBe('远端同步目录属于其他项目，为保护数据已停止传输。请检查同步设置。');
      expect.soft(formatSyncError(err, trEn), err)
        .toBe('The remote sync folder belongs to a different project; transfer stopped to protect your files. Check Sync settings.');
    }
  });

  it('formats cloud account and keychain credential errors with precedence over generic size limits', () => {
    for (const err of [
      'No cloud account is connected on this device. Connect it in Settings → Sync.',
      'Cloud account record exceeds its size limit',
      'This device has no stored cloud password. Connect the account again.',
      'The stored cloud password belongs to another server or user and was not sent. Connect the account again.',
      'This project is linked to the cloud account alice on dav.example.com, but this device is connected to another account.',
      'The cloud account was changed or disconnected, so this operation was stopped',
    ]) {
      expect.soft(formatSyncError(err, trZh), err).toBe('云端账号凭据不可用，请在 设置 → 同步 中重新连接 WebDAV 账号。');
      expect.soft(formatSyncError(err, trEn), err)
        .toBe('Cloud account credentials are unavailable. Reconnect your WebDAV account in Settings → Sync.');
    }
  });

  it('formats WebDAV HTTP 4xx/5xx statuses and explicit auth errors', () => {
    expect(formatSyncError('WebDAV PROPFIND failed with HTTP 401', trZh))
      .toBe('WebDAV 认证或权限失败，请在 设置 → 同步 中检查账号和密码。');
    expect(formatSyncError('WebDAV GET returned 403 Forbidden', trZh))
      .toBe('WebDAV 认证或权限失败，请在 设置 → 同步 中检查账号和密码。');
    expect(formatSyncError('The server rejected the user name or app password. Create a new app password for this device at your provider and connect again.', trEn))
      .toBe('WebDAV credentials or folder permissions were rejected. Check your username, password, and permissions in Settings → Sync.');
    expect(formatSyncError('The server refused access to this folder. Check that the URL points into your own files', trEn))
      .toBe('WebDAV credentials or folder permissions were rejected. Check your username, password, and permissions in Settings → Sync.');
    expect(formatSyncError('WebDAV PROPFIND returned 503 Service Unavailable', trZh, { autoRetry: true }))
      .toBe('同步服务器暂时繁忙，正在自动重试。');
    expect(formatSyncError('WebDAV PROPFIND returned 503 Service Unavailable', trZh, { autoRetry: false }))
      .toBe('同步服务器暂时不可用（HTTP 503），请稍后重试。');
    expect(formatSyncError('This URL does not answer as a WebDAV folder (HTTP 503)', trEn, { autoRetry: false }))
      .toBe('The sync server is temporarily unavailable (HTTP 503). Please try again later.');
    expect(formatSyncError('This URL does not answer as a WebDAV folder (HTTP 503)', trEn, { autoRetry: true }))
      .toBe('The sync server is temporarily busy. Retrying automatically.');
    expect(formatSyncError('WebDAV PUT returned 507 Insufficient Storage', trZh))
      .toBe('WebDAV 云盘空间不足（HTTP 507）。');
    expect(formatSyncError('WebDAV PUT returned 413 Payload Too Large', trEn))
      .toBe('A synced file exceeds the server size limit.');
    expect(formatSyncError('WebDAV PUT returned 500 Internal Server Error', trZh))
      .toBe('同步服务器返回错误（HTTP 500），请稍后重试或检查同步设置。');
  });

  it('formats WebDAV HTTP 3xx redirects and explicit redirect messages', () => {
    expect(formatSyncError('The server redirected to another address. Enter the final WebDAV folder URL', trZh))
      .toBe('服务器发生了重定向，请在同步设置中填写最终的 WebDAV 地址。');
    for (const status of ['301', '302', '303', '307', '308']) {
      expect.soft(formatSyncError(`WebDAV PROPFIND returned ${status} Redirect`, trZh), status)
        .toBe('服务器发生了重定向，请在同步设置中填写最终的 WebDAV 地址。');
      expect.soft(formatSyncError(`This URL does not answer as a WebDAV folder (HTTP ${status})`, trEn), status)
        .toBe('The server redirected to another URL. Enter the final WebDAV folder URL in Sync settings.');
    }
    expect(formatSyncError('WebDAV GET failed with HTTP 308', trEn))
      .toBe('The server redirected to another URL. Enter the final WebDAV folder URL in Sync settings.');
  });

  it('formats invalid or unsafe WebDAV folder and path errors', () => {
    for (const err of [
      'No WebDAV folder exists at this URL',
      'This URL does not answer as a WebDAV folder (HTTP 200)',
      'The WebDAV path already exists but is not a collection',
      "The server's WebDAV answer is invalid",
      "The server's WebDAV answer escaped the requested folder",
      'Invalid or unsafe WebDAV path',
    ]) {
      expect.soft(formatSyncError(err, trZh), err).toBe('远端地址未返回有效的 WebDAV 目录，请检查同步设置。');
      expect.soft(formatSyncError(err, trEn), err).toBe('The remote URL did not return a valid WebDAV folder. Check Sync settings.');
    }
  });

  it('distinguishes missing strong ETag from waiting-for-strong-ETag and local change races', () => {
    expect(formatSyncError('Sync a.md: Cannot safely replace remote file without a strong ETag', trEn))
      .toBe('The server did not provide a strong ETag required to safely replace or delete the remote file.');
    expect(formatSyncError('Sync a.md: Cannot safely delete remote file without a strong ETag', trEn))
      .toBe('The server did not provide a strong ETag required to safely replace or delete the remote file.');
    expect(formatSyncError('Sync a.md: Cannot safely replace remote file without a strong ETag', trZh))
      .toBe('服务器未提供安全替换或删除所需的强校验标识（Strong ETag），已跳过操作以保护远端文件。');
    expect(formatSyncError('Sync a.md: Cannot safely delete remote file without a strong ETag', trZh))
      .toBe('服务器未提供安全替换或删除所需的强校验标识（Strong ETag），已跳过操作以保护远端文件。');
    expect(formatSyncError('Sync ch1.md: Local file changed while syncing', trZh))
      .toBe('文件在同步过程中发生了变更，稍后会自动继续同步。');
    expect(formatSyncError('Sync a.md: Remote file disappeared while waiting for a strong ETag', trEn))
      .toBe('A file changed while syncing and will sync on the next pass.');
    expect(formatSyncError('Sync a.md: Remote file changed while waiting for a strong ETag', trEn))
      .toBe('A file changed while syncing and will sync on the next pass.');
  });

  it('formats local file blockers, filenames, symlinks, and size limits', () => {
    expect(formatSyncError('WebDAV GET response exceeds its size limit', trZh))
      .toBe('同步内容超过服务器大小限制。');
    expect(formatSyncError("Sync very-long.md: exceeds the server's 255-byte limit", trZh))
      .toBe('文件名过长，超过服务器限制。');
    expect(formatSyncError('Skipped "bad?.md": this filename cannot be synced to WebDAV', trEn))
      .toBe('A file name contains characters that cannot be synced to WebDAV.');
    expect(formatSyncError('Project sync does not follow symlinks: linked/ch1.md', trEn))
      .toBe('Project sync does not follow symbolic links.');
    expect(formatSyncError('Sync ch1.md: File is evicted to iCloud Drive, not deleted; download it locally before syncing', trEn))
      .toBe('A file is offloaded to iCloud Drive. Download it to this device before syncing.');
  });

  it('formats multi-line errors with deduplication and preserves idempotency', () => {
    const raw = [
      'WebDAV PROPFIND failed with HTTP 401',
      '  ',
      'WebDAV GET returned 403 Forbidden',
      'Sync ch1.md: File is evicted to iCloud Drive, not deleted; download it locally before syncing',
    ].join('\r\n');
    const formatted = formatSyncError(raw, trEn);
    expect(formatted).toBe([
      'WebDAV credentials or folder permissions were rejected. Check your username, password, and permissions in Settings → Sync.',
      'A file is offloaded to iCloud Drive. Download it to this device before syncing.',
    ].join('\n'));
    expect(formatSyncError(formatted, trEn)).toBe(formatted);
  });

  it('preserves unknown, empty, or whitespace messages and deduplicates formatted lists', () => {
    expect(formatSyncError('', trEn)).toBe('');
    expect(formatSyncError('   ', trEn)).toBe('   ');
    expect(formatSyncError('Remote listing failed', trEn)).toBe('Remote listing failed');
    expect(formatSyncError('account_secure_storage_unavailable', trEn)).toBe('account_secure_storage_unavailable');

    const formatted = formatSyncErrors([
      MACALFRED_DNS_ERROR,
      'Sync a.md: WebDAV GET failed: error sending request: client error (Connect): dns error: failed to lookup address information: nodename nor servname provided, or not known',
      'WebDAV PUT returned 500 Internal Server Error',
    ], trEn);
    expect(formatted).toEqual([
      'Could not reach the sync server. Check your network connection and retry.',
      'The sync server returned HTTP 500. Retry later or check Sync settings.',
    ]);
  });
});
