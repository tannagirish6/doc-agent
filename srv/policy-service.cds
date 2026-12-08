using {policy.agent as db} from '../db/schema';

/**
 * Document management for policy documents.
 *  - PolicyAdmin : upload / delete / re-process documents
 *  - PolicyReader: read documents and their chunks
 *
 * Upload = 2 calls (handled by the UI):
 *   1. POST /odata/v4/policy/Documents            { title, category, description, fileName, mimeType, fileSize }
 *   2. PUT  /odata/v4/policy/Documents(<ID>)/content   (binary body, Content-Type = mimeType)
 * After step 2 the server extracts the text, splits it into chunks, embeds every chunk
 * and stores the vectors in PostgreSQL (pgvector) - asynchronously, see srv/lib/ingestion.js
 */
@path    : 'policy'
@requires: [
  'PolicyReader',
  'PolicyAdmin'
]
service PolicyService {

  @restrict: [
    {
      grant: 'READ',
      to   : [
        'PolicyReader',
        'PolicyAdmin'
      ]
    },
    {
      grant: [
        'CREATE',
        'UPDATE',
        'DELETE',
        'reprocess'
      ],
      to   : 'PolicyAdmin'
    }
  ]
  entity Documents      as
    projection on db.Documents {
      *,
      // UI criticality: 3 = green, 2 = orange, 1 = red, 0 = neutral
      case status
        when 'Ready'      then 3
        when 'Processing' then 2
        when 'Failed'     then 1
        else 0
      end as statusCriticality : Integer @title: 'Status Criticality'
    }
    actions {
      /** Re-run text extraction, chunking and embedding for this document */
      @title: 'Re-process'
      action reprocess() returns Documents;
    };

  @readonly
  @restrict: [{
    grant: 'READ',
    to   : [
      'PolicyReader',
      'PolicyAdmin'
    ]
  }]
  entity DocumentChunks as projection on db.DocumentChunks;
}

// ---------------------------------------------------------------------------
// Input validation & read-only system fields (CAP annotations)
// ---------------------------------------------------------------------------
annotate PolicyService.Documents with {
  title         @mandatory  @assert.format: '\S'; // not only whitespace
  fileName      @mandatory;
  fileSize      @assert.range: [
    1,
    20971520 // 20 MB
  ];
  status        @readonly;
  statusMessage @readonly;
  pageCount     @readonly;
  chunkCount    @readonly;
  charCount     @readonly;
  processedAt   @readonly;
};
