import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Braces, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, FileCode2,
  FileText, FileImage, FileAudio, FileVideo, File, Folder, FolderOpen, GitCompare, Network, Search, X,
} from 'lucide-react';
import { api } from '../../lib/api';
import type { CodeFileResponse, SnapshotChange, WorkspaceFileDto } from '../../types/api';
import { CopyButton } from '../CopyButton';
import { useProjectResource } from './useProjectResource';
import { FileDetails, FileDownload, fileSize } from '../FileBlob';
import type { TokenLines } from './prism.worker';

type FolderNode = { path: string; name: string; folders: Map<string, FolderNode>; files: WorkspaceFileDto[] };
type TreeRow = { path: string; name: string; depth: number; folder: boolean; expanded?: boolean; binary?: boolean };

function fileTree(files: WorkspaceFileDto[]) {
  const root: FolderNode = { path: '', name: '', folders: new Map(), files: [] };
  const paths = new Set<string>();
  for (const file of files) {
    let parent = root;
    for (const name of file.file_path.split('/').slice(0, -1)) {
      const path = parent.path ? `${parent.path}/${name}` : name;
      if (!parent.folders.has(name)) {
        parent.folders.set(name, { name, path, folders: new Map(), files: [] });
        paths.add(path);
      }
      parent = parent.folders.get(name)!;
    }
    parent.files.push(file);
  }
  return { root, paths };
}

function visibleRows(root: FolderNode, open: Set<string>): TreeRow[] {
  const rows: TreeRow[] = [];
  function visit(node: FolderNode, depth: number) {
    const sorted = Array.from(node.folders.values()).sort((a, b) => a.name.localeCompare(b.name));
    sorted.forEach(child => {
      const { path, name } = child;
      const expanded = open.has(path);
      rows.push({ path, name, folder: true, depth, expanded });
      if (expanded) visit(child, depth + 1);
    });
    for (const file of node.files) {
      rows.push({ path: file.file_path, name: file.file_path.split('/').pop()!, folder: false, depth, binary: file.is_binary });
    }
  }
  visit(root, 0);
  return rows;
}

