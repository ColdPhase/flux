import type { ReactNode, SVGProps } from 'react';

/** 16×16 line icons with a 1.5px stroke, drawn for direction C. Decorative unless labelled. */
const paths = {
  menu: <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />,
  panel: <><rect x="2" y="2.75" width="12" height="10.5" rx="2" /><path d="M10 3v10" /></>,
  x: <path d="M4 4l8 8M12 4l-8 8" />,
  'chevron-down': <path d="M4.5 6.5L8 10l3.5-3.5" />,
  'chevron-up': <path d="M4.5 9.5L8 6l3.5 3.5" />,
  'chevron-right': <path d="M6.5 4.5L10 8l-3.5 3.5" />,
  'chevron-left': <path d="M9.5 4.5L6 8l3.5 3.5" />,
  search: <><circle cx="7" cy="7" r="4.25" /><path d="M10.25 10.25L13.5 13.5" /></>,
  send: <path d="M8 13V3.5M3.75 7.5L8 3.25l4.25 4.25" />,
  inbox: <><path d="M2.5 9.5l1.7-5.2a1 1 0 01.95-.8h5.7a1 1 0 01.95.8l1.7 5.2v3a1 1 0 01-1 1h-9a1 1 0 01-1-1z" /><path d="M2.5 9.5h3l1 1.5h3l1-1.5h3" /></>,
  chat: <path d="M3 4.25A1.75 1.75 0 014.75 2.5h6.5A1.75 1.75 0 0113 4.25v4.5a1.75 1.75 0 01-1.75 1.75H7l-3 2.5V10.5a1.75 1.75 0 01-1-1.6z" />,
  tasks: <><path d="M2.75 4.5l1.25 1.25 2.25-2.5M2.75 10.5l1.25 1.25 2.25-2.5" /><path d="M8.5 4.75h5M8.5 10.75h5" /></>,
  doc: <><path d="M4 2.5h5l3 3v8H4z" /><path d="M6 8.5h4M6 11h3" /></>,
  book: <><path d="M3 12.75V3.5A1.5 1.5 0 014.5 2h8v9.75h-8A1.5 1.5 0 003 13.25 1.5 1.5 0 004.5 14.75h8" /><path d="M6 5h4" /></>,
  gear: <><circle cx="8" cy="8" r="2" /><path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.58 3.58l1.06 1.06M11.36 11.36l1.06 1.06M3.58 12.42l1.06-1.06M11.36 4.64l1.06-1.06" /><circle cx="8" cy="8" r="4.25" /></>,
  clip: <path d="M11.25 7.25l-4.5 4.5a2.12 2.12 0 01-3-3l5.25-5.25a1.41 1.41 0 012 2L5.75 10.75" />,
  people: <><circle cx="6" cy="5.5" r="2.25" /><path d="M2 13c.5-2.2 2-3.5 4-3.5s3.5 1.3 4 3.5" /><path d="M10.5 3.5a2 2 0 010 4M12 9.75c1 .5 1.7 1.6 2 3.25" /></>,
  /** A pinned row: Assistant stays first in Messages (F-036 AG-4). */
  pin: <path d="M9.75 2.5l3.75 3.75-1.5.5-2 2 .25 2.5-1 1-2.25-2.25L3 13.5l-.5-.5 3.5-3.25L3.75 7.5l1-1 2.5.25 2-2z" />,
  lock: <><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" /><path d="M5.5 7V5.25a2.5 2.5 0 015 0V7" /></>,
  mail: <><rect x="2" y="3.5" width="12" height="9" rx="1.5" /><path d="M2.5 4.5L8 8.75l5.5-4.25" /></>,
  alert: <><circle cx="8" cy="8" r="6" /><path d="M8 4.75v3.75" /><circle cx="8" cy="11" r=".6" fill="currentColor" /></>,
  /** A message waiting to send (#264, F-026). */
  clock: <><circle cx="8" cy="8" r="6" /><path d="M8 4.75V8l2.25 1.5" /></>,
  check: <path d="M3.5 8.5l3 3 6-7" />,
  /** A box with a check, the task's checklist count `☑ 2/5` on a card and a List row (C-89). */
  'check-box': <><rect x="2.25" y="2.25" width="11.5" height="11.5" rx="3" /><path d="M5.2 8.2l1.9 1.9 3.7-3.9" /></>,
  /** A subtask's corner arrow, the task's subtask count `1/3` on a card and a List row (#1696). */
  subtask: <path d="M3.5 3v7.25a2.25 2.25 0 002.25 2.25H13M3.5 7h8.5" />,
  /** Files in a message (#348): download, play a voice note, and the photo viewer's actions. */
  download: <path d="M8 2.75v8M4.75 7.75L8 11l3.25-3.25M3 13.25h10" />,
  play: <path d="M5.5 3.25v9.5L13 8z" fill="currentColor" />,
  pause: <path d="M5.75 3.5v9M10.25 3.5v9" />,
  share: <><path d="M8 2.5v8M5 5.5l3-3 3 3" /><path d="M5 8H3.5v5.5h9V8H11" /></>,
  'add-task': <><circle cx="8" cy="8" r="6" /><path d="M8 5.25v5.5M5.25 8h5.5" /></>,
  sun: <><circle cx="8" cy="8" r="2.75" /><path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M3.6 12.4l1.05-1.05M11.35 4.65l1.05-1.05" /></>,
  moon: <path d="M13 9.5A5.5 5.5 0 016.5 3a5.5 5.5 0 106.5 6.5z" />,
  monitor: <><rect x="2" y="3" width="12" height="8" rx="1.5" /><path d="M6 13.5h4M8 11v2.5" /></>,
  'sign-out': <><path d="M6.5 2.75h-2a1.5 1.5 0 00-1.5 1.5v7.5a1.5 1.5 0 001.5 1.5h2" /><path d="M10 5l3 3-3 3M13 8H6.5" /></>,
  refresh: <><path d="M12.75 5.5A5 5 0 103 8" /><path d="M13 2.5v3h-3" /></>,
  plus: <path d="M8 3v10M3 8h10" />,
  sidebar: <><rect x="2" y="2.75" width="12" height="10.5" rx="2" /><path d="M6 2.75v10.5" /></>,
  terminal: <><rect x="2" y="2.75" width="12" height="10.5" rx="2" /><path d="M5 6.25L7 8l-2 1.75M8.5 10.25h2.5" /></>,
  more: <><circle cx="3.5" cy="8" r=".9" fill="currentColor" /><circle cx="8" cy="8" r=".9" fill="currentColor" /><circle cx="12.5" cy="8" r=".9" fill="currentColor" /></>,
  minus: <path d="M3 8h10" />,
  edit: <><path d="M10.5 3.25l2.25 2.25L6 12.25H3.75V10z" /><path d="M9 4.75l2.25 2.25" /></>,
  image: <><rect x="2.25" y="3" width="11.5" height="10" rx="1.75" /><circle cx="6" cy="6.5" r="1.1" /><path d="M2.75 11.5l3.25-3 2.5 2.25 1.75-1.5 3 2.5" /></>,
  link: <><path d="M6.75 9.25l2.5-2.5" /><path d="M7.5 4.75l1.1-1.1a2.5 2.5 0 013.54 3.54l-1.1 1.1M8.5 11.25l-1.1 1.1a2.5 2.5 0 01-3.54-3.54l1.1-1.1" /></>,
  undo: <><path d="M5.5 3.5L2.75 6.25 5.5 9" /><path d="M3 6.25h6.25a3.75 3.75 0 010 7.5H7" /></>,
  trash: <><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.25a1 1 0 001 .75h3.8a1 1 0 001-.75l.6-8.25" /></>,
  key: <><circle cx="5.5" cy="10.5" r="2.75" /><path d="M7.5 8.5L13 3M11 5l1.5 1.5" /></>,
  home: <path d="M2.75 7.25L8 2.75l5.25 4.5v5.5a1 1 0 01-1 1H10v-4H6v4H3.75a1 1 0 01-1-1z" />,
  bell: <><path d="M4 11.5V7a4 4 0 018 0v4.5l1 1H3z" /><path d="M6.75 13.5a1.25 1.25 0 002.5 0" /></>,
  leaf: <><path d="M3.25 12.75C3.25 7 6.75 3.5 12.75 3.25 12.5 9.25 9 12.75 3.25 12.75z" /><path d="M3.25 12.75l5.5-5.5" /></>,
  /** The personal assistant (#57): a filled four-point spark. */
  spark: <><path d="M8 2.5l1.3 3.2 3.2 1.3-3.2 1.3L8 11.5 6.7 8.3 3.5 7l3.2-1.3z" fill="currentColor" stroke="none" /><path d="M12.5 11l.5 1.5 1.5.5-1.5.5-.5 1.5-.5-1.5-1.5-.5 1.5-.5z" fill="currentColor" stroke="none" /></>,
  flask: <><path d="M6.5 2.5h3M7 2.5v4L3.5 12.5a1 1 0 00.9 1.5h7.2a1 1 0 00.9-1.5L9 6.5v-4" /><path d="M5 10h6" /></>,
  /** Live sessions (#62): together, microphone, camera, screen, quiet, leave, zoom, show. */
  together: <><circle cx="5.25" cy="6" r="2" /><circle cx="10.75" cy="6" r="2" /><path d="M1.75 12.75c.4-1.9 1.75-3 3.5-3s3.1 1.1 3.5 3M7.25 12.75c.4-1.9 1.75-3 3.5-3s3.1 1.1 3.5 3" /></>,
  /** The header's Call (F-026 §4): a handset, as drawn. */
  call: <path d="M3.1 2.5h2.2a.9.9 0 01.9.7l.5 2a.9.9 0 01-.25.85L5.4 7.1a8 8 0 003.5 3.5l1.05-1.05a.9.9 0 01.85-.25l2 .5a.9.9 0 01.7.9v2.2a1 1 0 01-1.1 1A10.5 10.5 0 012.1 3.6a1 1 0 011-1.1z" />,
  mic: <><rect x="6" y="2" width="4" height="7.5" rx="2" /><path d="M3.75 8a4.25 4.25 0 008.5 0M8 12.25V14" /></>,
  'mic-off': <><path d="M10 6.5V4a2 2 0 00-3.9-.6M6 6.5V7.5a2 2 0 003.2 1.6" /><path d="M3.75 8a4.25 4.25 0 007 3.25M12.25 8c0 .4-.05.8-.16 1.17M8 12.25V14M2.5 2.5l11 11" /></>,
  video: <><rect x="1.75" y="4.25" width="8.5" height="7.5" rx="1.5" /><path d="M10.25 7l4-2.25v6.5l-4-2.25" /></>,
  'video-off': <><path d="M5 4.25h3.75a1.5 1.5 0 011.5 1.5v3.5M10.25 11.2a1.5 1.5 0 01-1.5.55h-5.5a1.5 1.5 0 01-1.5-1.5v-4.5a1.5 1.5 0 01.9-1.37" /><path d="M10.25 7l4-2.25v6.5l-2.1-1.18M2 2l12 12" /></>,
  screen: <><rect x="1.75" y="2.75" width="12.5" height="8.5" rx="1.5" /><path d="M5.5 13.75h5M8 11.25v2.5M8 8.75V5.25M6.25 6.75L8 5l1.75 1.75" /></>,
  quiet: <><path d="M3 6h2l3-2.75v9.5L5 10H3a.75.75 0 01-.75-.75v-2.5A.75.75 0 013 6z" /><path d="M11 6.25l3 3.5M14 6.25l-3 3.5" /></>,
  hearing: <><path d="M3 6h2l3-2.75v9.5L5 10H3a.75.75 0 01-.75-.75v-2.5A.75.75 0 013 6z" /><path d="M10.5 5.75a3 3 0 010 4.5M12.25 4a5.5 5.5 0 010 8" /></>,
  leave: <><path d="M2.25 9.5c3.3-3.3 8.2-3.3 11.5 0l-1.5 1.75-2.25-1v-1.5a7 7 0 00-4 0v1.5l-2.25 1z" /></>,
  /** The call view's full screen (C-87, #1707): the corners go out, and back in. */
  full: <path d="M2.5 6V3.5a1 1 0 011-1H6M10 2.5h2.5a1 1 0 011 1V6M13.5 10v2.5a1 1 0 01-1 1H10M6 13.5H3.5a1 1 0 01-1-1V10" />,
  'full-exit': <path d="M6 2.5V5a1 1 0 01-1 1H2.5M13.5 6H11a1 1 0 01-1-1V2.5M10 13.5V11a1 1 0 011-1h2.5M2.5 10H5a1 1 0 011 1v2.5" />,
  /** A weak connection on a call tile (#1700): three signal bars. */
  bars: <path d="M3.5 12.5v-2M8 12.5v-5M12.5 12.5v-8" />,
  'zoom-in': <><circle cx="7" cy="7" r="4.25" /><path d="M10.25 10.25L13.5 13.5M5.25 7h3.5M7 5.25v3.5" /></>,
  'zoom-out': <><circle cx="7" cy="7" r="4.25" /><path d="M10.25 10.25L13.5 13.5M5.25 7h3.5" /></>,
  show: <><rect x="2" y="2.75" width="12" height="8.5" rx="1.5" /><path d="M5.5 13.5h5M6.5 5.5l3 1.5-3 1.5z" /></>,
  follow: <><path d="M3 3l4.25 10 1.5-4.25L13 7.25z" /></>,
  pulse: <path d="M1.75 8h2.5l1.5-3.5 2.5 7 1.75-5 1 1.5h3.25" />,
  /** A decision, everywhere (Create's Decision, the Inbox, Home, the conversation; #1373) and a flag on a task. */
  flag: <><path d="M4 14V2.5" /><path d="M4 3h7.5l-1.75 2.75L11.5 8.5H4" /></>,
  grid: <><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1.25" /><rect x="9" y="2.5" width="4.5" height="4.5" rx="1.25" /><rect x="2.5" y="9" width="4.5" height="4.5" rx="1.25" /><rect x="9" y="9" width="4.5" height="4.5" rx="1.25" /></>,
  list: <><path d="M6 4.5h7.5M6 8h7.5M6 11.5h7.5" /><circle cx="3" cy="4.5" r=".8" fill="currentColor" stroke="none" /><circle cx="3" cy="8" r=".8" fill="currentColor" stroke="none" /><circle cx="3" cy="11.5" r=".8" fill="currentColor" stroke="none" /></>,
  person: <><circle cx="8" cy="5.25" r="2.5" /><path d="M3.25 13.5c.55-2.5 2.4-3.9 4.75-3.9s4.2 1.4 4.75 3.9" /></>,
  /** Message actions (F-026 S6): reply in a thread, make a task, cite, copy. */
  reply: <path d="M6.5 3.5L2.75 7l3.75 3.5M3 7h6.25a3.75 3.75 0 013.75 3.75V12" />,
  'plus-circle': <><circle cx="8" cy="8" r="5.75" /><path d="M8 5.25v5.5M5.25 8h5.5" /></>,
  cite: <path d="M3 4.5h10M3 8h6.5M3 11.5h8" />,
  copy: <><rect x="5.5" y="5.5" width="8" height="8" rx="2" /><path d="M10.5 5.5V4.5a2 2 0 00-2-2h-4a2 2 0 00-2 2v4a2 2 0 002 2h1" /></>,
  stop: <rect x="4" y="4" width="8" height="8" rx="2" fill="currentColor" stroke="none" />,
  // The Wiki's blocks (C-85, the "/" menu and the Insert sheet; the mockup's icons).
  heading: <path d="M3.5 3v10M11.5 3v10M3.5 8h8" />,
  subheading: <path d="M4.5 5v7M10.5 5v7M4.5 8.5h6" />,
  numbers: <path d="M2.3 2.9l1-.6v3.4M6.5 4h7.5M6.5 8h7.5M6.5 12h7.5M2 7.4c.3-.5.7-.7 1.1-.7.5 0 .9.3.9.8 0 .7-2 1.4-2 2.3h2.1M2 11.2c.3-.4.7-.6 1.1-.6.5 0 .9.3.9.7s-.4.7-.9.7c.5 0 1 .3 1 .8s-.5.8-1 .8c-.5 0-.9-.2-1.1-.6" strokeWidth={1.1} />,
  checklist: <><rect x="1.8" y="2.3" width="5" height="5" rx="1.4" /><path d="M3.2 4.9l.9.9 1.4-1.6M9.5 4.8h4.7" /><rect x="1.8" y="8.8" width="5" height="5" rx="1.4" /><path d="M9.5 11.3h4.7" /></>,
  table: <><rect x="2" y="3" width="12" height="10" rx="2" /><path d="M2 6.5h12M7 6.5V13" /></>,
  quote: <path d="M3 3v10M6.5 5h7M6.5 8h7M6.5 11h4.5" />,
  info: <><circle cx="8" cy="8" r="6" /><path d="M8 7.3v3.7" /><circle cx="8" cy="5.1" r=".8" fill="currentColor" stroke="none" /></>,
  warning: <><path d="M8 2.4l6.2 10.8H1.8z" /><path d="M8 6.6v3" /><circle cx="8" cy="11.4" r=".8" fill="currentColor" stroke="none" /></>,
  code: <><rect x="1.5" y="2.5" width="13" height="11" rx="2.2" /><path d="M6.3 6.3L4.6 8l1.7 1.7M9.7 6.3L11.4 8 9.7 9.7" /></>,
  divider: <><path d="M2 8h12" /><path d="M5 4.5h6M5 11.5h6" opacity=".45" /></>,
  // The Wiki's format bar and comments (#1710, #1648; the mockup's board 2 and 4).
  comment: <path d="M2.5 3.3h11v7.2H7.2l-2.9 2.4v-2.4H2.5z" strokeLinejoin="round" />,
  bold: <path d="M4.6 2.8h3.9a2.5 2.5 0 0 1 0 5H4.6zM4.6 7.8h4.6a2.6 2.6 0 0 1 0 5.2H4.6z" strokeWidth={1.7} strokeLinejoin="round" />,
  italic: <path d="M7 3h5M4 13h5M10.2 3L6.8 13" />,
  strike: <path d="M11.4 4.5C10.9 3.6 9.8 3 8.3 3 6.5 3 5.2 4 5.2 5.3c0 .9.5 1.5 1.5 2M2.5 8.2h11M10.6 9.6c.3.4.5.8.5 1.3 0 1.3-1.4 2.2-3.2 2.2-1.6 0-2.8-.6-3.3-1.6" />,
  inlineCode: <path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5" />,
  /** The Tasks toolbar's Filter (C-93, #1696): two lines with a knob each. */
  sliders: <><path d="M2.5 5h5.5M11.5 5h2M2.5 11h2M8 11h5.5" /><circle cx="9.75" cy="5" r="1.75" /><circle cx="6.25" cy="11" r="1.75" /></>,
  resolve: <><circle cx="8" cy="8" r="6" /><path d="M5.4 8.2l1.8 1.8 3.4-3.7" /></>,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof paths;

interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'name'> {
  name: IconName;
  size?: number;
  /** Accessible label; without it the icon is hidden from assistive technology. */
  label?: string;
}

export function Icon({ name, size = 16, label, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={label ? undefined : true}
      role={label ? 'img' : undefined}
      aria-label={label}
      focusable="false"
      {...rest}
    >
      {paths[name]}
    </svg>
  );
}
