# Company settings: Languages and Handwriting

Part of the [final design](README.md) (F-026), Settings › Company. Moved out of the README to keep it under the evidence size limit;
the rules are unchanged and follow the README's Settings rules ("One look for every Settings page").

- **Languages** (C-84, [#1586](https://github.com/ColdPhase/flux/issues/1586); the founder's flow of 2026-11-20): after Spaces, for
  everyone in the company but guests; only the owner changes it. The interface stays in English.
  - The heading "Languages" and one line under it: "The languages your team works in. Search understands their word forms, and text
    in scans and photos is read in them. Agents write in the first one when nothing else says which."
  - **One card, a row per language in the list's order**: a check (`--t2`), the language's own name ("Polski", "Deutsch", "Tiếng Việt")
    and under it, in the row's second line, its English name and what it gives: "Polish · Default · Ready" on the first row, then
    "English · Ready", "Vietnamese · Ready · search without word forms" (no stemmer), "Vietnamese · Downloading… 1.8 MB, then reading 214
    earlier pictures in the background" (the pack's size; the count while there are pictures to read), "Vietnamese · Waiting to download
    1.8 MB". A pack that could not be downloaded says why and the way without internet, in the same line: "Vietnamese · Text in scans
    couldn’t be downloaded (the server answered 404). Without internet: ./flux ocr-language add vie <file>, the file from
    https://…/vie.traineddata", the command in `code`. Never a language that half works without saying so.
  - **The owner's rows end in ⋯** (the space list's quiet icon button, 32 px and 44 px on touch), always shown, with the space list's menu:
    **Move up**, **Move down** (the one that cannot apply is left out) and **Remove** (left out while it is the only language). The order
    sets the default: what moves to the top becomes "Default". A move keeps the focus on the row's ⋯ and says "English, moved to position
    1 of 3" in a polite live region. Remove is at once, with the app's 10 s Undo toast, "Deutsch removed · Undo".
  - **＋ Add a language** under the card (the quiet `plus` button, as "+ Invite") opens a card of its own, 16 px under it: a search field
    ("Search languages", the one search field), then the languages that match by their own or English name, each a row with its own name,
    its English name, the line "Search: word forms · Text in scans: ready" or "Search: basic (no word forms) · Text in scans: download
    1.8 MB" and a `secondary` **Add** at its end; under them a quiet **Close**. Add puts the language last in the list at once (the card
    stays open for another); a pack it needs downloads in the background. Six languages at most: at six, the button is the line "Six
    languages at most. Remove one to add another."
  - **On a server that does not read scans** (FLUX_FILE_OCR off) the rows say only what search does ("Ready", "Ready · search without
    word forms"), the options say only "Search: …", and one line under the card says "Text in scans and photos isn’t read on this server."
  - **While search is rebuilt** for a changed list, one line under the card says "Search is learning the new languages: 40 %. It answers as
    before until then." (the per cent when PostgreSQL reports it). A failed rebuild says "Search couldn’t learn the new languages (why). It
    answers with the ones it had." with a quiet **Try again**, which also retries a failed download.
  - Someone who cannot change it sees the same rows without ⋯ or Add and the line "Only the owner changes the languages."
- **Handwriting** (C-91, [#1580](https://github.com/ColdPhase/flux/issues/1580)): right after Languages, for everyone in the company but
  guests; only the owner changes it. It is **off** until the owner picks a key, and what it does is said in the section itself. An encrypted
  workspace's Settings have no such section (AI is always off there).
  - The heading "Handwriting" and one line under it: "Search finds words in handwriting, such as notes, whiteboards and forms filled in
    by hand, when an AI model reads the pictures Flux couldn’t read by itself. It’s off until an owner turns it on."
  - **One card with one field** (the app's Select, as Provider in Connect AI): "Pictures are read with", the options **Off** and the
    owner's own API keys as "Key name · Provider · Model" ("Work key · Anthropic · Claude Sonnet 5.5"), the keys that can read first;
    one whose model cannot see pictures, or has no price yet, is listed after them and cannot be picked, its reason in its option
    ("Cheap key · OpenRouter · Some model (This key’s model can’t see pictures)"). Picking is at once and saved by the control itself;
    a refusal is the app's toast with the server's own words. A person who cannot change it sees the card with one line, "Off" or
    "Read with Claude Sonnet 5.5 · Anthropic", and the note "Only the owner changes this."
  - **The notes under the card** (`sset-note`), one concern each, in this order and only those that apply: why it cannot work here ("This
    server doesn’t read text in scans and photos, so there is nothing to hand to a model." or "This server doesn’t run AI on API keys." or,
    for an owner, "None of your keys has a model that sees pictures. Connect one in Connect AI."); what is sent, with the provider named:
    "Only pictures Flux couldn’t read, in spaces where AI is on, are sent to Anthropic, one at a time. Never in encrypted spaces or direct
    messages. A picture costs at most $0.04, from the key’s daily budget." (or "Nothing is sent to an AI provider." while off); how many wait
    ("12 pictures are waiting to be read, earlier ones included.", asked again every 5 s while they go down); and why it stopped, in words,
    never a code ("The key’s daily budget is used up. Pictures wait for tomorrow.").
  - In search, a hit made from such text says "File · read by AI" where an ordinary file's says "File".
