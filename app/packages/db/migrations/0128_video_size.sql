-- A video's own shape (C-96, #1761): the worker's probe reads the picture's width and height as the person sees it (a phone's turned video upright) and
-- records them with the video's row, so a message reserves the frame's shape from the first paint. They are set while the video is `preparing`, as soon as
-- the probe has read it, and stay; null for every file that is not a video of a plain place and for a video the worker has not read yet (migration 0127
-- queued the videos sent before, and the worker reads each of them in turn), whose frame then takes its poster's shape, as before.

ALTER TABLE public.project_files
  ADD COLUMN video_width integer,
  ADD COLUMN video_height integer,
  ADD CONSTRAINT project_files_video_size_check CHECK (
    (video_width IS NULL AND video_height IS NULL)
    OR (video_state IS NOT NULL AND video_width BETWEEN 1 AND 65536 AND video_height BETWEEN 1 AND 65536));
