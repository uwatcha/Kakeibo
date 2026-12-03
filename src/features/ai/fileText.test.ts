import cptable from 'xlsx/dist/cpexcel';
import { utils, write } from 'xlsx';

import { decodeText, isSpreadsheet, isTextFile, isUtf8, spreadsheetToText } from './fileText';

const sjis = (text: string) => Uint8Array.from(cptable.utils.encode(932, text) as number[]);
const utf8 = (text: string) => new TextEncoder().encode(text);

describe('decodeText', () => {
  const csv = '"利用日","利用店名・商品名","利用金額"\n"2026/11/05","ｻﾝﾌﾟﾙｽﾄｱ　テスト店","1290"\n';

  it('Shift_JIS の CSV（カード会社の明細に多い）を文字化けせずに読む', () => {
    expect(isUtf8(sjis(csv))).toBe(false);
    expect(decodeText(sjis(csv))).toBe(csv);
  });

  it('UTF-8 はそのまま。先頭の BOM は取る', () => {
    expect(isUtf8(utf8(csv))).toBe(true);
    expect(decodeText(utf8(`﻿${csv}`))).toBe(csv);
  });
});

it('表計算のファイルを表ごとの CSV にする（空の表は入れない）', () => {
  const book = utils.book_new();
  utils.book_append_sheet(
    book,
    utils.aoa_to_sheet([
      ['日付', '内容', '出金'],
      ['2026/11/05', 'テスト店', 1290],
    ]),
    '明細',
  );
  utils.book_append_sheet(book, utils.aoa_to_sheet([]), '空');
  const bytes = new Uint8Array(write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
  expect(spreadsheetToText(bytes)).toBe('## 明細\n日付,内容,出金\n2026/11/05,テスト店,1290');
});

it('ファイルの種類を名前と MIME で見分ける', () => {
  expect(isSpreadsheet('明細.xlsx')).toBe(true);
  expect(isSpreadsheet('a.bin', 'application/vnd.ms-excel')).toBe(true);
  expect(isTextFile('enavi.csv', 'application/octet-stream')).toBe(true);
  expect(isTextFile('a.pdf', 'application/pdf')).toBe(false);
});
