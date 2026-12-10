# A video

Part of the final design "Prostota" ([README](README.md)), kept in its own file because the README is at its size limit
(`docs/agents/evaluation.md#evidence-size`). It is the same design source: the message, the composer and the Wiki's file card in the README refer to it.
Decision [C-61](../../product/decisions.md); issues [#1352](https://github.com/ColdPhase/flux/issues/1352) (founder decision, 2026-11-13) and
[#1761](https://github.com/ColdPhase/flux/issues/1761) (founder direction, Hubert, 2026-12-10: "a video must be watchable in the chat itself, as in common chat
apps"; it replaces the 56 px row and the separate dark viewer in messages). MP4, WebM and MOV that the browser plays natively, or that the server has made
playable (#1761), play inside Flux; the drawing adds no new surface: the frame is a part of the message's bubble.

- **The frame** (a space's message, a direct message, an agent's chat; the same component in all three). It stands in the bubble where the file row stood, **360 px
  wide at most on a computer and the bubble's width on a phone**, radius `--r`, in the **video's own shape**: its poster's width over its height, held between
  3:4 (a phone video held upright) and 2:1 (a panorama), the poster cropped to fill (`object-fit: cover`) where the shape is held; the shape is the video's own (see below), else the poster's, else 16:9.
  The poster is the first frame the sender's browser drew. Over it, **one play glyph** (the voice note's icon, 22 px, in a 52 px round scrim `rgba(0, 0, 0, .55)`,
  white) in the centre, and the **duration** ("0:42", Geist Mono `--fs-xs`, white on the same scrim, radius `--r-sm`) at the bottom left. No file name, no size and no
  download button on it. A video without a poster (the sender's browser could not draw one) is the frame on `--sub` with the file name at the top left in `--t2`
  and the same glyph and time. The whole frame is one button named "Play {name}" (focus ring `--ring`, inset).
- **It plays in place.** Pressing the frame replaces the poster, in the same box (the message does not move or resize), with the video: `object-fit: contain` on
  black, the browser's own controls (`controls`, `playsinline`, `preload="metadata"`), started by that press (one click, as
  [#1424](https://github.com/ColdPhase/flux/issues/1424) asked; a browser that refuses sound before a press on the player itself leaves it paused with its controls).
  It starts at once and seeks without loading the file: the bytes come in ranges from the video route. **Only one video plays at a time**: starting another pauses the
  first. **Leaving the conversation stops the video and its download.** There is no separate dark viewer for a message's video.
- **Full screen.** The frame has its own full-screen button, top right over the picture (a 32 px round scrim with the "full" icon, 44 px on a phone; on a computer it
  appears on hover and focus, on a phone it is always there): it asks the browser's own full screen for the video, and on an iPhone, whose WebKit has no element full
  screen, it opens the video's own player (`webkitEnterFullscreen`). The browser's own full-screen button is then hidden on the frame so that there is one (in full
  screen the browser's returns, with its way out). Esc or the browser's way out returns to the frame.
- **Download is in the message's ⋯ menu only**, the same on the computer's menu and the phone's sheet: after Copy link and Copy text, before Pin, **Download**
  (with the file's name when a message holds several videos). The frame has no download button and the browser's own download item is turned off. In an encrypted space a
  video is an ordinary file row with its Download (the server cannot read it).
- **Preparing and failed** (the server makes the copy every supported browser plays, C-96 / #1761). The server serves the **original** while it prepares the copy and when
  the conversion failed, so the frame decides by what the browser says it can play (`canPlayType` of the original's type): **where it can, the frame is the ordinary
  playable frame** (Play works, from the original) whatever the state; **where it cannot and the video is preparing**, the poster, dimmed, with one calm line,
  **"Preparing the video…"**, no play glyph, no button; **where it cannot and the conversion failed**, or the player errors, the same frame with one line,
  **"This video can't be played here."** and **Download** (a pill at the bottom right, the file as sent). A video without a poster is never an empty box: the file's name at the
  top and its duration (its size where the file has no duration) at the bottom left, on `--sub`. A person who lost access sees "You no longer have access to this file." and nothing else.
- **The shape is known from the first paint.** The frame's aspect ratio is the video's own width over its height from the file's contract (`width`, `height`, read by the
  worker's probe as a person sees the picture: a phone video turned by a flag is upright), within 3:4 and 2:1; before the server has read it, the poster's, else 16:9.
  A portrait video does not jump when its poster arrives.
- **It moves on by itself.** A frame drawn while the video was preparing asks the server where it is (`GET /api/v1/files/:id/video-state`) when it appears, when the
  stream says a video of its place is done (`project.`, `dm.` or `assistant_run.video_ready.v1`; it names the place, not the file) and when the stream resyncs. "Preparing the
  video…" becomes Play without a reload; a frame that is open on the original keeps playing it (a play is never restarted) and takes the copy at its next press or pause.
- **The same frame in every place.** A task's comments, a decision's discussion, a Wiki page's file card and the thread's first message (the places that have no ⋯ menu)
  draw the same frame, and it carries its own **Download** icon (a 32 px round scrim top left, 44 px on a phone, always shown; the full-screen button stays top right). Where the message has the ⋯
  menu, Download is in it only. There is no 56 px video row and no separate dark viewer for a video any more.
- **The limits line** ("Only you see these files until you send · 25 MB each, pictures 5 MB, videos 200 MB · 10 files / 100 MB per message", the operator's numbers; "pictures 5 MB" is said when the operator's file cap is above it, since a picture is written again whole by the server, #1549; atlas v0.2.2) is not under
  the composer the whole time files are attached ([#1424](https://github.com/ColdPhase/flux/issues/1424)): each row already
  says **"Ready to send"**, and the paperclip's tip "Attach files · only you see them until you send" (personas-33: "Ready, private"
  and "private until sent" were read as "this file stays private"; the words say what happens). It shows below the files only when a file or the draft was refused, or when the draft is
  within two files of the count or at four fifths of the message's bytes (the videos together against their own cap).
  After the picker the focus is back in the message field on a computer (on a phone the field is tapped, so no keyboard
  rises over the files), and no single-key shortcut (`C`, `G` `I`, `[`, the Inbox's and a task's keys, `End`) fires anywhere
  inside a composer, its paperclip, Send and a file's × included.
- **In the composer** a video is a thumbnail like a photo's (its poster once drawn, else the page
  icon), with its name, "Video · size · Uploading 42%" and ×; Retry upload as for any file. Over the
  limit it says "A video can be at most 200 MB." (the operator's number); in an encrypted space a
  video is an ordinary file ("A file in an encrypted space is at most 5 MB.") and downloads. Any other file over the operator's
  cap says "Files can be up to 25 MB on this server." (the operator's number; #1549), and a picture "A picture can be at most 5 MB."
  A refused file's row says the same thing as the line under the draft (atlas v0.2.2: a 14.9 MB picture's row said "Can't be read" while the line
  said "A picture can be at most 5 MB."): **"Can't be sent"** for every refusal of a file's size, name or kind, and **"Can't be read"** only for a
  picture whose bytes the server could not read (damaged), whose line says "This picture cannot be read: …".
