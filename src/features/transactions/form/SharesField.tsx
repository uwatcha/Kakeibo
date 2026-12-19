import { type Control, Controller, useWatch } from 'react-hook-form';
import { StyleSheet, View } from 'react-native';
import { Button, HelperText, IconButton, Text, TextInput, useTheme } from 'react-native-paper';

import type { Account } from '@/features/accounts/api';
import { formatYen, parseYen } from '@/lib/money';

import { AccountPicker } from '../components/AccountPicker';
import { evenShare, ownAmount, type ShareDraft } from '../items';
import { TRANSACTION_RULES } from '../transactionRules';
import type { FormValues } from './values';

let nextKey = 0;
const newShare = (): ShareDraft => ({ key: `share-new-${Date.now()}-${nextKey++}`, toAccountId: null, amount: '' });

/**
 * 支払いに含まれる立て替え（2026-12-19 ユーザーの指定）。相手と金額を記録全体で決める。
 * 記録の金額は払った額のまま、保存すると相手ごとに口座のない立て替えの記録（split_from_id）を作る。
 * どの品目が立て替えの分かは、内訳の行の印（ItemsField）
 */
export function SharesField({
  control,
  accounts,
  balances,
  error,
}: {
  control: Control<FormValues>;
  accounts: readonly Account[];
  balances: ReadonlyMap<string, number> | undefined;
  error?: string;
}) {
  const theme = useTheme();
  const amount = useWatch({ control, name: 'amount' });
  const items = useWatch({ control, name: 'items' });

  return (
    <Controller
      control={control}
      name="shares"
      render={({ field: { onChange, value: shares } }) => {
        const update = (key: string, patch: Partial<ShareDraft>) =>
          onChange(shares.map((s) => (s.key === key ? { ...s, ...patch } : s)));
        const total = parseYen(amount);
        return (
          <View style={styles.field}>
            <View style={styles.header}>
              <Text variant="labelLarge">{TRANSACTION_RULES.advance.label}</Text>
              <View style={styles.actions}>
                {shares.length > 0 && total !== null && (
                  <Button
                    compact
                    icon="division"
                    onPress={() => {
                      const each = String(evenShare(total, items, shares.length));
                      onChange(shares.map((s) => ({ ...s, amount: each })));
                    }}
                  >
                    人数で割る
                  </Button>
                )}
                <Button compact icon="plus" onPress={() => onChange([...shares, newShare()])}>
                  相手を足す
                </Button>
              </View>
            </View>
            {shares.map((share) => (
              <View key={share.key} style={styles.share}>
                <AccountPicker
                  label="相手"
                  kinds={TRANSACTION_RULES.advance.to!.kinds}
                  accounts={accounts}
                  balances={balances}
                  value={share.toAccountId}
                  onChange={(id) => update(share.key, { toAccountId: id })}
                />
                <View style={styles.row}>
                  <TextInput
                    mode="outlined"
                    dense
                    label="金額"
                    keyboardType="number-pad"
                    value={share.amount}
                    onChangeText={(text) => update(share.key, { amount: text })}
                    style={styles.amount}
                  />
                  <IconButton
                    icon="close"
                    size={18}
                    accessibilityLabel="この相手を消す"
                    onPress={() => onChange(shares.filter((s) => s.key !== share.key))}
                  />
                </View>
              </View>
            ))}
            {shares.length > 0 && total !== null && (
              <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                合計 {formatYen(total)}　自分の分 {formatYen(ownAmount(total, shares))}
              </Text>
            )}
            {error && <HelperText type="error">{error}</HelperText>}
          </View>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  field: { gap: 6 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  actions: { flexDirection: 'row', alignItems: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  share: { gap: 4 },
  amount: { flex: 1 },
});
