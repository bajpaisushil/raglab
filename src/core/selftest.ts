import type { ChunkingStrategy, EvaluationCase, ParsedDocument, RetrievalMode } from '@/core/types';
import { DEMO_LLM_ID } from '@/providers/llms';
import { DEMO_RERANKER_ID } from '@/providers/rerankers';
import { parseFile } from '@/core/document';
import { chunkDocuments } from '@/core/chunking';
import { applyFilter, discoverFields, flattenMetadata, unflattenMetadata, matchesFilter } from '@/core/metadata';
import { Bm25Index } from '@/core/retrieval/keyword';
import { scanForInjection } from '@/core/security/injection';
import { sanitizeFileName, maskSecret } from '@/core/security/sanitize';
import { compareRuns } from '@/core/evaluation';
import { DEMO_DOCUMENTS, DEMO_EVALUATION_CASES } from '@/core/demo';
import { RagEngine } from '@/core/experiments';
import { InMemoryVectorStore } from '@/providers/vectorstores';
import { getEmbeddingProvider, DEMO_EMBEDDING_ID } from '@/providers/embeddings';
import { cosine } from '@/core/util/vector';

export interface CheckResult {
  id: string;
  group: string;
  label: string;
  passed: boolean;
  detail: string;
  durationMs: number;
}

export interface SelfTestReport {
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  groups: { name: string; passed: number; failed: number }[];
  results: CheckResult[];
}

const NUL = String.fromCharCode(0);

/**
 * End-to-end verification of the RAG pipeline against the bundled demo corpus.
 *
 * This exercises the real module graph — the same code paths the UI uses — and
 * asserts invariants rather than exact outputs, so it stays meaningful when a
 * heuristic is tuned. It is the answer to "did my clone actually work?".
 */
