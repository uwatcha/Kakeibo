import { router, Stack, useLocalSearchParams } from 'expo-router';
import { type ReactNode, useRef, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { Button, Dialog, IconButton, Portal, SegmentedButtons, Snackbar, Text, useTheme } from 'react-native-paper';

import { Amount } from '@/components/Amount';
import { ListRow } from '@/components/ListRow';
import { QueriesState } from '@/components/QueryState';
import { SectionCard } from '@/components/SectionCard';
import { useAccounts } from '@/features/accounts/hooks';
import {
  useAddDuplicateImport,
  useAutoAdded,
  useDismissImport,
  useMarkReviewed,
  useMarkStatementChecked,
  useNeedsPayee,
  useNotOnStatement,
  useOpenImports,
} from '@/features/emailImport/hooks';
import { DuplicateCandidates } from '@/features/emailImport/components/DuplicateCandidates';
import type { Transaction } from '@/features/transactions/api';
import { needsAccount } from '@/features/transactions/confirmation';
import {
  useConfirmTransactions,
  useOpenConflicts,
  useRestoreConflict,
  useReviewConflict,
  useUnconfirmed,
} from '@/features/transactions/hooks';
import {
  amountKindOf,
  describeAccounts,
  TRANSACTION_RULES,
  type TransactionType,
} from '@/features/transactions/transactionRules';
import { formatDay, toTokyoDateString } from '@/lib/date';
import { formatYen } from '@/lib/money';
import { SPACING } from '@/theme';

type ReviewTab = 'unconfirmed' | 'auto' | 'duplicate' | 'payee' | 'statement';

const TABS: { value: ReviewTab; label: string }[] = [
  { value: 'unconfirmed', label: '未確認' },
  { value: 'auto', label: '自動で追加' },
  { value: 'duplicate', label: '重複' },
  { value: 'payee', label: '内容の入力' },
  { value: 'statement', label: '明細にない' },
];

const openTransaction = (id: string) => router.push({ pathname: '/transaction/[id]', params: { id } });

/**
 * 確かめる記録をまとめて見る画面（ホームの上のカードから開く。URL の tab で最初のタブ）。
 * - 未確認: 日付が過ぎたのに未確認の記録（予定・定期支払い・給料の予定など）。確認するまで残高・集計に入らない
 * - 自動で追加: メールから自動で入った記録で、まだ見ていないもの（残高にはもう入っている）
 * - 重複: メール・写真から読み取ったが、ほかの記録と重なっていそうで記録しなかったもの。定期支払いの予定・手入力で、
 *   ほかの記録と重なったのでまとめて消したもの（記録し直すか、確認したにする）
 * - 内容の入力: AI が内容（店名）を決められなかった記録。直すと対応表に覚える
 * - 明細にない: メールの来る口座への手入力の記録で、数日たってもメールが来ないもの（口座・金額の入れ間違いかもしれない）
 */
export default function ReviewScreen() {
  const theme = useTheme();
  const { tab: initialTab } = useLocalSearchParams<{ tab?: ReviewTab }>();
  const [tab, setTab] = useState<ReviewTab>(initialTab ?? 'unconfirmed');
  const today = toTokyoDateString();
  const unconfirmed = useUnconfirmed(today);
  const autoAdded = useAutoAdded();
  const open = useOpenImports();
  const needsPayee = useNeedsPayee();
  const notOnStatement = useNotOnStatement();
  const accounts = useAccounts();
  const confirm = useConfirmTransactions();
  const reviewed = useMarkReviewed();
  const dismiss = useDismissImport();
  const addDuplicate = useAddDuplicateImport();
  const statementChecked = useMarkStatementChecked();
  const conflicts = useOpenConflicts();
  const reviewConflict = useReviewConflict();
  const restoreConflict = useRestoreConflict();
  // 重複の可能性で、重なっていそうな記録を開いている行
  const [expanded, setExpanded] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const tabBar = useRef<ScrollView>(null);

  const queries = [unconfirmed, autoAdded, open, needsPayee, notOnStatement, accounts, conflicts];
  if (queries.some((q) => !q.data)) {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <Stack.Screen options={{ title: '記録の確認' }} />
        <QueriesState queries={queries} />
      </View>
    );
  }

  const duplicates = open.data!.filter((i) => i.status === 'duplicate');
  const counts: Record<ReviewTab, number> = {
    unconfirmed: unconfirmed.data!.length,
    auto: autoAdded.data!.length,
    duplicate: duplicates.length + conflicts.data!.length,
    payee: needsPayee.data!.length,
    statement: notOnStatement.data!.length,
  };
  const mutations = [confirm, reviewed, dismiss, addDuplicate, statementChecked, reviewConflict, restoreConflict];
  const busy = mutations.some((m) => m.isPending);
  const failed = mutations.some((m) => m.isError);

  const row = (t: Transaction, right?: ReactNode) => (
    <ListRow
      key={t.id}
      title={t.payee || TRANSACTION_RULES[t.type].label}
      subtitle={
        <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
          {`${formatDay(t.date)}・${describeAccounts(t, accounts.data!)}`}
          {/* 写真で支払い方法が分からず現金にしたもの */}
          {needsAccount(t) ? (
            <Text style={{ color: theme.colors.error }}>・口座を選んでください</Text>
          ) : (
            t.account_guessed &&
            !t.auto_reviewed && <Text style={{ color: theme.colors.error }}>・口座を確かめてください</Text>
          )}
        </Text>
      }
      icon={TRANSACTION_RULES[t.type].icon}
      onPress={() => openTransaction(t.id)}
      right={
        <View style={styles.right}>
          <Amount value={t.amount} kind={amountKindOf(t.type)} variant="bodyLarge" />
          {right}
        </View>
      }
    />
  );
  const rowAction = (icon: string, label: string, onPress: () => void) => (
    <IconButton
      icon={icon}
      iconColor={theme.colors.primary}
      accessibilityLabel={label}
      disabled={busy}
      onPress={onPress}
      style={styles.check}
    />
  );
  const empty = (text: string) => (
    <Text variant="bodyMedium" style={[styles.empty, { color: theme.colors.onSurfaceVariant }]}>
      {text}
    </Text>
  );

  let body: ReactNode;
  if (tab === 'unconfirmed') {
    const items = unconfirmed.data!;
    body =
      items.length === 0 ? (
        empty('未確認の記録はありません')
      ) : (
        <>
          <SectionCard title={`${items.length}件`}>
            {items.map((t) =>
              row(
                t,
                // 口座が空の記録は、記録の画面で口座を選んで確認する
                needsAccount(t)
                  ? rowAction('pencil-outline', '口座を選ぶ', () => openTransaction(t.id))
                  : rowAction('check-circle-outline', '確認した', () => confirm.mutate([t.id])),
              ),
            )}
          </SectionCard>
          <Button mode="contained" icon="check-all" onPress={() => setConfirmAll(true)} disabled={busy}>
            すべて確認した
          </Button>
        </>
      );
  } else if (tab === 'auto') {
    const items = autoAdded.data!;
    body =
      items.length === 0 ? (
        empty('見ていない記録はありません')
      ) : (
        <>
          <SectionCard title={`${items.length}件`}>
            {items.map((t) =>
              row(
                t,
                rowAction('eye-check-outline', '見た', () => reviewed.mutate([t.id])),
              ),
            )}
          </SectionCard>
          <Button
            mode="contained"
            icon="eye-check"
            onPress={() => reviewed.mutate(items.map((t) => t.id))}
            disabled={busy}
          >
            すべて見た
          </Button>
        </>
      );
  } else if (tab === 'duplicate') {
    const merged = conflicts.data!;
    body = (
      <>
        {merged.length > 0 && (
          <SectionCard title={`まとめた記録 ${merged.length}件`}>
            {merged.map((c) => (
              <View key={c.id}>
                <ListRow
                  title={c.removed.payee || TRANSACTION_RULES[c.removed.type as TransactionType]?.label || '記録'}
                  icon={c.source === 'recurring' ? 'calendar-sync' : 'pencil-outline'}
                  subtitle={[
                    c.removed.date ? formatDay(c.removed.date) : null,
                    c.source === 'recurring' ? '定期支払い' : '手入力',
                    c.kept
                      ? `まとめた先: ${formatDay(c.kept.date)} ${c.kept.payee ?? ''} ${formatYen(c.kept.amount)}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join('・')}
                  wrap
                  onPress={c.kept ? () => openTransaction(c.kept!.id) : undefined}
                  right={
                    <Amount
                      value={c.removed.amount}
                      kind={amountKindOf(c.removed.type as TransactionType)}
                      variant="bodyLarge"
                    />
                  }
                />
                <View style={styles.actions}>
                  <Button compact onPress={() => restoreConflict.mutate(c)} disabled={busy}>
                    記録し直す
                  </Button>
                  <Button compact mode="contained-tonal" onPress={() => reviewConflict.mutate(c.id)} disabled={busy}>
                    確認した
                  </Button>
                </View>
              </View>
            ))}
          </SectionCard>
        )}
        {duplicates.length === 0 && merged.length === 0
          ? empty('重複の可能性はありません')
          : duplicates.length > 0 && (
              <SectionCard title={`${duplicates.length}件`}>
                {duplicates.map((i) => (
                  <View key={i.id}>
                    <ListRow
                      title={i.raw_payee ?? (i.kind === 'photo' ? '写真の記録' : 'メールの記録')}
                      icon={i.kind === 'photo' ? 'image-outline' : 'content-duplicate'}
                      subtitle={[
                        i.date ? formatDay(i.date) : null,
                        i.duplicate
                          ? `重なっている記録: ${formatDay(i.duplicate.date)} ${i.duplicate.payee ?? ''} ${formatYen(i.duplicate.amount)}`
                          : null,
                      ]
                        .filter(Boolean)
                        .join('・')}
                      wrap
                      // 押すと、重なっていそうな記録（同じ金額・前後3日）をすべて下に出す
                      onPress={i.date && i.amount ? () => setExpanded(expanded === i.id ? null : i.id) : undefined}
                      right={
                        <Amount
                          value={i.amount ?? 0}
                          kind={i.kind === 'bank_in' ? 'income' : 'expense'}
                          variant="bodyLarge"
                        />
                      }
                    />
                    {expanded === i.id && i.date && i.amount && <DuplicateCandidates date={i.date} amount={i.amount} />}
                    <View style={styles.actions}>
                      <Button compact onPress={() => dismiss.mutate(i.id)} disabled={busy}>
                        追加しない
                      </Button>
                      <Button compact mode="contained-tonal" onPress={() => addDuplicate.mutate(i.id)} disabled={busy}>
                        追加する
                      </Button>
                    </View>
                  </View>
                ))}
              </SectionCard>
            )}
      </>
    );
  } else if (tab === 'statement') {
    const items = notOnStatement.data!;
    body =
      items.length === 0 ? (
        empty('明細にない記録はありません')
      ) : (
        <>
          <SectionCard title={`${items.length}件`}>
            {items.map((t) =>
              row(
                t,
                rowAction('check-circle-outline', '確かめた', () => statementChecked.mutate([t.id])),
              ),
            )}
          </SectionCard>
          <Button
            mode="contained"
            icon="check-all"
            onPress={() => statementChecked.mutate(items.map((t) => t.id))}
            disabled={busy}
          >
            すべて確かめた
          </Button>
        </>
      );
  } else {
    const items = needsPayee.data!;
    body =
      items.length === 0 ? (
        empty('内容を入れる記録はありません')
      ) : (
        <SectionCard title={`${items.length}件`}>{items.map((t) => row(t))}</SectionCard>
      );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Stack.Screen options={{ title: '記録の確認' }} />
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        ref={tabBar}
        style={styles.tabBar}
        contentContainerStyle={styles.tabs}
        // 右のほうのタブで開いたときは、そのタブが見えるよう右端まで送る
        onContentSizeChange={() => {
          if (initialTab === 'payee' || initialTab === 'statement') tabBar.current?.scrollToEnd({ animated: false });
        }}
      >
        <SegmentedButtons
          value={tab}
          onValueChange={(v) => setTab(v as ReviewTab)}
          density="small"
          buttons={TABS.map((t) => ({
            value: t.value,
            label: counts[t.value] > 0 ? `${t.label} ${counts[t.value]}` : t.label,
            // タブが5つで画面の幅に収まらないので、縮めずに横にスクロールさせる
            style: styles.tab,
          }))}
        />
      </ScrollView>
      <ScrollView contentContainerStyle={styles.content}>{body}</ScrollView>

      <Portal>
        <Dialog visible={confirmAll} onDismiss={() => setConfirmAll(false)}>
          <Dialog.Title>すべて確認した</Dialog.Title>
          <Dialog.Content>
            <Text variant="bodyMedium">
              {unconfirmed.data!.filter((t) => !needsAccount(t)).length}
              件をそのままの金額で確認済みにし、残高と集計に入れます（口座が空の記録は除きます）。
            </Text>
          </Dialog.Content>
          <Dialog.Actions>
            <Button onPress={() => setConfirmAll(false)}>キャンセル</Button>
            <Button
              onPress={() => {
                // 口座が空の記録は確認できないので除く（記録の画面で口座を選ぶ）
                confirm.mutate(unconfirmed.data!.filter((t) => !needsAccount(t)).map((t) => t.id));
                setConfirmAll(false);
              }}
            >
              確認した
            </Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
      <Snackbar visible={failed} onDismiss={() => mutations.forEach((m) => m.reset())}>
        保存できませんでした
      </Snackbar>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  // 横にスクロールするタブの欄は、高さを中身に合わせて固定する（伸び縮みさせると、スマホで縦に長く伸びたり、
  // PC で下の一覧に押されて見切れたりした。2026-11-24）
  tabBar: { flexGrow: 0, flexShrink: 0 },
  tabs: { paddingHorizontal: SPACING.screen, paddingVertical: 8, alignItems: 'center' },
  tab: { minWidth: 128 },
  content: { padding: SPACING.screen, paddingTop: 4, gap: SPACING.gap, paddingBottom: 48 },
  empty: { padding: 24, textAlign: 'center' },
  right: { flexDirection: 'row', alignItems: 'center' },
  check: { margin: -4, marginLeft: 4 },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    paddingHorizontal: SPACING.row,
    paddingBottom: 8,
  },
});
