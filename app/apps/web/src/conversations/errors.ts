import { ApiError } from '../api/client';
import { t } from '../i18n';

/** The sentence a failed read or write of the conversation shows (the `conversations` messages are loaded by the pane that reads it). */
export function readableError(error: unknown) {
  if (error instanceof ApiError && error.status === 404) return t('conversations.error.gone');
  if (error instanceof ApiError && error.status === 403) return t('conversations.error.readOnly');
  return error instanceof Error ? error.message : t('conversations.error.save');
}
