'use client';

import * as React from 'react';
import { Plus, X } from 'lucide-react';
import type { FilterOperator, MetadataFilterClause } from '@/core/types';
import { useExperiment } from './experiment-context';
import { applyFilter, discoverFields, describeFilter } from '@/core/metadata';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { InfoHint } from '@/components/ui/tooltip';

const OPERATORS: { value: FilterOperator; label: string; needsValue: boolean }[] = [
  { value: 'eq', label: '=', needsValue: true },
  { value: 'ne', label: '≠', needsValue: true },
  { value: 'in', label: 'in', needsValue: true },
  { value: 'nin', label: 'not in', needsValue: true },
  { value: 'contains', label: 'contains', needsValue: true },
  { value: 'startsWith', label: 'starts with', needsValue: true },
  { value: 'gt', label: '>', needsValue: true },
  { value: 'gte', label: '≥', needsValue: true },
  { value: 'lt', label: '<', needsValue: true },
  { value: 'lte', label: '≤', needsValue: true },
  { value: 'exists', label: 'exists', needsValue: false },
  { value: 'notExists', label: 'is missing', needsValue: false },
];

const isListOp = (op: FilterOperator): boolean => op === 'in' || op === 'nin';

/**
 * `in` and `nin` take an array; every other operator takes a scalar. Converting
 * here — rather than at match time — keeps the clause in exactly the shape the
 * engine and the vector-store adapters expect.
 */
