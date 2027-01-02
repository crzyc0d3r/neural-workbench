import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft, ArrowRight, Check, FileAudio, FileImage, FileText, Film, FolderOpen,
  GitBranch, Loader2, Network, Plus, Replace, Search, Trash2, Upload, X,
} from 'lucide-react';
import { api } from '../../lib/api';
import type { CodeNode } from '../../types/intelligence';
import type { GraphSource, RenamePreview, SourceInput, SourceLibrary } from '../../types/graph-tools';
import './graph-tools.css';

interface Props {
  workspaceId: string;
  node: CodeNode | null;
  onChanged: () => void;
  onInspectNode: (id: string) => void;
}

type Tool = { mode: 'rename'; node: CodeNode } | { mode: 'sources'; id?: string };

export function GraphTools({ workspaceId, node, onChanged, onInspectNode }: Props) {
  // Freeze the selection while a dialog is open, even during a graph refresh.
  const [tool, setTool] = useState<Tool>();
  const close = () => setTool(undefined);
  const inspect = (id: string) => { close(); onInspectNode(id); };
  const isMedia = node?.media;
  const symbol = node && !isMedia && node.id !== node.file && node.kind !== 'concept' && node.change !== 'deleted';
  const supported = symbol && ['typescript', 'javascript', 'python'].includes(node.language);
  return <>
    <button className="ui-btn-ghost" onClick={() => setTool({ mode: 'sources', id: isMedia ? node?.file : undefined })}>
      <FolderOpen size={15} />{isMedia ? 'View source' : 'Sources'}
    </button>
    {symbol && <button className="ui-btn-ghost" disabled={!supported}
      title={supported ? 'Preview a semantic rename' : 'Semantic rename supports JavaScript, TypeScript and Python'}
      onClick={() => setTool({ mode: 'rename', node })}>
      <Replace size={15} /> Rename
    </button>}
    {tool && createPortal(tool.mode === 'rename'
      ? <Rename workspaceId={workspaceId} node={tool.node} onClose={close} onChanged={onChanged} />
      : <Sources workspaceId={workspaceId} initialId={tool.id} onClose={close} onChanged={onChanged} onInspect={inspect} />,
    document.body)}
  </>;
}

interface DialogProps {
  onClose: () => void;
  onChanged: () => void;
  workspaceId: string;
}

function Dialog({ title, icon, children, busy, onClose }: {
  title: string; icon: ReactNode; children: ReactNode; busy: boolean; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return <dialog ref={dialog} aria-label={title} className="graph-dialog"
    onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}>
    <header>{icon}<h2>{title}</h2><button aria-label="Close dialog" className="ui-btn-ghost" disabled={busy} onClick={onClose}><X size={17} /></button></header>
    {children}
  </dialog>;
}

function message(err: unknown) {
  return err instanceof Error ? err.message : 'The operation could not be completed.';
}

