-- A person's own interface language (#1586 part 2, C-95): the language Flux speaks to them, in the app and in the emails and push
-- notifications it sends them. `interface_language` is the language in use (a code Flux ships a translation of; 'en' is the source);
-- `interface_language_auto` is true while it follows the browser, the default: the web app then saves the language of the browser it is
-- open in whenever that differs, as it does for `time_zone`. Existing people keep what they had, English, and follow their browser from
-- their next visit; nothing is lost and no row is rewritten. The values are checked by the API, not here, so a later language is no migration.
ALTER TABLE public.auth_users
  ADD COLUMN interface_language text NOT NULL DEFAULT 'en',
  ADD COLUMN interface_language_auto boolean NOT NULL DEFAULT true;
