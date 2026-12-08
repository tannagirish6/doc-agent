using {policy.agent as db} from '../db/schema';

/**
 * The Policy Agent.
 *
 * Answers questions about the uploaded policy documents:
 *   question -> embedding (Vercel embed API) -> vector search in PostgreSQL (pgvector)
 *            -> sentence re-ranking -> extractive answer with cited sources.
 * No LLM is used: every sentence of an answer is quoted from a policy document.
 *
 * Every function below is ALSO published as an MCP tool (Model Context Protocol)
 * through the @mcp annotations (plugin: @gavdi/cap-mcp, endpoint: /mcp),
 * so AI assistants (Claude, Copilot, Joule, ...) can use the agent as a tool.
 */
@path        : 'agent'
@requires    : [
  'PolicyReader',
  'PolicyAdmin'
]
@mcp.prompts : [{
  name       : 'ask-about-policy',
  title      : 'Ask about a company policy',
  description: 'Answer a question strictly based on the uploaded company policy documents',
  template   : 'Use the ask_policy_agent tool to answer the following question strictly from our company policy documents. Quote the relevant passages and cite document titles and pages. Question: {{question}}',
  role       : 'user',
  inputs     : [{
    key : 'question',
    type: 'String'
  }]
}]
service AgentService {

  type Source {
    rank       : Integer;
    documentId : UUID;
    title      : String;
    fileName   : String;
    category   : String;
    chunkId    : UUID;
    chunkIndex : Integer;
    pageFrom   : Integer;
    pageTo     : Integer;
    heading      : String;
    /** hybrid relevance = 0.7 * vectorScore + 0.3 * keywordScore */
    score        : Double;
    /** cosine similarity of the embeddings (pgvector / in-app) */
    vectorScore  : Double;
    /** share of the question keywords found in the passage (BM25 index) */
    keywordScore : Double;
    text         : LargeString;
  }

  type AgentStep {
    step       : Integer;
    tool       : String;
    input      : LargeString;
    output     : LargeString;
    durationMs : Integer;
  }

  type AgentAnswer {
    sessionId  : UUID;
    messageId  : UUID;
    question   : LargeString;
    answer     : LargeString;
    /** high | medium | low | none */
    confidence : String;
    /** question | list | summarize | greeting | help */
    intent     : String;
    sources    : many Source;
    steps      : many AgentStep;
  }

  type PolicyInfo {
    ID         : UUID;
    title      : String;
    category   : String;
    description: String;
    fileName   : String;
    status     : String;
    pageCount  : Integer;
    chunkCount : Integer;
    modifiedAt : Timestamp;
  }

  type PolicySummary {
    documentId : UUID;
    title      : String;
    overview   : LargeString;
    keyPoints  : many LargeString;
    sections   : many String;
  }

  type AgentStatus {
    database              : String;
    vectorEngine          : String;
    vectorIndex           : String;
    pgvectorVersion       : String;
    embeddingDimensions   : Integer;
    embeddingApiConfigured: Boolean;
    embeddingApiReachable : Boolean;
    embeddingApiLatencyMs : Integer;
    documents             : Integer;
    readyDocuments        : Integer;
    processingDocuments   : Integer;
    failedDocuments       : Integer;
    chunks                : Integer;
    hint                  : LargeString;
    /** Cloud Foundry only, admins only: command that enables pgvector on the bound PostgreSQL instance */
    pgvectorSetupCommand  : LargeString;
  }

  type UserInfo {
    id       : String;
    isAdmin  : Boolean;
    isReader : Boolean;
  }

  // ------------------------------------------------------------------ agent
  @mcp: {
    name       : 'ask_policy_agent',
    description: 'Ask the policy agent a natural-language question about the company policies. Returns an answer quoted from the policy documents, a confidence level (high/medium/low/none) and the cited source passages with document title and page.',
    tool       : true
  }
  action   ask(
    question  : String(2000) not null @mcp.hint: 'The question, e.g. "How many days of annual leave do I get?"',
    sessionId : UUID                  @mcp.hint: 'Optional: chat session ID returned by a previous call, to ask follow-up questions'
  )                                    returns AgentAnswer;

  // ------------------------------------------------------------------ tools
  @mcp: {
    name       : 'search_policies',
    description: 'Semantic (vector) search over all policy document passages. Returns the most similar passages with similarity score (0..1), document title and page. Use it to find raw evidence.',
    tool       : true
  }
  function searchPolicies(
    query : String(2000) not null @mcp.hint: 'What to search for, in natural language',
    topK  : Integer               @mcp.hint: 'Number of passages to return (1-20, default 5)'
  )                                    returns many Source;

  @mcp: {
    name       : 'list_policies',
    description: 'List all uploaded policy documents with title, category, status and size.',
    tool       : true
  }
  function listPolicies()              returns many PolicyInfo;

  @mcp: {
    name       : 'summarize_policy',
    description: 'Extractive summary of one policy document: overview, key points (quoted sentences) and section headings. Get the documentId from list_policies.',
    tool       : true
  }
  function summarizePolicy(
    documentId : UUID not null @mcp.hint: 'ID of the document (see list_policies)'
  )                                    returns PolicySummary;

  /** Technical status: vector engine (pgvector / in-app), document counts, embedding API health */
  function status()                    returns AgentStatus;

  /** Who am I and which roles do I have (used by the UI) */
  function me()                        returns UserInfo;

  // ------------------------------------------------------------------ data
  /** Metadata-only view of the documents (no file content) - also an MCP resource */
  @readonly
  @mcp: {
    name       : 'policy-catalog',
    description: 'Catalog of uploaded policy documents (metadata only, no file content)',
    resource   : [
      'filter',
      'orderby',
      'select',
      'top',
      'skip'
    ]
  }
  entity PolicyCatalog as
    projection on db.Documents {
      ID,
      title,
      category,
      description,
      fileName,
      mimeType,
      fileSize,
      status,
      pageCount,
      chunkCount,
      processedAt,
      modifiedAt
    };

  /** Chat history of the current user (persisted in PostgreSQL) */
  @readonly
  @restrict: [{
    grant: 'READ',
    where: 'createdBy = $user'
  }]
  entity ChatSessions  as projection on db.ChatSessions;

  @readonly
  @restrict: [{
    grant: 'READ',
    where: 'createdBy = $user'
  }]
  entity ChatMessages  as projection on db.ChatMessages;
}
