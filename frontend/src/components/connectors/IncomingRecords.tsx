import { useState, type FormEvent } from 'react';
import { Loader2, Upload } from 'lucide-react';
import { api } from '../../lib/api';
import type { IngestionConnectorDto } from '../../types/api';
import { CopyButton } from '../CopyButton';

export function IncomingRecords({ connector, onRun }: {
  connector: IngestionConnectorDto;
  onRun: () => void;
}) {
  const [error, setError] = useState('');
  const [result, setResult] = useState('');
  const [sending, setSending] = useState(false);
  const endpoint = `${window.location.origin}/api/connectors/${encodeURIComponent(connector.id)}/ingest`;
  const content = String(connector.config.content_path || 'content');
  const title = String(connector.config.title_path || 'title');
  const identifier = String(connector.config.id_path || 'id');
  const example = content.split('.').reduceRight<unknown>((child, key) => ({ [key]: child }), 'Example text');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError('');
    setResult('');
    setSending(true);
    try {
      const record: unknown = JSON.parse(String(form.get('records')));
      const run = await api.ingestConnector(connector.id, record);
      setResult(`${run.memories_created} imported · ${run.memories_skipped} ${run.memories_skipped === 1 ? 'duplicate' : 'duplicates'} skipped`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Record import failed.');
    } finally {
      setSending(false);
      onRun();
    }
  }

  return (
    <section className="space-y-3 text-[13px]">
      <h3 className="font-semibold">Incoming records</h3>
      <div className="flex items-center gap-2">
        <code className="text-xs break-all">POST {endpoint}</code>
        <CopyButton size="xs" label="Copy URL" className="shrink-0" text={endpoint} />
      </div>
      <p className="text-[var(--text-secondary)] break-words">
        Send one JSON object or an array of up to 200. Use a Brain bearer token on secured servers.
        Each record is saved as a note using <code>{content}</code> for content, <code>{title}</code> for the title
        and <code>{identifier}</code> for deduplication.
      </p>
      <p className="text-[var(--text-secondary)] break-words">
        To save original files with a memory, include an optional <code>attachments</code> array
        with <code>name</code> and <code>content_base64</code> on each file.
        Limit 16 files and 64 MiB combined per record.
      </p>
      <form onSubmit={submit} className="space-y-2">
        <label className="block">
          <span className="ui-label">Import JSON here</span>
          <textarea className="ui-textarea font-mono !text-xs" name="records" rows={4} placeholder={JSON.stringify(example, null, 2)} required />
        </label>
        <button className="ui-btn-secondary" disabled={sending || !connector.enabled}>
          {sending ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
          Import records
        </button>
        {result && <p role="status" className="text-[var(--success)]">{result}</p>}
        {error && <p role="alert" className="text-[var(--danger)]">{error}</p>}
      </form>
    </section>
  );
}
