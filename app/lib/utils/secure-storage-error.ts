import { t } from '$lib/i18n';

/** Readable text for a command error, including the vault's bare error code. */
export function describeCredentialError(error: string): string {
  return error.includes('account_secure_storage_unavailable')
    ? t('account.error.account_secure_storage_unavailable')
    : error;
}
