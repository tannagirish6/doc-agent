using PolicyService from '../srv/policy-service';

/*
 * Fiori annotations (OData UI vocabulary) for the document service.
 * Used by SAP Fiori elements, e.g. the "Fiori preview" link on the cds watch start page
 * (http://localhost:4004 -> PolicyService -> Documents -> Fiori preview).
 */
annotate PolicyService.Documents with @(
  UI.HeaderInfo        : {
    TypeName      : 'Policy Document',
    TypeNamePlural: 'Policy Documents',
    Title         : {Value: title},
    Description   : {Value: category}
  },
  UI.SelectionFields   : [
    category,
    status
  ],
  UI.LineItem          : [
    {Value: title},
    {Value: category},
    {Value: fileName},
    {
      Value      : status,
      Criticality: statusCriticality
    },
    {Value: pageCount},
    {Value: chunkCount},
    {Value: modifiedAt}
  ],
  UI.FieldGroup #Main  : {Data: [
    {Value: title},
    {Value: category},
    {Value: description},
    {Value: fileName},
    {Value: mimeType},
    {Value: fileSize}
  ]},
  UI.FieldGroup #Index : {Data: [
    {
      Value      : status,
      Criticality: statusCriticality
    },
    {Value: statusMessage},
    {Value: pageCount},
    {Value: chunkCount},
    {Value: charCount},
    {Value: processedAt}
  ]},
  UI.Facets            : [
    {
      $Type : 'UI.ReferenceFacet',
      Label : 'Document',
      Target: '@UI.FieldGroup#Main'
    },
    {
      $Type : 'UI.ReferenceFacet',
      Label : 'Vector Index',
      Target: '@UI.FieldGroup#Index'
    },
    {
      $Type : 'UI.ReferenceFacet',
      Label : 'Chunks',
      Target: 'chunks/@UI.LineItem'
    }
  ]
);

annotate PolicyService.DocumentChunks with @(UI.LineItem: [
  {Value: chunkIndex},
  {Value: pageFrom},
  {Value: heading},
  {Value: charCount},
  {Value: text}
]);
