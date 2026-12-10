import type { email as source } from '../en/email.js';

// Polska wersja e-maili serwera: te same klucze co angielskie źródło, brakujący klucz nie skompiluje się (docs/development/i18n.md).
export const email: Record<keyof typeof source, string> = {
  'email.notification.subject': 'Nowa aktywność we Flux',
  'email.notification.intro': '{company, select, none {W Flux jest dla Ciebie coś nowego.} other {W Flux w firmie {company} jest dla Ciebie coś nowego.}}',
  'email.notification.open': 'Otwórz to we Flux (może trzeba będzie się zalogować):',
  'email.notification.privacy': 'Flux nigdy nie umieszcza w e-mailu wiadomości ani szczegółów przestrzeni. Wybierz, co ma do Ciebie docierać e-mailem:',
  'email.notification.stop': 'Przestań wysyłać powiadomienia e-mailem na ten adres:',
};
