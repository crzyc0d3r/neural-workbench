export interface RenamePreview {
  old_name: string;
  new_name: string;
  engine: string;
  snapshot_id: string;
  new_snapshot_id: string | null;
  applied: boolean;
  can_apply: boolean;
  edit_count: number;
  files: { path: string; edits: { line: number; column: number; before: string; after: string; before_line?: string; after_line?: string }[] }[];
  warnings: string[];
}

export interface GraphSource {
  id: string;
  path: string;
  kind: string;
  method: string;
  updated_at: string;
  characters: number;
  preview: string;
  concepts: { id: string; name: string; line: number }[];
  links: { source_id: string; target_id: string; source: string; target: string; relation: string; evidence: string; line: number; confidence: string }[];
  truncated: boolean;
  from_workspace: boolean;
  stale: boolean;
}

export interface SourceLibrary {
  assets: GraphSource[];
  capabilities: { pdf: boolean; ocr: boolean; asr: boolean; subtitles: boolean; vision: boolean };
}

export interface SourceInput {
  path: string;
  content?: string;
  content_base64?: string;
  transcript?: string;
}
