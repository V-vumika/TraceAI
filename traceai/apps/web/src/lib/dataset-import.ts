import type { DatasetItemValues } from './datasets-api';

export const importByteLimit = 1_048_576;
const maxItems = 500;
export type ImportFormat = 'csv' | 'json';
export type ImportFile = {
  format: ImportFormat;
  columns: string[];
  rows: Record<string, unknown>[];
};
export type ColumnMapping = { input: string; expectedOutput: string; tags: string };

export function parseDatasetJson(text: string): unknown {
  return JSON.parse(text, (_, value: unknown) => {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new RangeError('A number is too large. Use a JSON string to keep its exact value.');
    }
    return value;
  }) as unknown;
}

function parseCsv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let mode: 'plain' | 'quoted' | 'closed' = 'plain';

  function finishRow() {
    if (row.length || field || mode === 'closed') rows.push([...row, field]);
    if (rows.length > maxItems + 1) throw new Error(`Import up to ${maxItems} items at a time.`);
    row = [];
    field = '';
    mode = 'plain';
  }

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (mode === 'quoted') {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') mode = 'closed';
      else field += char;
    } else if (char === ',') {
      row.push(field);
      field = '';
      mode = 'plain';
    } else if (char === '\n' || char === '\r') {
      finishRow();
      if (char === '\r' && text[index + 1] === '\n') index += 1;
    } else if (char === '"' && mode === 'plain' && field === '') mode = 'quoted';
    else if (mode === 'closed' || char === '"') throw new Error(`Invalid quoting in CSV record ${rows.length + 1}.`);
    else field += char;
  }
  if (mode === 'quoted') throw new Error(`Unclosed quoted field in CSV record ${rows.length + 1}.`);
  finishRow();
  const [header, ...data] = rows;
  const columns = header?.map((column) => column.trim()) ?? [];
  if (!columns.length || columns.some((column) => !column) || new Set(columns).size !== columns.length) {
    throw new Error('The CSV header must have unique, nonempty column names.');
  }
  return {
    columns,
    rows: data.map((cells, index) => {
      if (cells.length !== columns.length) throw new Error(`CSV record ${index + 2} has the wrong number of columns.`);
      return Object.fromEntries(columns.map((column, columnIndex) => [column, cells[columnIndex]]));
    }),
  };
}

function parseJsonRows(text: string) {
  const value = parseDatasetJson(text);
  if (!Array.isArray(value) || value.some((row: unknown) => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new Error('The JSON file must contain an array of objects.');
  }
  const rows = value as Record<string, unknown>[];
  return { rows, columns: [...new Set(rows.flatMap((row) => Object.keys(row)))].filter(Boolean) };
}

export function readDatasetImport(text: string, format: ImportFormat): ImportFile {
  const content = text.replace(/^\uFEFF/, '');
  const { rows, columns } = format === 'csv' ? parseCsv(content) : parseJsonRows(content);
  if (!rows.length || rows.length > maxItems) throw new Error(`Import 1 to ${maxItems} items at a time.`);
  if (columns.length === 0) throw new Error('The file has no fields to map.');
  return { format, rows, columns };
}

export function defaultMapping(columns: string[]): ColumnMapping {
  return {
    input: columns.includes('input') ? 'input' : '',
    expectedOutput: columns.find((column) => column === 'expectedOutput' || column === 'expected_output') ?? '',
    tags: columns.includes('tags') ? 'tags' : '',
  };
}

export function datasetTags(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 30 || value.some((tag: unknown) =>
    typeof tag !== 'string' || tag.trim().length === 0 || tag.trim().length > 64,
  )) throw new Error('Tags must be an array of up to 30 strings, each 1 to 64 characters long.');
  return (value as string[]).map((tag) => tag.trim());
}

function csvValue(value: string) {
  try {
    return parseDatasetJson(value);
  } catch (error) {
    if (error instanceof SyntaxError) return value;
    throw error;
  }
}

export function mapDatasetImport(file: ImportFile, mapping: ColumnMapping): DatasetItemValues[] {
  if (!mapping.input) throw new Error('Choose the field that contains each item’s input.');
  return file.rows.map((row, index) => {
    function read(column: string, optional: boolean) {
      if (!column || !Object.hasOwn(row, column)) return undefined;
      const value = row[column];
      if (file.format !== 'csv' || typeof value !== 'string') return value;
      return optional && value.trim() === '' ? undefined : csvValue(value);
    }

    try {
      const input = read(mapping.input, false);
      if (input === undefined) throw new Error('The mapped input field is missing.');
      const expectedOutput = read(mapping.expectedOutput, true);
      const tags = read(mapping.tags, true);
      return { input, expectedOutput, ...(tags === undefined ? {} : { tags: datasetTags(tags) }) };
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Invalid item values.';
      throw new Error(`Item ${index + 1}: ${detail}`);
    }
  });
}
