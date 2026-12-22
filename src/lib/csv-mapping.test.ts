import { describe, expect, it } from 'vitest';
import { decodeCsv, guessCsvMapping, likelyStatusColumn, unusedCsvColumns } from './csv-mapping';

describe('guessCsvMapping', () => {
  it('recognises the names people and other tools use', () => {
    expect(guessCsvMapping(['Title', 'Status', 'Assignee email', 'Priority'])).toEqual({
      assignee: 'Assignee email',
      priority: 'Priority',
      state: 'Status',
      title: 'Title',
    });
    expect(guessCsvMapping(['Summary', 'issue_status', 'Assigned To', 'Details'])).toEqual({
      assignee: 'Assigned To',
      description: 'Details',
      state: 'issue_status',
      title: 'Summary',
    });
    expect(guessCsvMapping(['Título', 'Estado', 'Descripción'])).toEqual({
      description: 'Descripción',
      state: 'Estado',
      title: 'Título',
    });
  });

  it('recognises every column of its own template', () => {
    expect(
      Object.keys(
        guessCsvMapping(['Title', 'Description', 'Priority', 'Assignee (email)', 'Status (name)']),
      ),
    ).toHaveLength(5);
  });

  it('prefers the more specific name', () => {
    expect(guessCsvMapping(['Name', 'Title', 'Assignee', 'Assignee e-mail'])).toEqual({
      assignee: 'Assignee e-mail',
      title: 'Title',
    });
  });
});

describe('unmapped columns', () => {
  it('names the columns nothing takes', () => {
    expect(unusedCsvColumns(['Title', 'Labels', '', 'Estimate'], { title: 'Title' })).toEqual([
      'Labels',
      'Estimate',
    ]);
  });

  it('points at a likely status column only while the status has none', () => {
    const headers = ['Title', 'Ticket status', 'Statistics'];
    expect(likelyStatusColumn(headers, { title: 'Title' })).toBe('Ticket status');
    expect(likelyStatusColumn(headers, { state: 'Statistics' })).toBeNull();
    expect(likelyStatusColumn(['Title', 'Statistics'], {})).toBeNull();
  });
});

describe('decodeCsv', () => {
  const buffer = (...bytes: number[]) => new Uint8Array(bytes).buffer;

  it('reads UTF-8 as is', () => {
    expect(decodeCsv(new Uint8Array(new TextEncoder().encode('niño')).buffer)).toEqual({
      guessed: false,
      text: 'niño',
    });
  });

  it('falls back to the Windows encoding and says so', () => {
    expect(decodeCsv(buffer(0x6e, 0x69, 0xf1, 0x6f))).toEqual({ guessed: true, text: 'niño' });
  });

  it('reads the UTF-16 a spreadsheet saves as "Unicode text"', () => {
    expect(decodeCsv(buffer(0xff, 0xfe, 0xf1, 0x00))).toEqual({ guessed: false, text: 'ñ' });
  });
});
