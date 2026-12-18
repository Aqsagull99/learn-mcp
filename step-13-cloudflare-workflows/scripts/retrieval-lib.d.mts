// Types for retrieval-lib.mjs, so the Worker and the tests can use the same code as the scripts.
export const DIMENSIONS: 1024;
export const REAL_MODEL: "@cf/baai/bge-m3";
export const TEST_MODEL: "test-lexicon-v1";
export function checkVectors(vectors: unknown, expectedCount: number): number[][];
export function toVectorLiteral(vector: number[]): string;
export function testEmbed(text: string): number[];
export const LIMITS: { maxDocumentChars: number; maxRules: number; maxRuleChars: number; maxTitleChars: number };
export interface Passage {
  /** The line in the document, counting from 1, with the title and blank lines. */
  line: number;
  content: string;
}
export function splitDocument(text: string): { title: string; passages: Passage[] };
export const DOCUMENT_ID: RegExp;
export const THRESHOLDS: Record<string, number>;
export interface ScoredRow {
  document_id: string;
  line: number;
  similarity: number;
}
export function keepAbove<T extends { similarity: number }>(rows: T[], threshold: number): { abstained: boolean; passages: T[] };
export interface RetrievalQuestion {
  id: string;
  set: string;
  question: string;
  expected: "abstain" | { document_id: string; line: number }[];
  /** When and why a question was added after the first set. */
  added?: string;
}
export interface RetrievalScore {
  found: number;
  answerable: number;
  abstained: number;
  offTopic: number;
  results: { id: string; kind: "answerable" | "off-topic"; ok: boolean }[];
}
export function scoreRetrieval(
  questions: RetrievalQuestion[],
  answers: Record<string, { abstained: boolean; passages: { document_id: string; line: number }[] }>,
): RetrievalScore;
export interface ProductRow {
  product_id: number;
  name: string;
  description: string | null;
  list_price: number;
}
export interface FusedProduct extends ProductRow {
  similarity: number | null;
  matched_by: ("meaning" | "words")[];
}
export function fuseProducts(
  meaningRows: (ProductRow & { similarity: number })[],
  wordRows: ProductRow[],
  threshold: number,
  limit: number,
): { abstained: boolean; products: FusedProduct[] };
export const PRODUCT_THRESHOLDS: Record<string, number>;
