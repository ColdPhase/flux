# Company languages: search stemmers, OCR packs and how a pack is fetched

**Status:** research for [#1586](https://github.com/ColdPhase/flux/issues/1586) part (1), 2026-12-08, recorded as
[C-84](../decisions.md). The founder's flow and upgrade rules of 2026-11-20 (the issue's comment) are the acceptance; this memo answers the
three open points it left: which stemmers exist, which OCR packs ship in the image, and how fetching another pack fits "every outbound path
is off by default".

Labels: **observed** (measured here on 2026-12-08, AMD Ryzen 9 7900X, Docker 29.4.2), **upstream** (a primary source, dated), **inference**
(my reading). Raw logs and scripts stay outside the repository in the batch's evidence folder; only synthetic text was used.

## 1. Stemmers in Flux's database image

- **Observed** in Flux's database image (PostgreSQL 18.7, ParadeDB pg_search **0.26.6**, `docker/database/Dockerfile`): pg_search's `pdb.simple`
  tokenizer accepts `stemmer=` with exactly these 20 languages: Arabic, Czech, Danish, Dutch, English, Finnish, French, German, Greek,
  Hungarian, Italian, Norwegian, Polish, Portuguese, Romanian, Russian, Spanish, Swedish, Tamil, Turkish. Any other name is refused
  when the index is made. **There is no Ukrainian stemmer** (nor Vietnamese, Bulgarian, Catalan, …).
- **Observed**, German with `ascii_folding=true`, `stemmer=german`: "Häuser Haus Rechnungen Rechnung Bestellungen bestellt Straße Fußgänger"
  → `haus haus rechnung rechnung bestell bestellt strass fussgang`. Ukrainian without a stemmer tokenizes Cyrillic words as written;
  Vietnamese folds to plain letters ("Tiếng Việt hóa đơn" → `tieng viet hoa don`).
- **Inference:** a language without a stemmer still gets accent folding and exact words through the fields every index has (the
  hyphen-joined field, 0085) and the per-language fields of the others; it needs no field of its own. Settings says so: "search without
  word forms".

## 2. Changing the index without stopping search

- **Observed** on a probe table of 600,000 short synthetic rows: `CREATE INDEX CONCURRENTLY … USING bm25` works and took 17 s on two
  parallel workers; reads and writes went on. While it runs, queries use the old index; `pg_stat_progress_create_index` reports
  `tuples_done` / `tuples_total` for it.
- **Observed:** with two valid BM25 indexes on one table pg_search plans with the **newest** one. A query naming a field only the older one
  has then fails ("field 'title_pl' is not part of the pg_search index"). `DROP INDEX CONCURRENTLY` of the old one and `ALTER INDEX … RENAME`
  of the new one work, and the renamed index serves queries and writes.
- **Consequence (C-84 (2)):** a search names only the fields both indexes hold while a build runs (the company row says which), the worker
  waits 10 s for searches that read the old row, builds the new index concurrently, drops the old one and renames the new one. Search keeps
  answering throughout.

## 3. OCR packs

- **Upstream:** Tesseract's official trained data, `tesseract-ocr/tessdata_fast`, Apache-2.0, at commit
  `87416418657359cb625c412a48b6e1d6d41c29bd` (2024-08-01, the repository's latest commit on 2026-12-08). Every `.traineddata` of that commit
  was downloaded and hashed (126 files); the sizes equal those the GitHub contents API reports. The "fast" models are the integer LSTM
  models Tesseract's documentation recommends for speed.
- **Observed**, fast against the `4.0.0_best_int` data v0.2.2 ships (tesseract.js-core 6.1.2 in Node, one picture each, `pol+eng`):

  | Picture | best_int | fast |
  | --- | --- | --- |
  | `faktura.png` (C-70's Polish fixture) | confidence 95, 16 words, 302 ms, 118 MiB | confidence 95, 16 words, 248 ms, 107 MiB |
  | `faktura.jpg` | 95, 16 words, 302 ms, 117 MiB | 95, 16 words, 223 ms, 105 MiB |
  | `landscape.jpg` (no text) | 36, no word kept | 46, no word kept |

  The same text came out ("kalibratorów", "Zażółć gęślą jaźń"); fast is smaller, faster and lighter. With six packs at once
  (`pol+eng+deu+ukr+fra+spa`) the invoice still read at 95 in 278 ms and 123 MiB, the landscape at 49 with no word kept: C-70's thresholds
  (60, three words) still hold.
- **Shipped set (choice):** Polish, English, German, French, Spanish, Italian, Portuguese, Dutch, Ukrainian and Russian: 32.25 MB raw,
  15.1 MB compressed with `gzip -9`, against 5.6 MB of today's two best_int packs (**the image grows by about 9.5 MB**). Every other pack
  of a language written with spaces between words is in the manifest (98 languages in all) and downloaded on demand, from 0.37 MB
  (Cherokee) to 12 MB; Vietnamese is 0.53 MB (the issue's "1.8 MB" was illustrative).
- **Left out:** languages written without spaces (Chinese, Japanese, Thai, Lao, Khmer, Burmese, Tibetan, Dzongkha), whose words neither
  search's tokenizer nor its stemmers split; historical and script packs (Fraktur, `osd`, `equ`, Middle English and the like). Settings
  shows only languages Flux can serve, so none is half-working.

## 4. Fetching a pack and "every outbound path is off by default"

- The shipped packs work offline and need nothing.
- **Decision (C-84 (3)):** a pack that is not shipped is downloaded **only** when the owner adds that language in Settings, where its size was
  shown ("Text in scans: download 0.5 MB"). That Add is the consent to that one fetch. Nothing is fetched while the operator's
  `FLUX_FILE_OCR` is off, and nothing else is ever fetched.
- The download goes only to the release manifest's address, `https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/<commit>/<pack>.traineddata`.
  Redirects are refused, it may be at most the manifest's size, and the file is kept only when its sha256 is the manifest's. It lands in the files
  volume, never the image (`ocr-languages/<pack>.<sha256>.traineddata`), and is checked against its name again before OCR reads it.
- Offline: `./flux ocr-language add <code|pack> <file>`, the same check. Settings shows that command and the address when a download fails.
- **Inference:** this keeps the rule's intent (no traffic an operator did not cause, with its cost shown) without a second switch.
  The operator's own switch (OCR on) and the owner's Add are both needed.

## 5. Upgrades (the founder's acceptance)

- The list is a row of the database (`company_languages`, migration 0119), so `./flux upgrade` carries it and backups hold it.
  Existing installs get Polish and English, the languages v0.2.2 searched and read, so nothing changes until the owner edits the list.
- Packs are a cache in the files volume: replacing images never removes them. A release whose manifest has a new hash downloads the new
  file beside the old one and keeps using the old one until the new one is verified. A pack that moved into the image is used from there
  and its download is removed. A restore onto a new server downloads what is missing again, or takes it by the offline command.
- A release that changes the index's definition (a stemmer, a field) raises `SEARCH_INDEX_DEFINITION`, and the worker rebuilds as in §2.
