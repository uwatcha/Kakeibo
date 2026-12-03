/**
 * 選んだファイルを AI に渡す文にする（2026-12-03 ユーザーの要望: 照らし合わせで CSV・xlsx などを受け取る）。
 * - CSV・テキスト: 文字コードを見分けて読む（銀行・カード会社の CSV は Shift_JIS が多く、UTF-8 として読むと文字化けした）
 * - 表計算（xlsx・xls・ods）: 表ごとに CSV の文にする（SheetJS）
 */
import * as cpexcel from 'xlsx/dist/cpexcel';
import { read, set_cptable, utils } from 'xlsx';

/**
 * 文字コード表。アプリ（Metro）は ESM 版（cptable と utils を別々に書き出す）、テスト（Jest）は CJS 版（表そのものに utils が付く）
 * を読むので、どちらでも同じ形にそろえる
 */
type CodePages = { utils: { decode: (cp: number, data: Uint8Array) => string } };
const loaded = cpexcel as unknown as Partial<CodePages> & { cptable?: object };
const cptable = { ...(loaded.cptable ?? loaded), utils: loaded.utils } as CodePages;
set_cptable(cptable);

const SHIFT_JIS = 932;

/** 表計算のファイルか */
export const isSpreadsheet = (name: string, mimeType?: string) =>
  /\.(xlsx|xlsm|xls|ods)$/i.test(name) || /spreadsheet|excel/i.test(mimeType ?? '');

/** 文として読むファイルか */
export const isTextFile = (name: string, mimeType?: string) =>
  /^text\//.test(mimeType ?? '') || /json|csv/.test(mimeType ?? '') || /\.(csv|json|txt|tsv)$/i.test(name);

/** UTF-8 として正しい並びか（正しくなければ Shift_JIS とみなす） */
export function isUtf8(bytes: Uint8Array): boolean {
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    const extra =
      b < 0x80 ? 0 : b >= 0xc2 && b <= 0xdf ? 1 : b >= 0xe0 && b <= 0xef ? 2 : b >= 0xf0 && b <= 0xf4 ? 3 : -1;
    if (extra < 0 || i + extra >= bytes.length + (extra === 0 ? 1 : 0)) return false;
    for (let k = 1; k <= extra; k++) {
      if ((bytes[i + k] & 0xc0) !== 0x80) return false;
    }
    i += extra + 1;
  }
  return true;
}

/** バイト列を文にする。UTF-8 でなければ Shift_JIS として読む。先頭の BOM は取る */
export function decodeText(bytes: Uint8Array): string {
  const text = isUtf8(bytes) ? cptable.utils.decode(65001, bytes) : cptable.utils.decode(SHIFT_JIS, bytes);
  return text.replace(/^﻿/, '');
}

/**
 * 表計算のファイルを、表ごとの CSV の文にする（表の名前を見出しに）。日付のセルは表に見えるとおりの文字にする。
 * 空の表は入れない
 */
export function spreadsheetToText(bytes: Uint8Array): string {
  const book = read(bytes, { type: 'array', cellDates: false });
  return book.SheetNames.flatMap((name) => {
    const sheet = book.Sheets[name];
    if (!sheet) return [];
    const csv = utils.sheet_to_csv(sheet, { blankrows: false }).trim();
    return csv ? [`## ${name}\n${csv}`] : [];
  }).join('\n\n');
}
