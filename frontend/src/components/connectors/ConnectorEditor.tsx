import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Loader2, X } from 'lucide-react';
import { api } from '../../lib/api';
import type { ConnectorDefinition, IngestionConnectorDto } from '../../types/api';

interface Props {
  definition: ConnectorDefinition;
  existing?: IngestionConnectorDto;
  onClose: () => void;
  onSave: (connector: IngestionConnectorDto) => void;
}

function parseObject(raw: string, label: string): Record<string, unknown> {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`${label} must contain valid JSON.`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return value;
}

// Retain aliases used by older CLI-created connectors when editing them.
function configKey(config: Record<string, unknown>, key: string) {
  if (key === 'folder' && config.mailbox) return 'mailbox';
  if (key === 'password' && config.app_password) return 'app_password';
  if (key === 'path' && !config.path) {
    if (config.file_path) return 'file_path';
    if (config.mbox_path) return 'mbox_path';
  }
  return key;
}

export function ConnectorEditor({ definition, existing, onClose, onSave }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const custom = definition.connector_type === 'custom';
  const config = existing?.config || {};

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const value = (key: string) => String(form.get(key) ?? '').trim();
    setError('');
    setSaving(true);
    try {
      const patch: Record<string, unknown> = {};
      for (const field of definition.fields) {
        const key = configKey(config, field.key);
        if (field.kind === 'boolean') {
          patch[key] = form.has(`config.${field.key}`);
          continue;
        }
        const raw = String(form.get(`config.${field.key}`) ?? '');
        const text = field.kind === 'password' ? raw : raw.trim();
        if (field.kind === 'password' && !text) continue;
        if (field.required && !text) throw new Error(`Enter ${field.label.toLowerCase()}.`);
        if (!text && !(key in config)) continue;
        patch[key] = field.kind === 'number'
          ? text ? Number(text) : null
          : field.kind === 'json'
            ? text ? parseObject(text, field.label) : null
            : text;
      }
      const payload = {
        name: value('name') || String(patch.username || definition.label),
        topic_slug: value('topic') || definition.default_topic,
        enabled: form.has('enabled'),
        config: definition.fields.length ? patch : parseObject(value('config') || '{}', 'Settings'),
      };
      const result = existing
        ? await api.updateConnector(existing.id, payload)
        : await api.createConnector({
            ...payload,
            connector_type: custom ? `custom:${value('source')}` : definition.connector_type,
          });
      onSave(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save connector.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="ui-card m-auto w-[min(34rem,94vw)] max-h-[90dvh] overflow-y-auto backdrop:bg-slate-950/55"
      aria-labelledby="connector-editor-title"
      onCancel={onClose}
    >
      <form onSubmit={save}>
        <div className="flex justify-between gap-4 p-5 border-b ui-divider">
          <div>
            <h2 id="connector-editor-title" className="text-base font-semibold">
              {existing ? 'Edit' : 'Connect'} {definition.label}
            </h2>
            <p className="text-[13px] text-[var(--text-secondary)] mt-1">
              {existing ? 'Update settings without reconnecting this source.' : definition.description}
            </p>
          </div>
          <button type="button" className="ui-btn-ghost self-start !p-1.5" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div className="p-5 grid gap-4 sm:grid-cols-2">
          <label>
            <span className="ui-label">Connector name</span>
            <input className="ui-input" name="name" defaultValue={existing?.name} placeholder={custom ? 'Support tickets' : definition.label} required={custom} />
          </label>
          <label>
            <span className="ui-label">Memory topic</span>
            <input className="ui-input" name="topic" defaultValue={existing?.topic_slug || definition.default_topic} />
          </label>
          {custom && (
            <>
              <label className="sm:col-span-2">
                <span className="ui-label">Source ID</span>
                <input name="source" className="ui-input" pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,63}" title="Use 1–64 letters, digits, hyphens or underscores and start with a letter or digit."
                  defaultValue={existing?.connector_type.slice('custom:'.length)} readOnly={Boolean(existing)} required placeholder="issue-tracker" />
              </label>
              <p className="sm:col-span-2 text-[13px] text-[var(--text-secondary)]">
                Use the default JSON fields or enter paths such as <code>issue.body</code>. Each record needs content.
                Repeated IDs are skipped. Records without IDs are matched by title and content.
              </p>
            </>
          )}
          {definition.fields.map((field) => {
            const saved = config[configKey(config, field.key)];
            if (field.kind === 'boolean') return (
              <div key={field.key} className="sm:col-span-2">
                <label className="flex items-center gap-2 text-[13px] cursor-pointer">
                  <input type="checkbox" name={`config.${field.key}`} defaultChecked={saved === true}
                    className="accent-[var(--accent)]" required={field.required} />
                  {field.label}
                </label>
                {field.key === 'retain_attachments' && <p className="text-xs text-[var(--text-secondary)] ml-5 mt-1">
                  Save original files with newly imported memories. Open Conversations to review and download them.
                  Turning this off keeps previously saved files.
                </p>}
              </div>
            );
            const secret = field.kind === 'password';
            const required = field.required && !(secret && saved);
            const wide = ['url', 'json'].includes(field.kind) || field.key === 'path';
            return (
              <label key={field.key} className={wide ? 'sm:col-span-2' : ''}>
                <span className="ui-label">
                  {field.key === 'max_items' || field.key === 'max_messages' ? 'Records per batch' : field.label}{required && ' *'}
                </span>
                {field.kind === 'json' ? (
                  <>
                    <textarea rows={3} className="ui-textarea font-mono !text-xs" name={`config.${field.key}`} required={required}
                      defaultValue={saved ? JSON.stringify(saved, null, 2) : ''} placeholder={field.placeholder} />
                    <span className="text-xs text-[var(--text-secondary)]">Use a JSON object. Keep credentials in the authentication field.</span>
                  </>
                ) : (
                  <input
                    type={field.kind}
                    min={field.kind === 'number' ? 1 : undefined}
                    max={field.kind === 'number' ? field.key === 'port' ? 65535 : 200 : undefined}
                    name={`config.${field.key}`}
                    className="ui-input"
                    autoComplete={secret ? 'new-password' : undefined}
                    placeholder={secret && saved ? 'Leave blank to keep' : field.placeholder}
                    defaultValue={secret ? '' : String(saved ?? '')}
                    required={required}
                  />
                )}
                {(field.key === 'max_items' || field.key === 'max_messages') && (
                  <span className="block mt-1 text-xs text-[var(--text-secondary)]">
                    Sync runs one batch. Use History to scan multiple batches.
                  </span>
                )}
              </label>
            );
          })}
          {!definition.fields.length && (
            <label className="sm:col-span-2">
              <span className="ui-label">Settings to add or update (JSON object)</span>
              <textarea className="ui-textarea font-mono !text-xs" name="config" rows={6} placeholder="{}" />
            </label>
          )}
          <label className="sm:col-span-2 inline-flex items-center gap-2 text-[13px]">
            <input type="checkbox" name="enabled" className="accent-[var(--accent)]" defaultChecked={existing?.enabled ?? true} />
            {definition.mode === 'push' ? 'Accept incoming records' : 'Enable automatic sync'}
          </label>
          {error && <div role="alert" className="sm:col-span-2 text-[var(--danger)] text-[13px]">{error}</div>}
        </div>
        <div className="flex justify-end gap-2 px-5 py-4 border-t ui-divider">
          <button type="button" className="ui-btn-secondary" onClick={onClose}>Cancel</button>
          <button className="ui-btn-primary" type="submit" disabled={saving}>
            {saving && <Loader2 className="animate-spin" size={15} />}
            {existing ? 'Save changes' : 'Create connector'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
