namespace policy.agent;

using {
  cuid,
  managed
} from '@sap/cds/common';

/** Lifecycle of an uploaded policy document */
type DocumentStatus : String(20) enum {
  Uploaded;   // metadata created, file not yet received
  Processing; // text extraction + embedding running in background
  Ready;      // chunks + vectors stored, searchable
  Failed;     // see statusMessage
}

type MessageRole    : String(10) enum {
  user;
  agent;
}

/**
 * A policy document uploaded by a PolicyAdmin.
 * The binary file is stored in `content` (streamed via OData media handling).
 */
@title: 'Policy Documents'
entity Documents : cuid, managed {
  @title: 'Title'
  @mandatory
  title         : String(255);

  @title: 'Category'
  category      : String(100);

  @title: 'Description'
  description   : String(1000);

  @title: 'File Name'
  fileName      : String(255);

  @title: 'MIME Type'
  @Core.IsMediaType
  mimeType      : String(150);

  @title: 'File Size (bytes)'
  fileSize      : Integer;

  @title: 'File'
  @Core.MediaType                  : mimeType
  @Core.ContentDisposition.Filename: fileName
  @Core.ContentDisposition.Type    : 'inline'
  content       : LargeBinary;

  @title: 'Status'
  status        : DocumentStatus default 'Uploaded';

  @title: 'Status Details'
  statusMessage : String(1000);

  @title: 'Pages'
  pageCount     : Integer;

  @title: 'Chunks'
  chunkCount    : Integer default 0;

  @title: 'Characters'
  charCount     : Integer;

  @title: 'Indexed At'
  processedAt   : Timestamp;

  chunks        : Composition of many DocumentChunks
                    on chunks.document = $self;
}

/**
 * A text passage (~900 characters, overlapping) of a policy document.
 * Each chunk has exactly one embedding row in ChunkEmbeddings.
 */
@title: 'Document Chunks'
entity DocumentChunks : cuid {
  document   : Association to Documents;

  @title: 'Chunk #'
  chunkIndex : Integer;

  @title: 'From Page'
  pageFrom   : Integer;

  @title: 'To Page'
  pageTo     : Integer;

  @title: 'Section Heading'
  heading    : String(500);

  @title: 'Text'
  text       : LargeString;

  @title: 'Characters'
  charCount  : Integer;
}

/**
 * 384-dimensional sentence embeddings of the chunks (one row per chunk).
 *
 * NOTE: @cds.persistence.exists -> `cds deploy` does NOT create this table.
 * srv/lib/vector-store.js creates it at server start-up, because the column
 * type depends on the database:
 *   - PostgreSQL + pgvector extension : embedding vector(384) + HNSW cosine index
 *   - PostgreSQL without pgvector     : embedding TEXT (JSON) -> cosine computed in Node.js
 *   - SQLite (local development)      : embedding TEXT (JSON) -> cosine computed in Node.js
 * When pgvector gets enabled later, the TEXT column is migrated to vector(384) on next start.
 */
@cds.persistence.exists
entity ChunkEmbeddings {
  key chunk     : Association to DocumentChunks;
      document  : Association to Documents;
      embedding : Vector(384);
}

/** A conversation between a user and the policy agent */
@title: 'Chat Sessions'
entity ChatSessions : cuid, managed {
  @title: 'Title'
  title    : String(255);
  messages : Composition of many ChatMessages
               on messages.session = $self;
}

@title: 'Chat Messages'
entity ChatMessages : cuid, managed {
  session    : Association to ChatSessions;
  /** position of the message within its session (1, 2, 3, ...) */
  seq        : Integer;
  role       : MessageRole;
  text       : LargeString;
  /** high | medium | low | none (agent messages only) */
  confidence : String(10);
  /** what the agent decided to do: question | list | summarize | greeting | help */
  intent     : String(20);
  /** JSON array of cited sources */
  sources    : LargeString;
  /** JSON array of agent tool steps (trace) */
  steps      : LargeString;
}
