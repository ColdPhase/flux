import { t, type T } from '../i18n';
import { groupRecoveryCode } from './passphrase';

// The file of a recovery code, in the language in use. It is apart from `passphrase.ts` so that this file's words (which reach the interface
// text) never enter the password rules, which are tested without the browser.

/**
 * The text of the file the person keeps: the code, what it is for and where it belongs. It is made here, in the browser, and goes into
 * the file and to the server once; nothing about it is stored in the browser.
 */
export function recoveryCodeFile(say: T, spaceName: string, code: string, origin: string, madeOn: Date = new Date()): string {
  const lines = groupRecoveryCode(code);
  return [say('encryption.file.title', { name: spaceName }), '', lines.length === 8 ? lines.slice(0, 4).join('-') : lines.join('-'), lines.length === 8 ? lines.slice(4).join('-') : '', '',
    say('encryption.file.made', { date: madeOn.toISOString().slice(0, 10), origin }), '',
    say('encryption.file.opens', { name: spaceName }),
    say('encryption.recovery.gone', { name: spaceName }), ''].join('\n');
}

/** Offers the file to the browser's download. Returns once the browser has it; the text is not kept. */
export function downloadRecoveryCode(spaceName: string, code: string): void {
  const url = URL.createObjectURL(new Blob([recoveryCodeFile(t, spaceName, code, window.location.origin)], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `recovery-code-${spaceName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'space'}.txt`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
