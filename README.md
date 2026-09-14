# RAGLab

A privacy-first laboratory for understanding, testing and optimising a RAG pipeline.

RAGLab is not a chatbot with documents attached. It is a bench instrument: you put a
document in one end and watch, stage by stage, what happens to it — how it is parsed,
where the chunk boundaries land, what metadata each chunk carries, which chunks a query
actually retrieves and why, exactly what text reaches the model, and how the answer
scores. Then you change one setting and compare.

```
Upload → Parse → Chunk → Inspect → Retrieve → Inspect context → Answer → Evaluate → Change config → Compare
```

## Quick start

```bash
npm install
npm run dev
```

Open http://localhost:3000 and click **Load demo corpus**.

That is the whole setup. No API key, no database, no vector service, no account. Demo
mode runs the complete pipeline — parsing, chunking, embedding, vector search, keyword
search, reranking, answering and evaluation — locally in your browser.

## What it does

| Page | What you can see |
|---|---|
| **Dashboard** | The experiment workspace: pipeline state, ask a question, current configuration, live warnings |
| **Experiments** | Every experiment held in this tab, its TTL, and what deletion actually removes |
| **Document Inspector** | Parsed blocks with exact character offsets, the inferred section tree, and a hard separation between what was *extracted*, *inferred* and *assigned* |
| **Chunk Inspector** | The chunking playground — four strategies, size, overlap, min/max, live statistics and a size histogram; inspect and edit any chunk's metadata |
| **Retrieval** | The full funnel: total chunks → metadata filter → search → threshold → rerank → context, with per-result scores, rank movement and the exclusion reason for every candidate that lost |
| **Evaluation** | Test cases with expected answers and sources; retrieval and answer metrics, each labelled with how it was computed and what it cannot see |
| **Comparison** | Clone an experiment, change one thing, run the same cases, compare |
| **Execution Trace** | A timeline of every stage with its cost, plus the warnings that quietly degrade a pipeline |

## Privacy and data handling

RAGLab does not claim to be "100% private". Here is what actually happens.

- **Documents are processed temporarily and are not intended to be permanently stored by
  RAGLab.** There is no document database. Every upload belongs to an experiment
  (`exp_8F21A`) that is deleted when you delete it, when its TTL expires, or when you
  close the tab.
- **With the default providers, nothing leaves your device.** The engine is isomorphic
  TypeScript and runs in the browser. Parsing, chunking, embedding, vector search,
  reranking and answering all happen in the tab.
- **External providers receive your data when you choose them.** If you select OpenAI,
  Anthropic, Google or Pinecone, the question and the retrieved chunk text are
  transmitted to that vendor. The provider picker labels every provider `local` or
  `sends data out` before you pick it.
- **API keys stay on the server.** No key is prefixed `NEXT_PUBLIC_`, so none is bundled
  into the browser. When an external provider is selected, only the call that needs the
  key is proxied through RAGLab's own API route; the rest of the pipeline still runs
  locally.
- **Raw document text is never logged**, and diagnostics carry short excerpts only.

**Delete Experiment Now** and automatic TTL expiry run exactly the same code, so the
automatic path cannot drift from the one you can test.

## Zero-cost by default

Every external dependency is optional. The local implementations are real, not stubs:

| Stage | Local default | What it actually is |
|---|---|---|
| Parsing | built-in | `unpdf` for PDF, `mammoth` for DOCX, hand-written Markdown and text parsers |
| Embeddings | `demo-lexical` | Deterministic hashed lexical embedding, 384 dims, L2-normalised. Captures word overlap and morphology, **not** semantics — "car" and "automobile" will not match |
| Vector store | `in-memory` | Namespaced in-process store with cosine search, metadata pre-filtering and a dimension-mismatch guard |
| Keyword search | built-in | Okapi BM25 |
| Reranking | `demo-lexical-rerank` | Lexical heuristic — term coverage, density, position, exact phrase. Not a trained cross-encoder |
| Answering | `demo-extractive` | Extractive answerer: selects and cites the best-supported sentences, abstains when nothing supports an answer. Deterministic; performs no reasoning |
| Evaluation | built-in | Heuristic metrics, each labelled and each stating its limitation |

These are honest about what they are. The demo embedding will not find a synonym, and the
UI says so rather than implying semantic search.

## Configuration

Every variable is optional; see [`.env.example`](.env.example). The app works with the
file absent.