function Rename({ workspaceId, node, onClose, onChanged }: DialogProps & { node: CodeNode }) {
  const [name, setName] = useState(node.name);
  const [preview, setPreview] = useState<RenamePreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function rename(expected?: string) {
    setError('');
    setBusy(true);
    try {
      const result = await api.renameSymbol(workspaceId, node.id, name.trim(), expected);
      setPreview(result);
      if (result.applied) onChanged();
    } catch (e) {
      setError(message(e));
      setPreview(undefined);
    } finally { setBusy(false); }
  }
  return <Dialog title="Rename symbol" icon={<Replace size={18} />} busy={busy} onClose={onClose}>
    <div className="gt-body">
      <div className="gt-stack">
        <div><h3><code>{node.name}</code></h3><p>{node.path} · Line {node.line}</p></div>
        {preview?.applied
          ? <div role="status" className="gt-success"><Check size={16} /> Saved {preview.new_name} in snapshot {preview.new_snapshot_id?.slice(0, 8)}. Review it in Changes before pulling it to your machine.</div>
          : <form onSubmit={e => { e.preventDefault(); if (!busy && name.trim() && name.trim() !== node.name) void rename(); }}>
            <label className="ui-label" htmlFor="gt-new-name">New name</label>
            <div className="gt-row mt-1.5">
              <input autoFocus id="gt-new-name" className="ui-input flex-1 min-w-0 font-mono" spellCheck={false} required
                value={name} onFocus={e => e.target.select()} disabled={busy}
                onChange={e => { setName(e.target.value); setPreview(undefined); setError(''); }} />
              <button type="submit" className="ui-btn-secondary" disabled={busy || !name.trim() || name.trim() === node.name}>
                {busy && <Loader2 className="animate-spin" size={15} />}Preview edits
              </button>
            </div>
          </form>}
        {error && <div role="alert" className="gt-error">{error}</div>}
        {preview && <>
          <div className="gt-summary">
            <GitBranch size={16} />
            <b>{preview.edit_count} {preview.edit_count === 1 ? 'edit' : 'edits'} in {preview.files.length} {preview.files.length === 1 ? 'file' : 'files'}</b>
            <span>{preview.engine === 'typescript' ? 'TypeScript language service' : 'Python AST'} · {preview.snapshot_id.slice(0, 8)}</span>
          </div>
          {preview.warnings.map((warning, i) => <div key={i} className="gt-warning">{warning}</div>)}
          {!preview.can_apply && <p>Only an administrator can apply this rename.</p>}
          <div className="gt-file-list">
            {preview.files.map(file => <details open key={file.path}>
              <summary>{file.path} · {file.edits.length}</summary>
              {file.edits.map((edit, index) => edit.before_line && file.edits[index - 1]?.line === edit.line ? null :
                <div className="gt-edit" key={edit.line + ':' + edit.column}>
                <span>{edit.line}:{edit.column}</span>
                {edit.before_line && edit.after_line
                  ? <div className="gt-code"><del>{edit.before_line}</del><ins>{edit.after_line}</ins></div>
                  : <><del>{edit.before}</del><ArrowRight aria-hidden size={13} /><ins>{edit.after}</ins></>}
              </div>)}
            </details>)}
          </div>
        </>}
        {!preview?.applied && <p>Applying creates a snapshot of this workspace. Your local files stay unchanged. Only indexed source files can be updated.</p>}
      </div>
    </div>
    <footer><button className="ui-btn-secondary" onClick={onClose} disabled={busy}>{preview?.applied ? 'Done' : 'Cancel'}</button>
      {preview && !preview.applied && <button className="ui-btn-primary" disabled={busy || !preview.can_apply || !preview.snapshot_id}
        onClick={() => rename(preview.snapshot_id)}>Apply rename</button>}
    </footer>
  </Dialog>;
}

const textFile = /\.(?:markdown|mdx?|txt|rst|adoc|vtt|srt)$/i;
const extensions = '.md,.mdx,.markdown,.txt,.rst,.adoc,.vtt,.srt,.pdf,.png,.jpg,.jpeg,.webp,.tif,.tiff,.wav,.mp3,.m4a,.ogg,.flac,.mp4,.mov,.mkv,.webm';

async function readInput(file: File): Promise<SourceInput> {
  if (file.size > 24 * 1024 * 1024) throw new Error('Files must be 24 MiB or smaller.');
  if (textFile.test(file.name)) {
    if (file.size > 256 * 1024) throw new Error('Text files must be 256 KiB or smaller.');
    return { path: file.name, content: await file.text() };
  }
  const content_base64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  return { path: file.name, content_base64 };
}

function SourceIcon({ kind }: { kind: string }) {
  const Icon = ({ image: FileImage, audio: FileAudio, video: Film } as Record<string, typeof FileText>)[kind] ?? FileText;
  return <Icon size={18} />;
}

