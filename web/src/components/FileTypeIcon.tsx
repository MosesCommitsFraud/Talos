import { FILE_GLYPHS, type FileGlyphName } from '@/lib/fileIcons';
import { fileExt, previewKind, type PreviewKind } from '@/lib/files';
import { cn } from '@/lib/utils';

/** Extensions by the icon they share. */
const EXTENSIONS: Partial<Record<FileGlyphName, string>> = {
  pdf: 'pdf',
  word: 'doc docx docm dotx odt rtf',
  table: 'xls xlsx xlsm xltx ods csv tsv parquet feather',
  powerpoint: 'ppt pptx potx odp',
  document: 'txt text',
  log: 'log',
  markdown: 'md markdown mdx',
  json: 'json jsonl ndjson',
  xml: 'xml xsd xsl',
  yaml: 'yml yaml',
  settings: 'ini toml cfg conf env properties',
  html: 'html htm',
  css: 'css',
  sass: 'scss sass',
  javascript: 'js mjs cjs',
  react: 'jsx',
  react_ts: 'tsx',
  typescript: 'ts mts cts',
  python: 'py pyw pyi',
  jupyter: 'ipynb',
  java: 'java',
  csharp: 'cs',
  php: 'php',
  ruby: 'rb',
  c: 'c h',
  cpp: 'cpp cc cxx hpp',
  go: 'go',
  rust: 'rs',
  r: 'r rmd',
  console: 'sh bash zsh bat cmd',
  powershell: 'ps1 psm1',
  database: 'sql db sqlite sqlite3 duckdb',
  svg: 'svg ai',
  image: 'png jpg jpeg gif bmp tiff tif heic webp avif ico',
  audio: 'mp3 aac wav ogg opus flac m4a',
  video: 'mp4 mov webm mkv avi',
  exe: 'exe msi dll',
  zip: 'zip tar gz tgz 7z rar',
  email: 'eml msg',
};
const BY_EXT = new Map(
  Object.entries(EXTENSIONS).flatMap(([glyph, list]) => list.split(' ').map((ext) => [ext, glyph as FileGlyphName] as const)),
);

const BY_KIND: Partial<Record<PreviewKind, FileGlyphName>> = {
  excel: 'table', csv: 'table', word: 'word', presentation: 'powerpoint', pdf: 'pdf', image: 'image', markdown: 'markdown', code: 'console',
};

/** The coloured icon of a file's type, by its extension or else by what the
 *  preview makes of it. */
export function FileTypeIcon({ path, mime, className }: { path: string; mime?: string; className?: string }) {
  const { box, paths } = FILE_GLYPHS[BY_EXT.get(fileExt(path)) ?? BY_KIND[previewKind(path, mime)] ?? 'document'];
  return (
    <svg viewBox={box} width="16" height="16" aria-hidden="true" className={cn('file-glyph', className)}>
      {paths.map(([fill, d]) => <path key={d} fill={fill} d={d} />)}
    </svg>
  );
}