function parseValue(op: FilterOperator, raw: string): string | string[] {
  if (!isListOp(op)) return raw;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

let clauseCounter = 0;

export function FilterBuilder() {
  const { experiment, chunkSet, updateConfig, busy } = useExperiment();
  const chunks = chunkSet?.chunks ?? [];
  const fields = React.useMemo(() => (chunks.length > 0 ? discoverFields(chunks) : []), [chunks]);

  if (!experiment) return null;
  const { filter, metadataFilterEnabled } = experiment.config.retrieval;

  const setClauses = (clauses: MetadataFilterClause[]) =>
    void updateConfig({ retrieval: { filter: { ...filter, clauses } } });

  const update = (id: string, patch: Partial<MetadataFilterClause>) =>
    setClauses(filter.clauses.map((c) => (c.id === id ? { ...c, ...patch } : c)));

  const add = () => {
    clauseCounter += 1;
    const firstField = fields[0]?.field ?? 'department';
    setClauses([
      ...filter.clauses,
      { id: `c${clauseCounter}`, field: firstField, op: 'eq', value: '', enabled: true },
    ]);
  };

  // Matching chunk count, computed with the SAME engine retrieval uses. A
  // second implementation here would be free to drift, and a preview that
  // disagrees with the funnel is worse than no preview at all.
  const matching = React.useMemo(() => {
    if (chunks.length === 0) return null;
    return applyFilter(chunks, filter, true).kept.length;
  }, [chunks, filter]);

  const removedPct = matching !== null && chunks.length > 0 ? 1 - matching / chunks.length : 0;

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <Label className="flex items-center gap-1">
          Metadata filter
          <InfoHint>
            Applied before vector search, exactly as a production vector database would. This is the mechanism that
            keeps one tenant&apos;s documents out of another tenant&apos;s answers — and the most common cause of
            &ldquo;the answer is missing&rdquo; when a field is absent from some chunks.
          </InfoHint>
        </Label>
        <Switch
          checked={metadataFilterEnabled}
          disabled={busy.any}
          onCheckedChange={(metadataFilterEnabled) => void updateConfig({ retrieval: { metadataFilterEnabled } })}
        />
      </div>

      {metadataFilterEnabled && (
        <>
          {filter.clauses.length > 1 && (
            <div className="flex items-center gap-2">
              <span className="text-[10px] text-muted-foreground">Combine with</span>
              <Select
                value={filter.combinator}
                onValueChange={(combinator) =>
                  void updateConfig({ retrieval: { filter: { ...filter, combinator: combinator as 'and' | 'or' } } })
                }
              >
                <SelectTrigger className="h-6 w-20 text-[11px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="and">AND</SelectItem>
                  <SelectItem value="or">OR</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}

          <div className="space-y-1.5">
            {filter.clauses.map((clause) => {
              const op = OPERATORS.find((o) => o.value === clause.op);
              const fieldInfo = fields.find((f) => f.field === clause.field);
              return (
                <div key={clause.id} className="space-y-1 rounded-md border border-border bg-surface p-2">
                  <div className="flex items-center gap-1.5">
                    <Switch
                      checked={clause.enabled}
                      onCheckedChange={(enabled) => update(clause.id, { enabled })}
                      aria-label="Enable clause"
                    />
                    <Select value={clause.field} onValueChange={(field) => update(clause.id, { field })}>
                      <SelectTrigger className="h-6 flex-1 font-mono text-[11px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {fields.map((f) => (
                          <SelectItem key={f.field} value={f.field} className="font-mono text-[11px]">
                            {f.field} ({Math.round(f.coverage * 100)}%)
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Select
                      value={clause.op}
                      onValueChange={(v) => {
                        const nextOp = v as FilterOperator;
                        const current = Array.isArray(clause.value)
                          ? clause.value.join(', ')
                          : String(clause.value ?? '');
                        update(clause.id, { op: nextOp, value: parseValue(nextOp, current) });
                      }}
                    >
                      <SelectTrigger className="h-6 w-24 text-[11px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {OPERATORS.map((o) => (
                          <SelectItem key={o.value} value={o.value} className="text-[11px]">
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="Remove clause"
                      onClick={() => setClauses(filter.clauses.filter((c) => c.id !== clause.id))}
                    >
                      <X className="h-3 w-3" />
                    </Button>
                  </div>

                  {op?.needsValue && (
                    <div className="flex items-center gap-1.5">
                      <Input
                        value={Array.isArray(clause.value) ? clause.value.join(', ') : String(clause.value ?? '')}
                        placeholder={isListOp(clause.op) ? 'comma, separated, values' : 'value'}
                        onChange={(e) => update(clause.id, { value: parseValue(clause.op, e.target.value) })}
                        className="h-6 font-mono text-[11px]"
                      />
                    </div>
                  )}

                  {fieldInfo && fieldInfo.values.length > 0 && fieldInfo.values.length <= 8 && op?.needsValue && (
                    <div className="flex flex-wrap gap-1">
                      {fieldInfo.values.map((v) => (
                        <button
                          key={v.value}
                          type="button"
                          onClick={() => update(clause.id, { value: parseValue(clause.op, v.value) })}
                          className="rounded border border-border px-1 py-0.5 font-mono text-[9px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
                        >
                          {v.value} · {v.count}
                        </button>
                      ))}
                    </div>
                  )}

                  {fieldInfo && fieldInfo.coverage < 1 && (
                    <p className="text-[10px] text-warn">
                      Only {Math.round(fieldInfo.coverage * 100)}% of chunks have this field. The rest will be excluded
                      by any clause on it.
                    </p>
                  )}
                </div>
              );
            })}
          </div>

          <Button variant="outline" size="xs" onClick={add} disabled={busy.any} className="gap-1">
            <Plus className="h-3 w-3" />
            Add condition
          </Button>

          {matching !== null && filter.clauses.some((c) => c.enabled) && (
            <div className="space-y-1 rounded-md border border-border bg-surface-2 px-2.5 py-2">
              <div className="tabular flex items-center justify-between text-[11px]">
                <span className="text-muted-foreground">Matching chunks</span>
                <span className={removedPct > 0.9 ? 'font-medium text-warn' : 'font-medium'}>
                  {matching} / {chunks.length}
                </span>
              </div>
              <Badge variant="outline" className="font-mono normal-case">
                {describeFilter(filter)}
              </Badge>
              {removedPct > 0.9 && (
                <p className="text-[10px] leading-relaxed text-warn">
                  This filter removes {Math.round(removedPct * 100)}% of the corpus before search even runs. That is
                  sometimes exactly right — and sometimes why an answer went missing.
                </p>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
