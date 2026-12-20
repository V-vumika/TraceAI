import { describe, expect, it } from 'vitest';
import { defaultMapping, mapDatasetImport, readDatasetImport } from './dataset-import';

describe('dataset file import', () => {
  it('reads CSV quoting, CRLF, BOM, empty cells, and typed values', () => {
    const csv = '\uFEFFinput,expected_output,tags\r\n"{""ticket"":""a,b""}",null,"["" smoke ""]"\r\n"two\r\nlines",,\r\n,0,\r\n';
    const file = readDatasetImport(csv, 'csv');
    expect(file.columns).toEqual(['input', 'expected_output', 'tags']);
    expect(mapDatasetImport(file, defaultMapping(file.columns))).toEqual([
      { input: { ticket: 'a,b' }, expectedOutput: null, tags: ['smoke'] },
      { input: 'two\r\nlines', expectedOutput: undefined },
      { input: '', expectedOutput: 0 },
    ]);
  });

  it('maps custom JSON keys and keeps missing expected values separate from JSON null', () => {
    const file = readDatasetImport('[{"prompt": false, "answer": null}, {"prompt": [0, ""], "labels": ["batch"]}]', 'json');
    expect(mapDatasetImport(file, { input: 'prompt', expectedOutput: 'answer', tags: 'labels' })).toEqual([
      { input: false, expectedOutput: null },
      { input: [0, ''], expectedOutput: undefined, tags: ['batch'] },
    ]);
    expect(() => mapDatasetImport(file, { input: 'answer', expectedOutput: '', tags: '' })).toThrow('Item 2');
  });

  it.each([
    ['input, input\na,b', 'unique'],
    ['input,answer\na', 'wrong number of columns'],
    ['input\n"unfinished', 'Unclosed quoted field'],
    ['input\n"closed"extra', 'Invalid quoting'],
    ['input\n', 'Import 1 to 500'],
  ])('rejects malformed CSV %s', (csv, message) => {
    expect(() => readDatasetImport(csv, 'csv')).toThrow(message);
  });

  it('rejects non-record JSON, invalid tags, and values too large for JSON numbers', () => {
    expect(() => readDatasetImport('[1, null]', 'json')).toThrow('array of objects');
    expect(() => readDatasetImport('[{"input": 1e999}]', 'json')).toThrow('too large');
    const file = readDatasetImport('[{"input": 1, "tags": [false]}]', 'json');
    expect(() => mapDatasetImport(file, defaultMapping(file.columns))).toThrow('Item 1: Tags');
  });

  it('limits CSV and JSON imports to 500 items', () => {
    expect(() => readDatasetImport(`input\n${'1\n'.repeat(501)}`, 'csv')).toThrow('500');
    expect(() => readDatasetImport(JSON.stringify(Array.from({ length: 501 }, () => ({ input: null }))), 'json')).toThrow('500');
  });
});
