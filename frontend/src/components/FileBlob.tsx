import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Download, Eye, File, FileAudio, FileImage, FileVideo, Loader2, X } from 'lucide-react';
import { api } from '../lib/api';
import './file-blob.css';

export function fileSize(bytes: number) {
  if (!Number.isFinite(bytes)) return 'Unknown size';
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  const unit = bytes < 1024 ** 2 ? 1 : 2;
  return `${Number((bytes / 1024 ** unit).toFixed(2))} ${unit === 1 ? 'KiB' : 'MiB'}`;
}

type FileRef = { path: string } & (
  | { workspaceId: string; snapshotId?: string | null }
  | { attachmentId: string; includePrivate: boolean }
);

function loadFile(source: FileRef, signal?: AbortSignal) {
  return 'attachmentId' in source
    ? api.attachmentBlob(source.attachmentId, source.includePrivate, signal)
    : api.workspaceBlob(source.workspaceId, source.path, source.snapshotId, signal);
}

export function FileDownload(source: FileRef & { label?: string }) {
  const { label = 'Download file', path } = source;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  async function download() {
    const controller = new AbortController();
    active.current = controller;
    setError('');
    setBusy(true);
    try {
      const data = await loadFile(source, controller.signal);
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(data.slice(0, data.size, 'application/octet-stream'));
      const link = document.createElement('a');
      link.href = url;
      link.download = path.split('/').pop() || 'download';
      document.body.append(link);
      link.click();
      link.remove();
      // The browser can begin consuming the object URL asynchronously.
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not download the file.');
    } finally { setBusy(false); }
  }
  return <>
    {error && <span role="alert" className="text-xs text-[var(--danger)]">{error}</span>}
    <button type="button" className="ui-btn-ghost" title={label} aria-label={label} onClick={download} disabled={busy}>
      {busy ? <Loader2 className="animate-spin" size={16} /> : <Download size={16} />}
    </button>
  </>;
}

// Only pass recognized binary formats to native decoders. Never embed a document,
// HTML or SVG, even if its extension or the response Content-Type is misleading.
const media = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'],
  ['webp', 'image/webp'], ['bmp', 'image/bmp'], ['avif', 'image/avif'],
  ['wav', 'audio/wav'], ['mp3', 'audio/mpeg'], ['m4a', 'audio/mp4'], ['flac', 'audio/flac'],
  ['ogg', 'audio/ogg'], ['opus', 'audio/ogg'], ['mp4', 'video/mp4'], ['mov', 'video/quicktime'],
  ['webm', 'video/webm'], ['ogv', 'video/ogg'],
]);

async function matchesFormat(blob: Blob, mime: string) {
  const b = new Uint8Array(await blob.slice(0, 32).arrayBuffer());
  const starts = (...bytes: number[]) => bytes.every((byte, index) => b[index] === byte);
  const header = String.fromCharCode(...b);
  switch (mime) {
    case 'image/png': return starts(137, 80, 78, 71, 13, 10, 26, 10);
    case 'image/jpeg': return starts(255, 216, 255);
    case 'image/gif': return /^GIF8[79]a/.test(header);
    case 'image/bmp': return header.startsWith('BM');
    case 'image/webp': return header.startsWith('RIFF') && header.startsWith('WEBP', 8);
    case 'image/avif': return header.startsWith('ftypavi', 4);
    case 'audio/wav': return header.startsWith('RIFF') && header.startsWith('WAVE', 8);
    case 'audio/mpeg': return header.startsWith('ID3') || (b[0] === 255 && (b[1] & 224) === 224);
    case 'audio/flac': return header.startsWith('fLaC');
    case 'audio/ogg':
    case 'video/ogg': return header.startsWith('OggS');
    case 'audio/mp4':
    case 'video/quicktime':
    case 'video/mp4': return header.startsWith('ftyp', 4);
    case 'video/webm': return starts(26, 69, 223, 163);
    default: return false;
  }
}

function FilePreview({ source, mime }: { source: FileRef; mime: string }) {
  const { path } = source;
  const identity = 'attachmentId' in source
    ? `${source.attachmentId}:${source.includePrivate}`
    : `${source.workspaceId}:${source.snapshotId}`;
  const [text, setText] = useState<string>();
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  function failed() { setError('This browser could not decode the media. Download the original file to view it.'); }

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    async function preview() {
      try {
        const data = await loadFile(source, controller.signal);
        if (mime === 'text/plain') {
          if (data.size > 2 * 1024 * 1024) throw new Error('Text previews are limited to 2 MiB.');
          const body = await data.text();
          if (!controller.signal.aborted) setText(body);
          return;
        }
        const valid = await matchesFormat(data, mime);
        if (controller.signal.aborted) return;
        if (!valid) { failed(); return; }
        objectUrl = URL.createObjectURL(data.slice(0, data.size, mime));
        setUrl(objectUrl);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Could not load preview.');
      }
    }
    void preview();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [identity, path, mime]);

  if (error) return <p role="alert" className="text-[var(--danger)]">{error}</p>;
  if (text !== undefined) return <pre className="ui-subtle p-3 text-xs overflow-auto max-h-[40dvh]">{text || 'Empty file'}</pre>;
  if (!url) return <p role="status" className="flex gap-2 items-center"><Loader2 size={15} className="animate-spin" />Loading preview…</p>;
  if (mime.startsWith('image/')) return <img src={url} alt={path} onError={failed} decoding="async" />;
  if (mime.startsWith('video/')) return <video src={url} controls playsInline preload="metadata" aria-label={path} onError={failed} />;
  return <audio src={url} controls preload="metadata" aria-label={path} onError={failed} />;
}

export function FileDetails(source: FileRef & {
  binary: boolean;
  bytes: number;
  hash?: string;
  children?: ReactNode;
}) {
  const { path, binary, bytes, hash, children } = source;
  const [preview, setPreview] = useState(false);
  const extension = path.split('/').pop()?.match(/\.([^.]+)$/)?.[1]?.toLowerCase() ?? '';
  const mime = binary ? media.get(extension)
    : 'attachmentId' in source && bytes <= 2 * 1024 * 1024 ? 'text/plain' : undefined;
  const Icon = mime?.startsWith('image/') ? FileImage : mime?.startsWith('video/') ? FileVideo : mime?.startsWith('audio/') ? FileAudio : File;
  const kind = binary ? 'Binary file' : 'Text file';
  const title = mime || (extension ? `${extension.toUpperCase()} · ${kind}` : kind);
  return <div className="project-blob">
    <div className="project-blob-details">
      <div className="project-blob-summary">
        <Icon size={24} />
        <div className="min-w-0">
          <h3>{title}</h3>
          <p title={`${bytes?.toLocaleString()} bytes`}>{fileSize(bytes)}</p>
        </div>
        {mime && <button className="ui-btn-secondary" type="button" onClick={() => setPreview(!preview)}>
          {preview ? <X size={15} /> : <Eye size={15} />}{preview ? 'Close preview' : 'Preview'}
        </button>}
      </div>
      {hash && <div className="project-blob-hash">SHA-256 <code>{hash}</code></div>}
      {!binary && !mime && <p>Text previews are limited to 2 MiB. Download the original to view all contents.</p>}
      {mime && preview && <FilePreview source={source} mime={mime} />}
      {children}
    </div>
  </div>;
}
