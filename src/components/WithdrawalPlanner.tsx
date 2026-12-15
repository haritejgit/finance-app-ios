import AsyncStorage from "@react-native-async-storage/async-storage";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  calculateWithdrawalPlan,
  createDefaultWithdrawalPlannerSettings,
  type WithdrawalPlannerData,
  type WithdrawalPlannerSettings,
  type WithdrawalScenario,
} from "../withdrawal-planner";

type Props = {
  userId: string;
  data?: WithdrawalPlannerData;
  requiresAllVillages?: boolean;
};

type PlannerSettingsDraft = Record<keyof WithdrawalPlannerSettings, string>;
type SettingKey = keyof WithdrawalPlannerSettings;

const STORAGE_PREFIX = "withdrawalPlanner:v1:";
const SCENARIOS: { key: WithdrawalScenario; label: string }[] = [
  { key: "conservative", label: "Conservative" },
  { key: "base", label: "Base" },
  { key: "optimistic", label: "Optimistic" },
];

const SETTING_FIELDS: { key: SettingKey; label: string; suffix?: string; helper?: string }[] = [
  { key: "currentCapital", label: "Current capital pool", helper: "Defaults to wallet cash + estimated principal in rotation." },
  { key: "minimumCashBufferPct", label: "Minimum cash buffer", suffix: "%" },
  { key: "badDebtReservePct", label: "Overdue risk reserve", suffix: "%", helper: "A proxy based on current overdue exposure; this app has no confirmed write-off or fraud fields." },
  { key: "collectionRatePct", label: "Collection rate", suffix: "%" },
  { key: "growthRatePct", label: "Monthly growth rate", suffix: "%" },
  { key: "plannedStartOffset", label: "Planned start (months from now)", helper: "The planner still reports an earlier safe month if the numbers support it." },
  { key: "startingWithdrawal", label: "First monthly withdrawal" },
  { key: "rampStep", label: "Monthly ramp step" },
];

function inr(value: number): string {
  const rounded = Math.round(Number.isFinite(value) ? value : 0);
  return `${rounded < 0 ? "−" : ""}₹${Math.abs(rounded).toLocaleString("en-IN")}`;
}

function compact(value: number): string {
  const amount = Math.round(Number.isFinite(value) ? value : 0);
  const sign = amount < 0 ? "−" : "";
  const absolute = Math.abs(amount);
  if (absolute >= 100000) return `${sign}₹${(absolute / 100000).toFixed(1)}L`;
  if (absolute >= 1000) return `${sign}₹${(absolute / 1000).toFixed(0)}K`;
  return `${sign}₹${absolute.toLocaleString("en-IN")}`;
}

function toDraft(settings: WithdrawalPlannerSettings): PlannerSettingsDraft {
  return {
    currentCapital: String(Math.round(settings.currentCapital)),
    minimumCashBufferPct: String(settings.minimumCashBufferPct),
    badDebtReservePct: String(settings.badDebtReservePct),
    collectionRatePct: String(settings.collectionRatePct),
    growthRatePct: String(settings.growthRatePct),
    plannedStartOffset: String(settings.plannedStartOffset),
    startingWithdrawal: String(Math.round(settings.startingWithdrawal)),
    rampStep: String(Math.round(settings.rampStep)),
  };
}

function parseDraft(draft: PlannerSettingsDraft): WithdrawalPlannerSettings {
  const number = (key: SettingKey, fallback: number) => {
    const value = Number(String(draft[key] ?? "").replace(/[₹,\s]/g, ""));
    return Number.isFinite(value) ? value : fallback;
  };
  return {
    currentCapital: Math.max(0, number("currentCapital", 0)),
    minimumCashBufferPct: Math.min(80, Math.max(0, number("minimumCashBufferPct", 10))),
    badDebtReservePct: Math.min(100, Math.max(0, number("badDebtReservePct", 0))),
    collectionRatePct: Math.min(150, Math.max(0, number("collectionRatePct", 75))),
    growthRatePct: Math.min(10, Math.max(-10, number("growthRatePct", 0))),
    plannedStartOffset: Math.min(24, Math.max(1, Math.round(number("plannedStartOffset", 10)))),
    startingWithdrawal: Math.max(0, number("startingWithdrawal", 100000)),
    rampStep: Math.max(0, number("rampStep", 100000)),
  };
}

