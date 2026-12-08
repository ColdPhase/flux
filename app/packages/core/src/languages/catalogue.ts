/**
 * The languages a company can work in (C-84, #1586): what the owner picks in Settings › Company › Languages, and what each gives search and OCR.
 *
 * - `stemmer`: the stemmer of pg_search 0.26.6 (Flux's database image) for the language, which gives search its word forms; null: searched as
 *   written, accents folded ("basic"). pg_search 0.26.6 has 20 (measured 2026-12-08: `'…'::pdb.simple('stemmer=…')` refuses any other name).
 * - `pack`: Tesseract's "fast" model for the language from the official repository tesseract-ocr/tessdata_fast at {@link TESSDATA_FAST}'s commit:
 *   its file name, its size and its sha256 (each file downloaded and hashed on 2026-12-08; the sizes are those GitHub's contents API lists for that
 *   commit). `shipped`: the image holds it (docker/Dockerfile, stage `ocr-packs`, which checks the same hash); any other is downloaded from
 *   {@link packUrl} only when the owner adds the language, and refused when its size or hash differs.
 *
 * Only languages written with spaces between words are listed: search finds words at spaces, so Chinese, Japanese, Thai, Lao, Khmer, Burmese, Tibetan
 * and Dzongkha would only half work. Historical forms and script variants of tessdata_fast are left out (Serbian in Latin letters is its own entry).
 * Codes are BCP 47: ISO 639-1 where there is one, else ISO 639-3.
 */
export interface LanguageEntry {
  code: string;
  /** Its name in English, and its own. */
  name: string;
  native: string;
  stemmer: string | null;
  pack: { name: string; bytes: number; sha256: string; shipped: boolean };
}

export const TESSDATA_FAST = { repository: 'https://github.com/tesseract-ocr/tessdata_fast', commit: '87416418657359cb625c412a48b6e1d6d41c29bd' } as const;
/** The one address a pack is ever downloaded from. */
export const packUrl = (pack: string) => `https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/${TESSDATA_FAST.commit}/${pack}.traineddata`;

const l = (code: string, name: string, native: string, stemmer: string | null, pack: string, bytes: number, sha256: string, shipped = false): LanguageEntry =>
  ({ code, name, native, stemmer, pack: { name: pack, bytes, sha256, shipped } });

