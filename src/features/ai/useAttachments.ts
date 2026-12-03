import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import { useState } from 'react';

import { decodeText, isSpreadsheet, isTextFile, spreadsheetToText } from './fileText';
import { toJpegBase64 } from './image';

/** 写真・PDF などは base64 で送る。大きすぎると送れないので、この大きさまで */
const MAX_BASE64 = 8_000_000;
/** テキストのファイルは、この文字数まで */
const MAX_TEXT = 150_000;

/** AI入力で読み取るもの。CSV・JSON・テキスト・表計算（xlsx など）は文として、画像・PDF は base64 で送る */
export type Attachment = { key: string; name: string } & (
  { kind: 'file'; mimeType: string; data: string } | { kind: 'text'; text: string }
);

/** AI がそのまま読めるファイル（base64 で送る） */
const isBinaryForAi = (name: string, mimeType?: string) =>
  /^image\/|pdf/.test(mimeType ?? '') || /\.(pdf|jpe?g|png|webp|heic)$/i.test(name);

/** 選んだファイルの中身。Web はブラウザのファイルから、スマホは端末のファイルから読む */
async function readBytes(asset: DocumentPicker.DocumentPickerAsset): Promise<Uint8Array> {
  if (asset.file) return new Uint8Array(await asset.file.arrayBuffer());
  return new File(asset.uri).bytes();
}

/** AI入力の、写真を撮る・画像を選ぶ・ファイルを選ぶ。読み込めなかったときは error に理由 */
export function useAttachments() {
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [error, setError] = useState<string | null>(null);

  const add = (...next: Attachment[]) => {
    setError(null);
    // 枚数の上限はない（2026-11-24 ユーザーの指定）
    setAttachments((list) => [...list, ...next]);
  };

  /**
   * 写真を撮る・画像を選ぶ。画像はいくつでも選べる（2026-10-28 ユーザーの要望）。
   * 何枚も送っても大きくなりすぎないよう、横幅 1024px の JPEG に縮めて送る（ai/image.ts）
   */
  const addImage = async (camera: boolean) => {
    try {
      if (camera && !(await ImagePicker.requestCameraPermissionsAsync()).granted) {
        setError('カメラを使う許可がありません');
        return;
      }
      const result = camera
        ? await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.8 })
        : await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ['images'],
            quality: 0.8,
            allowsMultipleSelection: true,
            selectionLimit: 0,
            orderedSelection: true,
          });
      if (result.canceled || !result.assets?.length) return;
      const images = await Promise.all(
        result.assets.map(async (asset, i): Promise<Attachment> => ({
          key: `${asset.uri}#${Date.now()}-${i}`,
          name: asset.fileName ?? '写真',
          kind: 'file',
          mimeType: 'image/jpeg',
          data: await toJpegBase64(asset.uri, asset.width),
        })),
      );
      add(...images);
    } catch {
      setError('画像を読み込めませんでした');
    }
  };

  const addFile = async () => {
    try {
      // どの種類も選べるようにする（端末によって CSV が text/csv 以外の種類になり、選べないことがある）。中身は名前と種類で見分ける
      const result = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true, multiple: true });
      if (result.canceled || !result.assets?.length) return;
      const files: Attachment[] = [];
      const errors: string[] = [];
      for (const asset of result.assets) {
        try {
          if (isSpreadsheet(asset.name, asset.mimeType ?? undefined)) {
            const text = spreadsheetToText(await readBytes(asset));
            if (!text) throw new Error('表が空です');
            files.push({ key: asset.uri, name: asset.name, kind: 'text', text: text.slice(0, MAX_TEXT) });
          } else if (isTextFile(asset.name, asset.mimeType ?? undefined)) {
            // 文字コードを見分けて読む（カード会社・銀行の CSV は Shift_JIS が多い）
            const text = decodeText(await readBytes(asset));
            files.push({ key: asset.uri, name: asset.name, kind: 'text', text: text.slice(0, MAX_TEXT) });
          } else if (isBinaryForAi(asset.name, asset.mimeType ?? undefined)) {
            const data = await new File(asset.uri).base64();
            if (data.length > MAX_BASE64) throw new Error('大きすぎます');
            files.push({
              key: asset.uri,
              name: asset.name,
              kind: 'file',
              mimeType: asset.mimeType ?? 'application/pdf',
              data,
            });
          } else {
            throw new Error('読めない種類のファイルです（画像・PDF・CSV・テキスト・Excel が読めます）');
          }
        } catch (e) {
          errors.push(`${asset.name} を読み込めませんでした（${e instanceof Error ? e.message : String(e)}）`);
        }
      }
      if (files.length > 0) add(...files);
      // add は前のエラーを消すので、そのあとに出す
      if (errors.length > 0) setError(errors.join('\n'));
    } catch (e) {
      setError(`ファイルを読み込めませんでした（${e instanceof Error ? e.message : String(e)}）`);
    }
  };

  return {
    attachments,
    error,
    setError,
    addImage,
    addFile,
    remove: (key: string) => setAttachments((list) => list.filter((a) => a.key !== key)),
    clear: () => setAttachments([]),
  };
}