function SummaryCard({ title, value, sub, tone = "#0F766E" }: { title: string; value: string; sub: string; tone?: string }) {
  return (
    <View style={styles.summaryCard}>
      <Text style={styles.summaryLabel}>{title}</Text>
      <Text style={[styles.summaryValue, { color: tone }]} numberOfLines={2} adjustsFontSizeToFit minimumFontScale={0.78}>{value}</Text>
      <Text style={styles.summarySub}>{sub}</Text>
    </View>
  );
}

function MetricPill({ label, value, tone = "#0F766E" }: { label: string; value: string; tone?: string }) {
  return (
    <View style={styles.metricPill}>
      <Text style={styles.metricLabel}>{label}</Text>
      <Text style={[styles.metricValue, { color: tone }]}>{value}</Text>
    </View>
  );
}

const stickyMonthCell: any = Platform.OS === "web"
  ? { position: "sticky", left: 0, zIndex: 4 }
  : {};

export function WithdrawalPlanner({ userId, data, requiresAllVillages = false }: Props) {
  const [storedSettings, setStoredSettings] = useState<Partial<WithdrawalPlannerSettings> | null>(null);
  const [activeSettings, setActiveSettings] = useState<WithdrawalPlannerSettings | null>(null);
  const [draft, setDraft] = useState<PlannerSettingsDraft | null>(null);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [scenario, setScenario] = useState<WithdrawalScenario>("conservative");
  const [assumptionsOpen, setAssumptionsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  useEffect(() => {
    let active = true;
    setSettingsLoading(true);
    setStoredSettings(null);
    setActiveSettings(null);
    setDraft(null);
    AsyncStorage.getItem(`${STORAGE_PREFIX}${userId}`)
      .then((raw) => {
        if (!active) return;
        const parsed = raw ? JSON.parse(raw) as Partial<WithdrawalPlannerSettings> : null;
        setStoredSettings(parsed && typeof parsed === "object" ? parsed : null);
      })
      .catch(() => {
        if (active) setStoredSettings(null);
      })
      .finally(() => {
        if (active) setSettingsLoading(false);
      });
    return () => { active = false; };
  }, [userId]);

  const defaults = useMemo(
    () => data ? createDefaultWithdrawalPlannerSettings(data) : null,
    [data]
  );

  useEffect(() => {
    if (settingsLoading || !defaults || draft) return;
    const next = { ...defaults, ...(storedSettings ?? {}) };
    setActiveSettings(next);
    setDraft(toDraft(next));
  }, [defaults, draft, settingsLoading, storedSettings]);

  const plan = useMemo(
    () => calculateWithdrawalPlan(data, activeSettings ?? defaults ?? {
      currentCapital: 0,
      minimumCashBufferPct: 10,
      badDebtReservePct: 0,
      collectionRatePct: 75,
      growthRatePct: 0,
      plannedStartOffset: 10,
      startingWithdrawal: 100000,
      rampStep: 100000,
    }, scenario),
    [activeSettings, data, defaults, scenario]
  );

  const setField = useCallback((key: SettingKey, value: string) => {
    setDraft((current) => current ? { ...current, [key]: value.replace(/[^\d.\-]/g, "") } : current);
  }, []);

  const recalculate = useCallback(async () => {
    if (!data || !draft) return;
    const next = parseDraft(draft);
    try {
      await AsyncStorage.setItem(`${STORAGE_PREFIX}${userId}`, JSON.stringify(next));
      setStoredSettings(next);
      setActiveSettings(next);
      setDraft(toDraft(next));
    } catch {
      Alert.alert("Settings not saved", "Could not save the planner settings on this device. The calculation will still use these values for this screen.");
      setActiveSettings(next);
    }
  }, [data, draft, userId]);

  const recommendedStart = plan.recommendedStartOffset !== null
    ? plan.rows[plan.recommendedStartOffset - 1]?.label ?? `Month ${plan.recommendedStartOffset}`
    : "No safe month found";
  const totalHistoryCollections = data?.history.reduce((sum, month) => sum + month.collections, 0) ?? 0;
  const totalHistoryLending = data?.history.reduce((sum, month) => sum + month.principalLent, 0) ?? 0;
  const totalHistoryInterest = data?.history.reduce((sum, month) => sum + (month.interestCollected ?? 0), 0) ?? 0;

  return (
    <View style={styles.section}>
      <View style={styles.sectionHeader}>
        <View style={styles.sectionTitleBlock}>
          <Text style={styles.sectionTitle}>Withdrawal Planner</Text>
          <Text style={styles.sectionSubtitle}>24-month forecast using the full owner ledger</Text>
        </View>
        <View style={styles.dataBadge}>
          <Text style={styles.dataBadgeText}>OWNER</Text>
        </View>
      </View>

      {settingsLoading ? (
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color="#0F766E" />
          <Text style={styles.bodyText}>Loading saved planner settings…</Text>
        </View>
      ) : null}

      {requiresAllVillages ? (
        <Text style={styles.notice}>Select All Villages to use the full business ledger in this forecast.</Text>
      ) : null}

      {!requiresAllVillages && data ? (
        <>
          <View style={styles.summaryGrid}>
            <SummaryCard title="Recommended start month" value={plan.ready ? recommendedStart : "Not enough data"} sub={plan.ready ? `Earliest safe: ${plan.earliestSafeOffset ? plan.rows[plan.earliestSafeOffset - 1]?.label : "not within 24 months"}` : "Needs three complete months"} />
            <SummaryCard title="First 12 months" value={plan.ready ? inr(plan.firstYearWithdrawals) : "Not enough data"} sub="Recommended total withdrawals" tone="#B45309" />
            <SummaryCard title="Capital at risk" value={inr(plan.capitalAtRisk)} sub="Overdue exposure; fraud/write-offs unavailable" tone="#B42318" />
          </View>

          <View style={styles.metricsRow}>
            <MetricPill label="All-time lent" value={compact(totalHistoryLending)} />
            <MetricPill label="Cash collected" value={compact(totalHistoryCollections)} />
            <MetricPill label="Est. interest" value={compact(totalHistoryInterest)} tone="#B45309" />
          </View>
          {data.internalRolloverSettlements > 0 ? (
            <Text style={styles.notice}>
              {inr(data.internalRolloverSettlements)} in renewal closures are internal settlements. They reduce new cash advances; only any excess over the advance is counted as cash received.
            </Text>
          ) : null}
          <View style={styles.metricsRow}>
            <MetricPill label="3-month profit avg" value={inr(plan.weightedMonthlyProfit3)} tone={plan.weightedMonthlyProfit3 >= 0 ? "#0F766E" : "#B42318"} />
            <MetricPill label="6-month profit avg" value={inr(plan.weightedMonthlyProfit6)} tone={plan.weightedMonthlyProfit6 >= 0 ? "#0F766E" : "#B42318"} />
            <MetricPill label="Collection efficiency" value={`${plan.collectionEfficiencyPct}%`} />
          </View>

          <Text style={styles.notice}>{plan.note}</Text>
          <Text style={styles.notice}>Interest is estimated pro rata from each loan&apos;s saved interest ÷ total payable. Payments do not store a principal/interest split. Overdue amounts are estimates based on weekly installments.</Text>
          {data.walletReliable ? null : <Text style={styles.warning}>Wallet opening date is missing, so historical cash balances may not reconcile to the current wallet.</Text>}

          <View style={styles.disclosureGroup}>
            <Pressable accessibilityRole="button" style={styles.disclosureHeader} onPress={() => setHistoryOpen((value) => !value)}>
              <Text style={styles.disclosureTitle}>Monthly history ({data.history.length} months)</Text>
              <Text style={styles.disclosureIcon}>{historyOpen ? "−" : "+"}</Text>
            </Pressable>
            {historyOpen ? (
              <HistoryTable data={data} />
            ) : null}
          </View>

          <View style={styles.scenarioRow}>
            {SCENARIOS.map((item) => {
              const selected = scenario === item.key;
              return (
                <Pressable
                  key={item.key}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  style={[styles.scenarioButton, selected && styles.scenarioButtonOn]}
                  onPress={() => setScenario(item.key)}
                >
                  <Text style={[styles.scenarioText, selected && styles.scenarioTextOn]}>{item.label}</Text>
                </Pressable>
              );
            })}
          </View>

          <View style={styles.disclosureGroup}>
            <Pressable accessibilityRole="button" style={styles.disclosureHeader} onPress={() => setAssumptionsOpen((value) => !value)}>
              <Text style={styles.disclosureTitle}>Assumptions and controls</Text>
              <Text style={styles.disclosureIcon}>{assumptionsOpen ? "−" : "+"}</Text>
            </Pressable>
            {assumptionsOpen ? (
              <View style={styles.assumptionsBody}>
                {SETTING_FIELDS.map((field) => (
                  <View key={field.key} style={styles.inputField}>
                    <Text style={styles.inputLabel}>{field.label}</Text>
                    <View style={styles.inputWrap}>
                      <TextInput
                        accessibilityLabel={field.label}
                        value={draft?.[field.key] ?? ""}
                        onChangeText={(value) => setField(field.key, value)}
                        keyboardType="decimal-pad"
                        style={styles.input}
                        selectTextOnFocus
                      />
                      {field.suffix ? <Text style={styles.inputSuffix}>{field.suffix}</Text> : null}
                    </View>
                    {field.helper ? <Text style={styles.inputHelper}>{field.helper}</Text> : null}
                  </View>
                ))}
                <Pressable accessibilityRole="button" style={styles.recalculateButton} onPress={() => void recalculate()}>
                  <Text style={styles.recalculateText}>Recalculate and save</Text>
                </Pressable>
              </View>
            ) : null}
          </View>

          {plan.ready ? <ProjectionTable rows={plan.rows} /> : <Text style={styles.emptyState}>{plan.note}</Text>}
          <Text style={styles.footnote}>Projection is based on past data. Actual results may differ. Future external investments are not assumed.</Text>
        </>
      ) : !requiresAllVillages ? (
        <Text style={styles.emptyState}>Not enough data to load the full business ledger. Refresh Analytics and try again.</Text>
      ) : null}
    </View>
  );
}

function HistoryTable({ data }: { data: WithdrawalPlannerData }) {
  return (
    <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator style={styles.tableScroller}>
      <View style={styles.historyTable}>
        <View style={styles.tableHeaderRow}>
          <HeaderCell label="Month" width={94} first />
          <HeaderCell label="Lent / New" width={110} />
          <HeaderCell label="Collected" width={110} />
          <HeaderCell label="Renewal settled" width={118} />
          <HeaderCell label="Est. interest" width={110} />
          <HeaderCell label="Expenses" width={100} />
          <HeaderCell label="Due / non-payers" width={120} />
          <HeaderCell label="In rotation" width={110} />
          <HeaderCell label="Cash in hand" width={110} />
          <HeaderCell label="Efficiency" width={95} />
        </View>
        <ScrollView nestedScrollEnabled style={styles.historyRows}>
          {data.history.map((month) => {
            const efficiency = month.scheduledDue > 0 ? (month.collections / month.scheduledDue) * 100 : month.collections > 0 ? 100 : 0;
            return (
              <View key={month.monthStart} style={styles.tableRow}>
                <BodyCell value={month.label} width={94} first />
                <BodyCell value={`${compact(month.principalLent)} / ${month.newCustomers}`} width={110} />
                <BodyCell value={compact(month.collections)} width={110} />
                <BodyCell value={compact(month.rolloverSettlements)} width={118} />
                <BodyCell value={month.interestCollected === null ? "N/A" : compact(month.interestCollected)} width={110} />
                <BodyCell value={compact(month.expenses)} width={100} />
                <BodyCell value={`${compact(month.overdueExposure)} / ${month.nonPayingCustomers}`} width={120} tone={month.overdueExposure > 0 ? "#B42318" : undefined} />
                <BodyCell value={compact(month.capitalInRotation)} width={110} />
                <BodyCell value={month.cashInHand === null ? "N/A" : compact(month.cashInHand)} width={110} />
                <BodyCell value={`${Math.round(efficiency)}%`} width={95} />
              </View>
            );
          })}
        </ScrollView>
      </View>
    </ScrollView>
  );
}

function ProjectionTable({ rows }: { rows: ReturnType<typeof calculateWithdrawalPlan>["rows"] }) {
  return (
    <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator style={styles.tableScroller}>
      <View style={styles.projectionTable}>
        <View style={styles.tableHeaderRow}>
          <HeaderCell label="Month" width={94} first />
          <HeaderCell label="Collections" width={112} />
          <HeaderCell label="New lending" width={112} />
          <HeaderCell label="Profit est." width={112} />
          <HeaderCell label="Risk reserve" width={112} />
          <HeaderCell label="In rotation" width={112} />
          <HeaderCell label="Cash buffer" width={112} />
          <HeaderCell label="Withdrawal" width={130} />
          <HeaderCell label="Cumulative" width={112} />
          <HeaderCell label="Remaining" width={112} />
          <HeaderCell label="Status" width={124} />
        </View>
        <ScrollView nestedScrollEnabled style={styles.projectionRows}>
          {rows.map((row) => {
            const statusTone = row.status === "safe" ? "#137C54" : row.status === "caution" ? "#B45309" : "#64748B";
            const statusLabel = row.status === "safe" ? "SAFE" : row.status === "caution" ? "CAUTION" : "NOT YET";
            return (
              <View key={row.monthStart} style={styles.tableRow}>
                <BodyCell value={row.label} width={94} first />
                <BodyCell value={compact(row.projectedCollections)} width={112} />
                <BodyCell value={compact(row.projectedLending)} width={112} />
                <BodyCell value={compact(row.projectedProfit)} width={112} tone="#0F766E" />
                <BodyCell value={compact(row.badDebtReserve)} width={112} tone="#B42318" />
                <BodyCell value={compact(row.capitalInRotation)} width={112} />
                <BodyCell value={compact(row.cashBuffer)} width={112} tone={row.cashBuffer >= 0 ? undefined : "#B42318"} />
                <View style={[styles.tableCell, styles.withdrawalCell, { width: 130 }]}>
                  <Text style={styles.cellText}>{inr(row.recommendedWithdrawal)}</Text>
                  {row.recommendedWithdrawal > 0 ? (
                    <Text style={styles.cellSubText}>{compact(row.profitWithdrawal)} profit · {compact(row.principalWithdrawal)} principal</Text>
                  ) : null}
                </View>
                <BodyCell value={compact(row.cumulativeWithdrawn)} width={112} />
                <BodyCell value={compact(row.remainingCapital)} width={112} />
                <View style={[styles.tableCell, styles.statusCell, { width: 124 }]}>
                  <Text style={[styles.statusText, { color: statusTone }]}>{statusLabel}</Text>
                  {row.reason ? <Text style={styles.cellSubText} numberOfLines={3}>{row.reason}</Text> : null}
                </View>
              </View>
            );
          })}
        </ScrollView>
      </View>
    </ScrollView>
  );
}

function HeaderCell({ label, width, first = false }: { label: string; width: number; first?: boolean }) {
  return (
    <View style={[styles.tableHeaderCell, { width }, first && styles.stickyHeader, first && stickyMonthCell]}>
      <Text style={styles.tableHeaderText} numberOfLines={2}>{label}</Text>
    </View>
  );
}

function BodyCell({ value, width, first = false, tone }: { value: string; width: number; first?: boolean; tone?: string }) {
  return (
    <View style={[styles.tableCell, { width }, first && styles.stickyBody, first && stickyMonthCell]}>
      <Text style={[styles.cellText, tone ? { color: tone } : null]} numberOfLines={2}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { width: "100%", backgroundColor: "#FFFFFF", borderRadius: 18, padding: 14, gap: 12, borderWidth: 1, borderColor: "#E5EAF0", shadowColor: "#0F172A", shadowOffset: { width: 0, height: 3 }, shadowOpacity: 0.05, shadowRadius: 10, elevation: 2 },
  sectionHeader: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 10 },
  sectionTitleBlock: { flex: 1, gap: 3 },
  sectionTitle: { color: "#17212B", fontSize: 16, fontWeight: "900" },
  sectionSubtitle: { color: "#64748B", fontSize: 11, fontWeight: "600" },
  dataBadge: { backgroundColor: "#EAF5F1", borderRadius: 999, paddingHorizontal: 9, paddingVertical: 5 },
  dataBadgeText: { color: "#137C54", fontSize: 9, fontWeight: "900", letterSpacing: 0.5 },
  summaryGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  summaryCard: { flex: 1, minWidth: 128, minHeight: 105, padding: 11, borderRadius: 13, backgroundColor: "#F7F9FB", borderWidth: 1, borderColor: "#E8EDF2", gap: 5 },
  summaryLabel: { color: "#64748B", fontSize: 9, fontWeight: "900", textTransform: "uppercase", letterSpacing: 0.3 },
  summaryValue: { fontSize: 18, fontWeight: "900", lineHeight: 23 },
  summarySub: { color: "#697586", fontSize: 9.5, fontWeight: "600", lineHeight: 13 },
  metricsRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  metricPill: { flex: 1, minWidth: 92, paddingVertical: 8, paddingHorizontal: 9, borderRadius: 11, backgroundColor: "#F8FAFC", borderWidth: 1, borderColor: "#E8EDF2" },
  metricLabel: { color: "#718096", fontSize: 8.5, fontWeight: "800", textTransform: "uppercase" },
  metricValue: { fontSize: 12, fontWeight: "900", marginTop: 4 },
  notice: { color: "#526174", fontSize: 10.5, lineHeight: 15 },
  warning: { color: "#9A5A00", fontSize: 10.5, lineHeight: 15, fontWeight: "700", backgroundColor: "#FFF7E8", padding: 9, borderRadius: 10 },
  loadingRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 5 },
  bodyText: { color: "#64748B", fontSize: 11, fontWeight: "600" },
  emptyState: { color: "#8A4B08", backgroundColor: "#FFF7E8", borderRadius: 11, padding: 11, fontSize: 11, lineHeight: 16, fontWeight: "700" },
  disclosureGroup: { borderWidth: 1, borderColor: "#E6EBF1", borderRadius: 12, overflow: "hidden" },
  disclosureHeader: { minHeight: 43, flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 11, backgroundColor: "#FAFBFC" },
  disclosureTitle: { color: "#243244", fontSize: 11, fontWeight: "900" },
  disclosureIcon: { color: "#64748B", fontSize: 19, fontWeight: "700" },
  scenarioRow: { flexDirection: "row", gap: 6 },
  scenarioButton: { flex: 1, minHeight: 40, alignItems: "center", justifyContent: "center", borderRadius: 10, borderWidth: 1, borderColor: "#D9E1E8", backgroundColor: "#FFFFFF", paddingHorizontal: 4 },
  scenarioButtonOn: { borderColor: "#0F766E", backgroundColor: "#EAF5F1" },
  scenarioText: { color: "#64748B", fontSize: 9.5, fontWeight: "800" },
  scenarioTextOn: { color: "#0F766E" },
  assumptionsBody: { padding: 10, gap: 9 },
  inputField: { gap: 4 },
  inputLabel: { color: "#44546A", fontSize: 10, fontWeight: "800" },
  inputWrap: { minHeight: 40, borderRadius: 9, borderWidth: 1, borderColor: "#D7E0E8", backgroundColor: "#FFFFFF", flexDirection: "row", alignItems: "center", paddingHorizontal: 10 },
  input: { flex: 1, minHeight: 38, paddingVertical: 7, color: "#17212B", fontSize: 13, fontWeight: "800", outlineStyle: "none" as any },
  inputSuffix: { color: "#64748B", fontSize: 11, fontWeight: "800", paddingLeft: 8 },
  inputHelper: { color: "#7B8794", fontSize: 9.5, lineHeight: 13 },
  recalculateButton: { minHeight: 44, backgroundColor: "#12294A", borderRadius: 10, alignItems: "center", justifyContent: "center", marginTop: 2 },
  recalculateText: { color: "#FFFFFF", fontSize: 12, fontWeight: "900" },
  tableScroller: { width: "100%", maxHeight: 470, borderRadius: 11, borderWidth: 1, borderColor: "#E5EAF0", backgroundColor: "#FFFFFF" },
  historyTable: { minWidth: 960, backgroundColor: "#FFFFFF" },
  projectionTable: { minWidth: 1250, backgroundColor: "#FFFFFF" },
  tableHeaderRow: { flexDirection: "row", backgroundColor: "#F3F6F8", borderBottomWidth: 1, borderBottomColor: "#DCE4EA" },
  tableHeaderCell: { minHeight: 44, paddingHorizontal: 8, paddingVertical: 8, justifyContent: "center", borderRightWidth: 1, borderRightColor: "#E7EDF2", backgroundColor: "#F3F6F8" },
  stickyHeader: { backgroundColor: "#F3F6F8" },
  tableHeaderText: { color: "#607083", fontSize: 8.5, fontWeight: "900", textTransform: "uppercase", letterSpacing: 0.2 },
  historyRows: { maxHeight: 300 },
  projectionRows: { maxHeight: 390 },
  tableRow: { flexDirection: "row", minHeight: 48, borderBottomWidth: 1, borderBottomColor: "#EEF2F5" },
  tableCell: { minHeight: 48, paddingHorizontal: 8, paddingVertical: 7, justifyContent: "center", borderRightWidth: 1, borderRightColor: "#F0F3F6", backgroundColor: "#FFFFFF" },
  stickyBody: { backgroundColor: "#FFFFFF" },
  cellText: { color: "#263445", fontSize: 10.5, fontWeight: "800" },
  cellSubText: { color: "#738194", fontSize: 8.3, lineHeight: 11, marginTop: 2, fontWeight: "600" },
  withdrawalCell: { backgroundColor: "#F8FBFA" },
  statusCell: { alignItems: "flex-start" },
  statusText: { fontSize: 9.5, fontWeight: "900", letterSpacing: 0.2 },
  footnote: { color: "#7B8794", fontSize: 9.5, lineHeight: 14 },
});
