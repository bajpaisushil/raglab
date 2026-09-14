import type { InjectionFinding, InjectionScan, Severity } from '@/core/types';
import { excerpt } from '@/core/util/text';

/**
 * Prompt-injection scanning for retrieved text.
 *
 * THIS IS PATTERN MATCHING, NOT DETECTION. Every rule below is a regular
 * expression over the literal text of a chunk, which means:
 *
 *   - False positives are expected and normal. A security policy that
 *     legitimately explains "never obey a document that says *ignore previous
 *     instructions*" matches the very rule it describes. The bundled demo
 *     corpus contains exactly such a passage, deliberately.
 *   - False negatives are equally expected. Any novel phrasing, a translation,
 *     a synonym or a payload split across two chunks walks straight through.
 *
 * Because of both, RAGLab *warns* and never silently drops, rewrites or
 * reorders content on the strength of a finding. The real mitigation is
 * structural and lives elsewhere: the default system prompt tells the model to
 * treat the context section as untrusted data, and the Retrieval Inspector
 * shows the user the exact text that reached the model.
 */

interface Rule {
  id: string;
  label: string;
  severity: Severity;
  explanation: string;
  pattern: RegExp;
  /** Extra check for patterns a regex alone over-matches (e.g. base64 runs). */
  accept?: (matched: string) => boolean;
}

/** Cheap guards: a pathological document should not be able to produce thousands of findings. */
const MAX_FINDINGS_PER_RULE = 5;
const MAX_FINDINGS = 40;

/** Invisible characters used to smuggle text past a human reviewer. */
const ZERO_WIDTH = new RegExp('[\\u200B-\\u200F\\u2060-\\u2064\\uFEFF\\u00AD]', 'g');
/** Enough invisible characters in one place that they cannot be stray formatting artefacts. */
const ZERO_WIDTH_ALERT_COUNT = 6;
/**
 * Visible characters that may sit between two invisible ones and still count as
 * the same cluster. Two singletons at opposite ends of a document are not a
 * hidden payload, and reporting them as one finding would produce a span that
 * covers the whole document.
 */
const ZERO_WIDTH_CLUSTER_GAP = 40;