function Sources({ workspaceId, initialId, onClose, onChanged, onInspect }: DialogProps & {
  initialId?: string; onInspect: (id: string) => void;
}) {
  const [library, setLibrary] = useState<SourceLibrary>();
  const [selected, setSelected] = useState(initialId);
  const [detail, setDetail] = useState<GraphSource & { text: string }>();
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [version, setVersion] = useState(0);
  const reload = () => { setVersion(v => v + 1); onChanged(); };
  function show(id?: string) {
    setError(''); setConfirm(false); setAdding(false); setSelected(id); setDetail(undefined);
  }
  useEffect(() => {
    let active = true;
    api.graphSources(workspaceId).then(res => {
      if (active) setLibrary(res);
    }).catch(e => { if (active) setError(message(e)); });
    return () => { active = false; };
  }, [workspaceId, version]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    api.graphSource(workspaceId, selected).then(res => {
      if (active) setDetail(res.asset);
    }).catch(e => { if (active) setError(message(e)); });
    return () => { active = false; };
  }, [workspaceId, selected, version]);
  async function remove() {
    if (!selected || busy) return;
    setBusy(true);
    try { await api.deleteGraphSource(workspaceId, selected); show(); reload(); }
    catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  const caps = library?.capabilities;
  const rows = library?.assets.filter(a => a.path.toLowerCase().includes(search.trim().toLowerCase()));
  return <Dialog title="Graph sources" icon={<FolderOpen size={18} />} busy={busy} onClose={onClose}>
    <div className="gt-body">
      <div className="gt-stack">
        {(adding || selected) && <div><button type="button" disabled={busy} onClick={() => show()} className="ui-btn-ghost">
          <ArrowLeft size={14} />All sources</button></div>}
        {error && <div role="alert" className="gt-error">{error}</div>}
        {adding && library ? <AddSources library={library} workspaceId={workspaceId} busy={busy} setBusy={setBusy}
          saved={id => { reload(); show(id); }} onRefresh={reload} /> : selected ? detail &&
          <SourceDetail source={detail} onInspect={onInspect} /> : <>
          <p>Add documents, images and recordings to this workspace. Brain links concepts to your code. Sources stay separate from code snapshots.</p>
          {caps?.vision && <p>Image analysis is enabled. Images are sent to the configured local Ollama server.</p>}
          {caps && <div className="gt-caps">{Object.entries({ PDF: caps.pdf, OCR: caps.ocr, Speech: caps.asr, Subtitles: caps.subtitles, ...(caps.vision ? { Vision: true } : {}) }).map(([name, ok]) =>
            <span key={name} className={ok ? 'ready' : ''}>{name}{!ok && ' unavailable'}</span>)}</div>}
          <div className="gt-row">
            <label className="gt-search"><Search size={15} />
              <input type="search" className="ui-input" placeholder="Find a source…" aria-label="Find a source" value={search} onChange={e => setSearch(e.target.value)} />
            </label>
            <button className="ui-btn-primary" disabled={!library} onClick={() => setAdding(true)}><Plus size={15} />Add source</button>
          </div>
          {rows?.length ? <div className="gt-file-list">
            {rows.map(a => <button key={a.id} className="gt-file" onClick={() => show(a.id)}>
              <SourceIcon kind={a.kind} />
              <span><b>{a.path}</b><small>{a.stale ? 'Outdated · ' : ''}{a.method} · {a.concepts.length} concepts · {a.links.length} links</small></span>
              <ArrowRight size={15} />
            </button>)}
          </div> : library && <div className="gt-empty">{search ? 'No matching sources.' : 'No sources added yet.'}</div>}
        </>}
        {!error && (!library || (selected && !detail)) && <p role="status">Loading source data…</p>}
      </div>
    </div>
    {selected && detail && <footer>
      {confirm ? <>
        <span>Remove this source and its graph links?</span>
        <button className="ui-btn-ghost" disabled={busy} onClick={() => setConfirm(false)}>Cancel</button>
        <button className="ui-btn-secondary text-[var(--danger)]" disabled={busy} onClick={remove}>Confirm removal</button>
      </> : <>
        <button className="ui-btn-ghost mr-auto" onClick={() => setConfirm(true)}><Trash2 size={15} /> Remove</button>
        {!detail.stale && <button className="ui-btn-primary" onClick={() => onInspect(detail.id)}><Network size={15} />Open in graph</button>}
      </>}
    </footer>}
  </Dialog>;
}

