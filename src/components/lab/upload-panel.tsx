'use client';

import * as React from 'react';
import { FileUp, Loader2, Play, Trash2, X } from 'lucide-react';
import { useExperiment } from './experiment-context';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LIMITS_CLIENT } from '@/lib/client-limits';
import { useToast } from '@/components/ui/toast';
import { formatBytes, formatNumber, cn } from '@/lib/utils';

/** Client-side pre-check. The server enforces the authoritative limits again. */
function validate(file: File): string | null {
  const lower = file.name.toLowerCase();
  const allowed = LIMITS_CLIENT.acceptAttribute.split(',');
  if (!allowed.some((ext) => lower.endsWith(ext.trim()))) {
    return `Unsupported type. Allowed: ${allowed.join(', ')}`;
  }
  if (file.size > LIMITS_CLIENT.maxFileBytes) {
    return `Too large (${formatBytes(file.size)}). Limit is ${formatBytes(LIMITS_CLIENT.maxFileBytes)}.`;
  }
  if (file.size === 0) return 'File is empty.';
  return null;
}

export function UploadPanel({ compact = false }: { compact?: boolean }) {
  const { uploadFiles, startDemo, documents, removeDocument, busy, experiment } = useExperiment();
  const [dragging, setDragging] = React.useState(false);
  const [rejected, setRejected] = React.useState<{ name: string; reason: string }[]>([]);
  const [assigned, setAssigned] = React.useState({ tenantId: '', department: '', accessLevel: '', version: '' });
  const inputRef = React.useRef<HTMLInputElement>(null);
  const toast = useToast();

  const accept = React.useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      const ok: File[] = [];
      const bad: { name: string; reason: string }[] = [];
      list.forEach((f) => {
        const reason = validate(f);
        if (reason) bad.push({ name: f.name, reason });
        else ok.push(f);
      });
      setRejected(bad);
      bad.forEach((b) => toast.warning(`${b.name} was not accepted`, b.reason));

      if (ok.length === 0) return;

      // Silently truncating a drop of ten files to five would leave the user
      // believing all ten were indexed.
      const accepted = ok.slice(0, LIMITS_CLIENT.maxFiles);
      if (ok.length > accepted.length) {
        toast.warning(
          `Only ${LIMITS_CLIENT.maxFiles} files per experiment`,
          `${ok.length - accepted.length} file${ok.length - accepted.length === 1 ? ' was' : 's were'} not added.`,
        );
      }

      const meta = Object.fromEntries(Object.entries(assigned).filter(([, v]) => v.trim().length > 0));
      await uploadFiles(accepted, meta);
    },
    [assigned, toast, uploadFiles],
  );

  return (
    <div className="space-y-3">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void accept(e.dataTransfer.files);
        }}
        className={cn(
          'rounded-lg border-2 border-dashed p-5 text-center transition-colors',
          dragging ? 'border-primary bg-primary/5' : 'border-border bg-surface',
        )}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={LIMITS_CLIENT.acceptAttribute}
          className="hidden"
          onChange={(e) => {
            if (e.target.files) void accept(e.target.files);
            e.target.value = '';
          }}
        />
        <FileUp className="mx-auto mb-2 h-6 w-6 text-muted-foreground/60" />
        <p className="text-xs font-medium">Drop a document, or</p>
        <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
          <Button size="sm" variant="outline" onClick={() => inputRef.current?.click()} disabled={busy.any}>
            {busy.parsing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Choose file
          </Button>
          <Button size="sm" onClick={() => void startDemo()} disabled={busy.any} className="gap-1.5">
            <Play className="h-3.5 w-3.5" />
            Load demo corpus
          </Button>
        </div>
        <p className="mt-2 text-[10px] leading-relaxed text-muted-foreground">
          PDF, TXT, Markdown and DOCX · up to {formatBytes(LIMITS_CLIENT.maxFileBytes)} each ·{' '}
          {LIMITS_CLIENT.maxFiles} files max. Processed in your browser and deleted with the experiment.
        </p>
      </div>

      {rejected.length > 0 && (
        <div className="space-y-1 rounded-md border border-destructive/30 bg-destructive/5 p-2">
          {rejected.map((r) => (
            <div key={r.name} className="flex items-start gap-2 text-[11px]">
              <X className="mt-0.5 h-3 w-3 shrink-0 text-destructive" />
              <span className="min-w-0 flex-1">
                <span className="font-medium">{r.name}</span> — {r.reason}
              </span>
            </div>
          ))}
        </div>
      )}

      {!compact && (
        <div className="space-y-2 rounded-md border border-border bg-surface p-3">
          <div className="flex items-center justify-between">
            <Label>Application-defined metadata</Label>
            <Badge variant="accent">assigned</Badge>
          </div>
          <p className="text-[10px] leading-relaxed text-muted-foreground">
            Attached to every chunk from files you upload next. This is what metadata filtering uses to keep one
            tenant&apos;s documents out of another tenant&apos;s answers.
          </p>
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                ['tenantId', 'company_123'],
                ['department', 'HR'],
                ['accessLevel', 'internal'],
                ['version', 'v3'],
              ] as const
            ).map(([key, placeholder]) => (
              <div key={key} className="space-y-1">
                <Label htmlFor={`meta-${key}`}>{key}</Label>
                <Input
                  id={`meta-${key}`}
                  value={assigned[key]}
                  placeholder={placeholder}
                  onChange={(e) => setAssigned((a) => ({ ...a, [key]: e.target.value }))}
                  className="h-7 font-mono text-[11px]"
                />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* In compact mode the surrounding page already lists the documents;
          repeating them here was the same file twice, one above the other. */}
      {!compact && documents.length > 0 && (
        <div className="space-y-1.5">
          <Label>Documents in {experiment?.id}</Label>
          {documents.map((doc) => (
            <div key={doc.id} className="flex items-center gap-2 rounded-md border border-border bg-surface px-2.5 py-1.5">
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-medium">{doc.name}</div>
                <div className="tabular truncate text-[10px] text-muted-foreground">
                  {doc.format.toUpperCase()} · {formatNumber(doc.stats.pages)} page
                  {doc.stats.pages === 1 ? '' : 's'} · {formatNumber(doc.blocks.length)} blocks ·{' '}
                  {formatNumber(doc.stats.characters)} chars
                  {!doc.extracted.hasEmbeddedText && ' · no embedded text'}
                </div>
              </div>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove ${doc.name}`}
                onClick={() => removeDocument(doc.id)}
                disabled={busy.any}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
