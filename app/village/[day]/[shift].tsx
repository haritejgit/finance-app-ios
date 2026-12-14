import { LinearGradient } from "expo-linear-gradient";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import React, { useCallback, useMemo, useRef, useState } from "react";
import { Alert, Dimensions, FlatList, Modal, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useAuth } from "../../../src/auth-context";
import { AnimatedListItem } from "../../../src/components/AnimatedListItem";
import { AnimatedScreen } from "../../../src/components/AnimatedScreen";
import { useTheme } from "../../../src/theme-context";
import { addVillage, deleteVillage, getVillages, getVillagesFromCache, updateVillageDayShift, updateVillageName } from "../../../src/repository";
import { Village } from "../../../src/types";
import { getVillageLoadMessage } from "../../../src/village-errors";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import Icon from "../../../src/Icon";
import { useLanguage } from "../../../src/language-context";
import { lightImpact } from "../../../src/interactions";

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
const SHIFTS = ["Morning", "Evening"] as const;

function formatDateInput(ts: number) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = `${d.getMonth() + 1}`.padStart(2, "0");
  const day = `${d.getDate()}`.padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseDateInput(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(year, monthIndex, day);
  if (date.getFullYear() !== year || date.getMonth() !== monthIndex || date.getDate() !== day) return null;
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export default function VillageListScreen() {
  const params = useLocalSearchParams<{ day: string; shift: string }>();
  const day = typeof params.day === 'string' ? params.day : Array.isArray(params.day) ? params.day[0] : "Monday";
  const shift = typeof params.shift === 'string' ? params.shift : Array.isArray(params.shift) ? params.shift[0] : "Morning";
  const { user, userProfile, loading: authLoading } = useAuth();
  const { colors } = useTheme();
  const { t } = useLanguage();
  const insets = useSafeAreaInsets();
  const isOwner = !userProfile || userProfile.role !== "nested";
  const effectiveOwnerId = isOwner ? user?.uid : userProfile?.parentUid;
  const [villages, setVillages] = useState<Village[]>([]);
  const [newVillageName, setNewVillageName] = useState("");
  const [addModalVisible, setAddModalVisible] = useState(false);
  const [deleteConfirmVisible, setDeleteConfirmVisible] = useState(false);
  const [villageToDelete, setVillageToDelete] = useState<Village | null>(null);
  const [moveModalVisible, setMoveModalVisible] = useState(false);
  const [villageToMove, setVillageToMove] = useState<Village | null>(null);
  const [editVillageName, setEditVillageName] = useState("");
  const [moveDay, setMoveDay] = useState<string>("Monday");
  const [moveShift, setMoveShift] = useState<string>("Morning");
  const [moveEffectiveDate, setMoveEffectiveDate] = useState(formatDateInput(Date.now()));
  const [moveDateError, setMoveDateError] = useState("");
  const [moveSaving, setMoveSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isUpdating, setIsUpdating] = useState(false);
  const [hasVillageSnapshot, setHasVillageSnapshot] = useState(false);
  const hasVillageSnapshotRef = useRef(false);
  const requestId = useRef(0);
  const [renameModalVisible, setRenameModalVisible] = useState(false);
  const [villageToRename, setVillageToRename] = useState<Village | null>(null);
  const [renameInput, setRenameInput] = useState("");
  const [renameSaving, setRenameSaving] = useState(false);
  const [addSaving, setAddSaving] = useState(false);
  const [deleteSaving, setDeleteSaving] = useState(false);

  const reload = useCallback(async (options?: { fresh?: boolean }) => {
    const activeRequestId = ++requestId.current;
    if (!user || !effectiveOwnerId) {
      setLoading(false);
      return;
    }
    try {
      setLoadError(null);
      setIsUpdating(true);
      if (!hasVillageSnapshotRef.current) setLoading(true);

      // Paint IndexedDB/Firestore cache immediately, then refresh from server.
      const cachedVillages = await getVillagesFromCache(effectiveOwnerId);
      if (activeRequestId !== requestId.current) return;
      if (cachedVillages !== null) {
        setVillages(cachedVillages);
        hasVillageSnapshotRef.current = true;
        setHasVillageSnapshot(true);
        setLoading(false);
      }

      const freshVillages = await getVillages(
        effectiveOwnerId,
        options?.fresh ? false : true,
        (error) => {
          if (activeRequestId === requestId.current) setLoadError(getVillageLoadMessage(error));
        },
      );
      if (activeRequestId !== requestId.current) return;
      setVillages(freshVillages);
      hasVillageSnapshotRef.current = true;
      setHasVillageSnapshot(true);
      // Preserve the refresh error set by the cache fallback callback.
    } catch (error) {
      if (activeRequestId !== requestId.current) return;
      setLoadError(getVillageLoadMessage(error));
    } finally {
      if (activeRequestId === requestId.current) {
        setLoading(false);
        setIsUpdating(false);
      }
    }
  }, [user, effectiveOwnerId]);

  useFocusEffect(useCallback(() => {
    // Wait for Firebase Auth to resolve before fetching
    if (authLoading) return;
    reload({ fresh: true });
    return () => { requestId.current += 1; };
  }, [authLoading, reload]));

  const filtered = useMemo(() => villages.filter((v) => v.dayOfWeek === day && v.shift === shift), [villages, day, shift]);

  const openMoveModal = (village: Village) => {
    lightImpact(); // Android haptic feedback on long press hold
    setVillageToMove(village);
    setEditVillageName(village.name);
    setMoveDay(village.dayOfWeek);
    setMoveShift(village.shift);
    setMoveEffectiveDate(formatDateInput(Date.now()));
    setMoveDateError("");
    setMoveModalVisible(true);
  };

  const closeMoveModal = () => {
    setMoveModalVisible(false);
    setVillageToMove(null);
    setEditVillageName("");
    setMoveDateError("");
  };

  const openRenameModal = (village: Village) => {
    lightImpact();
    setVillageToRename(village);
    setRenameInput(village.name);
    setRenameModalVisible(true);
  };

  const closeRenameModal = () => {
    setRenameModalVisible(false);
    setVillageToRename(null);
    setRenameInput("");
  };

  const handleSaveRename = async () => {
    if (!villageToRename || !renameInput.trim()) return;
    const newName = renameInput.trim();
    
    // Update local UI state immediately!
    const updatedVillages = villages.map(v => 
      v.id === villageToRename.id ? { ...v, name: newName } : v
    );
    setVillages(updatedVillages);
    
    closeRenameModal();
    
    try {
      setRenameSaving(true);
      await updateVillageName(villageToRename.id, newName);
      await reload({ fresh: true });
    } catch (err: any) {
      Alert.alert(t("error"), err.message || "Failed to update village name");
      await reload({ fresh: true }); // Rollback on error
    } finally {
      setRenameSaving(false);
    }
  };

  const saveMove = async () => {
    if (!villageToMove) return;
    const effectiveDate = parseDateInput(moveEffectiveDate);
    if (!effectiveDate) {
      setMoveDateError("Enter effective date as YYYY-MM-DD");
      return;
    }
    setMoveDateError("");
    try {
      setMoveSaving(true);
      // Update name if changed
      if (editVillageName.trim() && editVillageName.trim() !== villageToMove.name) {
        await updateVillageName(villageToMove.id, editVillageName.trim());
      }
      await updateVillageDayShift(villageToMove.id, moveDay, moveShift, effectiveDate);
      closeMoveModal();
      await reload();
    } catch (err: any) {
      Alert.alert(t("error"), err.message || "Failed to update village");
    } finally {
      setMoveSaving(false);
    }
  };

  const closeAddModal = () => {
    setAddModalVisible(false);
    setNewVillageName("");
  };

  const saveVillage = async () => {
    if (!newVillageName.trim() || !user || addSaving) return;
    setAddSaving(true);
    try {
      await addVillage(user.uid, newVillageName.trim(), String(day), String(shift));
      closeAddModal();
      await reload({ fresh: true });
    } catch (error: any) {
      Alert.alert(t("error"), error?.message || "Failed to add village");
    } finally {
      setAddSaving(false);
    }
  };

  const requestDeleteFromMoveModal = () => {
    if (!villageToMove) return;
    const v = villageToMove;
    closeMoveModal();
    setVillageToDelete(v);
    setDeleteConfirmVisible(true);
  };

  const confirmDelete = async () => {
    if (!villageToDelete || deleteSaving) return;
    setDeleteSaving(true);
    try {
      await deleteVillage(villageToDelete.id);
      setDeleteConfirmVisible(false);
      setVillageToDelete(null);
      await reload({ fresh: true });
    } catch (error: any) {
      Alert.alert(t("error"), error?.message || "Failed to delete village");
    } finally {
      setDeleteSaving(false);
    }
  };

  const cancelDelete = () => {
    setDeleteConfirmVisible(false);
    setVillageToDelete(null);
  };

  return (
    <AnimatedScreen style={styles.root}>
    <LinearGradient colors={[colors.background, colors.backgroundSecondary]} style={styles.root}>
      <SafeAreaView style={[styles.safe, { paddingTop: insets.top }]} edges={['top']}>

        {/* Solid navy header */}
        <View style={styles.headerBand}>
          <Text style={styles.header}>{t("villages")}</Text>
          <Text style={styles.sub}>{day} · {shift}</Text>
        </View>

        {/* Body content with overlap */}
        <View style={styles.bodyContent}>

          {loading ? (
            <View style={styles.loadingContainer}>
              <Text style={[styles.loadingText, { color: colors.text }]}>{t("loading")}</Text>
            </View>
          ) : loadError && !hasVillageSnapshot ? (
            <View style={styles.loadingContainer}>
              <Text style={[styles.loadErrorText, { color: colors.text }]}>
                {loadError}
              </Text>
              <Pressable onPress={() => reload({ fresh: true })} accessibilityRole="button">
                <Text style={[styles.retryText, { color: colors.primary }]}>Try again</Text>
              </Pressable>
            </View>
          ) : (
            <>
              {!!loadError && hasVillageSnapshot && (
                <View accessibilityRole="text" style={{ paddingHorizontal: 12, paddingVertical: 8, marginBottom: 8, borderRadius: 10, backgroundColor: colors.backgroundSecondary }}>
                  <Text style={{ color: colors.textSecondary, fontSize: 12 }}>
                    Cached village data · {loadError} <Text onPress={() => reload({ fresh: true })} style={{ color: colors.primary, fontWeight: "700" }}>Try again</Text>
                  </Text>
                </View>
              )}
              {!loadError && isUpdating && hasVillageSnapshot && (
                <Text accessibilityRole="text" style={{ color: colors.textSecondary, fontSize: 12, paddingHorizontal: 4, paddingBottom: 8 }}>Updating village data…</Text>
              )}
              {/* Stat cards */}
              <View style={styles.statsContainer}>
                <View style={styles.statCard}>
                  <Text style={styles.statNumber}>{filtered.length}</Text>
                  <Text style={styles.statLabel}>{t("activeVillages")}</Text>
                </View>
                <View style={styles.statCard}>
                  <Text style={styles.statNumber}>{villages.length}</Text>
                  <Text style={styles.statLabel}>{t("totalVillages")}</Text>
                </View>
              </View>

              <FlatList
                data={filtered}
                keyExtractor={(i) => i.id}
                contentContainerStyle={styles.listContainer}
                showsVerticalScrollIndicator={false}
                removeClippedSubviews
                maxToRenderPerBatch={10}
                windowSize={5}
                initialNumToRender={8}
                getItemLayout={(_, index) => ({ length: 84, offset: 84 * index, index })}
                renderItem={({ item, index }) => (
                  <AnimatedListItem index={index}>
                    <Pressable
                      onPress={() => router.push(`/customer/${item.id}`)}
                      onLongPress={isOwner ? () => openRenameModal(item) : undefined}
                      delayLongPress={450}
                      style={styles.villageCard}
                    >
                      <View style={styles.villageIcon}>
                        <Icon name="business-outline" size={21} color="#12294A" />
                      </View>
                      <View style={styles.villageInfo}>
                        <Text style={styles.villageName}>{item.name}</Text>
                        <Text style={styles.villageSubtext}>{t("tapToViewCustomers")}</Text>
                      </View>
                      <View style={styles.villageIndex}>
                        <Text style={styles.villageIndexText}>{index + 1}</Text>
                      </View>
                    </Pressable>
                  </AnimatedListItem>
                )}
                ListEmptyComponent={
                  <View style={styles.emptyContainer}>
                    <Icon name="home-outline" size={48} color="#9AA6B2" />
                    <Text style={styles.emptyTitle}>{t("noVillages")}</Text>
                    <Text style={styles.emptySubtitle}>{t("addVillageSubtitle")}</Text>
                  </View>
                }
              />
            </>
          )}
        </View>
      </SafeAreaView>

      {!loading && isOwner && (
        <Pressable
          style={[styles.fab, { right: 20, bottom: Math.max(insets.bottom + 18, 28), backgroundColor: colors.coral }]}
          onPress={() => setAddModalVisible(true)}
        >
          <Text style={styles.fabText}>+</Text>
        </Pressable>
      )}

      <Modal
        visible={addModalVisible}
        transparent={true}
        animationType="slide"
        onRequestClose={closeAddModal}
      >
        <View style={styles.moveModalOverlay}>
          <Pressable style={StyleSheet.absoluteFill} onPress={closeAddModal} />
          <View style={[styles.moveSheet, { backgroundColor: colors.card, paddingBottom: Math.max(insets.bottom, 16), borderColor: colors.border }]}>
            <View style={{ width: 40, height: 4, backgroundColor: colors.border, borderRadius: 2, alignSelf: "center", marginBottom: 16 }} />
            
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
              <View style={{ width: 36, height: 36, borderRadius: 10, backgroundColor: colors.primary + '15', alignItems: 'center', justifyContent: 'center', marginRight: 10 }}>
                <Icon name="business-outline" size={20} color={colors.primary} />
              </View>
              <Text style={[styles.moveTitle, { color: colors.text, textAlign: 'left' }]}>{t("addVillageTitle")}</Text>
            </View>
            
            <Text style={[styles.moveSectionLabel, { color: colors.textSecondary, marginBottom: 4 }]}>Schedule Route</Text>
            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 16 }}>
              <View style={{ flex: 1, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.backgroundSecondary, alignItems: 'center' }}>
                <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textSecondary }}>Day</Text>
                <Text style={{ fontSize: 15, fontWeight: '700', color: colors.text, marginTop: 2 }}>{day}</Text>
              </View>
              <View style={{ flex: 1, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.backgroundSecondary, alignItems: 'center' }}>
                <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textSecondary }}>Shift</Text>
                <Text style={{ fontSize: 15, fontWeight: '700', color: colors.text, marginTop: 2 }}>{shift}</Text>
              </View>
            </View>

            <Text style={[styles.moveSectionLabel, { color: colors.textSecondary, marginBottom: 8 }]}>Village Name</Text>
            <TextInput
              placeholder={t("villageNamePlaceholder")}
              value={newVillageName}
              onChangeText={setNewVillageName}
              style={[styles.input, { backgroundColor: colors.backgroundSecondary, borderColor: colors.border, color: colors.text, width: "100%", borderRadius: 12, paddingHorizontal: 16, paddingVertical: 12, marginBottom: 20 }]}
              placeholderTextColor={colors.textSecondary}
              autoCapitalize="words"
              autoCorrect={false}
              autoFocus={true}
            />

            <Pressable
              style={[styles.moveSaveBtn, { backgroundColor: colors.primary }, !newVillageName.trim() && styles.moveSaveBtnDisabled]}
              onPress={saveVillage}
              disabled={!newVillageName.trim() || addSaving}
            >
              <Text style={[styles.moveSaveText, { color: colors.white }]}>{addSaving ? "Saving…" : t("add")}</Text>
            </Pressable>

            <Pressable style={styles.moveCancelBtn} onPress={closeAddModal}>
              <Text style={[styles.moveCancelText, { color: colors.textSecondary }]}>{t("cancel")}</Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      <Modal
        visible={moveModalVisible}
        transparent={true}
        animationType="slide"
        onRequestClose={closeMoveModal}
      >
        <View style={styles.moveModalOverlay}>
          <Pressable style={StyleSheet.absoluteFill} onPress={closeMoveModal} />
          <View style={[styles.moveSheet, { backgroundColor: colors.card, paddingBottom: Math.max(insets.bottom, 16), borderColor: colors.border }]}>
            <Text style={[styles.moveTitle, { color: colors.text }]}>{t("moveVillage")}</Text>
            <TextInput
              placeholder={t("villageNamePlaceholder")}
              value={editVillageName}
              onChangeText={setEditVillageName}
              style={[styles.input, { backgroundColor: colors.backgroundSecondary, borderColor: colors.border, color: colors.text, marginVertical: 12, width: "100%", borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10 }]}
              placeholderTextColor={colors.textSecondary}
              autoCapitalize="words"
              autoCorrect={false}
            />
            <Text style={[styles.moveSectionLabel, { color: colors.textSecondary }]}>{t("day")}</Text>
            <View style={styles.moveChipWrap}>
              {DAYS.map((d) => (
                <Pressable
                  key={d}
                  onPress={() => setMoveDay(d)}
                  style={[styles.moveChip, { borderColor: colors.border, backgroundColor: colors.backgroundSecondary }, moveDay === d && { backgroundColor: colors.primary + '20', borderColor: colors.primary }]}
                >
                  <Text style={[styles.moveChipText, { color: colors.textSecondary }, moveDay === d && { color: colors.primary }]} numberOfLines={1}>
                    {d.slice(0, 3)}
                  </Text>
                </Pressable>
              ))}
            </View>
            <Text style={[styles.moveSectionLabel, { color: colors.textSecondary }]}>{t("shift")}</Text>
            <View style={styles.moveShiftRow}>
              {SHIFTS.map((s) => (
                <Pressable
                  key={s}
                  onPress={() => setMoveShift(s)}
                  style={[styles.moveShiftBtn, { borderColor: colors.border, backgroundColor: colors.backgroundSecondary }, moveShift === s && { backgroundColor: colors.primary + '20', borderColor: colors.primary }]}
                >
                  <Text style={[styles.moveShiftText, { color: colors.textSecondary }, moveShift === s && { color: colors.primary }]}>{s}</Text>
                </Pressable>
              ))}
            </View>
            <Text style={[styles.moveSectionLabel, { color: colors.textSecondary }]}>Effective date</Text>
            <TextInput
              placeholder="YYYY-MM-DD"
              value={moveEffectiveDate}
              onChangeText={setMoveEffectiveDate}
              style={[styles.input, { backgroundColor: colors.backgroundSecondary, borderColor: colors.border, color: colors.text, marginTop: 8, marginBottom: 4, width: "100%", borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10 }]}
              placeholderTextColor={colors.textSecondary}
              autoCapitalize="none"
            />
            {!!moveDateError && <Text style={[styles.moveDateError, { color: colors.error }]}>{moveDateError}</Text>}
            <Pressable
              style={[styles.moveSaveBtn, { backgroundColor: colors.primary }, moveSaving && styles.moveSaveBtnDisabled]}
              onPress={saveMove}
              disabled={moveSaving}
            >
              <Text style={[styles.moveSaveText, { color: colors.white }]}>{moveSaving ? "Saving…" : t("save")}</Text>
            </Pressable>
            <Pressable style={styles.moveCancelBtn} onPress={closeMoveModal}>
              <Text style={[styles.moveCancelText, { color: colors.textSecondary }]}>{t("cancel")}</Text>
            </Pressable>
            <Pressable style={styles.moveDeleteLink} onPress={requestDeleteFromMoveModal}>
              <Text style={[styles.moveDeleteLinkText, { color: colors.error }]}>{t("deleteVillageTitle")}…</Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      <Modal
        visible={renameModalVisible}
        transparent={true}
        animationType="fade"
        onRequestClose={closeRenameModal}
      >
        <View style={styles.modalOverlay}>
          <View style={[styles.confirmDialog, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.confirmTitle, { color: colors.text }]}>{t("renameVillage")}</Text>
            <TextInput
              placeholder={t("villageNamePlaceholder")}
              value={renameInput}
              onChangeText={setRenameInput}
              style={[styles.input, { backgroundColor: colors.backgroundSecondary, borderColor: colors.border, color: colors.text, width: "100%", marginVertical: 12 }]}
              placeholderTextColor={colors.textSecondary}
              autoCapitalize="words"
              autoCorrect={false}
            />
            <View style={styles.confirmButtons}>
              <Pressable style={[styles.cancelBtn, { backgroundColor: colors.border }]} onPress={closeRenameModal}>
                <Text style={[styles.cancelBtnText, { color: colors.textSecondary }]}>{t("cancel")}</Text>
              </Pressable>
              <Pressable
                style={[styles.deleteBtn, { backgroundColor: colors.primary }, !renameInput.trim() && styles.addBtnDisabled]}
                onPress={handleSaveRename}
                disabled={!renameInput.trim() || renameSaving}
              >
                <Text style={[styles.deleteBtnText, { color: colors.white }]}>
                  {renameSaving ? "Saving..." : t("save")}
                </Text>
              </Pressable>
            </View>
            
            <Pressable 
              style={{ marginTop: 16, padding: 8 }} 
              onPress={() => {
                if (villageToRename) {
                  closeRenameModal();
                  openMoveModal(villageToRename);
                }
              }}
            >
              <Text style={{ color: colors.primary, fontSize: 13, fontWeight: "700" }}>
                {t("moreOptions")}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      <Modal
        visible={deleteConfirmVisible}
        transparent={true}
        animationType="fade"
        onRequestClose={cancelDelete}
      >
        <View style={styles.modalOverlay}>
          <View style={[styles.confirmDialog, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.confirmTitle, { color: colors.text }]}>{t("deleteVillageTitle")}</Text>
            <Text style={[styles.confirmMessage, { color: colors.textSecondary }]}>
              {t("deleteVillageConfirm")} {villageToDelete?.name}?
              {'\n\n'}
              {t("deleteVillageWarning")}
            </Text>
            <View style={styles.confirmButtons}>
              <Pressable style={[styles.cancelBtn, { backgroundColor: colors.border }]} onPress={cancelDelete}>
                <Text style={[styles.cancelBtnText, { color: colors.textSecondary }]}>{t("cancel")}</Text>
              </Pressable>
              <Pressable style={[styles.deleteBtn, { backgroundColor: '#ff4444' }, deleteSaving && styles.moveSaveBtnDisabled]} onPress={confirmDelete} disabled={deleteSaving}>
                <Text style={[styles.deleteBtnText, { color: colors.white }]}>{deleteSaving ? "Deleting…" : t("delete")}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </LinearGradient>
    </AnimatedScreen>
  );
}

