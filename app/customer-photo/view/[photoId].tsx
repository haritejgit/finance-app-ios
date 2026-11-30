import { useLocalSearchParams, router } from "expo-router";
import React, { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Image } from "expo-image";
import { SafeAreaView } from "react-native-safe-area-context";
import { loadCustomerPhoto, photoErrorMessage } from "../../../src/customer-photos";

export default function CustomerPhotoViewScreen() {
  const params = useLocalSearchParams<{ photoId: string }>();
  const photoId = Array.isArray(params.photoId) ? params.photoId[0] : params.photoId;
  const [loading, setLoading] = useState(true);
  const [photo, setPhoto] = useState<Awaited<ReturnType<typeof loadCustomerPhoto>> | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    if (!photoId) { setError("Photo not found."); setLoading(false); return; }
    loadCustomerPhoto(photoId).then((value) => { if (active) setPhoto(value); })
      .catch((reason) => { if (active) setError(photoErrorMessage(reason)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [photoId]);

  return <SafeAreaView style={styles.safe}><ScrollView contentContainerStyle={styles.page}>
    <Pressable style={styles.back} onPress={() => router.back()}><Text style={styles.backText}>‹  Back to customer</Text></Pressable>
    <Text style={styles.title}>Customer photo</Text>
    {loading ? <View style={styles.center}><ActivityIndicator size="large" color="#1565C0" /><Text style={styles.muted}>Loading secure photo…</Text></View> : error ? <View style={styles.errorBox}><Text style={styles.error}>{error}</Text><Pressable style={styles.button} onPress={() => router.back()}><Text style={styles.buttonText}>Return to customer</Text></Pressable></View> : photo ? <>
      <View style={styles.identity}><Text style={styles.name}>{photo.customerName}</Text><Text style={styles.book}>Book No. {photo.bookNumber}</Text></View>
      <Image source={{ uri: `data:${photo.mimeType};base64,${photo.imageBase64}` }} style={styles.image} contentFit="contain" />
      {photo.uploadedAt ? <Text style={styles.muted}>Uploaded {new Date(photo.uploadedAt).toLocaleString("en-IN")}</Text> : null}
      <Pressable style={styles.button} onPress={() => router.back()}><Text style={styles.buttonText}>Return to customer</Text></Pressable>
    </> : null}
  </ScrollView></SafeAreaView>;
}

const styles = StyleSheet.create({ safe: { flex: 1, backgroundColor: "#F4F7FB" }, page: { width: "100%", maxWidth: 760, alignSelf: "center", padding: 20, gap: 16 }, back: { paddingVertical: 8, alignSelf: "flex-start" }, backText: { color: "#1565C0", fontSize: 16, fontWeight: "700" }, title: { color: "#0D1B2A", fontSize: 28, fontWeight: "800" }, identity: { backgroundColor: "#E3F2FD", borderRadius: 14, padding: 16 }, name: { color: "#0D1B2A", fontSize: 20, fontWeight: "800" }, book: { color: "#1565C0", fontSize: 16, fontWeight: "700", marginTop: 4 }, image: { width: "100%", height: 520, borderRadius: 16, backgroundColor: "#0D1B2A" }, center: { alignItems: "center", justifyContent: "center", minHeight: 220, gap: 12 }, muted: { color: "#546E7A", textAlign: "center" }, errorBox: { backgroundColor: "#fff", borderRadius: 14, padding: 18, gap: 16 }, error: { color: "#B42318", lineHeight: 22 }, button: { minHeight: 52, borderRadius: 13, backgroundColor: "#1565C0", alignItems: "center", justifyContent: "center", padding: 12 }, buttonText: { color: "#fff", fontWeight: "800", fontSize: 16 } });