function AddSources({ workspaceId, library, busy, setBusy, saved, onRefresh }: {
  workspaceId: string; library: SourceLibrary; busy: boolean; setBusy: (v: boolean) => void;
  saved: (id?: string) => void; onRefresh: () => void;
}) {
  const [paste, setPaste] = useState(false);
  const [path, setPath] = useState('');
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [progress, setProgress] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const paths = paste ? [path.trim()] : files.map(f => f.name);
  const overwrite = library.assets.filter(a => paths.includes(a.path));
  const canSave = !busy && (paste ? path.trim() && text.trim() : files.length);
  async function add() {
    if (!canSave) return;
    if (new Set(paths).size !== paths.length) {
      setErrors(['Two files have the same name. Select one of them or rename a file first.']);
      return;
    }
    setBusy(true);
    setErrors([]);
    const failures: string[] = [];
    let last: GraphSource | undefined;
    const retry: File[] = [];
    for (const [i, name] of paths.entries()) {
      setProgress('Extracting ' + (i + 1) + ' of ' + paths.length + ' · ' + name);
      try {
        const input = paste
          ? { path: name, ...(textFile.test(name) ? { content: text } : { transcript: text }) }
          : await readInput(files[i]);
        last = (await api.addGraphSource(workspaceId, input)).asset;
      } catch (e) {
        failures.push(name + ' · ' + message(e));
        if (!paste) retry.push(files[i]);
      }
    }
    setBusy(false);
    setProgress('');
    if (failures.length) {
      if (last) onRefresh();
      setErrors(failures);
      setFiles(retry);
    } else saved(paths.length === 1 ? last?.id : undefined);
  }
  return <>
    <div className="gt-row">
      {['Upload files', 'Paste text or transcript'].map((title, i) =>
        <button className="ui-btn-ghost" key={title} disabled={busy} aria-pressed={paste === !!i}
          onClick={() => { setPaste(!!i); setErrors([]); }}>{title}</button>)}
    </div>
    {paste ? <>
      <label className="ui-label">Source path
        <input className="ui-input mt-1" placeholder="docs/architecture.md or interview.mp4" disabled={busy} value={path} onChange={e => setPath(e.target.value)} />
      </label>
      <label className="ui-label">Extracted text
        <textarea className="ui-textarea mt-1" rows={7} value={text} placeholder="Mention a symbol, file path or relationship in the source text."
          disabled={busy} onChange={e => setText(e.target.value)} />
      </label>
    </> : <>
      <label className="gt-upload"><Upload size={20} /><b>Choose files or drop them here</b>
        <span>Documents, PDFs, images, audio, video and captions</span>
        <input aria-label="Choose source files" type="file" multiple accept={extensions} disabled={busy}
          onChange={e => { setFiles(Array.from(e.target.files ?? [])); setErrors([]); e.target.value = ''; }} />
      </label>
      {!!files.length && <div className="gt-file-list">{files.map((file, i) => <div className="gt-file" key={i}>
        <FileText size={15} /><span>{file.name}</span>
        <button className="ui-btn-ghost" disabled={busy} aria-label={'Remove ' + file.name}
          onClick={() => setFiles(list => list.filter((_, j) => j !== i))}><X size={14} /></button>
      </div>)}</div>}
    </>}
    <p>Brain keeps the extracted text and links. Limit 24 MiB per upload, 256 KiB of text, and 15 minutes of speech per recording. For longer recordings, provide a transcript.
      {!paste && library.capabilities.vision && ' Images go to the configured local Ollama server for visual analysis.'}</p>
    {!!overwrite.length && <div className="gt-warning">This will replace the extracted text for {overwrite.map(a => a.path).join(', ')}.</div>}
    {!!errors.length && <div role="alert" className="gt-error">{errors.map(e => <div key={e}>{e}</div>)}</div>}
    {progress && <span role="status" className="gt-row"><Loader2 size={15} className="animate-spin" />{progress}</span>}
    <div className="gt-row justify-end"><button className="ui-btn-primary" disabled={!canSave} onClick={add}>
      {overwrite.length ? 'Replace and extract' : 'Extract and link'}</button></div>
  </>;
}

function SourceDetail({ source, onInspect }: { source: GraphSource & { text: string }; onInspect: (id: string) => void }) {
  const [tab, setTab] = useState<'links' | 'text'>(source.stale ? 'text' : 'links');
  const [line, setLine] = useState(0);
  const highlighted = useRef<HTMLElement>(null);
  useEffect(() => { if (line > 0) highlighted.current?.scrollIntoView({ block: 'center' }); }, [line, tab]);
  const lines = source.text.split('\n');
  return <>
    <div><h3>{source.path}</h3>
      <p>{source.kind} · {source.method} · {source.characters.toLocaleString()} characters · {new Date(source.updated_at).toLocaleString()}</p>
    </div>
    {source.truncated && <div className="gt-warning">Extraction reached a limit. This source has partial text or graph coverage.</div>}
    {source.stale && <div className="gt-warning">This file changed or was removed. Its previous text is excluded from the graph. Open the latest file under Files to index it again.</div>}
    <div className="gt-row">
      {!source.stale && <button className="ui-btn-ghost" aria-pressed={tab === 'links'} onClick={() => setTab('links')}>Relationships ({source.links.length})</button>}
      <button className="ui-btn-ghost" aria-pressed={tab === 'text'} onClick={() => { setLine(0); setTab('text'); }}>Extracted text</button>
    </div>
    {tab === 'text' ? <pre className="gt-text">{line ? <>
      {lines.slice(0, line - 1).join('\n')}{line > 1 && '\n'}<mark ref={highlighted}>{lines[line - 1]}</mark>{'\n'}{lines.slice(line).join('\n')}
    </> : source.text}</pre> : <>
      {!!source.concepts.length && <div className="gt-row">
        {source.concepts.map(c => <button key={c.id} className="gt-chip" onClick={() => onInspect(c.id)}>{c.name}</button>)}
      </div>}
      {source.links.length ? <div className="gt-file-list">
        {source.links.map((link, i) => <article key={i}>
          <div className="gt-row">
            <button onClick={() => onInspect(link.source_id)}>{link.source}</button>
            {link.relation.replaceAll('_', ' ')} <ArrowRight size={13} />
            <button onClick={() => onInspect(link.target_id)}>{link.target}</button>
          </div>
          <p>{link.evidence}</p>
          <small>{link.confidence} · <button onClick={() => { setLine(link.line); setTab('text'); }}>Line {link.line}</button></small>
        </article>)}
      </div> : <p>No relationships found. Check the extracted text for readable names or paths.</p>}
    </>}
  </>;
}