export const LANGUAGES: readonly LanguageEntry[] = Object.freeze([
  l('af', 'Afrikaans', 'Afrikaans', null, 'afr', 2652786, '126d480bfae95be2a911ed4916465e27bde75fea2da631e21b96762e5f239646'),
  l('am', 'Amharic', 'አማርኛ', null, 'amh', 5470094, '3ec3311833a108e07d58a1152b00c0cf1848752e4f85769d46e8ca2b718a2ccc'),
  l('ar', 'Arabic', 'العربية', 'arabic', 'ara', 1432056, 'e3206d3dc87fd50c24a0fb9f01838615911d25168f4e64415244b67d2bb3e729'),
  l('as', 'Assamese', 'অসমীয়া', null, 'asm', 2045427, '299c7f6135ac72ca4820d4c39e3cf65b32b24127fc78c4938d11153adbb9fa77'),
  l('az', 'Azerbaijani', 'Azərbaycan dili', null, 'aze', 3524799, 'a365310848aecb739f19369cb3831d4660fcd9345d798e91a3042455f9ccc9f0'),
  l('be', 'Belarusian', 'Беларуская', null, 'bel', 3692098, '9c6668a0b202f3dcfe074b64620d108e1902ca7498a40b5a11b4a3da6112d58f'),
  l('bn', 'Bengali', 'বাংলা', null, 'ben', 855841, '31163084c279aaebd376216f0c3d5c17ad4b5fee8db49dae79c20000b5de5964'),
  l('bs', 'Bosnian', 'Bosanski', null, 'bos', 2498242, '6cc8cc87cf1afbfa6a41febb725dbadb14bed96a46685906440a6eb8a7892f04'),
  l('br', 'Breton', 'Brezhoneg', null, 'bre', 6335007, 'db8b31f76b986d63b82dfff9e84e252bf5f7dc53d9128167aaab18b3ec96dd49'),
  l('bg', 'Bulgarian', 'Български', null, 'bul', 1675212, 'aebc9b0fcc8cfaf8a9f38a02bb7b85052bd850744696a2c11cf0081820e5b21e'),
  l('ca', 'Catalan', 'Català', null, 'cat', 1146012, '250db73cd5b380d2798581295dc12f20d0828cdb335a65d833d12dfdbf57117d'),
  l('ceb', 'Cebuano', 'Cebuano', null, 'ceb', 716214, '346a39de801495c93ece6656d018d7d19d298af7db42d82ebae99dfe8ee14961'),
  l('cs', 'Czech', 'Čeština', 'czech', 'ces', 3795684, '934bcaf97ef3348413263331131c9fa7f55f30db333c711929c124fb635f7e1b'),
  l('chr', 'Cherokee', 'ᏣᎳᎩ', null, 'chr', 374944, 'a4da60d844ebb9dbaeb8843a92290083c1fd275b167fc9c9686d790ccd311fab'),
  l('co', 'Corsican', 'Corsu', null, 'cos', 2299099, '018952d1b4b3d4fd6ee5ebbacf90603c9cef6221951359937c274fe1f190f8d3'),
  l('cy', 'Welsh', 'Cymraeg', null, 'cym', 2208919, '7f6ee3374749645a7c92dfe773f5c3d6492194d371712ecfd775edc53c363fb4'),
  l('da', 'Danish', 'Dansk', 'danish', 'dan', 2580059, 'acb1fd074487a31d1294fcdfd7d7c673467ffd8aeacb2ccd61ebcbf04eb4e2fa'),
  l('de', 'German', 'Deutsch', 'german', 'deu', 1525436, '19d219bbb6672c869d20a9636c6816a81eb9a71796cb93ebe0cb1530e2cdb22d', true),
  l('dv', 'Dhivehi', 'ދިވެހި', null, 'div', 1774535, '06051412588963b34b663cc59a468dbf10753329f015ccd574ee711e8c6b84c3'),
  l('el', 'Greek', 'Ελληνικά', 'greek', 'ell', 1419514, '4fba8a0b461038d51f1c20d043d4f2ac38c4e778f1b90830847f7bd8fa3ba726'),
  l('en', 'English', 'English', 'english', 'eng', 4113088, '7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2', true),
  l('eo', 'Esperanto', 'Esperanto', null, 'epo', 4728393, '71181a6a07af3812aeedfa1aa993623424f4b8a6aac3e271b36ec11774e674d9'),
  l('et', 'Estonian', 'Eesti', null, 'est', 4458101, '515d4a773682b286369511e83fe412bcff16a92a886f99c761c1d760a7e30456'),
  l('eu', 'Basque', 'Euskara', null, 'eus', 5175921, '40e7418296c355d9fd9ca843d115c51e740089e576e887443e61704823cd6624'),
  l('fo', 'Faroese', 'Føroyskt', null, 'fao', 3439772, '0ed46203c283c952b7de0530d1c6e6ac9a25a79773fb89cadd149275ffea9a80'),
  l('fa', 'Persian', 'فارسی', null, 'fas', 431500, 'db1c0a91208aff00d3cf1ed2c1d23f76419afd5f024688b4f71adc3f2ce4a505'),
  l('fil', 'Filipino', 'Filipino', null, 'fil', 1841715, '2b17f68014ab44b88b5e2334ebcd0ce0090d9af7c6fbef6fab22e0bbd9a934dd'),
  l('fi', 'Finnish', 'Suomi', 'finnish', 'fin', 7865732, '61a04cd62b507c3d9ae0e1cda399e6715ebf49dea9df47897c8acdcd3bd3e13c'),
  l('fr', 'French', 'Français', 'french', 'fra', 1130365, 'ced037562e8c80c13122dece28dd477d399af80911a28791a66a63ac1e3445ca', true),
  l('fy', 'Western Frisian', 'Frysk', null, 'fry', 1906018, '7c9dbc47ef3848e33b623d1b927dd4d998ed39ff750fbc0f14aeb0f627b5da15'),
  l('gd', 'Scottish Gaelic', 'Gàidhlig', null, 'gla', 3068307, 'cb7b206d9f56b601d1666683ea8a516c8bb9c04362dbb874fc9665b339b72adf'),
  l('ga', 'Irish', 'Gaeilge', null, 'gle', 1181824, '2fe9ba6119aac7e2a20d6cfb69ed91afe9520f41bc7e3a903f84280f2663858d'),
  l('gl', 'Galician', 'Galego', null, 'glg', 2554555, '7947619c5544d86849f563bd737ad90dbea9f5319fbd838c4747a7a1cd40b260'),
  l('gu', 'Gujarati', 'ગુજરાતી', null, 'guj', 1418394, 'fa69658614b4946a9afae8853d67e0689838803dfa3d12c2e35ec53ee6f8df34'),
  l('ht', 'Haitian Creole', 'Kreyòl ayisyen', null, 'hat', 1976902, '842e489a0e0eb12c72b5cb12e9e6624aae5928de1d097d76445474c263ce8b5a'),
  l('he', 'Hebrew', 'עברית', null, 'heb', 961404, '11f9e43ab227f786352a50f75c94c2e9906f1baba86d93276da19da7ce0904db'),
  l('hi', 'Hindi', 'हिन्दी', null, 'hin', 1122751, '4c73ffc59d497c186b19d1e90f5d721d678ea6b2e277b719bee4e2af12271825'),
  l('hr', 'Croatian', 'Hrvatski', null, 'hrv', 4103348, '9e515d9832ce259dbab550b1cc6b998f8b929faf2edacaaca981b05adb130571'),
  l('hu', 'Hungarian', 'Magyar', 'hungarian', 'hun', 5296273, '35067e7cfe102dcdc953f9a758fdfaa6296b17a1ee6d874ee780fa306430b9fb'),
  l('hy', 'Armenian', 'Հայերեն', null, 'hye', 3463717, 'b701d0d95799a716143dedb0197504e56f27a1bb133d6607ff5778c6988cb67c'),
  l('iu', 'Inuktitut', 'ᐃᓄᒃᑎᑐᑦ', null, 'iku', 2802266, '81ef16ee0fa0a3548c8a2d1ff10786e3278b6720e51cefd9a81a506f52660223'),
  l('id', 'Indonesian', 'Bahasa Indonesia', null, 'ind', 1122661, '69786901da87ab8766c1ea7fbb10b28f2110c14da3f6c8f2735df131fba95d88'),
  l('is', 'Icelandic', 'Íslenska', null, 'isl', 2278973, '5ec828c363f3f0062c3caf08216677cf5f3c0c981b05fab445123a16b98f10a9'),
  l('it', 'Italian', 'Italiano', 'italian', 'ita', 2701314, 'b8f89e1e785118dac4d51ae042c029a64edb5c3ee42ef73027a6d412748d8827', true),
  l('jv', 'Javanese', 'Basa Jawa', null, 'jav', 2982741, '46107b6bed3bf2d9617e5e192e52524e368242543fead1a7175c363dddd400f2'),
  l('kn', 'Kannada', 'ಕನ್ನಡ', null, 'kan', 3608331, 'bd31e6b6ae93271e3bcf5383d306d8eefbb91542937cd6d735a5930c970e61d8'),
  l('ka', 'Georgian', 'ქართული', null, 'kat', 2524769, '557abb6f1c68bc1b286f1bdd00bb6b82f85a427a91899807dab6c2f6c7986731'),
  l('kk', 'Kazakh', 'Қазақ тілі', null, 'kaz', 4734644, 'fcc01eed3815a42b9c6321c4c9d3606f39b166cbf95ade98b7d8d12063eae53d'),
  l('ky', 'Kyrgyz', 'Кыргызча', null, 'kir', 9928497, '9777956300900b528d26932cf80693f95e75143433fb851d567194bcc38a31ae'),
  l('kmr', 'Kurdish (Kurmanji)', 'Kurmancî', null, 'kmr', 3568615, 'a3ef2daa828399ca8d6ae69edfa21ed21aa5abb3f868e2024d3235406312e7b6'),
  l('ko', 'Korean', '한국어', null, 'kor', 1677415, '6b85e11d9bbf07863b97b3523b1b112844c43e713df8b66418a081fd1060b3b2'),
  l('lv', 'Latvian', 'Latviešu', null, 'lav', 2717247, '7d9eaf22254b381f18b806cd6cb647862a397a7221adbce3e22cc421793a8847'),
  l('lt', 'Lithuanian', 'Lietuvių', null, 'lit', 3154896, '1e383df5b055583bc01cb5764ecdf74c540753f2cb3f8205e7105361da4bc989'),
  l('lb', 'Luxembourgish', 'Lëtzebuergesch', null, 'ltz', 2606426, '5516a78efa30c050da7eb0727fec3de59670c19735c00678a67fdad98e4b3ec1'),
  l('ml', 'Malayalam', 'മലയാളം', null, 'mal', 5275996, 'bd05cbf1b197e7810d2903419aedb06f9ef77bfedf50b358673c1d18d707cdb4'),
  l('mr', 'Marathi', 'मराठी', null, 'mar', 2118233, '0ba3f2d116972e72fe9e176bc84c38e81dfb6670f4ed1f7f6c8e16a27da7cb61'),
  l('mk', 'Macedonian', 'Македонски', null, 'mkd', 1600188, '58622bf154830fa62103359938564aeb8112b929759e22a48224f3ecfaac34c6'),
  l('mt', 'Maltese', 'Malti', null, 'mlt', 2308796, '3040b443d5d49e4183da0eaaf58d1033c3a616153d35d2342a56777f9bbb31c7'),
  l('mn', 'Mongolian', 'Монгол', null, 'mon', 2137042, 'a151a3806d61ac43619cd383896d551ba5c3b07388ffec6fc83c8c604d677570'),
  l('mi', 'Māori', 'Te reo Māori', null, 'mri', 862973, '8552be985e8fa0210d6d815d736151d645089b590a56f2d92391fb864e8bf9c9'),
  l('ms', 'Malay', 'Bahasa Melayu', null, 'msa', 1747801, 'e41a3e5febfec50c90371eb1cbb17a48b10cad387900e3420b1f134c1b766cba'),
  l('ne', 'Nepali', 'नेपाली', null, 'nep', 1002911, '280ba9450b4f21afbf5985e0de87857b75a972577c50ef0603c141ddde4f1cb8'),
  l('nl', 'Dutch', 'Nederlands', 'dutch', 'nld', 6050296, 'ced0e5e046a84c908a6aa7accbef9a232c4a5d9a8276691b81c6ee64d02963f6', true),
  l('no', 'Norwegian', 'Norsk', 'norwegian', 'nor', 3610079, '0451eb4f8049ae78196806bf878a389a2f40f1386fe038568cf4441226ba6ef2'),
  l('oc', 'Occitan', 'Occitan', null, 'oci', 6322087, '747b9be4c5b80b4c730ce4f426a3b85060a1bb0de54cd566fcbdcb7f407940c9'),
  l('or', 'Odia', 'ଓଡ଼ିଆ', null, 'ori', 1480066, '36f3135e61d501a3acfad41f5fe60b8e791274fff4c5375c969fdcca980cdbac'),
  l('pa', 'Punjabi', 'ਪੰਜਾਬੀ', null, 'pan', 497721, '1ec0907fc3534065ea9ae190c6bb7ec9e5c74fd9d2fa996aaec7407f11ad8131'),
  l('pl', 'Polish', 'Polski', 'polish', 'pol', 4765518, 'c4476cdbc0e33d898d32345122b7be1cbf85ace15f920f06c7714756e1ef79b2', true),
  l('pt', 'Portuguese', 'Português', 'portuguese', 'por', 1982756, 'c4932b937207a9514b7514d518b931a99938c02a28a5a5a553f8599ed58b7deb', true),
  l('ps', 'Pashto', 'پښتو', null, 'pus', 1772087, 'f15550bfe3a20ca781cf5afb7b2af6ee769c6521cf4bb990848e72856b484600'),
  l('qu', 'Quechua', 'Runa Simi', null, 'que', 5026336, '9a3f78b010254ae237a7ca89e65e6d0c349221e437ac1575df1877e63a76bf57'),
  l('ro', 'Romanian', 'Română', 'romanian', 'ron', 2376323, '9adfde6b51ba4b97efd10ea37c3070fd3fc2bad7815e81f5c3c198cd96216cc9'),
  l('ru', 'Russian', 'Русский', 'russian', 'rus', 3861738, 'e16e5e036cce1d9ec2b00063cf8b54472625b9e14d893a169e2b0dedeb4df225', true),
  l('si', 'Sinhala', 'සිංහල', null, 'sin', 1727413, 'bc75c6df2375a30c9f7e759fa7d4b58ae3ecf9ce72668a702d01acb13e551422'),
  l('sk', 'Slovak', 'Slovenčina', null, 'slk', 4427661, 'fbcc400a9c74c6a13d922fcb1211b655d1b165387b675ed75cd2dbd756b974a5'),
  l('sl', 'Slovenian', 'Slovenščina', null, 'slv', 3003829, 'b937632c17ce5fdf20535d25feec044da10a0c4c8234f4302d5606fd671cf60d'),
  l('sd', 'Sindhi', 'سنڌي', null, 'snd', 1694035, 'f25cae3b325b0a6dc4dd5d8aeb3ac40b129a18bdd92666317022ee198f7878a7'),
  l('es', 'Spanish', 'Español', 'spanish', 'spa', 2294433, '6f2e04d02774a18f01bed44b1111f2cd7f3ba7ac9dc4373cd3f898a40ea6b464', true),
  l('sq', 'Albanian', 'Shqip', null, 'sqi', 1874705, '1d89621d9afe8ddf35b403ecf8951edea52c3a960d241f287b1a7b2c5ba8daac'),
  l('sr', 'Serbian', 'Српски', null, 'srp', 2149931, 'aa41ae3d9cc705e60d398ab38a5c3cc8b772c0d420c7d4f0859beb13d0e321b6'),
  l('sr-Latn', 'Serbian (Latin)', 'Srpski', null, 'srp_latn', 3281787, '54b2e001bd8a336bdffc249c1487b8b7cb712f0a031f2551930ba050ebefa2a0'),
  l('su', 'Sundanese', 'Basa Sunda', null, 'sun', 1369500, 'fa939213b005b3477a1032b7222f63cd0b0ac486f83fd9554caf653d6e6c6ffe'),
  l('sw', 'Swahili', 'Kiswahili', null, 'swa', 2167651, '395439d1ec308535066cbaea9b15e0e4cc81f8609170af76ab7e7e8d3ec42f3e'),
  l('sv', 'Swedish', 'Svenska', 'swedish', 'swe', 4167034, 'f7304988d41f833efebcc2d529df54b1903ecebbc3da1faabd19a0fddd4fe586'),
  l('ta', 'Tamil', 'தமிழ்', 'tamil', 'tam', 3237963, 'd02fbec24be4b07e32e80d0ccfc3b6b67a3c5d61c9d0a7c8532677990912c6ec'),
  l('tt', 'Tatar', 'Татарча', null, 'tat', 1072896, '7ad946d753f4b9688e4e4bcf525a931f486da4aaa9020e32b6a7262718bdf093'),
  l('te', 'Telugu', 'తెలుగు', null, 'tel', 2769654, 'd10691fddd5b67802e1c12800ebb321d3b8bcd8d24a2ac3ff206f93188c04ab5'),
  l('tg', 'Tajik', 'Тоҷикӣ', null, 'tgk', 2602685, '7b32ed1374649b9b44b9a20ed07f1e86c1e1004c3bd11ce182496a47a18cb321'),
  l('ti', 'Tigrinya', 'ትግርኛ', null, 'tir', 378822, '73d7430c22a062b061f603a2c1d70c4ea4aa092f7a932a97921926e15b4fdb3d'),
  l('to', 'Tongan', 'Lea fakatonga', null, 'ton', 947249, '23d36448a3c59499da59502419ffcaa279056fa369a0fa2c798e066321d01bd1'),
  l('tr', 'Turkish', 'Türkçe', 'turkish', 'tur', 4550554, '7393381111e1152420fc4092cb44eef4237580d21b92bf30d7d221aad192c6b7'),
  l('ug', 'Uyghur', 'ئۇيغۇرچە', null, 'uig', 2794272, '163b360268c39fc69e0c0dc9299c06dfe7a6c51ef8f33766da75022217b69b22'),
  l('uk', 'Ukrainian', 'Українська', null, 'ukr', 3825102, 'd59e53e2bded32f4445f124b4b00240fcac7e8044c003ab822ccb94f0b3db59b', true),
  l('ur', 'Urdu', 'اردو', null, 'urd', 1398718, '62e8250ce2a994106e313a82e26a516a39e2cf159d0ce3c5b5008387fd0d555f'),
  l('uz', 'Uzbek', 'Oʻzbekcha', null, 'uzb', 6470703, '0e39021eefe692906b50d9bd22e580fa57fe43fa35db6846ad8b6369ddc21ea8'),
  l('vi', 'Vietnamese', 'Tiếng Việt', null, 'vie', 531275, '79df64caf7bcfb2a27df5042ecb6121e196eada34da774956995747636d5bfa1'),
  l('yi', 'Yiddish', 'ייִדיש', null, 'yid', 545606, 'f9a3d74076460a505dc0c6b59a0f5bd1108c6436d570954223b3695988d1666d'),
  l('yo', 'Yoruba', 'Yorùbá', null, 'yor', 963400, '17ab3855f1ba9056183759a84e4c11cebf417a7d3c8c2cdcc37537d7fbffba3d'),
]);

const BY_CODE = new Map(LANGUAGES.map((language) => [language.code, language]));
export const catalogueLanguage = (code: string): LanguageEntry | null => BY_CODE.get(code) ?? null;

/** What every Flux had before C-84, and what a new one starts with (migration 0118). */
/** A language's pg_search stemmer (C-84 (2)), or null: what search's index builds its fields with. */
export const languageStemmer = (code: string) => catalogueLanguage(code)?.stemmer ?? null;

export const DEFAULT_COMPANY_LANGUAGES: readonly string[] = Object.freeze(['pl', 'en']);
/**
 * At most this many (C-84 (5)): each language with a stemmer adds a title and a body field to the index and to every search's clauses, and OCR
 * tries each pack on a word it is unsure of.
 */
export const COMPANY_LANGUAGES_MAX = 6;