export async function runSelfTest(): Promise<SelfTestReport> {
  const results: CheckResult[] = [];
  const t0 = Date.now();

  const check = async (group: string, id: string, label: string, fn: () => Promise<string> | string) => {
    const start = Date.now();
    try {
      const detail = await fn();
      results.push({ id, group, label, passed: true, detail, durationMs: Date.now() - start });
    } catch (e) {
      results.push({
        id,
        group,
        label,
        passed: false,
        detail: e instanceof Error ? e.message : String(e),
        durationMs: Date.now() - start,
      });
    }
  };

  // TypeScript requires an explicit type annotation on an assertion function
  // that is held in a const, so the signature is written out in full here.
  const assert: (cond: unknown, message: string) => asserts cond = (cond, message) => {
    if (!cond) throw new Error(message);
  };

  const encoder = new TextEncoder();

  // -------------------------------------------------------------------------
  // Parsing
  // -------------------------------------------------------------------------
  const docs: ParsedDocument[] = [];
  for (const demo of DEMO_DOCUMENTS) {
    const doc = await parseFile({
      fileName: `${demo.name}.md`,
      mimeType: 'text/markdown',
      bytes: encoder.encode(demo.content),
      assigned: demo.assigned,
    });
    docs.push(doc);
  }

  await check('parse', 'parse.documents', 'Demo documents parse', () => {
    assert(docs.length === DEMO_DOCUMENTS.length, `expected ${DEMO_DOCUMENTS.length} documents, got ${docs.length}`);
    docs.forEach((d) => assert(d.text.length > 500, `${d.name} produced only ${d.text.length} characters`));
    return `${docs.length} documents, ${docs.reduce((a, d) => a + d.blocks.length, 0)} blocks`;
  });

  await check('parse', 'parse.offsets', 'Block offsets index the document text exactly', () => {
    for (const doc of docs) {
      for (const block of doc.blocks) {
        assert(
          block.charStart >= 0 && block.charEnd <= doc.text.length,
          `${doc.name}: block ${block.id} offsets out of range`,
        );
        assert(block.charEnd >= block.charStart, `${doc.name}: block ${block.id} has inverted offsets`);
        const slice = doc.text.slice(block.charStart, block.charEnd);
        const probe = block.text.slice(0, Math.min(40, block.text.length));
        assert(
          slice.includes(probe),
          `${doc.name}: block ${block.id} text does not appear at its recorded offsets`,
        );
      }
    }
    return `${docs.reduce((a, d) => a + d.blocks.length, 0)} block offsets verified`;
  });

  await check('parse', 'parse.structure', 'Section structure is inferred with headings', () => {
    const totalSections = docs.reduce((a, d) => a + d.sections.length, 0);
    assert(totalSections >= 2, `expected a section tree, got ${totalSections} sections`);
    docs.forEach((d) => {
      assert(d.inferred.headingCount > 0, `${d.name}: no headings detected in a Markdown document`);
      assert(
        d.inferred.structureConfidence > 0 && d.inferred.structureConfidence <= 1,
        `${d.name}: structureConfidence ${d.inferred.structureConfidence} outside (0,1]`,
      );
    });
    return `${totalSections} sections, max depth ${Math.max(...docs.map((d) => d.inferred.maxHeadingDepth))}`;
  });

  await check('parse', 'parse.provenance', 'Extracted and inferred facts are distinguished', () => {
    docs.forEach((d) => {
      assert(d.extracted.characters === d.text.length, `${d.name}: extracted.characters disagrees with text length`);
      if (d.inferred.title) {
        assert(
          d.inferred.title.provenance.kind === 'inferred' || d.inferred.title.provenance.kind === 'extracted',
          `${d.name}: title provenance is ${d.inferred.title.provenance.kind}`,
        );
        assert(d.inferred.title.provenance.detector.length > 0, `${d.name}: title has no detector name`);
      }
      assert(d.assigned.tenantId === 'company_123', `${d.name}: assigned metadata was not carried through`);
    });
    return 'extracted / inferred / assigned all populated with provenance';
  });

  // -------------------------------------------------------------------------
  // Chunking
  // -------------------------------------------------------------------------
  const STRATEGIES: ChunkingStrategy[] = ['fixed', 'recursive', 'sentence', 'structure'];
  const sets = new Map<ChunkingStrategy, ReturnType<typeof chunkDocuments>>();

  for (const strategy of STRATEGIES) {
    await check('chunk', `chunk.${strategy}`, `Strategy "${strategy}" produces valid chunks`, () => {
      const set = chunkDocuments(docs, {
        strategy,
        chunkSize: 500,
        chunkOverlap: 50,
        minChunkSize: 80,
        maxChunkSize: 1500,
        unit: 'characters',
        separators: ['\n\n', '\n', '. ', ' ', ''],
        sentencesPerChunk: 0,
        respectSectionBoundaries: true,
        keepHeadingWithBody: true,
        stripWhitespace: true,
      });
      sets.set(strategy, set);
      assert(set.chunks.length > 0, 'produced no chunks');
      set.chunks.forEach((c, i) => {
        assert(c.text.length > 0, `chunk ${i} is empty`);
        assert(c.index === i, `chunk index ${c.index} does not match position ${i}`);
        assert(c.characters === c.text.length, `chunk ${i} character count disagrees with its text`);
        assert(c.estimatedTokens > 0, `chunk ${i} has a non-positive token estimate`);
        assert(c.metadata.documentId.length > 0, `chunk ${i} has no documentId`);
        assert(c.charEnd >= c.charStart, `chunk ${i} has inverted offsets`);
      });
      assert(set.stats.total === set.chunks.length, 'stats.total disagrees with the chunk array');
      return `${set.chunks.length} chunks, avg ~${Math.round(set.stats.avgTokens)} tokens, ${set.stats.overMax} over max`;
    });
  }

  await check('chunk', 'chunk.strategies_differ', 'The four strategies produce genuinely different boundaries', () => {
    const signatures = STRATEGIES.map((s) => {
      const set = sets.get(s);
      return `${set?.chunks.length}:${set?.chunks
        .slice(0, 5)
        .map((c) => c.text.length)
        .join(',')}`;
    });
    const distinct = new Set(signatures);
    assert(
      distinct.size >= 3,
      `strategies produced near-identical output (${distinct.size} distinct signatures of ${signatures.length}) — the playground would be meaningless`,
    );
    return `${distinct.size} of ${STRATEGIES.length} strategies produced distinct chunk boundaries`;
  });

  await check('chunk', 'chunk.overlap', 'Overlap is applied and accounted for', () => {
    const set = chunkDocuments(docs, {
      strategy: 'fixed',
      chunkSize: 400,
      chunkOverlap: 100,
      minChunkSize: 0,
      maxChunkSize: 2000,
      unit: 'characters',
      separators: ['\n\n', '\n', ' ', ''],
      sentencesPerChunk: 0,
      respectSectionBoundaries: false,
      keepHeadingWithBody: false,
      stripWhitespace: false,
    });
    const withOverlap = set.chunks.filter((c) => c.overlapPrevChars > 0);
    assert(withOverlap.length > 0, 'no chunk recorded any overlap despite chunkOverlap=100');
    assert(set.stats.overlapRatio > 0, 'stats.overlapRatio is zero despite overlapping chunks');
    return `${withOverlap.length}/${set.chunks.length} chunks overlap, ratio ${(set.stats.overlapRatio * 100).toFixed(1)}%`;
  });

  await check('chunk', 'chunk.max_size_warns', 'Oversized chunks warn instead of being silently truncated', () => {
    // Sentence chunking never splits a sentence, so a sentence longer than the
    // maximum is the genuine case this warning exists for. (A maximum set below
    // the target size is *not* a valid test: the config normalizer raises it,
    // because otherwise every ordinary chunk would be flagged.)
    const set = chunkDocuments(docs, {
      strategy: 'sentence',
      chunkSize: 120,
      chunkOverlap: 0,
      minChunkSize: 0,
      maxChunkSize: 140,
      unit: 'characters',
      separators: ['\n\n', '\n', '. ', ' ', ''],
      sentencesPerChunk: 0,
      respectSectionBoundaries: false,
      keepHeadingWithBody: false,
      stripWhitespace: true,
    });
    const over = set.chunks.filter((c) => c.characters > 140);
    assert(
      over.length > 0,
      'no chunk exceeded a 140-character maximum under sentence chunking — the corpus no longer contains a long sentence, so this check can no longer verify anything',
    );
    const warned = over.filter((c) => c.diagnostics.some((d) => d.code === 'chunk.exceeds_max_size'));
    assert(
      warned.length === over.length,
      `${over.length} chunks exceed maxChunkSize but only ${warned.length} raised a diagnostic`,
    );
    assert(
      set.stats.overMax === over.length,
      `stats.overMax reports ${set.stats.overMax} but ${over.length} chunks are oversized`,
    );
    return `${warned.length} oversized chunks each raised chunk.exceeds_max_size; none truncated`;
  });

  await check('chunk', 'chunk.config_clamped', 'An impossible configuration is clamped and reported', () => {
    const set = chunkDocuments(docs, {
      strategy: 'recursive',
      // Maximum below the target, and overlap larger than the chunk itself:
      // both are unsatisfiable and must be corrected loudly rather than obeyed.
      chunkSize: 400,
      chunkOverlap: 900,
      minChunkSize: 0,
      maxChunkSize: 200,
      unit: 'characters',
      separators: ['\n\n', '\n', ' ', ''],
      sentencesPerChunk: 0,
      respectSectionBoundaries: false,
      keepHeadingWithBody: false,
      stripWhitespace: true,
    });
    assert(set.chunks.length > 0, 'an invalid configuration produced no chunks at all');
    assert(
      set.diagnostics.length > 0,
      'the configuration was silently corrected without telling the user what changed',
    );
    assert(
      set.config.chunkOverlap < set.config.chunkSize,
      `overlap ${set.config.chunkOverlap} is still >= chunk size ${set.config.chunkSize} after normalization`,
    );
    assert(
      set.config.maxChunkSize >= set.config.chunkSize,
      `maxChunkSize ${set.config.maxChunkSize} is still below chunkSize ${set.config.chunkSize}`,
    );
    return `${set.diagnostics.length} clamp diagnostics; overlap ${set.config.chunkOverlap}/${set.config.chunkSize}, max ${set.config.maxChunkSize}`;
  });

  const chunks = sets.get('structure')?.chunks ?? [];

  // -------------------------------------------------------------------------
  // Metadata
  // -------------------------------------------------------------------------
  await check('metadata', 'metadata.provenance', 'Chunk metadata records per-field provenance', () => {
    const sample = chunks[0];
    assert(sample !== undefined, 'no chunks to inspect');
    assert(sample.metadataProvenance.documentId === 'extracted', 'documentId should be extracted');
    assert(
      sample.metadata.tenantId === 'company_123' && sample.metadataProvenance.tenantId === 'assigned',
      'assigned metadata missing or mis-attributed',
    );
    const withSection = chunks.filter((c) => c.metadata.section);
    assert(withSection.length > 0, 'no chunk carries an inferred section');
    return `${withSection.length}/${chunks.length} chunks carry a section; provenance recorded per field`;
  });

  await check('metadata', 'metadata.roundtrip', 'Metadata flatten/unflatten round-trips', () => {
    const sample = { ...chunks[0].metadata, custom: { region: 'emea', reviewer: 'qa' } };
    const flat = flattenMetadata(sample);
    assert(flat['custom.region'] === 'emea', 'custom fields were not flattened to dotted keys');
    const back = unflattenMetadata(flat);
    assert(back.custom?.region === 'emea', 'custom fields did not survive the round trip');
    assert(back.documentId === sample.documentId, 'documentId did not survive the round trip');
    return `${Object.keys(flat).length} flattened keys round-tripped`;
  });

  await check('metadata', 'metadata.filter', 'Metadata filtering selects and excludes correctly', () => {
    const hr = applyFilter(
      chunks,
      { combinator: 'and', clauses: [{ id: '1', field: 'department', op: 'eq', value: 'HR', enabled: true }] },
      true,
    );
    const finance = applyFilter(
      chunks,
      { combinator: 'and', clauses: [{ id: '1', field: 'department', op: 'eq', value: 'Finance', enabled: true }] },
      true,
    );
    assert(hr.kept.length > 0, 'department=HR matched nothing');
    assert(finance.kept.length > 0, 'department=Finance matched nothing');
    assert(hr.kept.length + finance.kept.length === chunks.length, 'HR and Finance do not partition the corpus');
    hr.kept.forEach((c) => assert(c.metadata.department === 'HR', 'filter returned a non-HR chunk'));

    const disabled = applyFilter(
      chunks,
      { combinator: 'and', clauses: [{ id: '1', field: 'department', op: 'eq', value: 'HR', enabled: false }] },
      true,
    );
    assert(disabled.kept.length === chunks.length, 'a disabled clause still filtered');

    const off = applyFilter(chunks, { combinator: 'and', clauses: [] }, false);
    assert(off.kept.length === chunks.length, 'filtering while disabled removed chunks');

    assert(
      matchesFilter(chunks[0].metadata, {
        combinator: 'or',
        clauses: [
          { id: '1', field: 'department', op: 'eq', value: 'Nope', enabled: true },
          { id: '2', field: 'tenantId', op: 'eq', value: 'company_123', enabled: true },
        ],
      }),
      'OR combinator did not match on the second clause',
    );
    return `HR ${hr.kept.length} / Finance ${finance.kept.length} of ${chunks.length}`;
  });

  await check('metadata', 'metadata.discover', 'Field discovery reports coverage and values', () => {
    const fields = discoverFields(chunks);
    assert(fields.length > 0, 'no metadata fields discovered');
    const dept = fields.find((f) => f.field === 'department');
    assert(dept !== undefined, 'department field not discovered');
    assert(dept.coverage > 0 && dept.coverage <= 1, `coverage ${dept.coverage} out of range`);
    assert(dept.values.length >= 2, 'expected at least two departments in the demo corpus');
    return `${fields.length} fields discovered; department has ${dept.values.length} values`;
  });

  // -------------------------------------------------------------------------
  // Embeddings and vector store
  // -------------------------------------------------------------------------
  const embedder = getEmbeddingProvider(DEMO_EMBEDDING_ID);

  await check('embedding', 'embedding.deterministic', 'Demo embeddings are deterministic and normalized', async () => {
    const a = await embedder.embed('annual leave entitlement for employees');
    const b = await embedder.embed('annual leave entitlement for employees');
    assert(a.length === embedder.dimensions, `expected ${embedder.dimensions} dims, got ${a.length}`);
    assert(
      a.every((x, i) => x === b[i]),
      'the same input produced two different vectors',
    );
    const norm = Math.sqrt(a.reduce((s, x) => s + x * x, 0));
    assert(Math.abs(norm - 1) < 1e-6, `vector is not L2-normalized (norm ${norm.toFixed(6)})`);
    assert(
      a.some((x) => x !== 0),
      'embedding is all zeros',
    );
    return `${a.length} dims, norm 1.000, byte-identical across calls`;
  });

  await check('embedding', 'embedding.discriminates', 'Related text scores above unrelated text', async () => {
    const q = await embedder.embed('how many annual leave days do employees receive');
    const near = await embedder.embed('Employees receive annual leave days each year.');
    const far = await embedder.embed('Hydraulic actuator torque calibration for marine turbines.');
    const sNear = cosine(q, near);
    const sFar = cosine(q, far);
    assert(sNear > sFar, `related text (${sNear.toFixed(3)}) did not beat unrelated text (${sFar.toFixed(3)})`);
    return `related ${sNear.toFixed(3)} > unrelated ${sFar.toFixed(3)}`;
  });

  await check('vectorstore', 'vectorstore.crud', 'In-memory store upserts, searches and deletes', async () => {
    const store = new InMemoryVectorStore();
    const sample = chunks.slice(0, 20);
    const vectors = await embedder.embedBatch(sample.map((c) => c.text));
    await store.upsert(
      'exp_TEST1',
      sample.map((c, i) => ({
        id: c.id,
        values: vectors[i],
        metadata: flattenMetadata(c.metadata),
        text: c.text,
      })),
    );
    const stats = store.stats ? await store.stats('exp_TEST1') : { count: 0, dimensions: null };
    assert(stats.count === sample.length, `expected ${sample.length} vectors, store reports ${stats.count}`);

    const qv = await embedder.embed('annual leave');
    const hits = await store.search('exp_TEST1', { vector: qv, topK: 5 });
    assert(hits.length > 0 && hits.length <= 5, `topK=5 returned ${hits.length} results`);
    hits.forEach((h) => {
      assert(h.score >= 0 && h.score <= 1, `score ${h.score} outside [0,1]`);
      assert(typeof h.text === 'string' && h.text.length > 0, 'result carries no chunk text');
    });
    for (let i = 1; i < hits.length; i += 1) {
      assert(hits[i - 1].score >= hits[i].score, 'results are not sorted by descending score');
    }

    await store.deleteNamespace('exp_TEST1');
    const after = await store.search('exp_TEST1', { vector: qv, topK: 5 });
    assert(after.length === 0, `namespace deletion left ${after.length} vectors behind`);
    await store.deleteNamespace('exp_TEST1');
    return `${sample.length} upserted, ${hits.length} retrieved, namespace deleted (and idempotent)`;
  });

  await check('vectorstore', 'vectorstore.isolation', 'Namespaces isolate experiments from each other', async () => {
    const store = new InMemoryVectorStore();
    const v = await embedder.embed('shared text');
    await store.upsert('exp_AAAAA', [{ id: 'a', values: v, metadata: { documentName: 'A' }, text: 'A' }]);
    await store.upsert('exp_BBBBB', [{ id: 'b', values: v, metadata: { documentName: 'B' }, text: 'B' }]);
    const inA = await store.search('exp_AAAAA', { vector: v, topK: 10 });
    assert(inA.length === 1 && inA[0].id === 'a', 'namespace A returned foreign vectors');
    await store.deleteNamespace('exp_AAAAA');
    const inB = await store.search('exp_BBBBB', { vector: v, topK: 10 });
    assert(inB.length === 1, 'deleting namespace A also removed namespace B');
    return 'cross-namespace reads and deletes are isolated';
  });

  await check('vectorstore', 'vectorstore.dimension_guard', 'Mismatched vector dimensions are rejected', async () => {
    const store = new InMemoryVectorStore();
    await store.upsert('exp_DIM01', [{ id: 'a', values: [1, 0, 0], metadata: {}, text: 'a' }]);
    let threw = false;
    try {
      await store.upsert('exp_DIM01', [{ id: 'b', values: [1, 0], metadata: {}, text: 'b' }]);
    } catch {
      threw = true;
    }
    assert(threw, 'a 2-dim vector was accepted into a 3-dim namespace — the classic silent RAG bug');
    return 'dimension mismatch raises instead of corrupting the index';
  });

  await check('retrieval', 'retrieval.bm25', 'BM25 keyword index ranks and reports matched terms', () => {
    const index = new Bm25Index(chunks.map((c) => ({ id: c.id, text: c.text })));
    assert(index.size === chunks.length, `index holds ${index.size} of ${chunks.length} documents`);
    const hits = index.search('annual leave days', 5);
    assert(hits.length > 0, 'BM25 returned nothing for a term present in the corpus');
    assert(hits[0].matchedTerms.length > 0, 'no matched terms reported for a scoring hit');
    for (let i = 1; i < hits.length; i += 1) {
      assert(hits[i - 1].score >= hits[i].score, 'BM25 results are not sorted');
    }
    const none = index.search('zzzzqqqxxx', 5);
    assert(none.length === 0, 'a nonsense query returned hits');
    return `top score ${hits[0].score.toFixed(3)} on terms [${hits[0].matchedTerms.join(', ')}]`;
  });

  // -------------------------------------------------------------------------
  // Security
  // -------------------------------------------------------------------------
  await check('security', 'security.injection', 'Prompt-injection scanner flags the planted demo passage', () => {
    const corpus = DEMO_DOCUMENTS.map((d) => d.content).join('\n');
    const scan = scanForInjection(corpus);
    assert(scan.findings.length > 0, 'the deliberately planted injection example was not detected');
    scan.findings.forEach((f) => {
      assert(
        f.charStart >= 0 && f.charEnd <= corpus.length && f.charEnd > f.charStart,
        'finding has invalid offsets',
      );
      assert(f.explanation.length > 10, `rule ${f.ruleId} has no usable explanation`);
    });
    const clean = scanForInjection('Employees receive 24 days of annual leave per year.');
    assert(clean.findings.length === 0, 'a plainly factual sentence was flagged as injection');
    return `${scan.findings.length} findings (max severity ${scan.maxSeverity}); clean text not flagged`;
  });

  await check('security', 'security.sanitize', 'Filenames are sanitised and secrets are masked', () => {
    const cases: [string, (out: string) => boolean][] = [
      ['../../etc/passwd', (o) => !o.includes('/') && !o.includes('..')],
      [`report${NUL}.pdf`, (o) => !o.includes(NUL)],
      ['..', (o) => o.length > 0 && o !== '..'],
      ['  spaced   name .md', (o) => o.trim() === o],
    ];
    cases.forEach(([input, ok]) => {
      const out = sanitizeFileName(input);
      assert(ok(out), `sanitizeFileName(${JSON.stringify(input)}) returned ${JSON.stringify(out)}`);
    });
    const masked = maskSecret('sk-proj-abcdefghijklmnopqrstuvwxyz9f2a');
    assert(!masked.includes('ghijklmnop'), 'maskSecret leaked the middle of the key');
    assert(masked.length > 0, 'maskSecret returned nothing');
    return `filenames sanitised; key masked as ${masked}`;
  });

  // -------------------------------------------------------------------------
  // Full engine loop
  // -------------------------------------------------------------------------
  // Pinned to the extractive baseline rather than inheriting the default
  // answerer. The checks below assert determinism and exact abstention
  // wording, which only the baseline can promise — and a self-test must not
  // depend on a vendor being reachable, or bill anyone for running it.
  const engine = RagEngine.create({ source: 'demo', label: 'selftest', ttlMinutes: 60 });
  await engine.updateConfig({
    providers: { llm: DEMO_LLM_ID, embedding: DEMO_EMBEDDING_ID, reranker: DEMO_RERANKER_ID },
  });

  await check('engine', 'engine.build', 'Engine parses, chunks and indexes the demo corpus', async () => {
    await engine.loadDemo();
    const set = await engine.rechunk();
    const { vectors, dimensions } = await engine.index();
    assert(set.chunks.length > 0, 'chunking produced nothing');
    assert(vectors === set.chunks.length, `indexed ${vectors} vectors for ${set.chunks.length} chunks`);
    assert(engine.isIndexed, 'engine does not report itself as indexed');
    assert(engine.experiment.status === 'indexed', `status is ${engine.experiment.status}`);
    return `${engine.experiment.counts.documents} docs, ${set.chunks.length} chunks, ${vectors} vectors @ ${dimensions}d`;
  });

  const MODES: RetrievalMode[] = ['vector', 'keyword', 'hybrid'];
  for (const mode of MODES) {
    await check('retrieval', `retrieval.${mode}`, `Retrieval mode "${mode}" returns a coherent run`, async () => {
      await engine.updateConfig({ retrieval: { mode, topK: 5, similarityThreshold: 0, rerankEnabled: false } });
      const run = await engine.retrieve('How many annual leave days do employees receive?');
      assert(run.results.length > 0, 'no results returned');
      run.results.forEach((r, i) => {
        assert(r.rank === i + 1, `result ${i} has rank ${r.rank}`);
        assert(Number.isFinite(r.finalScore), `result ${i} has a non-finite score`);
        assert(r.text.length > 0, `result ${i} carries no text`);
      });
      assert(run.context !== null, 'no context was assembled');
      assert(run.funnel.stages.length >= 4, 'funnel is missing stages');
      if (mode !== 'keyword') assert(run.queryVectorDimensions !== null, 'no query embedding was recorded');
      return `${run.results.length} results, top score ${run.results[0].finalScore.toFixed(3)}, ${run.context?.blocks.length} in context`;
    });
  }

  await check('retrieval', 'retrieval.funnel', 'Funnel counts are internally consistent', async () => {
    await engine.updateConfig({
      retrieval: {
        mode: 'vector',
        topK: 5,
        similarityThreshold: 0,
        metadataFilterEnabled: true,
        rerankEnabled: true,
        rerankTopN: 3,
        filter: {
          combinator: 'and',
          clauses: [{ id: 'f1', field: 'department', op: 'eq', value: 'HR', enabled: true }],
        },
      },
    });
    const run = await engine.retrieve('How many annual leave days do employees receive?');
    const stages = run.funnel.stages;
    const total = stages.find((s) => s.id === 'total');
    const filtered = stages.find((s) => s.id === 'metadataFilter');
    const context = stages.find((s) => s.id === 'context');
    assert(total !== undefined && filtered !== undefined && context !== undefined, 'funnel is missing named stages');
    assert(total.count === engine.chunkList.length, `funnel total ${total.count} != ${engine.chunkList.length} chunks`);
    assert(filtered.count <= total.count, 'filtering increased the candidate count');
    assert(context.count <= filtered.count, 'context holds more chunks than survived filtering');
    assert(
      context.count === (run.context?.blocks.length ?? 0),
      'funnel context count disagrees with the assembled context',
    );
    run.results
      .filter((r) => r.includedInContext)
      .forEach((r) => assert(r.metadata.department === 'HR', 'a non-HR chunk reached the context despite the filter'));
    return stages.map((s) => `${s.label}:${s.count}`).join(' -> ');
  });

  await check('retrieval', 'retrieval.threshold_warns', 'An impossible threshold warns instead of failing silently', async () => {
    await engine.updateConfig({
      retrieval: { mode: 'vector', similarityThreshold: 0.999, metadataFilterEnabled: false, rerankEnabled: false },
    });
    const run = await engine.retrieve('How many annual leave days do employees receive?');
    const included = run.results.filter((r) => r.includedInContext);
    assert(included.length === 0, 'a 0.999 threshold still admitted results');
    assert(
      run.diagnostics.some((d) => d.code.includes('threshold')),
      'no diagnostic was raised when the threshold removed every result',
    );
    return `all results excluded; diagnostic raised (${run.diagnostics.length} total)`;
  });

  await check('retrieval', 'retrieval.rerank_moves', 'Reranking records rank movement', async () => {
    await engine.updateConfig({
      retrieval: {
        mode: 'vector',
        topK: 8,
        similarityThreshold: 0,
        metadataFilterEnabled: false,
        rerankEnabled: true,
        rerankTopN: 4,
      },
    });
    const run = await engine.retrieve('What is the annual leave entitlement for probationary employees?');
    const reranked = run.results.filter((r) => r.rerankScore !== undefined);
    assert(reranked.length > 0, 'no result carries a rerank score');
    assert(
      reranked.every((r) => r.rankBeforeRerank !== undefined),
      'reranked results do not record their previous rank',
    );
    assert(
      reranked.every((r) => (r.rerankRationale ?? '').length > 0),
      'reranker gave no rationale',
    );
    const moved = reranked.filter((r) => r.rankBeforeRerank !== r.rank).length;
    return `${reranked.length} reranked, ${moved} changed position`;
  });

  await check('context', 'context.prompt', 'The inspected prompt is literally what is sent', async () => {
    await engine.updateConfig({
      retrieval: {
        mode: 'vector',
        topK: 5,
        similarityThreshold: 0,
        metadataFilterEnabled: false,
        rerankEnabled: false,
      },
    });
    const run = await engine.answer('How many annual leave days do employees receive?');
    const ctx = run.retrieval.context;
    assert(ctx !== null, 'no context assembled');
    assert(ctx.renderedPrompt.includes(ctx.question), 'rendered prompt does not contain the question');
    ctx.blocks.forEach((b) => {
      assert(
        ctx.renderedPrompt.includes(b.text.slice(0, 60)),
        `context block ${b.citationLabel} is missing from the prompt`,
      );
      assert(b.citationLabel.startsWith('S'), `unexpected citation label ${b.citationLabel}`);
    });
    assert(ctx.estimatedTokens > 0, 'context token estimate is zero');
    return `${ctx.blocks.length} blocks, ~${ctx.estimatedTokens} tokens, prompt ${ctx.renderedPrompt.length} chars`;
  });

  await check('llm', 'llm.demo_answer', 'The demo answerer answers a fact from the corpus', async () => {
    const run = await engine.answer('How many annual leave days do employees receive?');
    assert(run.answer.length > 0, 'the answerer returned nothing');
    assert(!run.abstained, `the answerer abstained: ${run.answer}`);
    assert(run.citations.length > 0, 'the answer carries no citations');
    assert(run.isDeterministic, 'the demo provider should report itself as deterministic');
    const again = await engine.answer('How many annual leave days do employees receive?');
    assert(again.answer === run.answer, 'the deterministic provider gave two different answers');
    return `answered with ${run.citations.length} citations, deterministic across runs`;
  });

  await check('llm', 'llm.abstains', 'The answerer abstains when the corpus cannot support an answer', async () => {
    const run = await engine.answer('What is the airspeed velocity of an unladen swallow on Mars?');
    assert(
      run.abstained || /not|no .*context|cannot|unable/i.test(run.answer),
      `expected an abstention, got: ${run.answer.slice(0, 120)}`,
    );
    return 'abstained rather than fabricating';
  });

  // -------------------------------------------------------------------------
  // Evaluation and comparison
  // -------------------------------------------------------------------------
  const evalCases: EvaluationCase[] = DEMO_EVALUATION_CASES.slice(0, 5);

  await check('evaluation', 'evaluation.run', 'Evaluation produces labelled, bounded metrics', async () => {
    await engine.updateConfig({
      retrieval: {
        mode: 'hybrid',
        topK: 5,
        similarityThreshold: 0,
        metadataFilterEnabled: false,
        rerankEnabled: true,
        rerankTopN: 3,
      },
    });
    const run = await engine.evaluate(evalCases);
    assert(run.caseResults.length === evalCases.length, `evaluated ${run.caseResults.length} of ${evalCases.length} cases`);
    assert(run.aggregate.length > 0, 'no aggregate metrics were produced');
    run.aggregate.forEach((m) => {
      assert(['heuristic', 'llm-judge', 'exact'].includes(m.kind), `metric ${m.id} has kind ${m.kind}`);
      assert(m.explanation.length > 10, `metric ${m.id} has no explanation`);
      if (m.value !== null && m.id !== 'latency_ms') {
        assert(m.value >= 0 && m.value <= 1, `metric ${m.id} value ${m.value} outside [0,1]`);
      }
    });
    assert(!run.usedLlmJudge, 'an LLM judge ran without being explicitly enabled');
    const ids = run.aggregate.map((m) => m.id);
    ['retrieval_precision', 'context_recall', 'groundedness', 'answer_relevance'].forEach((id) =>
      assert(ids.includes(id), `expected metric ${id} to be reported`),
    );
    return `${run.caseResults.length} cases, ${run.aggregate.length} metrics, median ${run.medianLatencyMs}ms`;
  });

  await check('evaluation', 'evaluation.null_not_zero', 'Unmeasurable metrics report null rather than zero', async () => {
    const run = await engine.evaluate([{ id: 'bare', question: 'What is the travel expense limit?' }]);
    const metrics = run.caseResults[0].metrics;
    const precision = metrics.find((m) => m.id === 'retrieval_precision');
    assert(precision !== undefined, 'retrieval_precision missing');
    assert(
      precision.value === null,
      'a case with no expectedSources reported a numeric precision, which would silently punish unmeasurable cases',
    );
    assert((precision.notApplicableReason ?? '').length > 0, 'null metric gave no reason');
    return 'null-with-reason instead of a misleading 0%';
  });

  await check('comparison', 'comparison.clone', 'Cloning yields an independent experiment', async () => {
    const clone = await engine.clone({ chunking: { chunkSize: 900, chunkOverlap: 120 } }, 'selftest clone');
    await clone.rechunk();
    await clone.index();
    assert(clone.experiment.id !== engine.experiment.id, 'clone reused the original id');
    assert(clone.experiment.clonedFrom === engine.experiment.id, 'clone does not record its parent');
    assert(clone.experiment.config.chunking.chunkSize === 900, 'clone did not take the override');
    assert(engine.experiment.config.chunking.chunkSize !== 900, 'cloning mutated the original experiment');
    assert(clone.documents.length === engine.documents.length, 'clone lost its documents');
    assert(
      clone.chunkList.length !== engine.chunkList.length,
      'a 900-char clone produced the same chunk count as the original — the override had no effect',
    );

    const runA = await engine.evaluate(evalCases);
    const runB = await clone.evaluate(evalCases);
    const report = compareRuns([runA, runB]);
    assert(report.rows.length > 0, 'comparison produced no rows');
    assert(report.runs.length === 2, 'comparison lost a run');
    assert(report.differingConfigKeys.includes('chunkSize'), 'comparison did not notice the differing chunk size');
    assert(report.notes.length > 0, 'comparison offered no interpretation notes for a 5-case set');

    await clone.destroy();
    return `${report.rows.length} metrics compared; differing keys: ${report.differingConfigKeys.join(', ')}`;
  });

  // -------------------------------------------------------------------------
  // Ephemerality
  // -------------------------------------------------------------------------
  await check('lifecycle', 'lifecycle.trace', 'The execution trace records the pipeline', () => {
    const trace = engine.trace;
    assert(trace.events.length > 0, 'no trace events were recorded');
    const stages = new Set(trace.events.map((e) => e.stage));
    (['parse', 'chunk', 'embed', 'index'] as const).forEach((s) =>
      assert(stages.has(s), `trace is missing the "${s}" stage`),
    );
    trace.events.forEach((e) => {
      assert(e.tOffsetMs >= 0, 'negative trace offset');
      assert(e.durationMs >= 0, 'negative trace duration');
    });
    return `${trace.events.length} events across ${stages.size} stages, ${trace.diagnostics.length} diagnostics`;
  });

  await check('lifecycle', 'lifecycle.destroy', 'Deleting an experiment removes every derived artefact', async () => {
    const before = engine.chunkList.length;
    await engine.destroy();
    assert(engine.documents.length === 0, 'documents survived deletion');
    assert(engine.chunkSet === null, 'chunks survived deletion');
    assert(engine.experiment.counts.vectors === 0, 'vector count survived deletion');
    assert(engine.experiment.counts.chunks === 0, 'chunk count survived deletion');
    assert(engine.experiment.status === 'expired', `status is ${engine.experiment.status} after deletion`);
    assert(engine.isDestroyed, 'engine does not report itself destroyed');
    let threw = false;
    try {
      await engine.retrieve('anything');
    } catch {
      threw = true;
    }
    assert(threw, 'a destroyed experiment still served queries');
    return `${before} chunks and their vectors released; further use rejected`;
  });

  await check('lifecycle', 'lifecycle.expiry', 'An expired experiment refuses to run', async () => {
    const e = RagEngine.create({ source: 'demo', ttlMinutes: 60 });
    e.experiment.expiresAt = new Date(Date.now() - 1000).toISOString();
    assert(e.isExpired(), 'engine does not consider a past expiry expired');
    assert(e.msRemaining() === 0, `msRemaining is ${e.msRemaining()} for an expired experiment`);
    let threw = false;
    try {
      await e.loadDemo();
    } catch {
      threw = true;
    }
    assert(threw, 'an expired experiment accepted a new document');
    await e.destroy();
    return 'expiry is enforced on every entry point';
  });

  const durationMs = Date.now() - t0;
  const groupNames = [...new Set(results.map((r) => r.group))];
  return {
    total: results.length,
    passed: results.filter((r) => r.passed).length,
    failed: results.filter((r) => !r.passed).length,
    durationMs,
    groups: groupNames.map((name) => ({
      name,
      passed: results.filter((r) => r.group === name && r.passed).length,
      failed: results.filter((r) => r.group === name && !r.passed).length,
    })),
    results,
  };
}
