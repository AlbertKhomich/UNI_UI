export class InvalidSparqlIri extends Error {
  constructor() {
    super("Invalid RDF resource identifier.");
  }
}

export function sparqlIri(value: string): string {
  // SPARQL IRIREF excludes whitespace, control characters and these delimiters.
  if (!/^https?:\/\//i.test(value) || /[\s<>"{}|^`\\]/u.test(value) ||
      Array.from(value).some(char => char.charCodeAt(0) < 32) || !URL.canParse(value)) {
    throw new InvalidSparqlIri();
  }
  return `<${value}>`;
}