const screenWidth = Dimensions.get("window").width;

const styles = StyleSheet.create({
  root: { flex: 1 },
  safe: { flex: 1 },

  // Solid navy header band
  headerBand: { backgroundColor: "#12294A", paddingHorizontal: 18, paddingTop: 14, paddingBottom: 28 },
  header: { color: "#FFFFFF", fontSize: 26, fontWeight: "700", marginBottom: 4 },
  sub: { color: "#9FB2C9", fontSize: 13 },

  // Body overlaps header by 20px
  bodyContent: { flex: 1, paddingHorizontal: 14, marginTop: -20 },

  // Stat cards
  statsContainer: { flexDirection: "row", gap: 12, marginBottom: 12 },
  statCard: { flex: 1, backgroundColor: "#FFFFFF", borderWidth: 0.5, borderColor: "#E1E6ED", borderRadius: 12, paddingVertical: 18, paddingHorizontal: 14, alignItems: "center" },
  statNumber: { fontSize: 26, fontWeight: "700", color: "#12294A", marginBottom: 4 },
  statLabel: { fontSize: 12.5, color: "#6B7A8D" },

  input: { flex: 1, borderRadius: 14, paddingHorizontal: 16, paddingVertical: 12, borderWidth: 1, fontSize: 16 },
  addBtnDisabled: { opacity: 0.3 },
  addHint: { fontSize: 13, fontWeight: "700", marginTop: -4, marginBottom: 10, textAlign: "center" },
  listContainer: { paddingBottom: 96 },
  fab: { position: "absolute", width: 58, height: 58, borderRadius: 29, alignItems: "center", justifyContent: "center", shadowColor: "#0f172a", shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.24, shadowRadius: 12, elevation: 8 },
  fabText: { color: "#FFFFFF", fontSize: 34, fontWeight: "600", lineHeight: 38 },

  // Village row card
  villageCard: { backgroundColor: "#FFFFFF", borderWidth: 0.5, borderColor: "#E1E6ED", borderRadius: 14, paddingVertical: 14, paddingHorizontal: 16, marginBottom: 10, flexDirection: "row", alignItems: "center", gap: 14 },
  villageHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  villageIcon: { width: 44, height: 44, borderRadius: 10, backgroundColor: "#D4E2F3", alignItems: "center", justifyContent: "center", flexShrink: 0 },
  villageInfo: { flex: 1, minWidth: 0 },
  villageName: { fontWeight: "600", fontSize: 16, color: "#12294A", marginBottom: 2 },
  villageIndex: { width: 32, height: 32, borderRadius: 16, backgroundColor: "#12294A", justifyContent: "center", alignItems: "center", flexShrink: 0 },
  villageIndexText: { fontWeight: "700", fontSize: 14, color: "#FFFFFF" },
  villageSubtext: { fontSize: 12.5, color: "#9AA6B2" },

  emptyContainer: { flex: 1, justifyContent: "center", alignItems: "center", paddingVertical: 60 },
  emptyIcon: { fontSize: 48, marginBottom: 16 },
  emptyTitle: { color: "#12294A", fontSize: 18, fontWeight: "800", marginBottom: 8 },
  emptySubtitle: { color: "#4B5A6D", fontSize: 14 },
  loadingContainer: { flex: 1, justifyContent: "center", alignItems: "center", paddingVertical: 60 },
  loadingText: { fontSize: 16, fontWeight: "600" },
  loadErrorText: { fontSize: 16, fontWeight: "600", textAlign: "center", marginBottom: 18, paddingHorizontal: 12 },
  retryText: { fontSize: 15, fontWeight: "700", padding: 10 },
  modalOverlay: { 
    flex: 1, 
    backgroundColor: 'rgba(0,0,0,0.5)', 
    justifyContent: 'center', 
    alignItems: 'center',
    paddingHorizontal: 40
  },
  moveModalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.5)",
    justifyContent: "flex-end",
  },
  confirmDialog: {
    borderRadius: 16,
    padding: 24,
    width: '100%',
    maxWidth: 320,
    alignItems: 'center',
    borderWidth: 1,
  },
  confirmTitle: {
    fontSize: 20,
    fontWeight: '700',
    marginBottom: 12,
    textAlign: 'center'
  },
  confirmMessage: {
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
    marginBottom: 24
  },
  confirmButtons: {
    flexDirection: 'row',
    gap: 12,
    width: '100%'
  },
  cancelBtn: {
    flex: 1,
    borderRadius: 12,
    padding: 14,
    alignItems: 'center'
  },
  cancelBtnText: {
    fontSize: 16,
    fontWeight: '600',
  },
  deleteBtn: {
    flex: 1,
    borderRadius: 12,
    padding: 14,
    alignItems: 'center'
  },
  deleteBtnText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#FFFFFF'
  },
  moveSheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 20,
    paddingTop: 20,
    maxHeight: "85%",
    borderWidth: 1,
  },
  moveTitle: {
    fontSize: 20,
    fontWeight: "700",
    textAlign: "center",
  },
  moveVillageName: {
    fontSize: 16,
    fontWeight: "600",
    textAlign: "center",
    marginTop: 6,
    marginBottom: 16,
  },
  moveSectionLabel: {
    fontSize: 12,
    fontWeight: "600",
    marginBottom: 8,
  },
  moveChipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginBottom: 16,
  },
  moveChip: {
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  moveChipText: {
    fontSize: 12,
    fontWeight: "600",
  },
  moveShiftRow: {
    flexDirection: "row",
    gap: 12,
    marginBottom: 20,
  },
  moveShiftBtn: {
    flex: 1,
    paddingVertical: 14,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: "center",
  },
  moveShiftText: {
    fontSize: 15,
    fontWeight: "600",
  },
  moveSaveBtn: {
    borderRadius: 14,
    paddingVertical: 14,
    alignItems: "center",
    marginBottom: 10,
  },
  moveSaveBtnDisabled: {
    opacity: 0.6,
  },
  moveSaveText: {
    fontWeight: "700",
    fontSize: 16,
  },
  moveCancelBtn: {
    paddingVertical: 12,
    alignItems: "center",
  },
  moveCancelText: {
    fontSize: 16,
    fontWeight: "600",
  },
  moveDeleteLink: {
    paddingVertical: 10,
    alignItems: "center",
    marginTop: 4,
  },
  moveDeleteLinkText: {
    fontSize: 14,
    fontWeight: "600",
  },
  moveDateError: {
    fontSize: 12,
    fontWeight: "600",
    marginBottom: 8,
  },
});
