import { useEffect, useRef, useState } from 'react';
import { type Control, Controller } from 'react-hook-form';
import { ScrollView, StyleSheet, type TextInput as NativeTextInput, View } from 'react-native';
import { Chip, TextInput } from 'react-native-paper';

import { suggestPayees } from '../payeeSuggest';
import type { FormValues } from './values';

type Props = {
  control: Control<FormValues>;
  /** 過去の内容（よく使う順の候補を作る） */
  history: Parameters<typeof suggestPayees>[0];
  /** 内容が決まったとき（欄を離れた・候補を押した）。カテゴリを予測する */
  onCommit: (payee: string) => void;
};

/** 候補の行の高さ。この欄を置く画面は、入力欄とキーボードの間をこの分だけ広げる（候補がキーボードに隠れないように） */
export const SUGGESTION_SPACE = 48;

/**
 * 欄を離れてから候補を消すまでの間。PC では候補を押すと、クリックが届く前に欄を離れたことになり、すぐ消すと押せなかった
 * （2026-12-03）
 */
const HIDE_AFTER_BLUR_MS = 300;

/**
 * 内容の欄。入力中は、入力した文字を含む過去の内容を、欄の下に横1行で候補に出す
 * （2026-10-28 改善要望: キーボードに隠れていたので、画面の bottomOffset を SUGGESTION_SPACE だけ広げる）
 */
export function PayeeField({ control, history, onCommit }: Props) {
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<NativeTextInput>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 候補を押して決めた内容（欄を離れたときに、押す前の文字でカテゴリを予測し直さないように）
  const chosen = useRef<string | null>(null);
  useEffect(
    () => () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
    },
    [],
  );
  return (
    <Controller
      control={control}
      name="payee"
      render={({ field: { onChange, onBlur, value } }) => (
        <View>
          <TextInput
            ref={inputRef}
            mode="outlined"
            label="内容（任意）"
            value={value}
            onChangeText={(text) => {
              chosen.current = null;
              onChange(text);
            }}
            onFocus={() => {
              if (hideTimer.current) clearTimeout(hideTimer.current);
              chosen.current = null;
              setFocused(true);
            }}
            onBlur={() => {
              onBlur();
              const typed = value;
              hideTimer.current = setTimeout(() => {
                setFocused(false);
                // 候補を押して欄を離れたときは、押したときにもう予測している
                if (chosen.current === null) onCommit(typed);
              }, HIDE_AFTER_BLUR_MS);
            }}
          />
          {focused && (
            <ScrollView
              horizontal
              keyboardShouldPersistTaps="handled"
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.suggestions}
            >
              {suggestPayees(history, value).map((payee) => (
                <Chip
                  key={payee}
                  compact
                  icon="history"
                  onPress={() => {
                    chosen.current = payee;
                    onChange(payee);
                    onCommit(payee);
                    /**
                     * 欄を離れる（キーボードも閉じる）。選んだままにすると、スマホでは書き換えた文字とカーソル・選択の位置が
                     * ずれた（2026-12-03）
                     */
                    if (hideTimer.current) clearTimeout(hideTimer.current);
                    setFocused(false);
                    inputRef.current?.blur();
                  }}
                >
                  {payee}
                </Chip>
              ))}
            </ScrollView>
          )}
        </View>
      )}
    />
  );
}

const styles = StyleSheet.create({
  suggestions: { gap: 6, paddingTop: 6 },
});
