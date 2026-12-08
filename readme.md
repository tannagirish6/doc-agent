# Policy Agent – Technical Documentation

**SAP CAP (Node.js) · SAPUI5 · PostgreSQL + pgvector · 384-dimensional embeddings · MCP**

This document explains exactly how the application works: every processing step, formula, threshold
and file. For installation, local runs and Cloud Foundry deployment, see **[HOW-TO-RUN.txt](HOW-TO-RUN.txt)**.

## Contents

1. [What the application does](#1-what-the-application-does)
2. [Architecture](#2-architecture)
3. [Components](#3-components)
4. [Data model](#4-data-model)
5. [Flow 1 – Uploading and indexing a document](#5-flow-1--uploading-and-indexing-a-document)
6. [The vector store (pgvector)](#6-the-vector-store-pgvector)
7. [Flow 2 – Answering a question](#7-flow-2--answering-a-question)
8. [Summaries and the document list](#8-summaries-and-the-document-list)
9. [MCP server](#9-mcp-server)
10. [Security and authorization](#10-security-and-authorization)
11. [CAP annotations used](#11-cap-annotations-used)
12. [The SAPUI5 app](#12-the-sapui5-app)
13. [API reference](#13-api-reference)
14. [Configuration and environments](#14-configuration-and-environments)
15. [Cloud Foundry deployment architecture](#15-cloud-foundry-deployment-architecture)
16. [Tuning parameters](#16-tuning-parameters)
17. [Testing with the sample documents](#17-testing-with-the-sample-documents)
18. [Limitations](#18-limitations)
19. [Project structure](#19-project-structure)

---

## 1. What the application does

The application does two jobs.

**1. Index documents.** A Policy Admin uploads a policy document (PDF, DOCX, TXT or MD). The server:

1. extracts the text
2. splits it into passages of about 900 characters ("chunks")
3. converts every chunk into a list of 384 numbers (an *embedding vector*) using the external embedding API
4. stores the text and the vector in PostgreSQL

Texts with a similar meaning get similar vectors.

**2. Answer questions.** A user asks a question in natural language. The application:

1. converts the question into a vector the same way
2. finds the passages that are most similar to it (vector similarity plus keyword match)
3. picks the best *sentences* of those passages and returns them as the answer, with citations

**No large language model (LLM) is used.** Every sentence of an answer is quoted word for word from a
policy document. This is called *extractive question answering*: answers can't be invented
(hallucinated), and every statement has a source.

The same functions are available in two ways:

- as **OData V4 services**, used by the SAPUI5 app
- as an **MCP server** (Model Context Protocol), so AI assistants such as Claude or Copilot can use the agent as a tool

---

## 2. Architecture

```
     Browser: SAPUI5 app                                   AI assistant (MCP client)
            |                                                          |
            | HTTPS (Cloud Foundry: XSUAA login)                       | HTTPS + Bearer token (JWT)
            v                                                          |
   +--------------------+                                              |
   | approuter          |  module "policy-agent" (.deploy/app-router)  |
   | - XSUAA login      |                                              |
   | - CSRF protection  |                                              |
   | - forwards the JWT |                                              |
   +---------+----------+                                              |
             | every path                                              |
             v                                                         v
+------------------------------------------------------------------------------------------+
| CAP Node.js service  "policy-agent-srv"  (srv/)                                          |
|                                                                                          |
|  /policy-ui/webapp/*   static files of the SAPUI5 app                                    |
|  /odata/v4/policy      PolicyService - Documents (incl. file), DocumentChunks            |
|  /odata/v4/agent       AgentService  - ask, searchPolicies, listPolicies,                |
|                                        summarizePolicy, status, me, chat history         |
|  /mcp                  MCP server, generated from the @mcp annotations                   |
|  /health               health check                                                      |
|                                                                                          |
|  Upload:   ingestion queue -> text-extractor -> chunker -> embedding-client -> storage   |
|  Question: PolicyAgent -> tools (hybrid search, list, summarize) -> answer-composer      |
|            vector-store (pgvector or in-app)       lexical-index (BM25, in memory)       |
+-------------------------------+-----------------------------------------+----------------+
                                |                                         |
                                v                                         v
          PostgreSQL "postgres-uaa"                            Embedding API (Vercel)
          documents, files, chunks,                            POST {"texts":[...]}  (basic auth)
          vector(384) + HNSW index, chats                      -> 384-dimensional vectors
```

**Locally** (`cds watch`) the setup is simpler:

- There is no approuter.
- The database is SQLite, in memory.
- Login uses mocked users (`admin`/`admin`, `reader`/`reader`).
- The embedding credentials are read from `.env`.

---

## 3. Components

| Layer | File | Responsibility |
|---|---|---|
| Data model | `db/schema.cds` | Entities Documents, DocumentChunks, ChunkEmbeddings, ChatSessions, ChatMessages |
| Service | `srv/policy-service.cds` / `.js` | Document management: create, upload the file, re-process, delete, read chunks |
| Service | `srv/agent-service.cds` / `.js` | Agent API: `ask`, the tools, `status`, `me`, chat history. Carries the `@mcp` annotations |
| Agent | `srv/agent/policy-agent.js` | The planner: detects the intent, rewrites follow-up questions, calls the tools, records the trace |
| Agent | `srv/agent/tools.js` | Tools: hybrid search, list documents, summarize a document, match a document by title |
| Agent | `srv/agent/answer-composer.js` | Re-ranks sentences and builds the quoted answer with confidence |
| Library | `srv/lib/ingestion.js` | Background pipeline: queue, status updates, transaction |
| Library | `srv/lib/text-extractor.js` | PDF / DOCX / TXT / MD to plain text, with page numbers for PDF |
| Library | `srv/lib/chunker.js` | Splits text into passages that respect headings and pages, with overlap |
| Library | `srv/lib/embedding-client.js` | Calls the embedding API: batches, retries, credentials |
| Library | `srv/lib/vector-store.js` | Embedding table, pgvector detection and migration, similarity search |
| Library | `srv/lib/lexical-index.js` | In-memory BM25 keyword index for the hybrid search |
| Library | `srv/lib/text-utils.js` | Sentence splitter, keywords, stemming, word-family matching, vector math |
| UI | `app/policy-ui/webapp/` | Freestyle SAPUI5 app |
| UI annotations | `app/annotations.cds` | `@UI` annotations for the Fiori elements preview |
| Deployment | `mta.yaml`, `xs-security.json`, `.deploy/app-router/`, `scripts/prepare-cf-build.cjs` | Cloud Foundry deployment |

---

## 4. Data model

`db/schema.cds`, namespace `policy.agent`. CAP generates the table names, for example
`policy_agent_Documents`; PostgreSQL stores them in lower case.

```
Documents 1 ────< DocumentChunks 1 ──── 1 ChunkEmbeddings
   (file)          (text passage)          (vector of the passage)

ChatSessions 1 ────< ChatMessages
```

| Entity | Purpose | Important elements |
|---|---|---|
| **Documents** (`cuid`, `managed`) | One uploaded policy | `title`, `category`, `description`, `fileName`, `mimeType`, `fileSize`, **`content`** (`LargeBinary`: the file itself, `BYTEA` in PostgreSQL), `status` (Uploaded / Processing / Ready / Failed), `statusMessage`, `pageCount`, `chunkCount`, `charCount`, `processedAt`, `chunks` (composition) |
| **DocumentChunks** | One text passage | `document`, `chunkIndex`, `pageFrom`, `pageTo`, `heading` (section), `text`, `charCount` |
| **ChunkEmbeddings** | The vector of a passage | `chunk` (key), `document`, `embedding : Vector(384)`. Marked **`@cds.persistence.exists`**: the table is created at runtime, see [chapter 6](#6-the-vector-store-pgvector) |
| **ChatSessions** (`cuid`, `managed`) | One conversation | `title` (first question), `createdBy` = owner |
| **ChatMessages** (`cuid`, `managed`) | One message | `session`, `seq` (order), `role` (user / agent), `text`, `confidence`, `intent`, `sources` (JSON), `steps` (JSON) |

`managed` adds `createdAt/By` and `modifiedAt/By`, which CAP fills automatically.
`PolicyService.Documents` adds a calculated element, `statusCriticality` (Ready = 3, Processing = 2,
Failed = 1), which the UI uses for the status colour.

---

## 5. Flow 1 – Uploading and indexing a document

### 5.1 The two HTTP calls of an upload

```
1) POST /odata/v4/policy/Documents                                   (metadata, JSON)
   {"title":"Travel and Expense Policy","category":"Finance","fileName":"Travel.pdf",
    "mimeType":"application/pdf","fileSize":4606}
   -> 201 Created  {"ID":"<uuid>", "status":"Uploaded", ...}

2) PUT /odata/v4/policy/Documents(<uuid>)/content                     (binary file)
   Content-Type: application/pdf
   <file bytes>
   -> 204 No Content
```

The file is sent as an OData media stream. `@Core.MediaType: mimeType` on the `content` element
makes CAP stream the request body straight into the `content` column.

### 5.2 What the server does (`srv/policy-service.js`)

| Event | Handler logic |
|---|---|
| `before CREATE` | Trims the title. Derives the MIME type from the extension or MIME type: `pdf`, `docx`, `txt`, `md`; anything else is rejected with **400** "Unsupported file type". Sets the category to "General" if it is empty. The annotations also check the input: `title` must not be empty (`@mandatory` + `@assert.format`), and `fileSize` must be between 1 and 20 MB (`@assert.range`) |
| `before UPDATE` (file upload) | Rejects with **404** (document not found), **409** (document is being processed), **413** (Content-Length over 20 MB) or **415** (unsupported Content-Type) |
| `after UPDATE` (file upload) | Sets `status = Processing` and `statusMessage = "Queued for processing"`. Registers `req.on('succeeded', () => scheduleIngestion(ID))`, so **processing starts only after the upload transaction has been committed** |
| action `reprocess` | Rejects with 404, 409, or 400 (no file uploaded yet). Otherwise sets Processing and queues the document again after the commit |
| `before DELETE` | Rejects with **409** while the document is processing. Deletes the embeddings first; the chunks are removed automatically by the composition |

### 5.3 Status lifecycle

```
Uploaded ──(file PUT)──> Processing ──> Ready     "Indexed 7 chunks in 3.1 s"
                              │
                              └──────> Failed     statusMessage = reason
Processing messages: "Queued for processing" → "Reading file" → "Extracting text"
                     → "Creating embeddings (32/150)" → "Storing chunks and vectors"
```

### 5.4 The background pipeline (`srv/lib/ingestion.js`)

- **Queue.** The queue lives in memory. At most **2 documents** are processed at the same time, and a
  document that is already queued is ignored. Each job runs with `cds.spawn({ user: cds.User.privileged })`,
  detached from the HTTP request, so the upload returns immediately.
- **Status updates.** Each update is written in its own small transaction, so the UI sees the progress
  while it polls.

The steps of one job:

1. **Read the file.** `SELECT content`. The database returns a stream, which is converted to a Buffer.
2. **Extract the text** (section 5.5). If fewer than 20 characters come out, the document fails with
   "No extractable text found. Scanned (image-only) PDFs are not supported".
3. **Chunk** the text (section 5.6).
4. **Embed** every chunk (section 5.7). The text sent for each chunk is
   `title + "\n" + section heading + "\n" + chunk text`. Adding the title and heading gives the vector
   context; for example, a sentence about "limits" becomes clearly a *hotel* limit.
   The progress message is updated at most every 1.5 s.
5. **Store everything in one transaction**, so it is all or nothing:
   - delete the old embeddings and chunks (relevant when re-processing)
   - insert the chunks
   - insert the vectors
   - set the document to `Ready` with `chunkCount`, `pageCount`, `charCount` and `processedAt`
6. **On any error**, set `status = Failed`, with `statusMessage` = the error message.

**On server start**, documents that are still `Processing` (because the app restarted during
processing) are queued again automatically (`resumeInterruptedIngestions`).

### 5.5 Text extraction (`srv/lib/text-extractor.js`)

| Format | Library | Result |
|---|---|---|
| PDF | `pdf-parse` v2 (uses pdf.js) | Text **per page**; the page numbers are kept for citations |
| DOCX | `mammoth` (`extractRawText`) | One text block (DOCX has no fixed pages) |
| TXT | – | UTF-8, with the byte-order mark removed |
| MD | – | UTF-8, with Markdown syntax removed: links and images become their text, emphasis and code markers are dropped, tables become "a – b – c", list markers become "•". Headings (`#`) are kept for section detection |

The type is determined from the file extension, or else from the MIME type.

### 5.6 Chunking – exact rules (`srv/lib/chunker.js`)

**Why about 900 characters?** The embedding model (all-MiniLM style, 384 dimensions) reads at most
about 256 tokens, roughly 1,000 characters. Longer input would be cut off, and smaller passages make
search results more precise.

1. **Cleaning.** Whitespace is normalized. Words hyphenated across a line break are joined
   (`reimburse-\nment` becomes `reimbursement`). PDF page markers are removed: "-- 1 of 3 --",
   "Page 2 of 5", "Page 2", and bare page numbers.
2. **Heading detection.** A line is a section heading if it is one of the following:
   - a Markdown heading (`# ...`)
   - a numbered heading such as `3.2 Travel` or `Section 4 Expenses` (at most 12 words, and no sentence inside it)
   - an ALL CAPS line (at most 10 words)
   - a short Title Case line (at most 8 words, at least 60 % of the words capitalized) followed by a longer line

   Lines ending in `. , ; :` are never headings.
3. **Paragraphs.** PDF text arrives as hard-wrapped lines, which are joined back into paragraphs.
   Bullets (`•`, `-`, `*`, `1.`, `a)`) start a new item.
4. **Sentences.** Text is split at `.`, `!` or `?` followed by a capital letter or digit. Abbreviations
   (`e.g.`, `i.e.`, `No.`, `Mr.`, ...), decimals (`0.58`) and enumerators (`1. Purpose`) are protected
   from splitting.
5. **Packing.** Sentences are added to the current chunk until the next one would exceed
   **900 characters**. A new section heading starts a new chunk if the current chunk already holds
   at least **350 characters**. A single sentence longer than 900 characters is split at a word boundary.
6. **Overlap.** The last sentences of a chunk (up to **160 characters**) are repeated at the start of
   the next chunk, so a fact that spans the border can still be found. This does not happen across
   sections.
7. **Stored per chunk:** `chunkIndex`, `pageFrom`, `pageTo`, `heading` (the section where the chunk starts),
   `text` and `charCount`.

Results for the sample documents: Leave-Policy.md gives 5 chunks, the 3-page Travel PDF 7 chunks,
and the DOCX 5 chunks.

### 5.7 The embedding API (`srv/lib/embedding-client.js`)

**API contract** (Basic authentication):

```
POST <url>   {"text": "hello world"}        -> {"dimensions":384, "embedding":[...384 numbers]}
POST <url>   {"texts": ["a", "b", ...]}     -> {"dimensions":384, "count":n, "embeddings":[[...],[...]]}
             at most 64 texts per call (more: 413); wrong password: 401; empty text: 400
```

- **Normalized vectors.** The vectors have length 1 (L2-normalized), so the cosine similarity of two
  vectors equals their dot product.
- **Batching.** The client sends **batches of 32 texts**, **3 batches in parallel**. Input is
  whitespace-collapsed and cut to 4,000 characters.
- **Robustness.**
  - Timeout: 60 s.
  - Retries: **4 attempts**, waiting 0.5 s, 1 s and 2 s between them. Retried cases: network errors,
    timeouts, 5xx, 408, 429, and a 200 response with an invalid body.
  - A batch that fails with 413 or 502 is split into two halves and retried.
  - Every vector is checked: exactly 384 finite numbers.
- **Credentials**, in this order:
  1. `cds.env.requires['embedding-api'].credentials`. On Cloud Foundry, CAP fills these automatically
     from the bound user-provided service **`policy-embedding-api`**, configured as
     `vcap: { name: 'policy-embedding-api' }` in `package.json`.
  2. Environment variables `EMBEDDING_API_URL`, `EMBEDDING_API_USER`, `EMBEDDING_API_PASSWORD`.
     Locally, CAP loads them from `.env` in the development profile.
- **Health.** `ping()` embeds a short text, and the result is cached for 60 s. The `status()` function
  shows it.

---

## 6. The vector store (pgvector)

### 6.1 Why the embedding table is created at runtime

The `ChunkEmbeddings` entity is annotated `@cds.persistence.exists`, so `cds deploy` does **not**
create it. `srv/lib/vector-store.js` creates it when the server starts. The reason: a `vector(384)`
column can only exist if the **pgvector** extension is enabled on the PostgreSQL instance. If the
deployer created the column, the whole deployment would fail on an instance without pgvector.
Creating the table at runtime allows two things:

- a **graceful fallback** when pgvector is not available, and
- an **automatic migration** once pgvector is enabled later.

> The npm package `pgvector` is deliberately **not** installed. When it is present,
> `@cap-js/postgres` calls `pgvector.registerTypes()` on every new connection, and that call throws
> when the extension is missing, which would break *all* database access. Vectors are therefore sent
> as text (`'[0.1,0.2,...]'`), which pgvector accepts as input.

### 6.2 The three modes

| Database | Embedding column | Similarity search | Index |
|---|---|---|---|
| PostgreSQL **with** pgvector | `vector(384)` | In SQL with the `<=>` operator | **HNSW** (`vector_cosine_ops`) |
| PostgreSQL **without** pgvector | `TEXT` (JSON array) | In Node.js | – |
| SQLite (local development) | `TEXT` (JSON array) | In Node.js | – |

The header button of the UI and `GET /odata/v4/agent/status()` show the active mode.

### 6.3 Start-up sequence on PostgreSQL

```
1. SELECT extversion FROM pg_extension WHERE extname = 'vector'
2. not installed?  ->  try CREATE EXTENSION IF NOT EXISTS vector     (works only if the DB user may)
3. SELECT udt_name FROM information_schema.columns ... column 'embedding'
4. no table               -> CREATE TABLE policy_agent_ChunkEmbeddings (
                               chunk_ID VARCHAR(36) PRIMARY KEY, document_ID VARCHAR(36) NOT NULL,
                               embedding vector(384) | TEXT  NOT NULL)
   TEXT column + pgvector -> ALTER TABLE ... ALTER COLUMN embedding TYPE vector(384)
                               USING embedding::vector(384)              (migration keeps all data)
5. CREATE INDEX ... (document_ID)
   pgvector: CREATE INDEX ... USING hnsw (embedding vector_cosine_ops)   (if HNSW is unavailable:
                                                                           exact search, still correct)
```

Each statement runs in its own transaction, because in PostgreSQL a failed statement aborts the whole
transaction.

### 6.4 Similarity search in pgvector mode

```sql
SELECT e.chunk_ID AS "chunkId", ..., c.text, d.title,
       1 - (e.embedding <=> $1::vector) AS "score"          -- <=> = cosine distance
  FROM policy_agent_ChunkEmbeddings e
  JOIN policy_agent_DocumentChunks c ON c.ID = e.chunk_ID
  JOIN policy_agent_Documents      d ON d.ID = e.document_ID
 WHERE d.status = 'Ready'                                   -- (optional: AND e.document_ID = ANY($3))
 ORDER BY e.embedding <=> $1::vector                        -- uses the HNSW index
 LIMIT $2
```

`$1` is the question vector in pgvector's text format, `'[0.0123,-0.0456,...]'`.
The similarity is `1 − cosine distance`, a value from −1 to 1; related texts typically score 0.3–0.8.

### 6.5 In-app mode (SQLite / PostgreSQL without pgvector)

The app loads `(chunk_ID, embedding)` for all chunks of Ready documents, computes the dot product of
each with the question vector in Node.js, keeps the top K, and then loads their texts and document
data with CQL. This was checked against real PostgreSQL with pgvector 0.8.7: both modes return the same
scores to 5 decimal places.

---

## 7. Flow 2 – Answering a question

```
POST /odata/v4/agent/ask  {"question": "...", "sessionId": "<optional>"}
 └─ AgentService.on('ask')                                   srv/agent-service.js
     ├─ load own ChatSession (or create one), last 6 messages (history)
     ├─ PolicyAgent.run()                                    srv/agent/policy-agent.js
     │    1. plan                intent detection
     │    2. rewrite_follow_up   only for follow-up questions
     │    3. embed_query         question -> vector[384]         (embedding API)
     │    4. hybrid_search       vector + keyword relevance       (tools.js)
     │    5. rerank_and_compose  sentence ranking -> quoted answer (answer-composer.js)
     ├─ store user message + agent message (sources + steps as JSON) in ChatMessages
     └─ return AgentAnswer {answer, confidence, intent, sources[], steps[], sessionId}
```

### 7.1 Planner – intent detection

These are rule-based checks (regular expressions), tried in this order:

| Intent | Examples | What happens |
|---|---|---|
| greeting | "hi", "hello", "good morning" | Returns a short introduction with example questions |
| thanks | "thanks", "ok", "great" | Short reply |
| help | "help", "what can you do", "who are you" | Explains the capabilities |
| list | "list documents", "which policies do you have", "how many documents" | Tool `list_policies` |
| summarize | contains summarize / summary / overview / key points / main points / tl;dr / gist | Tool `summarize_policy` ([chapter 8](#8-summaries-and-the-document-list)) |
| question | everything else | Steps 2–5 below |

### 7.2 Follow-up questions (`rewrite_follow_up`)

A question counts as a **follow-up** if it has at most 8 words and either:

- starts with *and / what about / how about / what if / also / same for / in case of / or*, or
- contains *it / that / this / they / them / those / these* and has at most 2 meaningful words.

It is then rewritten into a complete question. The decisions are based on **word embeddings**:
each word is embedded separately, and the cosine similarity between words is compared with the
threshold **0.4**.

| Mode | Rule | Example (previous question → follow-up → interpretation) |
|---|---|---|
| substitute | A new word replaces the most similar word of the previous question (similarity ≥ 0.4) | "What is the hotel limit for international trips?" → "And for domestic trips?" → "What is the hotel limit for **domestic** trips?" (domestic ~ international: 0.46) |
| refine | The follow-up shares a word with the previous question; the new words are inserted before it | "How many days of annual leave do employees get?" → "What about part-time employees?" → "… do **part-time** employees get?" |
| topic / scope | No similar word (for example parental ~ sick = 0.20), so it is unclear whether the subject changed or a condition was added. **Both** interpretations are searched, and the one with the higher best relevance wins | "How many sick days do I get?" → "And for parental leave?" → "How many parental leave do I get?" (topic). "What is the per diem for meals?" → "And for international trips?" → "What is the per diem for meals, for international trips?" (scope) |
| context | Pronoun follow-up ("Does that apply to everyone?") | The previous question and the follow-up are searched together |

Except in context mode, the answer starts with `Interpreted as: "…"`, so the user can see how the
question was understood.

### 7.3 Hybrid search (`hybrid_search`, `srv/agent/tools.js`)

Two searches run in parallel. Their results are merged into one relevance score.

**a) Vector search.** The top `max(K, 8)` passages by cosine similarity (chapter 6), where K = 6.

**b) Keyword search** (`srv/lib/lexical-index.js`), which also returns the top `max(K, 8)` passages:

- **Index.** An in-memory index of all chunks of Ready documents, built from title + heading + text.
  It is rebuilt automatically whenever the number of documents or their latest change time changes.
- **Tokens.** Lower-case words without stop words ("the", "how", "do", ...), lightly stemmed:
  plural `s`, `-ed`, `-ing`, and `-ies` → `y`.
- **Ranking.** BM25 with k1 = 1.2 and b = 0.75.
- **Word families.**
  - an exact match counts **1.0**
  - a shared prefix of at least 6 characters covering at least 60 % of the shorter word counts **0.8**
    (alcohol ~ alcoholic, reimburse ~ reimbursable)
  - a prefix plus at most 3 extra characters counts **0.8** (meal ~ meals)
- **Keyword score** (0..1). The share of the question's keywords that occur in the passage, weighted by
  how rare each word is (IDF). Words that occur nowhere in the documents ("capital", "France") still
  count, so off-topic questions get a low score.

**c) Merge.** The union of both result lists is formed:

- Passages found only by keyword search get their vector score computed afterwards (`scoreChunks`).
- Passages found only by vector search get their keyword score computed afterwards.

Then:

```
relevance = 0.7 × vectorScore + 0.3 × keywordScore         -> sorted, top 6 passages
```

**Worked example** (real output). For "What is the hotel limit for international trips?", the keywords
are [hotel, limit, international, trip], and the best passage scores
vector 0.644 and keywords 0.8321, so relevance = 0.7 × 0.644 + 0.3 × 0.8321 = **0.7004**.

**Why hybrid?** A small embedding model sometimes misses exact terms. "When do I need a medical
certificate?" scored only about 0.19 by vector against the passage *containing* "A medical certificate is
required…". With a keyword score of 1.0, the relevance rises to about 0.44 and the question is answered correctly.

### 7.4 Answer composition (`rerank_and_compose`, `srv/agent/answer-composer.js`)

1. **Not found.** If the best relevance is below **0.25**, the agent answers "I couldn't find a passage…"
   with confidence `none`.
2. **Passages used.** Passages below 0.20 relevance are dropped. Of the rest, the top 3 are kept plus any
   within 0.04 of the best, only those with at least 60 % of the best relevance, and **at most 4**.
3. **Candidate sentences.** The passages are split into sentences:
   - Section headings are skipped as answers, but remembered as the sentence's *section*.
   - Only sentences of 20–700 characters are kept.
   - Duplicates caused by the chunk overlap are removed.
   - At most 64 candidates are kept.
4. **Scoring.** All candidate sentences are embedded in **one batch call**, then each sentence is scored:

   ```
   sem   = cosine(question vector, sentence vector)
   lex   = IDF-weighted keyword overlap with the question (word families as above)
   score = 0.6 × sem + 0.3 × lex + 0.1 × relevance of its passage
           + 0.03 if the question asks for a quantity ("how many/much/long", "limit", "rate", ...)
                  and the sentence contains a number
   ```

   If the batch embedding fails, the formula becomes `score = 0.6 × lex + 0.4 × passage relevance`.
5. **Selection.** The best sentence is always chosen. Up to 2 more are added (**at most 3 in total**) if
   they score at least `best − 0.05` (same document) or `best − 0.025` (another document), and more
   than 0.3. If a chosen sentence ends with ":" (it introduces a list), up to 4 following items are added.
6. **Formatting.**
   - Sentences are grouped by document, best document first, in document order.
   - Each group starts with `According to "<title>", <page>, <section>:`. The page and section are only
     shown when all quoted sentences share them.
   - Every sentence becomes a bullet with a citation `[n]`, the rank of its source passage.
   - The answer is limited to about 900 characters.

**Confidence**

| Level | Rule |
|---|---|
| high | best relevance ≥ 0.50, or best sentence similarity ≥ 0.62 |
| medium | best relevance ≥ 0.36, or best sentence similarity ≥ 0.48 |
| low | otherwise. The answer starts with "I'm not completely sure – this is the closest match…" |
| none | best relevance < 0.25 (not found), or not a question (greeting, help) |

### 7.5 Example response (real output, shortened)

```json
{
  "sessionId": "ce74c7d0-…",
  "question": "What is the hotel limit for international trips?",
  "answer": "According to \"Travel and Expense Policy\", p. 1, 3. Hotels and Accommodation:\n• The maximum hotel rate is 200 USD per night for domestic travel and 250 USD per night for international travel. [1]",
  "confidence": "high",
  "intent": "question",
  "sources": [
    { "rank": 1, "title": "Travel and Expense Policy", "fileName": "Travel-and-Expense-Policy.pdf",
      "pageFrom": 1, "pageTo": 1, "heading": "2. Air Travel",
      "score": 0.7004, "vectorScore": 0.644, "keywordScore": 0.8321, "text": "2. Air Travel\nEconomy class must be booked…" }
  ],
  "steps": [
    { "step": 1, "tool": "plan",               "output": "intent: question" },
    { "step": 2, "tool": "embed_query",        "output": "1 x vector[384]", "durationMs": 1784 },
    { "step": 3, "tool": "hybrid_search",      "output": "#1 Travel and Expense Policy p. 1 (relevance 0.7004 = vector 0.644 + keywords 0.8321); …" },
    { "step": 4, "tool": "rerank_and_compose", "output": "confidence high; {\"candidates\":19,\"semantic\":true,\"bestRelevance\":0.7,\"bestSentenceScore\":0.736,\"chosen\":1}" }
  ]
}
```

The quoted sentence comes from section *3. Hotels and Accommodation*, while the passage's `heading` is
*2. Air Travel*. The passage starts in section 2 and continues into section 3, and the answer composer
tracks the section of each individual sentence.

The `steps` are the **agent trace**: every tool call with its input, output and duration. The UI shows
them under "Agent steps".

---

## 8. Summaries and the document list

**Choosing the document to summarize**, in this order:

1. Keyword overlap between the question and title / category / file name, if it is at least 0.34.
2. If only one document is Ready, that one.
3. The document of the best search hit, if its relevance is at least 0.3.
4. Otherwise the agent asks which document is meant.

**`summarize_policy`** (`tools.js`):

1. The **centroid** (average) of all chunk vectors of the document represents "what the document is about".
2. **MMR** (Maximal Marginal Relevance) picks up to 5 passages that are central but not redundant:
   `0.6 × similarity to centroid − 0.4 × max similarity to the passages already picked`.
3. From each picked passage, the sentence closest to the centroid becomes a **key point**: 40–400
   characters, not a heading, all candidates embedded in one batch call. Key points keep document order
   and show their page.
4. **Overview:** title, category, number of pages and passages, description, and the list of all section
   headings.

**`list_policies`** returns all documents with category, page count and status.

---

## 9. MCP server

The **Model Context Protocol** lets AI assistants discover and call tools. The plugin
**`@gavdi/cap-mcp`** reads the `@mcp` annotations when the server starts and registers the endpoint
**`/mcp`** (Streamable HTTP) on CAP's Express app, plus `/mcp/health`.

| MCP item | Generated from | CAP target |
|---|---|---|
| tool `ask_policy_agent` | `@mcp: {name, description, tool: true}` on action `ask` | `AgentService.ask` |
| tool `search_policies` | `@mcp` on function `searchPolicies` | `AgentService.searchPolicies` |
| tool `list_policies` | `@mcp` on function `listPolicies` | `AgentService.listPolicies` |
| tool `summarize_policy` | `@mcp` on function `summarizePolicy` | `AgentService.summarizePolicy` |
| resource `policy-catalog` | `@mcp: {resource: ['filter','orderby','select','top','skip']}` | `AgentService.PolicyCatalog` (metadata only, no file content) |
| prompt `ask-about-policy` | `@mcp.prompts` on the service | Prompt template with the parameter `question` |
| tool `cap_describe_model` | added by the plugin | Describes the CDS model |

- **Parameters.** Parameters declared `not null` become *required* in the tool's JSON schema.
  `@mcp.hint` becomes the parameter description the AI reads.
- **Execution.** A tool call becomes `service.tx({ user }).send('<function>', args)`. That runs **the
  same handler and the same authorization checks** as the OData call: the MCP user needs
  PolicyReader or PolicyAdmin.
- **Authentication.** With `"cds.mcp.auth": "inherit"`, the plugin uses CAP's authentication: Basic
  authentication with mocked users locally, a JWT on Cloud Foundry. MCP clients on Cloud Foundry use a
  client-credentials token of the XSUAA instance. `xs-security.json` grants that token the
  `PolicyReader` scope (`authorities`). See HOW-TO-RUN.txt, part D.

---

## 10. Security and authorization

| Operation | PolicyReader | PolicyAdmin |
|---|:---:|:---:|
| Read documents and chunks, download files | ✓ | ✓ |
| Upload, re-process, delete documents | – | ✓ |
| `ask`, search, list, summarize, `status`, `me`, MCP tools | ✓ | ✓ |
| Chat history | own only | own only |

- **Annotations.**
  - Service level: `@requires: ['PolicyReader','PolicyAdmin']`.
  - Entity and action level: `@restrict`.
  - Chat history: `@restrict: [{ grant: 'READ', where: 'createdBy = $user' }]`; the `ask` handler also
    checks that a session belongs to the caller.
- **Locally.** CAP mocked authentication with Basic auth: `admin`/`admin` and `reader`/`reader`.
  Other user names are rejected (`"*": false`).
- **Cloud Foundry.**
  - XSUAA authenticates. `xs-security.json` defines the scopes, the role templates and the role collections
    **PolicyAgent_Admin** and **PolicyAgent_Reader**, which are assigned in the BTP cockpit.
  - The approuter handles the login session, forwards the user's JWT (`forwardAuthToken`) and enforces
    CSRF protection. The UI fetches a token with `X-CSRF-Token: Fetch` and sends it on every
    POST, PUT or DELETE.
- **Secrets.**
  - The embedding API credentials are never in the source code: locally they are in `.env` (git-ignored);
    on Cloud Foundry they come from the user-provided service `policy-embedding-api`.
  - The PostgreSQL credentials come from the `postgres-uaa` binding.
  - `status()` reveals the pgvector setup command (instance GUID and database name) to admins only.
- **Background jobs.** Only the ingestion runs as `cds.User.privileged`, because it is detached from the
  user's request.

---

## 11. CAP annotations used

| Annotation | Where | Effect |
|---|---|---|
| `@requires`, `@restrict` | `srv/*.cds` | Role-based access for services, entities, actions and rows |
| `@mandatory` | `Documents.title`, `fileName` | Rejects missing values (400) |
| `@assert.format: '\S'` | `Documents.title` | Rejects titles that are only whitespace |
| `@assert.range: [1, 20971520]` | `Documents.fileSize` | At most 20 MB |
| `@readonly` | status fields, chunks, chat entities | System fields that clients cannot write |
| `@Core.MediaType`, `@Core.IsMediaType`, `@Core.ContentDisposition` | `Documents.content`, `mimeType`, `fileName` | Binary upload and download as an OData media stream |
| `@cds.persistence.exists` | `ChunkEmbeddings` | Table created at runtime (pgvector-dependent column type) |
| `@mcp`, `@mcp.hint`, `@mcp.prompts` | `srv/agent-service.cds` | MCP tools, resource, prompt and parameter descriptions |
| `@UI.*` (LineItem, HeaderInfo, FieldGroup, Facets) | `app/annotations.cds` | Fiori elements preview (CAP start page → Documents → Fiori preview) |
| `@title` | model elements | Labels in OData metadata and the UI |
| `@path` | services | `/odata/v4/policy`, `/odata/v4/agent` |

---

## 12. The SAPUI5 app

- **Technology.** A freestyle app on SAPUI5 **1.148.13** (a long-term maintenance release), loaded
  from the SAP CDN with the `sap_horizon` theme and asynchronous component loading.
- **Structure.**
  - `view/App.view.xml`: header, and the tabs *Ask the Agent* and *Documents*
  - `controller/App.controller.js`: the logic
  - fragments for upload, chunks and status
  - `model/api.js` (HTTP client) and `model/formatter.js`
- **Data access.** Data is fetched with `fetch` into JSON models (`view`, `chat`, `docs`) rather than an
  OData V4 model, which keeps the two-step upload and the action calls simple.
- **`api.js`.** It fetches the CSRF token once, retries once when the server answers
  `403 X-CSRF-Token: Required`, extracts OData error messages, and detects an expired approuter
  session (an HTML response or a failed fetch).
- **Upload.** The two calls described in 5.1. If the second call fails, the document created by the
  first call is deleted again.
- **Polling.** The document list reloads every **2.5 s** while any document is `Processing`.
- **Chat.**
  - Answers are rendered with `sap.m.FormattedText`: `formatter.answerHtml` escapes HTML, turns
    "• " lines into a list and highlights the `[n]` citations.
  - The *Sources* panel shows each passage with its relevance split into vector and keyword parts.
  - *Agent steps* shows the trace.
  - *History* reloads earlier conversations.
- **Status button.** It shows the vector engine ("pgvector" or "in-app vectors"); the popup shows the
  details from `status()`.

---

## 13. API reference

All paths require authentication. "Reader" means PolicyReader or PolicyAdmin.

| Method & path | Role | Purpose |
|---|---|---|
| `POST /odata/v4/policy/Documents` | Admin | Create a document (metadata) |
| `PUT /odata/v4/policy/Documents(<ID>)/content` | Admin | Upload the file; starts indexing |
| `GET /odata/v4/policy/Documents(<ID>)/content` | Reader | Download / open the file |
| `GET /odata/v4/policy/Documents?$select=title,status,…` | Reader | List documents with their status |
| `POST /odata/v4/policy/Documents(<ID>)/PolicyService.reprocess` | Admin | Extract and embed again |
| `DELETE /odata/v4/policy/Documents(<ID>)` | Admin | Delete the document, its chunks and vectors |
| `GET /odata/v4/policy/DocumentChunks?$filter=document_ID eq <ID>` | Reader | The chunks of a document |
| `POST /odata/v4/agent/ask` `{"question","sessionId"}` | Reader | Ask the agent |
| `GET /odata/v4/agent/searchPolicies(query='…',topK=5)` | Reader | Hybrid search, raw passages |
| `GET /odata/v4/agent/listPolicies()` | Reader | Document list |
| `GET /odata/v4/agent/summarizePolicy(documentId=<ID>)` | Reader | Extractive summary |
| `GET /odata/v4/agent/status()` | Reader | Vector engine, embedding API health, counts |
| `GET /odata/v4/agent/me()` | Reader | Current user and roles |
| `GET /odata/v4/agent/PolicyCatalog` | Reader | Document metadata (also an MCP resource) |
| `GET /odata/v4/agent/ChatSessions`, `ChatMessages` | Reader | Own chat history |
| `POST /mcp` | Reader | MCP endpoint (Streamable HTTP) |
| `GET /health` | – | Health check (no authentication) |

`test/requests.http` contains ready-to-run examples.

---

## 14. Configuration and environments

| Setting | Development (`cds watch`) | Production (Cloud Foundry) |
|---|---|---|
| Database | SQLite in memory (`@cap-js/sqlite`, uses `node:sqlite`) | PostgreSQL (`@cap-js/postgres`); the binding is found by the label `postgresql-db` |
| Authentication | `mocked`: admin/admin, reader/reader | `xsuaa` |
| Embedding credentials | `.env` (`EMBEDDING_API_*`) | user-provided service `policy-embedding-api` |
| Vector engine | in-app | pgvector if enabled, otherwise in-app |

Relevant part of `package.json` (`cds` section):

```jsonc
"requires": {
  "auth": { "[development]": { "kind": "mocked", "users": { "admin": {...}, "reader": {...}, "*": false } },
            "[production]":  { "kind": "xsuaa" } },
  "embedding-api": { "vcap": { "name": "policy-embedding-api" } }   // bind credentials by service name
},
"mcp": { "name": "policy-agent-mcp", "auth": "inherit", "instructions": "..." }
```

---

## 15. Cloud Foundry deployment architecture

`mta.yaml`:

| Item | Type | What it does |
|---|---|---|
| `policy-agent-srv` | nodejs module (`gen/srv`) | The CAP service. It also serves the UI, has a health check on `/health`, and is deployed *after* the deployer |
| `policy-agent-postgres-deployer` | nodejs module (`gen/pg`), CF **task** | Runs `cds-deploy` once per deployment: creates and updates tables and views. Schema evolution is `auto`, so changes are additive and keep the data |
| `policy-agent` | approuter module | Login and routing (`xs-app.json`: every path goes to `srv-api` with XSUAA and CSRF protection; the welcome page is `/policy-ui/webapp/index.html`) |
| `policy-agent-auth` | managed service `xsuaa` | Roles and role collections from `xs-security.json` |
| `postgres-uaa` | **existing** service | Your PostgreSQL instance |
| `policy-embedding-api` | **existing** user-provided service | URL and Basic-auth credentials of the embedding API |

**Build** (`mbt build` runs these first):

1. `npm ci`
2. `cds build --production`, which creates `gen/srv` (the service) and `gen/pg` (the deployer)
3. `node scripts/prepare-cf-build.cjs`, which:
   - copies `app/policy-ui` to `gen/srv/app`, where CAP serves static files from `app/`
   - adds the Node.js `engines` (`^22.12 || ^24`, required by CAP 10) to both generated `package.json` files

---

## 16. Tuning parameters

| Parameter | Value | File | Effect |
|---|---|---|---|
| Chunk size / minimum before a new section / overlap | 900 / 350 / 160 characters | `srv/lib/chunker.js` (`DEFAULTS`) | Passage granularity |
| Embedding batch / parallel batches / max per call | 32 / 3 / 64 | `srv/lib/embedding-client.js` | Upload speed |
| Retries / timeout | 4 / 60 s | `srv/lib/embedding-client.js` | Robustness |
| Parallel document jobs | 2 | `srv/lib/ingestion.js` | Load on the embedding API |
| Hybrid weights | 0.7 vector / 0.3 keyword | `srv/agent/tools.js` | Meaning vs. exact terms |
| BM25 k1 / b | 1.2 / 0.75 | `srv/lib/lexical-index.js` | Keyword ranking |
| Passages per question | 6 | `srv/agent/policy-agent.js` (`TOP_K`) | Candidates for the answer |
| Follow-up word substitution | 0.4 | `srv/agent/policy-agent.js` (`SUBSTITUTE`) | Follow-up rewriting |
| "Not found" threshold | 0.25 | `srv/agent/answer-composer.js` (`MIN_RELEVANCE`) | When the agent declines to answer |
| Sentences per answer / answer length | 3 / about 900 characters | `srv/agent/answer-composer.js` | Answer size |
| Sentence score | 0.6 semantic + 0.3 keyword + 0.1 passage | `srv/agent/answer-composer.js` | Sentence ranking |
| Confidence | high ≥ 0.50 / 0.62, medium ≥ 0.36 / 0.48 | `srv/agent/answer-composer.js` | Confidence label |
| Max file size | 20 MB | `srv/policy-service.js` + `@assert.range` | Upload limit |
| UI polling | 2.5 s | `app/policy-ui/webapp/controller/App.controller.js` | Status refresh |

---

## 17. Testing with the sample documents

`test/sample-policies/` contains a Markdown, a PDF (3 pages) and a DOCX policy. These are the
expected answers with the sample documents:

| Question | Expected quoted answer (source) |
|---|---|
| How many days of annual leave do employees get? | 24 working days of paid annual leave (Employee Leave Policy, 2. Annual Leave) |
| When do I need a medical certificate? | Absences of more than two consecutive working days (4. Sick Leave) |
| What is the hotel limit for international trips? | 250 USD per night for international travel (Travel PDF, p. 1, 3. Hotels) |
| → And for domestic trips? | Interpreted as "…hotel limit for domestic trips?": 200 USD per night |
| Is alcohol reimbursed? | Not reimbursable, except approved client entertainment (p. 2) |
| How many days per week can I work from home? | Up to 3 days per week (Remote Work policy) |
| What is the capital of France? | Not found (confidence `none`) |
| Summarize the travel policy | Overview, sections and 5 quoted key points |

---

## 18. Limitations

- **Extractive only.** Answers are quotes. The agent does not rephrase, calculate or combine facts into
  new sentences.
- **English-oriented heuristics.** Stop words, the stemmer, the sentence splitter and the intent rules
  are written for English, and the 384-dimensional embedding model works best with English text.
- **No OCR.** Scanned (image-only) PDFs fail with "No extractable text".
- **Per-instance state.** The keyword index and the ingestion queue live in memory, per app instance.
  This is fine for the single instance configured in `mta.yaml`.
- **In-app vector mode** loads all vectors for every question. That is fine for thousands of chunks;
  enable pgvector for large collections.
- **Local data.** The local SQLite database lives in memory and is emptied when the server restarts.

---

## 19. Project structure

```
app/
  annotations.cds                 Fiori UI annotations (@UI)
  policy-ui/webapp/               SAPUI5 app
    index.html, manifest.json, Component.js
    view/App.view.xml             header, chat tab, documents tab
    view/*.fragment.xml           upload dialog, chunks dialog, status popover
    controller/App.controller.js  UI logic (upload, polling, chat, history)
    model/api.js                  fetch client with CSRF handling
    model/formatter.js            formatters (answer -> HTML, status colours, ...)
    css/style.css, i18n/i18n.properties
db/schema.cds                     data model
srv/
  policy-service.cds / .js        document management
  agent-service.cds / .js         agent API + @mcp annotations
  agent/policy-agent.js           planner, follow-up rewriting, trace
  agent/tools.js                  hybrid search, list, summarize
  agent/answer-composer.js        sentence re-ranking, answer, confidence
  lib/ingestion.js                background indexing pipeline
  lib/text-extractor.js           PDF / DOCX / TXT / MD -> text
  lib/chunker.js                  text -> overlapping passages
  lib/embedding-client.js         embedding API client
  lib/vector-store.js             pgvector / in-app vector store
  lib/lexical-index.js            BM25 keyword index
  lib/text-utils.js               sentences, keywords, vector math
scripts/prepare-cf-build.cjs      Cloud Foundry build step
test/sample-policies/             sample documents
test/requests.http                REST client examples
mta.yaml, xs-security.json        Cloud Foundry deployment, roles
.deploy/app-router/               approuter (xs-app.json, package.json)
.env.example                      template for the local embedding credentials
HOW-TO-RUN.txt                    step-by-step guide (BAS, Cloud Foundry, MCP)
```
