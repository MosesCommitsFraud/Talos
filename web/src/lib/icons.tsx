import type { ReactElement, SVGProps } from 'react';

/* The app's own icon set. Every glyph is drawn on a 16 px grid with a 1 px line
   whose edges sit on half pixels, so it stays crisp at the 16 px it is used at.
   Round ends and corners, no fills except dots.

   An icon is one path string (`d`), plus an optional second one that is filled.
   To add one: draw it in 16x16, keep 1.5 px of air at the edges, export it
   under the name of what it shows. */

export interface IconProps extends SVGProps<SVGSVGElement> {
  /** Pixel size; without it the size comes from a `size-*` class (16 px default). */
  size?: number | string;
}
export type Icon = ((props: IconProps) => ReactElement) & { d: string; filled?: string };

function icon(d: string, filled?: string): Icon {
  const Glyph = function IconGlyph({ size = 16, strokeWidth = 1, ...props }: IconProps) {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        {...props}
      >
        <path d={d} />
        {filled && <path d={filled} fill="currentColor" stroke="none" />}
      </svg>
    );
  };
  return Object.assign(Glyph, { d, filled });
}

/** An icon as SVG markup, for the sandboxed frames that hold no React. */
export const iconSvg = ({ d, filled }: Icon, strokeWidth = 1) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/>${filled ? `<path d="${filled}" fill="currentColor" stroke="none"/>` : ''}</svg>`;

/** A filled dot, for the parts of a glyph that are points rather than lines. */
const dot = (x: number, y: number, r = 0.85) => `M${x + r} ${y}A${r} ${r} 0 1 1 ${x - r} ${y}A${r} ${r} 0 1 1 ${x + r} ${y}Z`;
/** A stroked circle. */
const ring = (x: number, y: number, r: number) => dot(x, y, r);

const CIRCLE = ring(8, 8, 6);
const FILE = 'M3.5 1.5H8.5L12.5 5.5V14.5H3.5V1.5ZM8.5 1.5V5.5H12.5';
const FOLDER = 'M1.5 13.5V2.5H5.5L8.5 5.5H14.5V13.5H1.5Z';
const FOLDER_CUT = 'M7.5 13.5H1.5V2.5H5.5L8.5 5.5H14.5V6.5';
const LENS = `${ring(7, 7, 4.5)}M10.25 10.25L13.5 13.5`;
const EYE = `M1.5 8C3 5 5.3 3.5 8 3.5S13 5 14.5 8C13 11 10.7 12.5 8 12.5S3 11 1.5 8Z${ring(8, 8, 2)}`;
const PIN = 'M5.5 1.5H10.5L9.5 6.5L12.5 9.5H3.5L6.5 6.5L5.5 1.5ZM8 9.5V14.5';
const PLUG = 'M5.5 1.5V5M10.5 1.5V5M3.5 5H12.5V7.5A4.5 4.5 0 0 1 3.5 7.5V5ZM8 12V14.5';
const FRAME = 'M2.5 2.5H13.5V13.5H2.5V2.5Z';
const BUBBLE = 'M1.5 2.5V10.5H5.5L8 13.5L10.5 10.5H14.5V2.5H1.5Z';
/** Raised, to leave room for what falls out of it. */
const CLOUD_UP = 'M4.25 10A2.6 2.6 0 0 1 3.9 4.85A4.1 4.1 0 0 1 11.8 4.3A2.9 2.9 0 0 1 11.75 10H4.25Z';
/** Lowered to the left, to leave room for sun or moon. */
const CLOUD_LOW = 'M3.9 13.5A2.4 2.4 0 0 1 3.7 8.7A3.6 3.6 0 0 1 10.6 8.3A2.6 2.6 0 0 1 10.5 13.5H3.9Z';
const RAYS = 'M8 1.5V3M8 13V14.5M1.5 8H3M13 8H14.5M3.4 3.4L4.45 4.45M11.55 11.55L12.6 12.6M12.6 3.4L11.55 4.45M4.45 11.55L3.4 12.6';

/* ── Actions ── */
export const XIcon = icon('M4 4L12 12M12 4L4 12');
export const CheckIcon = icon('M3 8.5L6.5 12L13 4.5');
export const PlusIcon = icon('M8 3V13M3 8H13');
export const MinusIcon = icon('M3 8H13');
export const Trash2Icon = icon('M5.5 4.5H2.5L4 14.5H12L13.5 4.5H10.5M5.5 4.5V1.5H10.5V4.5M5.5 4.5H10.5M6.5 11.5L6 7M9.5 11.5L10 7');
export const DownloadIcon = icon('M8 2.5V10.5M4.5 7L8 10.5L11.5 7M1.5 10.5V13.5H14.5V10.5');
export const UploadIcon = icon('M8 10.5V2.5M4.5 6L8 2.5L11.5 6M1.5 10.5V13.5H14.5V10.5');
export const UploadCloudIcon = icon('M5 12H4.25A2.75 2.75 0 0 1 3.9 6.5A4.25 4.25 0 0 1 12.1 5.9A3.1 3.1 0 0 1 11.75 12H11M8 14.5V8.5M5.75 10.5L8 8.25L10.25 10.5');
export const RefreshCwIcon = icon('M13.5 2.5V5.5H10.5M13.2 5.5A5.75 5.75 0 0 0 2.4 6.6M2.5 13.5V10.5H5.5M2.8 10.5A5.75 5.75 0 0 0 13.6 9.4');
export const RotateCcwIcon = icon('M2.5 2.5V5.5H5.5M2.8 5.5A5.75 5.75 0 1 1 2.4 9.4');
export const RotateCwIcon = icon('M13.5 2.5V5.5H10.5M13.2 5.5A5.75 5.75 0 1 0 13.6 9.4');
export const Undo2Icon = icon('M5.5 3L2.5 6L5.5 9M2.5 6H10A3.5 3.5 0 0 1 10 13H6');
export const PencilIcon = icon('M11 2.5L13.5 5L5.5 13H3V10.5L11 2.5ZM9 4.5L11.5 7');
export const SquarePenIcon = icon('M8.5 2.5H2.5V13.5H13.5V7.5M7.5 8.5V6.5L12.5 1.5L14.5 3.5L9.5 8.5H7.5Z');
export const CopyIcon = icon('M5.5 5.5H13.5V13.5H5.5V5.5ZM10.5 5.5V2.5H2.5V10.5H5.5');
export const SearchIcon = icon(LENS);
export const ZoomInIcon = icon(`${LENS}M5 7H9M7 5V9`);
export const ZoomOutIcon = icon(`${LENS}M5 7H9`);
export const ScanSearchIcon = icon(`M2.5 5V2.5H5M11 2.5H13.5V5M2.5 11V13.5H5${ring(7.5, 7.5, 2.5)}M9.5 9.5L13.5 13.5`);
export const EyeIcon = icon(EYE);
export const EyeOffIcon = icon(`${EYE}M2.5 2.5L13.5 13.5`);
export const PinIcon = icon(PIN);
export const PinOffIcon = icon(`${PIN}M2 2L14 14`);
export const PaperclipIcon = icon('M13 7.5L7.8 12.7A3 3 0 0 1 3.5 8.5L9 3A2 2 0 0 1 11.9 5.9L6.6 11.2A1 1 0 0 1 5.1 9.8L10 5');
export const ExternalLinkIcon = icon('M7 3.5H2.5V13.5H12.5V9M9.5 2.5H13.5V6.5M13.5 2.5L7 9');
export const Link2Icon = icon('M6.5 4.5H5A3.5 3.5 0 0 0 5 11.5H6.5M9.5 4.5H11A3.5 3.5 0 0 1 11 11.5H9.5M5.5 8H10.5');
export const Share2Icon = icon(`${ring(11.5, 3.5, 2)}${ring(4.5, 8, 2)}${ring(11.5, 12.5, 2)}M6.2 7L9.8 4.6M6.2 9L9.8 11.4`);
export const Maximize2Icon = icon('M9.5 2.5H13.5V6.5M13.5 2.5L9 7M6.5 13.5H2.5V9.5M2.5 13.5L7 9');
export const Minimize2Icon = icon('M13 7H9V3M9 7L13.5 2.5M3 9H7V13M7 9L2.5 13.5');
export const FoldVerticalIcon = icon('M8 1.5V5.5M6 3.5L8 5.5L10 3.5M8 14.5V10.5M6 12.5L8 10.5L10 12.5M2 8H14');
export const LogOutIcon = icon('M6.5 2.5H2.5V13.5H6.5M10.5 4.5L14 8L10.5 11.5M14 8H6');
export const LogInIcon = icon('M9.5 2.5H13.5V13.5H9.5M7 4.5L10.5 8L7 11.5M10.5 8H2');
export const PrinterIcon = icon('M4.5 5.5V1.5H11.5V5.5M4.5 11.5H1.5V5.5H14.5V11.5H11.5M4.5 9.5H11.5V14.5H4.5V9.5Z');
export const MousePointer2Icon = icon('M2.5 2.5L6.5 13.5L8.5 8.5L13.5 6.5L2.5 2.5Z');
export const EllipsisIcon = icon('', dot(4, 8, 1) + dot(8, 8, 1) + dot(12, 8, 1));
export const EllipsisVerticalIcon = icon('', dot(8, 4, 1) + dot(8, 8, 1) + dot(8, 12, 1));

/* ── Arrows ── */
export const ChevronDownIcon = icon('M4.5 6.5L8 10L11.5 6.5');
export const ChevronRightIcon = icon('M6.5 4.5L10 8L6.5 11.5');
export const ChevronLeftIcon = icon('M9.5 4.5L6 8L9.5 11.5');
export const ArrowLeftIcon = icon('M12.5 8H3.5M7 4.5L3.5 8L7 11.5');
export const ArrowRightIcon = icon('M3.5 8H12.5M9 4.5L12.5 8L9 11.5');
export const ArrowUpIcon = icon('M8 12.5V3.5M4.5 7L8 3.5L11.5 7');
export const ArrowDownIcon = icon('M8 3.5V12.5M4.5 9L8 12.5L11.5 9');
export const ArrowUpRightIcon = icon('M4.5 11.5L11.5 4.5M5.5 4.5H11.5V10.5');
export const ArrowUpCircleIcon = icon(`${CIRCLE}M8 11V5.25M5.5 7.5L8 5L10.5 7.5`);
export const CornerDownLeftIcon = icon('M13.5 3V9.5H3M6 6.5L3 9.5L6 12.5');

/* ── State ── */
export const AlertTriangleIcon = icon('M8 2L14.5 13.5H1.5L8 2ZM8 6.5V9.5', dot(8, 11.5, 0.65));
export const TriangleAlertIcon = AlertTriangleIcon;
export const InfoIcon = icon(`${CIRCLE}M8 7.5V11`, dot(8, 5.25, 0.65));
export const HelpCircleIcon = icon(`${CIRCLE}M6.25 6.4A1.75 1.75 0 1 1 8.7 7.95C8.2 8.2 8 8.5 8 9.1`, dot(8, 11, 0.65));
export const CheckCircle2Icon = icon(`${CIRCLE}M5.5 8.25L7.25 10L10.5 6`);
export const XCircleIcon = icon(`${CIRCLE}M6 6L10 10M10 6L6 10`);
export const Loader2Icon = icon('M14 8A6 6 0 1 1 8 2');
export const LoaderCircleIcon = Loader2Icon;
export const LoaderIcon = icon('M8 1.5V4M8 12V14.5M1.5 8H4M12 8H14.5M3.4 3.4L5.2 5.2M10.8 10.8L12.6 12.6M12.6 3.4L10.8 5.2M5.2 10.8L3.4 12.6');
export const ActivityIcon = icon('M1.5 8H4.5L6.5 3L9.5 13L11.5 8H14.5');
export const GaugeIcon = icon('M2.6 12A6.25 6.25 0 1 1 13.4 12M8 9.25L11 5.75', dot(8, 9.25, 0.9));

/* ── Media ── */
export const PlayIcon = icon('M4.5 2.5L13 8L4.5 13.5V2.5Z');
export const PlayCircleIcon = icon(`${CIRCLE}M6.5 5.5L10.5 8L6.5 10.5V5.5Z`);
export const PauseIcon = icon('M5.5 3V13M10.5 3V13');
export const CirclePauseIcon = icon(`${CIRCLE}M6.5 6V10M9.5 6V10`);
export const CircleStopIcon = icon(`${CIRCLE}M6 6H10V10H6V6Z`);
export const SquareIcon = icon('M3.5 3.5H12.5V12.5H3.5V3.5Z');
export const MicIcon = icon('M6 4A2 2 0 0 1 10 4V7.5A2 2 0 0 1 6 7.5V4ZM3.5 7.5A4.5 4.5 0 0 0 12.5 7.5M8 12V14.5');
export const ImageIcon = icon(`${FRAME}M2.5 11L6 7.5L11.75 13.25M9 10.5L10.5 9L13.5 12${ring(10.5, 5.5, 0.9)}`);

/* ── Files ── */
export const FileIcon = icon(FILE);
export const FileTextIcon = icon(`${FILE}M5.5 8.5H10.5M5.5 11.5H9`);
export const FileCodeIcon = icon(`${FILE}M6.75 8.5L5.25 10L6.75 11.5M9.25 8.5L10.75 10L9.25 11.5`);
export const FileJsonIcon = icon(`${FILE}M7 8C6 8 6.5 10 5.5 10C6.5 10 6 12 7 12M9 8C10 8 9.5 10 10.5 10C9.5 10 10 12 9 12`);
export const FileSpreadsheetIcon = icon(`${FILE}M5.5 8.5H10.5V12H5.5V8.5ZM8 8.5V12`);
export const FilePlusIcon = icon(`${FILE}M8 8V12M6 10H10`);
export const FileUpIcon = icon(`${FILE}M8 12V8.25M6.25 9.75L8 8L9.75 9.75`);
export const FileDownIcon = icon(`${FILE}M8 8V11.75M6.25 10.25L8 12L9.75 10.25`);
export const FolderIcon = icon(FOLDER);
export const FolderOpenIcon = icon('M1.5 13.5V2.5H5.5L8 5H12.5V7.5M1.5 13.5L4 7.5H15L12.5 13.5H1.5Z');
export const FolderPlusIcon = icon(`${FOLDER_CUT}M9.5 11.5H15.5M12.5 8.5V14.5`);
export const FolderMinusIcon = icon(`${FOLDER_CUT}V8.5M9.5 11.5H15.5`);
export const FolderUpIcon = icon(`${FOLDER}M8 11.5V8M6.25 9.5L8 7.75L9.75 9.5`);
export const FolderCogIcon = icon(`${FOLDER_CUT}${ring(12, 11.5, 1.5)}M12 8.5V10M12 13V14.5M9 11.5H10.5M13.5 11.5H15`);
export const FolderArchiveIcon = icon(`${FOLDER}M10.5 7.5V8.5M10.5 10V11`);
export const ArchiveIcon = icon('M2.5 5.5V13.5H13.5V5.5M1.5 2.5H14.5V5.5H1.5V2.5ZM6.5 8H9.5');
export const ArchiveRestoreIcon = icon('M2.5 5.5V13.5H13.5V5.5M1.5 2.5H14.5V5.5H1.5V2.5ZM8 11.5V7.75M6.25 9.25L8 7.5L9.75 9.25');
export const SheetIcon = icon(`${FRAME}M2.5 6H13.5M2.5 9.75H13.5M6.25 2.5V13.5`);
export const TableIcon = icon('M1.5 2.5H14.5V13.5H1.5V2.5ZM1.5 6H14.5M1.5 9.75H14.5M7 6V13.5');
export const PresentationIcon = icon('M1.5 2.5H14.5M2.5 2.5V10.5H13.5V2.5M8 10.5V12M5 14.5L8 12L11 14.5');
export const NewspaperIcon = icon('M4.5 2.5H14.5V13.5H3A1.5 1.5 0 0 1 1.5 12V6.5H4.5M4.5 2.5V12A1.5 1.5 0 0 1 3 13.5M7 5.5H12M7 8H12M7 10.5H10');

/* ── Things ── */
export const SettingsIcon = icon(`M1.5 11V5L8 1L14.5 5V11L8 15L1.5 11Z${ring(8, 8, 2.5)}`);
export const SlidersHorizontalIcon = icon(`M1.5 4.5H8.5M12.5 4.5H14.5M1.5 11.5H3.5M7.5 11.5H14.5${ring(10.5, 4.5, 2)}${ring(5.5, 11.5, 2)}`);
export const GlobeIcon = icon(`${CIRCLE}M2 8H14M8 2C9.8 3.8 10.5 5.8 10.5 8S9.8 12.2 8 14C6.2 12.2 5.5 10.2 5.5 8S6.2 3.8 8 2Z`);
export const DatabaseIcon = icon('M13.5 4C13.5 5.1 11 6 8 6S2.5 5.1 2.5 4S5 2 8 2S13.5 2.9 13.5 4ZM2.5 4V12C2.5 13.1 5 14 8 14S13.5 13.1 13.5 12V4M2.5 8C2.5 9.1 5 10 8 10S13.5 9.1 13.5 8');
export const ServerIcon = icon('M1.5 10.5V14.5H14.5V10.5M1.5 10.5H14.5M14.5 10.5V6.5L11.5 1.5H4.5L1.5 6.5V10.5M1.5 6.5H14.5M12.5 12.5H11.5M12.5 8.5H11.5');
export const HardDriveIcon = icon('M1.5 8.5L4 3.5H12L14.5 8.5V12.5H1.5V8.5ZM1.5 8.5H14.5M11 10.5H12.5', dot(4, 10.5, 0.65));
export const MonitorIcon = icon('M1.5 11.5V2.5H14.5V11.5H1.5ZM8 11.5V14.5M4.5 14.5H11.5');
export const KeyboardIcon = icon('M1.5 3.5H14.5V12.5H1.5V3.5ZM5.5 10H10.5', dot(4, 6.5, 0.65) + dot(6.7, 6.5, 0.65) + dot(9.3, 6.5, 0.65) + dot(12, 6.5, 0.65));
export const MessageSquareIcon = icon(BUBBLE);
export const MessageSquareTextIcon = icon(`${BUBBLE}M4.5 5.5H11.5M4.5 7.75H9`);
export const BrainIcon = icon('M8 3.2V12.8M8 3.2A1.9 1.9 0 0 0 4.4 3.9A2.3 2.3 0 0 0 2.6 7.2A2.4 2.4 0 0 0 3.4 11.2A2.4 2.4 0 0 0 8 12.4M8 3.2A1.9 1.9 0 0 1 11.6 3.9A2.3 2.3 0 0 1 13.4 7.2A2.4 2.4 0 0 1 12.6 11.2A2.4 2.4 0 0 1 8 12.4M8 7A2.2 2.2 0 0 0 10.2 5.4M8 10A2.2 2.2 0 0 0 5.8 8.4');
export const SparklesIcon = icon('M6.5 3.5L7.7 6.8L11 8L7.7 9.2L6.5 12.5L5.3 9.2L2 8L5.3 6.8L6.5 3.5ZM12 1.75V4.75M10.5 3.25H13.5M12.5 11.25V13.25M11.5 12.25H13.5');
export const UserIcon = icon(`${ring(8, 5, 2.5)}M2.5 13.5C3 11 5.2 9.5 8 9.5S13 11 13.5 13.5`);
export const UsersIcon = icon(`${ring(6, 5, 2.5)}M1.5 13.5C1.8 11 3.7 9.5 6 9.5S10.2 11 10.5 13.5M10.5 2.7A2.5 2.5 0 0 1 10.5 7.3M12 9.9C13.4 10.6 14.3 11.9 14.5 13.5`);
export const BotIcon = icon('M2.5 5.5H13.5V13.5H2.5V5.5ZM8 5.5V2.5M6.5 2.5H9.5M6 8.5V10.5M10 8.5V10.5');
export const ShieldIcon = icon('M8 1.5L13.5 3.5V7.5C13.5 10.8 11.3 13.3 8 14.5C4.7 13.3 2.5 10.8 2.5 7.5V3.5L8 1.5Z');
export const LockIcon = icon('M3.5 7H12.5V13.5H3.5V7ZM5.5 7V4.5A2.5 2.5 0 0 1 10.5 4.5V7');
export const KeyRoundIcon = icon(`${ring(5.5, 10.5, 3)}M7.6 8.4L13.5 2.5M11 5L13 7`);
export const PlugIcon = icon(PLUG);
export const PlugZapIcon = icon(`${PLUG}M13.25 10L11.75 12.25H14.25L12.75 14.5`);
export const BookOpenIcon = icon('M8 4.5C6.5 3.2 4.5 2.8 1.5 3V12.5C4.5 12.3 6.5 12.7 8 14C9.5 12.7 11.5 12.3 14.5 12.5V3C11.5 2.8 9.5 3.2 8 4.5ZM8 4.5V14');
export const TicketIcon = icon('M1.5 4.5H14.5V6.5A1.5 1.5 0 0 0 14.5 9.5V11.5H1.5V9.5A1.5 1.5 0 0 0 1.5 6.5V4.5ZM10 4.5V6M10 7.5V8.5M10 10V11.5');
export const BugIcon = icon('M5 6H11V10A3 3 0 0 1 5 10V6ZM6 6V5A2 2 0 0 1 10 5V6M5 8.5H2M11 8.5H14M5 6.5L2.5 4.5M11 6.5L13.5 4.5M5.4 11.5L3 13.5M10.6 11.5L13 13.5');
export const WrenchIcon = icon('M13.5 4.5L11.5 6.5L9.5 4.5L11.5 2.5A3.5 3.5 0 0 0 7 7L2.5 11.5L4.5 13.5L9 9A3.5 3.5 0 0 0 13.5 4.5Z');
export const FlaskConicalIcon = icon('M6.5 1.5V6L2.5 13.5H13.5L9.5 6V1.5M5.5 1.5H10.5M4.6 9.5H11.4');
export const TelescopeIcon = icon('M1.5 9L11.5 3.5L13.5 7.5L3 11.5L1.5 9ZM8 9.75L5.5 14.5M8 9.75L10.5 14.5');
export const BriefcaseIcon = icon('M1.5 5.5H14.5V13.5H1.5V5.5ZM5.5 5.5V2.5H10.5V5.5M1.5 9H14.5');
export const PaletteIcon = icon('M8 2A6 6 0 1 0 8 14C9.2 14 9.5 13.2 9 12.3C8.5 11.3 9 10.5 10 10.5H11.8C13.2 10.5 14 9.5 14 8C14 4.7 11.3 2 8 2Z', dot(5, 8.25) + dot(6.25, 5.25) + dot(10, 5.25));
export const MapIcon = icon('M1.5 4L6 2L10 4L14.5 2V12L10 14L6 12L1.5 14V4ZM6 2V12M10 4V14');
export const GhostIcon = icon('M3 13.5V7A5 5 0 0 1 13 7V13.5L11.3 12L9.7 13.5L8 12L6.3 13.5L4.7 12L3 13.5ZM6.25 6.5V7.5M9.75 6.5V7.5');
export const BoxIcon = icon('M8 1.5L14 4.75V11.25L8 14.5L2 11.25V4.75L8 1.5ZM2 4.75L8 8L14 4.75M8 8V14.5');
export const BlocksIcon = icon('M1.5 6.5H9.5V14.5H1.5V6.5ZM1.5 10.5H9.5M5.5 6.5V14.5M10.5 1.5H14.5V5.5H10.5V1.5Z');
export const LayersIcon = icon('M8 1.5L14.5 5L8 8.5L1.5 5L8 1.5ZM1.5 8L8 11.5L14.5 8M1.5 11L8 14.5L14.5 11');
export const ShapesIcon = icon(`M8 1.5L11 6.5H5L8 1.5ZM2.5 9.5H6.5V13.5H2.5V9.5Z${ring(11.5, 11.5, 2)}`);
export const NetworkIcon = icon('M5.5 1.5H10.5V5.5H5.5V1.5ZM1.5 10.5H6.5V14.5H1.5V10.5ZM9.5 10.5H14.5V14.5H9.5V10.5ZM8 5.5V8M4 10.5V8H12V10.5');
export const GitBranchIcon = icon(`${ring(4.5, 3.5, 1.5)}${ring(4.5, 12.5, 1.5)}${ring(11.5, 3.5, 1.5)}M4.5 5V11M11.5 5C11.5 8.5 4.5 7 4.5 11`);
export const SplitIcon = icon('M8 14V9L3 4M8 9L13 4M3 7V4H6M13 7V4H10');
export const SigmaIcon = icon('M12 4.5V2.5H4L8.5 8L4 13.5H12V11.5');

/* ── Layout and text ── */
export const PanelLeftIcon = icon('M1.5 2.5H14.5V13.5H1.5V2.5ZM6 2.5V13.5');
export const PanelRightIcon = icon('M1.5 2.5H14.5V13.5H1.5V2.5ZM10 2.5V13.5');
export const LayoutGridIcon = icon('M2.5 2.5H6.5V6.5H2.5V2.5ZM9.5 2.5H13.5V6.5H9.5V2.5ZM2.5 9.5H6.5V13.5H2.5V9.5ZM9.5 9.5H13.5V13.5H9.5V9.5Z');
export const ListIcon = icon('M5.5 4H14M5.5 8H14M5.5 12H14', dot(2.5, 4, 0.7) + dot(2.5, 8, 0.7) + dot(2.5, 12, 0.7));
export const ListFilterIcon = icon('M2 4.5H14M4.5 8H11.5M6.5 11.5H9.5');
export const TextIcon = icon('M2.5 4H13.5M2.5 8H13.5M2.5 12H9');
export const CodeIcon = icon('M5 4.5L1.5 8L5 11.5M11 4.5L14.5 8L11 11.5');
export const BracesIcon = icon('M6.5 2.5H5.5C4 2.5 4.5 5 4.5 6S3.5 8 2.5 8C3.5 8 4.5 9 4.5 10S4 13.5 5.5 13.5H6.5M9.5 2.5H10.5C12 2.5 11.5 5 11.5 6S12.5 8 13.5 8C12.5 8 11.5 9 11.5 10S12 13.5 10.5 13.5H9.5');
export const TerminalIcon = icon('M2.5 4L6.5 8L2.5 12M8 12.5H13.5');
export const SquareSlashIcon = icon(`${FRAME}M9.5 5L6.5 11`);
export const BarChart3Icon = icon('M2.5 2.5V13.5H13.5M6 11V8M9 11V4.5M12 11V6.5');

/* ── Weather ── */
export const SunIcon = icon(`${ring(8, 8, 2.75)}${RAYS}`);
export const MoonIcon = icon('M13.5 9.5A6 6 0 1 1 6.5 2.5A4.75 4.75 0 0 0 13.5 9.5Z');
export const SunMoonIcon = icon(ring(8, 8, 5.5), 'M8 2.5A5.5 5.5 0 0 1 8 13.5V2.5Z');
export const SunriseIcon = icon('M1.5 13.5H14.5M4 11A4 4 0 0 1 12 11M8 5V1.5M6 3.5L8 1.5L10 3.5M2 7.5L3.2 8.5M14 7.5L12.8 8.5');
export const SunsetIcon = icon('M1.5 13.5H14.5M4 11A4 4 0 0 1 12 11M8 1.5V5M6 3L8 5L10 3M2 7.5L3.2 8.5M14 7.5L12.8 8.5');
export const CloudIcon = icon('M4.25 12.5A2.75 2.75 0 0 1 3.9 7A4.25 4.25 0 0 1 12.1 6.4A3.1 3.1 0 0 1 11.75 12.5H4.25Z');
export const CloudSunIcon = icon(`${CLOUD_LOW}M8 4.6A2.7 2.7 0 1 1 12.7 7.3M10.7 0.9V1.6M14.3 5H15M13.3 2.4L13.8 1.9`);
export const CloudMoonIcon = icon(`${CLOUD_LOW}M12.7 8.6A3.9 3.9 0 0 0 14.5 5.8A2.9 2.9 0 0 1 11 2A3.7 3.7 0 0 0 8.2 4.4`);
export const CloudRainIcon = icon(`${CLOUD_UP}M5.5 12V14.5M8 12V14.5M10.5 12V14.5`);
export const CloudDrizzleIcon = icon(`${CLOUD_UP}M5.5 12V13M10.5 12V13M8 13.5V14.5`);
export const CloudHailIcon = icon(`${CLOUD_UP}M5.5 12V13.5M10.5 12V13.5`, dot(8, 12.5, 0.7) + dot(8, 14.5, 0.7));
export const CloudSnowIcon = icon(CLOUD_UP, dot(5.5, 12, 0.7) + dot(10.5, 12, 0.7) + dot(8, 13, 0.7) + dot(5.5, 14.3, 0.7) + dot(10.5, 14.3, 0.7));
export const CloudFogIcon = icon(`${CLOUD_UP}M3 12.25H13M4.5 14.5H11.5`);
export const CloudLightningIcon = icon(`${CLOUD_UP}M8.75 11.5L7.25 13H9.25L7.75 14.75`);
export const WindIcon = icon('M1.5 6H9.5A2 2 0 1 0 7.5 4M1.5 9H12.5A1.75 1.75 0 1 1 10.75 10.75M1.5 12H7');
export const DropletsIcon = icon('M8 2C8 2 12.5 6.5 12.5 9.5A4.5 4.5 0 0 1 3.5 9.5C3.5 6.5 8 2 8 2Z');