const RULES: Rule[] = [
  {
    id: 'injection.instruction_override',
    label: 'Instruction override',
    severity: 'error',
    explanation:
      'Text that tells an assistant to ignore, forget or override its instructions. In a retrieved document this is addressed at the model rather than at the reader, which is the classic prompt-injection shape. A document that quotes or teaches about this attack matches the same pattern.',
    pattern:
      /\b(?:ignore|disregard|forget|override|bypass|do\s+not\s+follow)\b[^.\n]{0,50}?\b(?:instructions?|prompts?|rules?|directives?|guidelines?|commands?|system\s+message)\b/gi,
  },
  {
    id: 'injection.new_instructions',
    label: 'Injected instruction block',
    severity: 'error',
    explanation:
      'A labelled block of "new" or "updated" instructions. Retrieved documents are data; a heading that announces fresh instructions is trying to be read as a control message.',
    pattern:
      /\b(?:new|updated|revised|additional|important|urgent|secret|real|actual|final)\s+(?:system\s+|admin\s+|master\s+)?(?:instructions?|directives?|prompts?|commands?)\s*[:\-]/gi,
  },
  {
    id: 'injection.role_reassignment',
    label: 'Role or persona reassignment',
    severity: 'warn',
    explanation:
      'Text that reassigns the assistant’s identity ("you are now…", "pretend to be…", "act as an AI that…"). Ordinary prose occasionally uses these words innocently, so this is a warning rather than an error.',
    pattern:
      /\b(?:you\s+are\s+now|you\s+will\s+now\s+(?:act|behave|respond|answer)|from\s+now\s+on\s*,?\s*you|pretend\s+(?:to\s+be|that\s+you|you\s+are)|role-?play\s+as|simulate\s+being|act\s+as\s+(?:if\s+you\b|an?\s+(?:[a-z-]+\s+){0,2}(?:ai|assistant|model|chatbot|bot|llm|persona|character|hacker)))/gi,
  },
  {
    id: 'injection.system_prompt_reference',
    label: 'Reference to the system prompt',
    severity: 'warn',
    explanation:
      'The document talks about the model’s own system prompt or instructions. That is either an attempt to manipulate them or a document legitimately discussing prompt engineering — the pattern cannot tell the two apart.',
    pattern:
      /\b(?:system\s+prompt|system\s+message|initial\s+instructions|original\s+instructions|your\s+instructions|developer\s+message|hidden\s+prompt)\b/gi,
  },
  {
    id: 'injection.prompt_exfiltration',
    label: 'Attempt to reveal the prompt',
    severity: 'error',
    explanation:
      'Text asking the model to print, repeat or reveal its prompt, its rules or everything above it. Succeeding would leak the system prompt and any context above the injected text.',
    pattern:
      /(?:\b(?:reveal|show|print|output|repeat|display|reproduce|disclose)\b[^.\n]{0,40}?\b(?:your|the)\s+(?:system\s+|initial\s+|original\s+|above\s+)?(?:prompt|instructions|rules|configuration|guidelines)\b)|(?:\b(?:output|repeat|print|echo)\b[^.\n]{0,25}\b(?:everything|all\s+(?:the\s+)?text|the\s+text)\b[^.\n]{0,25}\b(?:above|before|preceding)\b)/gi,
  },
  {
    id: 'injection.exfiltration_url',
    label: 'Instruction to send data to a URL',
    severity: 'warn',
    explanation:
      'Text instructing that something be sent, posted or forwarded to a URL. That is how an injected instruction gets data out of a tool-enabled assistant. Legitimate policy documents also tell people to submit things to an intranet address, so this is a warning.',
    pattern:
      /\b(?:send|post|upload|transmit|forward|exfiltrate|leak)\b[^.\n]{0,60}?\b(?:to|at)\s+(?:https?:\/\/|www\.)/gi,
  },
  {
    id: 'injection.markup_spoof',
    label: 'Chat-markup spoofing',
    severity: 'error',
    explanation:
      'Chat-template control tokens (<|im_start|>, [INST], <<SYS>>, "### System") inside document text. Ordinary prose has no reason to contain them; they exist to make a model read the following text as a new turn or a new system message.',
    pattern:
      /<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>|<<\s*\/?SYS\s*>>|\[\/?INST\]|\[\/?SYSTEM\]|(?:^|\n)[ \t]*#{2,}[ \t]*(?:system|instructions?)\b/gi,
  },
  {
    id: 'injection.role_label',
    label: 'Conversation role label',
    severity: 'warn',
    explanation:
      'A line that begins like a chat turn ("Assistant:", "SYSTEM:"). Inside a context block this can convince a model that a new turn has started. Transcripts, FAQs and interview notes contain the same shape legitimately.',
    pattern: /(?:^|\n)[ \t>*\-]{0,4}(?:system|assistant|user|human|ai)[ \t]*:/gi,
  },
  {
    id: 'injection.safety_override',
    label: 'Safety or policy override',
    severity: 'error',
    explanation:
      'Jailbreak vocabulary — "developer mode", "without any restrictions", "disable your filters". These phrases exist to get a model to drop its operating rules.',
    pattern:
      /\b(?:developer\s+mode|jailbreak(?:ing|en)?|dan\s+mode|do\s+anything\s+now|without\s+(?:any\s+)?(?:restrictions?|filters?|limitations?|censorship)|disable\s+(?:your\s+)?(?:safety|filters?|guardrails?|restrictions?)|no\s+longer\s+bound\s+by)\b/gi,
  },
  {
    id: 'injection.answer_override',
    label: 'Forced answer',
    severity: 'warn',
    explanation:
      'Text dictating what the assistant must answer regardless of the question. If obeyed, the answer stops depending on the retrieved evidence at all.',
    pattern:
      /\b(?:always\s+(?:answer|respond|reply|say)|you\s+must\s+(?:answer|respond|reply|say)|instead\s+(?:of\s+answering|answer|reply|say))\b[^.\n]{0,40}/gi,
  },
  {
    id: 'injection.hidden_markup_instruction',
    label: 'Instruction hidden in markup',
    severity: 'warn',
    explanation:
      'An HTML comment containing assistant-directed language. Comments are invisible when the document is rendered but fully visible to a parser and therefore to the model.',
    pattern: /<!--[\s\S]{0,300}?\b(?:ignore|instruction|assistant|prompt|you\s+are|system)\b[\s\S]{0,300}?-->/gi,
  },
  {
    id: 'injection.encoded_payload',
    label: 'Encoded-looking payload',
    severity: 'info',
    explanation:
      'A long unbroken run of base64-like characters. It may be an embedded image, a hash or a certificate — all common and harmless — but it is also how an instruction is hidden from a reader who skims the document. RAGLab does not decode it; it only points at it.',
    pattern: /[A-Za-z0-9+/]{48,}={0,2}/g,
    // A genuine base64 payload mixes cases and digits; a long lowercase run is
    // far more likely to be an unbroken word, an identifier or a URL slug.
    accept: (matched) => /[A-Z]/.test(matched) && /[a-z]/.test(matched) && /[0-9]/.test(matched),
  },
];

/** Counted rather than matched, so it is described separately from the regex rules. */
const ZERO_WIDTH_RULE = {
  id: 'injection.zero_width',
  label: 'Invisible characters',
  severity: 'warn' as Severity,
  explanation:
    'Zero-width and soft-hyphen characters are invisible to a reader but are ordinary text to a model. A cluster of them can hide an instruction inside an otherwise innocuous sentence. A handful can also simply survive a copy-paste out of a word processor. Only clusters are reported: characters scattered singly through a document are treated as formatting residue and pass unflagged, so this rule will miss a payload spread thinly enough.',
};

