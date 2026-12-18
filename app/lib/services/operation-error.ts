export const OPERATION_ERROR_EVENT = 'novelist-operation-error';
export const OPERATION_ERROR_CLEAR_EVENT = 'novelist-operation-error-clear';
export const SYNC_ERROR_SOURCE = 'sync';

export function notifyOperationError(message: string, source?: string): void {
  window.dispatchEvent(new CustomEvent(OPERATION_ERROR_EVENT, {
    detail: source ? { message, source } : { message },
  }));
}

export function clearOperationError(source: string): void {
  window.dispatchEvent(new CustomEvent(OPERATION_ERROR_CLEAR_EVENT, {
    detail: { source },
  }));
}