function ancestors(path: string) {
  const parts = path.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

function FileIcon({ path, binary }: { path: string; binary?: boolean }) {
  if (binary) {
    const Icon = /\.(?:png|jpe?g|gif|bmp|webp|avif|tiff?)$/i.test(path) ? FileImage
      : /\.(?:wav|mp3|ogg|flac|m4a|opus)$/i.test(path) ? FileAudio
      : /\.(?:mp4|mov|mkv|webm|ogv)$/i.test(path) ? FileVideo : File;
    return <Icon size={15} className="text-[var(--text-secondary)]" />;
  }
  const extension = path.split('.').pop()?.toLowerCase();
  if (extension === 'md' || extension === 'txt') return <FileText size={15} className="text-[var(--text-muted)]" />;
  if (extension === 'json' || extension === 'toml') return <Braces size={15} className="text-[var(--warning)]" />;
  return <FileCode2 size={15} className="text-[var(--text-secondary)]" />;
}

// Keep large expanded trees and source files bounded to a small number of DOM rows.
export function ScrollRows({ length, height, focusIndex, focusKey, children, className = '' }: {
  length: number;
  height: number;
  focusIndex?: number;
  focusKey?: string;
  children: (index: number) => ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const revealed = useRef<string | undefined>(undefined);
  const [top, setTop] = useState(0);
  const [visible, setVisible] = useState(50);
  useEffect(() => {
    const el = ref.current!;
    const observer = new ResizeObserver(() => setVisible(Math.ceil(el.clientHeight / height)));
    observer.observe(el);
    return () => observer.disconnect();
  }, [height]);
  useEffect(() => {
    const el = ref.current!;
    if (focusIndex === undefined || focusIndex < 0) return;
    // Opening folders can move an existing selection. Keep the user's place in the tree.
    if (focusKey && revealed.current === focusKey) return;
    revealed.current = focusKey;
    const y = focusIndex * height;
    if (y < el.scrollTop || y + height > el.scrollTop + el.clientHeight) {
      el.scrollTop = y - el.clientHeight / 3;
    }
  }, [focusIndex, focusKey, height]);
  const start = Math.max(0, Math.min(length - visible, Math.floor(top / height)) - 15);
  const stop = Math.min(length, start + visible + 30);
  return (
    <div ref={ref} className={`min-h-0 flex-1 overflow-auto ${className}`} onScroll={e => setTop(e.currentTarget.scrollTop)}>
      <div style={{ paddingTop: start * height, paddingBottom: (length - stop) * height }} className="w-max min-w-full">
        {Array.from({ length: stop - start }, (_, i) => children(start + i))}
      </div>
    </div>
  );
}

interface BrowserProps {
  file: WorkspaceFileDto;
  files: WorkspaceFileDto[];
  changes: Map<string, SnapshotChange['kind']>;
  line?: number;
  onOpen: (path: string, line?: number) => void;
  onFolder: (path: string) => void;
  onChanges: () => void;
  onGraph: (nodeId?: string) => void;
}

export function FileBrowser({ file, files, changes, line, onOpen, onFolder, onChanges, onGraph }: BrowserProps) {
  const [fileQuery, setFileQuery] = useState('');
  const [symbolQuery, setSymbolQuery] = useState('');
  const [symbols, setSymbols] = useState(false);
  const query = symbols ? symbolQuery : fileQuery;
  const setQuery = symbols ? setSymbolQuery : setFileQuery;
  const [language, setLanguage] = useState('');
  const [open, setOpen] = useState(() => new Set(ancestors(file.file_path)));
  const [searchOpen, setSearchOpen] = useState<Set<string>>();
  const search = fileQuery.trim().toLowerCase();
  const tree = useMemo(() => fileTree(search
    ? files.filter(f => f.file_path.toLowerCase().includes(search) || f.language.toLowerCase().includes(search))
    : files), [files, search]);
  const expanded = search ? searchOpen ?? tree.paths : open;
  const setExpanded = search ? setSearchOpen : setOpen;
  const rows = useMemo(() => visibleRows(tree.root, expanded), [tree, expanded]);
  const touched = useMemo(() => {
    const folders = new Set<string>();
    for (const path of changes.keys()) {
      for (const dir of ancestors(path)) folders.add(dir);
    }
    return folders;
  }, [changes]);
  const source = useProjectResource(`${file.id}:${file.snapshot_id}:${file.blob_hash}`,
    () => api.getCodeFile(file.workspace_id, file.file_path));
  useEffect(() => {
    setOpen(prev => new Set([...prev, ...ancestors(file.file_path)]));
  }, [file.file_path]);

  function toggle(path: string) {
    const next = new Set(expanded);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setExpanded(next);
    onFolder(next.has(path) ? path : path.split('/').slice(0, -1).join('/'));
  }

  return (
    <section className="project-split ui-card">
      <aside className="project-rail">
        <div className="project-rail-header">
          <div className="flex gap-1 items-center">
            <button aria-pressed={!symbols} onClick={() => setSymbols(false)}>Files</button>
            <button aria-pressed={symbols} onClick={() => setSymbols(true)}>Symbols</button>
            {!symbols && tree.paths.size > 0 && <>
              <button title="Expand all folders" aria-label="Expand all folders" className="ml-auto"
                onClick={() => setExpanded(new Set(tree.paths))}><ChevronsUpDown size={15} /></button>
              <button title="Collapse all folders" aria-label="Collapse all folders"
                onClick={() => { setExpanded(new Set()); onFolder(''); }}><ChevronsDownUp size={15} /></button>
            </>}
          </div>
          <div className="project-search">
            <Search size={14} />
            <input className="ui-input" aria-label={symbols ? 'Search symbols' : 'Filter files'}
              placeholder={symbols ? 'Search symbols…' : 'Filter files or language…'}
              value={query} onChange={e => { setQuery(e.target.value); setSearchOpen(undefined); }} />
            {query && <button title="Clear filter" aria-label="Clear filter" onClick={() => setQuery('')}><X size={14} /></button>}
          </div>
          {symbols && <select value={language} onChange={e => setLanguage(e.target.value)} aria-label="Filter by language" className="ui-select !text-xs">
            <option value="">All languages</option>
            {Array.from(new Set(files.map(f => f.language))).sort().map(lang => <option key={lang}>{lang}</option>)}
          </select>}
        </div>
        {symbols ? <SymbolSearch workspaceId={file.workspace_id} query={query} language={language} onOpen={onOpen} />
          : rows.length === 0 ? <p className="p-4 text-xs">No matching files.</p>
          : <ScrollRows key={search} length={rows.length} height={31} className="project-tree" focusKey={file.file_path}
              focusIndex={rows.findIndex(r => !r.folder && r.path === file.file_path)}>
              {index => {
                const row = rows[index];
                const kind = changes.get(row.path);
                return (
                  <button key={`${row.folder}:${row.path}`} className="project-row" title={row.path}
                    style={{ paddingLeft: 10 + row.depth * 15 + (row.folder ? 0 : 18) }}
                    aria-current={!row.folder && file.file_path === row.path} aria-expanded={row.expanded}
                    onClick={() => row.folder ? toggle(row.path) : onOpen(row.path)}>
                    {row.folder ? <>
                      {row.expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      {row.expanded ? <FolderOpen size={16} className="project-folder" /> : <Folder size={16} className="project-folder" />}
                    </> : <FileIcon path={row.path} binary={row.binary} />}
                    <span>{row.name}</span>
                    {row.folder && !row.expanded && touched.has(row.path) &&
                      <span className="project-touched" aria-hidden="true" title="Contains changes in the latest snapshot" />}
                    {!row.folder && kind && <span className={`project-kind ${kind} ml-auto`} title={`${kind} in latest snapshot`}>{kind[0].toUpperCase()}</span>}
                  </button>
                );
              }}
            </ScrollRows>}
      </aside>
      <article className="project-preview">
        {source.error ? <p className="project-empty" role="alert">{source.error}</p>
          : !source.data ? <p className="project-empty">Loading file…</p>
          : <Source key={source.key} source={source.data} line={line} onOpen={onOpen} onGraph={onGraph}
              onChanges={changes.has(file.file_path) ? onChanges : undefined} />}
      </article>
    </section>
  );
}

function SymbolSearch({ workspaceId, query, language, onOpen }: {
  workspaceId: string; query: string; language: string; onOpen: BrowserProps['onOpen'];
}) {
  const [term, setTerm] = useState(query);
  useEffect(() => {
    const timer = window.setTimeout(() => setTerm(query), 250);
    return () => window.clearTimeout(timer);
  }, [query]);
  const result = useProjectResource(`${workspaceId}:${language}:${term}`,
    () => api.searchCode({ q: term.trim(), workspace_id: workspaceId, language, limit: 150 }));
  const symbols = result.data?.symbols;
  return (
    <div className="overflow-auto px-2">
      {symbols?.map(sym => (
        <button className="project-row" key={sym.id} title={sym.signature} onClick={() => onOpen(sym.file_path, sym.start_line)}>
          <div className="min-w-0">
            <span className="block truncate font-mono">{sym.qualified_name}</span>
            <span className="block truncate text-xs text-[var(--text-muted)]">{sym.file_path} · L{sym.start_line}</span>
          </div>
        </button>
      ))}
      {!symbols?.length && <p className="p-3 text-xs">{result.error || (symbols ? 'No matching symbols.' : 'Searching…')}</p>}
      {symbols?.length === 150 && <p className="p-3 text-xs">Showing the first 150 results. Refine your search for more.</p>}
    </div>
  );
}

function Source({ source, line, onOpen, onGraph, onChanges }: {
  source: CodeFileResponse;
  line?: number;
  onOpen: BrowserProps['onOpen'];
  onGraph: BrowserProps['onGraph'];
  onChanges?: () => void;
}) {
  const { file, content, symbols } = source;
  const binary = file.is_binary ?? source.is_binary ?? false;
  const omitted = binary || source.content_omitted;
  const extension = file.file_path.split('.').pop()?.toLowerCase() ?? '';
  const language = ['tsx', 'jsx', 'json', 'css', 'html', 'md', 'sh'].includes(extension) ? extension : file.language;
  const [tokens, setTokens] = useState<TokenLines>();
  const lines = useMemo(() => omitted || !content ? [] : content.replace(/\r?\n$/, '').split(/\r?\n/), [omitted, content]);
  useEffect(() => {
    if (omitted || language === 'text' || !content || content.length > 200_000) return;
    const worker = new Worker(new URL('./prism.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => { setTokens(data); worker.terminate(); };
    worker.postMessage({ source: content, language });
    const timeout = window.setTimeout(() => worker.terminate(), 4000);
    return () => { window.clearTimeout(timeout); worker.terminate(); };
  }, [omitted, content, language]);

  return (
    <>
      <div className="project-file-heading">
        <FileIcon path={file.file_path} binary={binary} />
        <span className="project-path" title={file.file_path}>{file.file_path}</span>
        {onChanges && <button className="ui-btn-ghost" title="Show latest changes" aria-label="Show latest changes" onClick={onChanges}><GitCompare size={16} /></button>}
        <button className="ui-btn-ghost" title="Explore file graph" aria-label="Explore file graph" onClick={() => onGraph()}><Network size={16} /></button>
        <FileDownload path={file.file_path} workspaceId={file.workspace_id} snapshotId={file.snapshot_id} />
        {!omitted && <CopyButton text={content} size="xs" />}
      </div>
      <div className="project-file-info">
        <span>{binary ? 'Binary' : language}</span>
        {Number.isFinite(file.byte_size) && <span>{fileSize(file.byte_size)}</span>}
        {!omitted && <span>{lines.length.toLocaleString()} {lines.length === 1 ? 'line' : 'lines'}</span>}
        <span title="Incoming and outgoing graph edges">{source.incoming_dependencies.length} in · {source.outgoing_dependencies.length} out</span>
        {symbols.length > 0 && <select aria-label="Jump to symbol" className="ml-auto" value=""
          onChange={e => onOpen(file.file_path, Number(e.target.value))}>
          <option value="" disabled>{symbols.length} {symbols.length === 1 ? 'symbol' : 'symbols'}</option>
          {symbols.map(s => <option key={s.id} value={s.start_line}>L{s.start_line} · {s.symbol_kind} · {s.qualified_name}</option>)}
        </select>}
      </div>
      {omitted ? (
        <FileDetails path={file.file_path} workspaceId={file.workspace_id} snapshotId={file.snapshot_id}
          binary={binary} bytes={file.byte_size} hash={file.blob_hash}>
          {binary && /\.(?:pdf|png|jpe?g|webp|tiff?|wav|mp3|m4a|ogg|flac|mp4|mov|mkv|webm)$/i.test(file.file_path)
            && (file.byte_size > 24 * 1024 * 1024
              ? <p>Code graph extraction supports media up to 24 MiB.</p>
              : <IndexFile file={file} onGraph={onGraph} />)}
        </FileDetails>
      ) : !lines.length ? <p className="project-empty">This file is empty.</p>
        : <ScrollRows length={lines.length} height={22} focusIndex={line ? line - 1 : undefined} className="project-source">
            {index => (
              <div className={`project-line ${index + 1 === line ? 'selected' : ''}`} key={index}>
                <button title={`Line ${index + 1}`} onClick={() => onOpen(file.file_path, index + 1)}>{index + 1}</button>
                <code>{tokens?.[index]?.map(([type, text], i) => <span className={`tok-${type}`} key={i}>{text}</span>) ?? lines[index]}</code>
              </div>
            )}
          </ScrollRows>}
    </>
  );
}

function IndexFile({ file, onGraph }: { file: WorkspaceFileDto; onGraph: BrowserProps['onGraph'] }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [replace, setReplace] = useState(false);
  const [indexed, setIndexed] = useState('');
  async function index() {
    setError('');
    setBusy(true);
    try {
      const { assets } = await api.graphSources(file.workspace_id);
      const current = assets.find(a => a.path === file.file_path);
      if (current && current.from_workspace && !current.stale) setIndexed(current.id);
      else if (current && !replace) setReplace(true);
      else {
        const { asset } = await api.addGraphSource(file.workspace_id, { path: file.file_path });
        setIndexed(asset.id);
        setReplace(false);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not extract this file.');
    } finally { setBusy(false); }
  }
  return <div className="project-index-file">
    <h3>{indexed ? 'Source indexed' : 'Extract text for the code graph'}</h3>
    <p>{indexed ? 'Open the source to inspect its relationships and review the extracted text.' : replace
      ? 'A source with this path already exists. Replace its extracted text with the current synced version?'
      : 'Use the synced copy of this file to find concepts and references to your code.'}</p>
    {error && <p role="alert" className="text-[var(--danger)]">{error}</p>}
    {indexed
      ? <button className="ui-btn-primary" onClick={() => onGraph(indexed)}><Network size={15} />Open in graph</button>
      : <div className="flex gap-2">
        {replace && <button className="ui-btn-secondary" disabled={busy} onClick={() => setReplace(false)}>Cancel</button>}
        <button className="ui-btn-primary" disabled={busy} onClick={index}>
          {busy ? 'Indexing…' : replace ? 'Replace source' : 'Index synced file'}
        </button>
      </div>}
  </div>;
}
