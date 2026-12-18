import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';

interface JsonSummary {
  formatted: string;
  summary: string;
}

export interface JsonCodeBlockProps {
  source: string;
  defaultExpanded?: boolean;
}

function reactNodeToText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(reactNodeToText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return reactNodeToText(node.props.children);
  }
  return '';
}

export function normalizeMarkdownCodeSource(children: React.ReactNode): string {
  return reactNodeToText(children).replace(/\n$/, '');
}

function cleanText(value: string): string {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function summarizeValue(value: unknown): string | null {
  if (value === null) return 'null';
  if (typeof value === 'string') {
    const text = cleanText(value);
    return text ? `"${truncate(text, 70)}"` : 'empty string';
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return pluralize(value.length, 'item');
  if (typeof value === 'object') return pluralize(Object.keys(value as Record<string, unknown>).length, 'field');
  return null;
}

function summarizeParsedJson(parsed: unknown): string {
  if (Array.isArray(parsed)) return pluralize(parsed.length, 'item');

  if (parsed && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>;
    const keys = Object.keys(record);
    const preferredKeys = ['title', 'summary', 'name', 'message', 'content', 'status', 'type', 'url'];
    const orderedKeys = [
      ...preferredKeys.filter((key) => Object.prototype.hasOwnProperty.call(record, key)),
      ...keys.filter((key) => !preferredKeys.includes(key)),
    ];
    const snippets = orderedKeys
      .map((key) => {
        const value = summarizeValue(record[key]);
        return value ? `${key}: ${value}` : null;
      })
      .filter((value): value is string => Boolean(value))
      .slice(0, 2);

    if (snippets.length > 0) return snippets.join(' | ');
    return `${pluralize(keys.length, 'field')}${keys.length ? `: ${truncate(keys.join(', '), 80)}` : ''}`;
  }

  return summarizeValue(parsed) ?? 'value';
}

export function summarizeJsonSource(source: string): JsonSummary {
  const trimmed = source.trim();
  if (!trimmed) {
    return { formatted: '', summary: 'empty' };
  }

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return {
      formatted: JSON.stringify(parsed, null, 2),
      summary: summarizeParsedJson(parsed),
    };
  } catch {
    return {
      formatted: source,
      summary: `${pluralize(trimmed.length, 'character')} (invalid JSON)`,
    };
  }
}

export function JsonCodeBlock({ source, defaultExpanded = false }: JsonCodeBlockProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const json = useMemo(() => summarizeJsonSource(source), [source]);

  return (
    <div className="my-2 overflow-hidden rounded border border-slate-700 bg-slate-900/70">
      <button
        type="button"
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left text-xs text-slate-300 hover:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-inset"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        data-testid="json-code-toggle"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
        )}
        <span className="shrink-0 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[11px] text-amber-200">
          JSON
        </span>
        <span className="min-w-0 flex-1 truncate text-slate-300" title={json.summary}>
          {json.summary}
        </span>
        <span className="shrink-0 text-slate-500">{expanded ? 'Hide' : 'Show'}</span>
      </button>
      {expanded && (
        <pre
          className="max-h-80 overflow-auto whitespace-pre-wrap break-words border-t border-slate-700 bg-slate-950/80 p-3 text-xs text-slate-200"
          data-testid="json-code-body"
        >
          <code className="font-mono">{json.formatted}</code>
        </pre>
      )}
    </div>
  );
}
