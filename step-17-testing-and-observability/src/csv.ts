/**
 * A small CSV reader for bulk_import_orders (step 12). It follows the common
 * rules (RFC 4180): fields are separated by commas, a field in double quotes
 * may hold commas and new lines, and "" inside quotes is one quote character.
 * Lines may end in \n or \r\n, and a byte order mark at the start (which Excel
 * adds) is ignored.
 *
 * It returns each record with the spreadsheet row it started on (the header is
 * row 1), so an error can point at the row the user sees in Excel. Blank lines
 * are skipped. It never guesses: a quote left open is an error.
 */

export interface CsvRecord {
  /** The spreadsheet row this record starts on, counting the header as row 1. */
  row: number;
  fields: string[];
}

export class CsvError extends Error {}

export function parseCsv(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = "";
  let inQuotes = false;
  // Whether the current record has any content yet, so blank lines can be skipped.
  let started = false;
  let row = 1;
  let recordRow = 1;

  const endRecord = () => {
    fields.push(field);
    // A line with only spaces or commas is blank too.
    if (started && fields.some((f) => f.trim() !== "")) records.push({ row: recordRow, fields });
    fields = [];
    field = "";
    started = false;
  };

  const input = text.startsWith("﻿") ? text.slice(1) : text;
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (!started) {
      started = true;
      recordRow = row;
    }
    if (inQuotes) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (char === "\n") row++;
        field += char;
      }
      continue;
    }
    if (char === '"' && field.trim() === "") {
      // A quote opens a quoted field only at its start (spaces before it are dropped).
      field = "";
      inQuotes = true;
    } else if (char === ",") {
      fields.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && input[i + 1] === "\n") i++;
      endRecord();
      row++;
    } else {
      field += char;
    }
  }
  if (inQuotes) throw new CsvError(`A quoted field that starts on row ${recordRow} is never closed. Add the closing " and send the CSV again.`);
  if (started) endRecord();
  return records;
}