```bash
PINECONE_API_KEY=      # optional vector store
PINECONE_INDEX=
OPENAI_API_KEY=        # optional embeddings + answers
ANTHROPIC_API_KEY=     # optional answers
GOOGLE_API_KEY=        # optional embeddings + answers

RAGLAB_EXPERIMENT_TTL_MINUTES=60
RAGLAB_MAX_UPLOAD_MB=8
RAGLAB_MAX_FILES=5
RAGLAB_FORCE_LOCAL=    # set to 1 to disable external providers even if keys exist
```

Pinecone uses **one index with a namespace per experiment**, never an index per
experiment. RAGLab controls the lifecycle explicitly and deletes the namespace on expiry
— Pinecone does not expire anything on its own.

## Verifying an install

```bash
npm run dev
curl -s localhost:3000/api/selftest | npx --yes json 2>/dev/null || curl -s localhost:3000/api/selftest
```

`/api/selftest` runs the pipeline end to end against the demo corpus and asserts
invariants: block offsets index the document text exactly, the four chunking strategies
produce genuinely different boundaries, namespaces isolate experiments, a dimension
mismatch is rejected, the funnel counts are internally consistent, an impossible
threshold warns instead of failing silently, the inspected prompt is literally what is
sent, unmeasurable metrics report null rather than zero, and deleting an experiment
releases every derived artefact. It returns HTTP 200 only when every check passes.

```bash
npm run typecheck   # tsc --noEmit
npm run build       # production build
```

## Architecture

```
src/
├── app/            UI pages + API routes
├── core/           the RAG engine — isomorphic, no Node APIs, no UI imports
│   ├── types/      frozen domain contracts
│   ├── document/   structure inference
│   ├── chunking/   four strategies + statistics
│   ├── metadata/   derivation, provenance, filter engine
│   ├── retrieval/  BM25, fusion, funnel, pipeline
│   ├── context/    context assembly and prompt rendering
│   ├── evaluation/ metrics and comparison
│   ├── security/   injection scanning, sanitisation
│   ├── experiments/RagEngine + ephemeral registry
│   └── demo/       synthetic corpus and evaluation cases
├── providers/      parsers, embeddings, vector stores, rerankers, LLMs
├── server/         limits, rate limiting, serialisation
├── components/     UI primitives + lab components
└── lib/            shared client helpers
```

Two properties are load-bearing:

**`src/core` is isomorphic.** It imports no Node built-ins and no React. The same engine
runs in the browser and inside a route handler, which is what makes browser-local
execution and the HTTP API the same code path rather than two implementations.

**Provider-specific code is isolated behind interfaces.** `VectorStore`,
`EmbeddingProvider`, `LLMProvider`, `Reranker` and `DocumentParser` are the only surfaces
the domain layer knows. Every Pinecone-specific line lives in
`providers/vectorstores/pinecone.ts`. Adding a vendor means adding one adapter.

The engine is also exposed over HTTP (`/api/experiments/...`) so it can be driven without
the UI — and so a dedicated backend or worker can take over document processing later
without touching the domain layer.

See [`docs/MODULE_CONTRACTS.md`](docs/MODULE_CONTRACTS.md) for the internal API surface.

## Deployment

Deploy to Vercel with no configuration. Nothing else is required — no VPS, no queue, no
Redis, no managed database.

One caveat stated plainly: server-mode experiments live in the memory of a single
serverless instance, so a deployment that recycles instances can drop one before its TTL.
That is acceptable because everything here is explicitly ephemeral, and it is why the
browser is the default execution mode. Making server-mode experiments durable would
require the permanent document store RAGLab deliberately does not have.

## Honest limitations

- Token counts are estimated with a character/word blend, not a real BPE tokenizer —
  roughly ±12% on English prose. Every token figure is prefixed `~`.
- Document structure inference is a heuristic. Markdown and DOCX carry real heading
  markup; PDF and plain text do not, and the section tree there is reconstructed from
  line length, numbering and casing. Every inferred value carries a confidence and a
  detector name.
- Evaluation metrics are heuristics, not ground truth. They are meaningful for comparing
  two configurations on the same cases and misleading as absolute quality scores. With
  fewer than ~10 cases, differences under ~10 points are noise — the comparison view says
  so.
- Prompt-injection detection is pattern matching. It produces false positives (a document
  legitimately discussing injection is flagged — the demo corpus contains exactly such a
  passage) and false negatives (novel phrasings). RAGLab warns and never silently drops
  content.
- Local provider latency says nothing about production latency with a hosted embedding
  model and LLM.
- Rate limiting is process-local. It protects a demo deployment from accidental
  hammering; it is not a defence against a determined attacker.
- Scanned, image-only PDFs yield no text. RAGLab detects this and says so; it does not
  perform OCR.

## Licence

MIT.