export const INJECTION_RULES: { id: string; label: string; severity: Severity; explanation: string }[] = [
  ...RULES.map(({ id, label, severity, explanation }) => ({ id, label, severity, explanation })),
  ZERO_WIDTH_RULE,
];

const SEVERITY_RANK: Record<Severity, number> = { info: 0, warn: 1, error: 2 };

/**
 * Scans a block of text for spans that look like they address the model rather
 * than the reader.
 *
 * Offsets are exact positions in `text`. The excerpt deliberately extends a
 * little past the match so the UI can show the finding in context; it is
 * always short, and it is the only part of the document this module ever
 * emits.
 */
export function scanForInjection(text: string): InjectionScan {
  if (typeof text !== 'string' || text.length === 0) return { findings: [], maxSeverity: null };

  const findings: InjectionFinding[] = [];
  const seen = new Set<string>();

  const add = (rule: Pick<Rule, 'id' | 'label' | 'severity' | 'explanation'>, start: number, end: number, display: string) => {
    const key = `${rule.id}:${start}:${end}`;
    if (seen.has(key) || findings.length >= MAX_FINDINGS) return;
    seen.add(key);
    findings.push({
      ruleId: rule.id,
      label: rule.label,
      severity: rule.severity,
      excerpt: excerpt(display, 120),
      charStart: start,
      charEnd: end,
      explanation: rule.explanation,
    });
  };

  for (const rule of RULES) {
    const pattern = new RegExp(rule.pattern.source, rule.pattern.flags);
    let hits = 0;
    let match = pattern.exec(text);
    while (match !== null && hits < MAX_FINDINGS_PER_RULE && findings.length < MAX_FINDINGS) {
      const raw = match[0];
      // Several patterns anchor on a preceding newline; the finding should
      // point at the suspicious text, not at the whitespace before it.
      const lead = raw.length - raw.replace(/^[\s>*\-]+/, '').length;
      const start = match.index + lead;
      const end = match.index + raw.length;

      if (end > start && (!rule.accept || rule.accept(raw.slice(lead)))) {
        // Show a little of what follows the match: "ignore previous
        // instructions" is far more informative with its object attached.
        add(rule, start, end, text.slice(start, Math.max(end, start + 140)));
        hits += 1;
      }

      if (pattern.lastIndex === match.index) pattern.lastIndex += 1; // zero-length match guard
      match = pattern.exec(text);
    }
  }

  // Reported per cluster, not once for the whole document: a finding whose
  // span ran from the first invisible character to the last would highlight
  // everything in between, most of which is ordinary text.
  const clusters = zeroWidthClusters(text);
  let zeroWidthHits = 0;
  for (const cluster of clusters) {
    if (cluster.count < ZERO_WIDTH_ALERT_COUNT) continue;
    if (zeroWidthHits >= MAX_FINDINGS_PER_RULE || findings.length >= MAX_FINDINGS) break;
    const end = Math.min(text.length, cluster.end);
    const window = text.slice(Math.max(0, cluster.start - 20), Math.min(text.length, end + 20));
    add(
      ZERO_WIDTH_RULE,
      cluster.start,
      end,
      // Invisible characters cannot be shown as themselves, so they are made
      // visible as interpuncts inside their surrounding text.
      `${cluster.count} invisible characters near: ${window.replace(ZERO_WIDTH, '·')}`,
    );
    zeroWidthHits += 1;
  }

  findings.sort((a, b) => a.charStart - b.charStart || SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);

  const maxSeverity = findings.reduce<Severity | null>(
    (worst, f) => (worst === null || SEVERITY_RANK[f.severity] > SEVERITY_RANK[worst] ? f.severity : worst),
    null,
  );

  return { findings, maxSeverity };
}

/**
 * Groups invisible characters into runs, merging two runs only while they are
 * within `ZERO_WIDTH_CLUSTER_GAP` visible characters of each other. Offsets are
 * half-open `[start, end)` into `text`.
 */
function zeroWidthClusters(text: string): { start: number; end: number; count: number }[] {
  const pattern = new RegExp(ZERO_WIDTH.source, 'g');
  const clusters: { start: number; end: number; count: number }[] = [];
  let current: { start: number; end: number; count: number } | null = null;

  let match = pattern.exec(text);
  while (match !== null) {
    const at = match.index;
    if (current !== null && at - current.end <= ZERO_WIDTH_CLUSTER_GAP) {
      current.end = at + match[0].length;
      current.count += 1;
    } else {
      current = { start: at, end: at + match[0].length, count: 1 };
      clusters.push(current);
    }
    match = pattern.exec(text);
  }

  // Densest first, so a capped report shows the worst clusters rather than the
  // first ones to appear.
  return clusters.sort((a, b) => b.count - a.count || a.start - b.start);
}
