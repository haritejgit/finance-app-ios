import { useLocalSearchParams, router } from "expo-router";
import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { CameraView, useCameraPermissions, type CameraMountError } from "expo-camera";
import * as ImagePicker from "expo-image-picker";
import { Image } from "expo-image";
import * as Crypto from "expo-crypto";
import * as ExpoLinking from "expo-linking";
import { SafeAreaView } from "react-native-safe-area-context";
import { beginGoogleDriveOAuth, loadCustomerPhotoContext, loadGoogleDriveConnection, photoErrorMessage, uploadCustomerPhoto } from "../../../src/customer-photos";

async function preparePhotoBase64(uri: string, base64: string | null | undefined) {
  if (Platform.OS === "web" && typeof document !== "undefined") {
    const image = document.createElement("img");
    image.src = uri;
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("This photo could not be opened. Choose a JPEG or PNG photo and try again."));
    });
    const scale = Math.min(1, 2000 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not prepare the photo for upload. Please try again.");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const jpeg = canvas.toDataURL("image/jpeg", 0.82);
    if (!jpeg.startsWith("data:image/jpeg;base64,")) throw new Error("Could not prepare the photo as JPEG. Please choose another photo.");
    return jpeg.slice("data:image/jpeg;base64,".length);
  }
  if (!base64) throw new Error("Could not read that photo. Choose a JPEG or PNG image and try again.");
  return base64.replace(/^data:image\/(jpeg|jpg|png);base64,/i, "");
}

export default function CustomerPhotoCaptureScreen() {
  const params = useLocalSearchParams<{ customerId: string; bookNumber?: string; transactionId?: string; driveConnection?: string }>();
  const customerId = Array.isArray(params.customerId) ? params.customerId[0] : params.customerId;
  const requestedBook = Array.isArray(params.bookNumber) ? params.bookNumber[0] : params.bookNumber;
  const transactionId = Array.isArray(params.transactionId) ? params.transactionId[0] : params.transactionId;
  const driveConnectionResult = Array.isArray(params.driveConnection) ? params.driveConnection[0] : params.driveConnection;
  const cameraRef = useRef<CameraView>(null);
  const previewHostRef = useRef<HTMLDivElement | null>(null);
  const webVideoRef = useRef<HTMLVideoElement | null>(null);
  const webStreamRef = useRef<MediaStream | null>(null);
  const [permission, requestPermission] = useCameraPermissions();
  const [customer, setCustomer] = useState<{ customerId: string; customerName: string; bookNumber: string } | null>(null);
  const [loadingCustomer, setLoadingCustomer] = useState(true);
  const [driveEmail, setDriveEmail] = useState("");
  const [loadingDrive, setLoadingDrive] = useState(true);
  const [connectingDrive, setConnectingDrive] = useState(false);
  const [consent, setConsent] = useState(false);
  const [imageBase64, setImageBase64] = useState<string | null>(null);
  const [imageUri, setImageUri] = useState<string | null>(null);
  const [photoTakenAt, setPhotoTakenAt] = useState<number | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [selectingPhoto, setSelectingPhoto] = useState(false);
  const [cameraError, setCameraError] = useState("");
  const [webCameraReady, setWebCameraReady] = useState(false);
  const [message, setMessage] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadKey] = useState(() => Crypto.randomUUID());

  useEffect(() => {
    let active = true;
    if (!customerId) { setLoadingCustomer(false); setCameraError("Customer record not found."); return; }
    loadCustomerPhotoContext(customerId, requestedBook)
      .then((context) => { if (active) setCustomer(context); })
      .catch((error) => { if (active) setCameraError(photoErrorMessage(error)); })
      .finally(() => { if (active) setLoadingCustomer(false); });
    loadGoogleDriveConnection()
      .then((connection) => { if (active) setDriveEmail(connection.connected ? connection.email : ""); })
      .catch((error) => { if (active) setMessage(photoErrorMessage(error)); })
      .finally(() => { if (active) setLoadingDrive(false); });
    if (driveConnectionResult === "connected") setMessage("Google Drive connected. Your photos will be saved to this account.");
    if (driveConnectionResult === "cancelled") setMessage("Google sign-in was cancelled. Connect an account to continue.");
    if (driveConnectionResult === "failed") setMessage("Google Drive could not be connected. Check the setup and try again.");
    if (driveConnectionResult) setConnectingDrive(false);
    return () => { active = false; };
  }, [customerId, requestedBook, driveConnectionResult]);

  useEffect(() => {
    if (Platform.OS !== "web" || !cameraOpen || typeof navigator === "undefined") return;
    let active = true;
    setWebCameraReady(false);
    setCameraError("");
    const startPreview = async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("Live camera preview is not available in this browser. Choose Upload photo instead.");
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 960 } },
        });
        if (!active) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        webStreamRef.current = stream;
        const video = document.createElement("video");
        video.autoplay = true;
        video.muted = true;
        video.playsInline = true;
        video.setAttribute("playsinline", "true");
        Object.assign(video.style, { width: "100%", height: "100%", objectFit: "cover", display: "block" });
        video.srcObject = stream;
        video.onloadedmetadata = () => {
          if (!active) return;
          void video.play().then(() => setWebCameraReady(true)).catch(() => setCameraError("Tap the preview or allow camera playback in Safari, then try again."));
        };
        previewHostRef.current?.replaceChildren(video);
        webVideoRef.current = video;
      } catch (error: any) {
        if (active) setCameraError(error?.name === "NotAllowedError" ? "Camera access is blocked. Allow camera access in Safari settings, then reopen this page." : error?.message || "Could not start the live camera preview.");
      }
    };
    void startPreview();
    return () => {
      active = false;
      if (webVideoRef.current) {
        webVideoRef.current.pause();
        webVideoRef.current.srcObject = null;
        webVideoRef.current.remove();
        webVideoRef.current = null;
      }
      webStreamRef.current?.getTracks().forEach((track) => track.stop());
      webStreamRef.current = null;
      setWebCameraReady(false);
    };
  }, [cameraOpen]);

  const connectGoogleDrive = async () => {
    if (!customerId || connectingDrive) return;
    setConnectingDrive(true);
    setMessage("");
    try {
      let returnUrl: string;
      if (Platform.OS === "web" && typeof window !== "undefined") {
        returnUrl = `${window.location.origin}${window.location.pathname}${window.location.search}`;
      } else {
        returnUrl = ExpoLinking.createURL(`customer-photo/capture/${encodeURIComponent(customerId)}`, {
          isTripleSlashed: true,
          queryParams: { bookNumber: requestedBook, transactionId },
        });
      }
      const authorizationUrl = await beginGoogleDriveOAuth(customerId, returnUrl);
      if (Platform.OS === "web" && typeof window !== "undefined") window.location.assign(authorizationUrl);
      else await Linking.openURL(authorizationUrl);
    } catch (error) {
      setMessage(photoErrorMessage(error));
      setConnectingDrive(false);
    }
  };

  const capture = async () => {
    setMessage("");
    try {
      if (Platform.OS === "web") {
        const video = webVideoRef.current;
        if (!video || !video.videoWidth || !video.videoHeight) throw new Error("The live preview is still starting. Wait a moment and try again.");
        const canvas = document.createElement("canvas");
        const scale = Math.min(1, 2000 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Could not capture the preview. Please try again.");
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
        if (!dataUrl.startsWith("data:image/jpeg;base64,")) throw new Error("Could not capture the preview. Please try again.");
        setImageBase64(dataUrl.slice("data:image/jpeg;base64,".length));
        setImageUri(dataUrl);
        setPhotoTakenAt(Date.now());
        setCameraOpen(false);
        return;
      }
      if (!cameraRef.current) throw new Error("Camera is not ready. Please wait and try again.");
      const photo = await cameraRef.current.takePictureAsync({ imageType: "jpg", quality: 0.5, base64: true, exif: false });
      const capturedAt = Date.now();
      setImageBase64(await preparePhotoBase64(photo.uri, photo.base64));
      setImageUri(photo.uri);
      setPhotoTakenAt(capturedAt);
      setCameraOpen(false);
    } catch (error) { setMessage(photoErrorMessage(error)); }
  };

  const choosePhoto = async () => {
    if (selectingPhoto) return;
    setSelectingPhoto(true);
    setMessage("");
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsEditing: false,
        quality: 0.4,
        base64: true,
        exif: true,
      });
      if (result.canceled) return;
      const selected = result.assets[0];
      if (!selected?.uri) throw new Error("Could not read that photo. Choose a JPEG or PNG image and try again.");
      const exif = selected.exif as Record<string, unknown> | null | undefined;
      const rawDate = exif?.DateTimeOriginal ?? exif?.DateTimeDigitized ?? exif?.DateTime;
      let timestamp: number | null = null;
      if (typeof rawDate === "string") {
        const match = rawDate.match(/^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
        if (match) {
          const [, year, month, day, hour, minute, second] = match;
          const offset = typeof exif?.OffsetTimeOriginal === "string" ? exif.OffsetTimeOriginal : null;
          const isoDate = `${year}-${month}-${day}T${hour}:${minute}:${second}${offset ?? ""}`;
          const date = offset ? new Date(isoDate) : new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
          if (!Number.isNaN(date.getTime())) timestamp = date.getTime();
        }
      }
      setPhotoTakenAt(timestamp ?? Date.now());
      setImageBase64(await preparePhotoBase64(selected.uri, selected.base64));
      setImageUri(selected.uri);
      if (timestamp === null) setMessage("This photo has no capture date in its image details. The selection time will be used on the watermark.");
      setCameraOpen(false);
    } catch (error) { setMessage(photoErrorMessage(error)); }
    finally { setSelectingPhoto(false); }
  };

  const confirmUpload = async () => {
    if (!customer || !imageBase64 || !consent || !photoTakenAt || uploading) return;
    setUploading(true);
    setMessage("");
    try {
      await uploadCustomerPhoto({
        customerId: customer.customerId,
        bookNumber: customer.bookNumber,
        transactionId: transactionId || undefined,
        idempotencyKey: uploadKey,
        imageBase64,
        capturedAt: photoTakenAt,
        consent,
      });
      setMessage("Photo saved securely for this customer.");
      setTimeout(() => router.replace(`/profile/${encodeURIComponent(customer.customerId)}`), 900);
    } catch (error) { setMessage(photoErrorMessage(error)); }
    finally { setUploading(false); }
  };

  const onCameraError = (event: CameraMountError) => setCameraError(event.message || "Camera unavailable. Check camera permission and try again.");

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.page}>
        <Pressable style={styles.back} onPress={() => router.back()}><Text style={styles.backText}>‹  Back to customer</Text></Pressable>
        <Text style={styles.eyebrow}>CUSTOMER RECORD</Text>
        <Text style={styles.title}>Take customer photo</Text>
        {loadingCustomer ? <ActivityIndicator size="large" color="#1565C0" /> : customer ? (
          <View style={styles.identity}>
            <Text style={styles.customerName}>{customer.customerName}</Text>
            <Text style={styles.bookNumber}>Book No. {customer.bookNumber}</Text>
          </View>
        ) : null}

        {loadingDrive ? <ActivityIndicator size="small" color="#1565C0" /> : null}
        {customer && !loadingDrive && !driveEmail ? (
          <View style={styles.permissionBox}>
            <Text style={styles.accountHeading}>Choose where customer photos will be saved</Text>
            <Text style={styles.helper}>Sign in to the Google account that owns the Drive you want to use. We will create a private Customers folder there. This connection is saved for your finance app account.</Text>
            <Pressable disabled={connectingDrive} style={[styles.primaryButton, connectingDrive && styles.disabled]} onPress={() => void connectGoogleDrive()}>
              {connectingDrive ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Choose Google account</Text>}
            </Pressable>
          </View>
        ) : null}
        {customer && !loadingDrive && driveEmail ? (
          <View style={styles.accountBanner}>
            <View style={{ flex: 1 }}>
              <Text style={styles.accountLabel}>Photos save to Customers in</Text>
              <Text style={styles.accountEmail}>{driveEmail}</Text>
            </View>
            <Pressable disabled={connectingDrive} onPress={() => void connectGoogleDrive()}>
              <Text style={styles.changeAccount}>{connectingDrive ? "Opening…" : "Change"}</Text>
            </Pressable>
          </View>
        ) : null}

        {customer && driveEmail ? <Pressable style={styles.consentRow} onPress={() => setConsent((value) => !value)} accessibilityRole="checkbox" accessibilityState={{ checked: consent }}>
          <View style={[styles.checkbox, consent && styles.checkboxChecked]}>{consent ? <Text style={styles.check}>✓</Text> : null}</View>
          <Text style={styles.consentText}>The customer understands and agrees that this photo will be stored securely as a loan disbursement or renewal record.</Text>
        </Pressable> : null}

        {customer && driveEmail && consent && !imageUri && cameraOpen ? (
          permission?.granted ? Platform.OS === "web" ? (
            <View ref={(node: any) => { previewHostRef.current = node as HTMLDivElement | null; }} style={styles.camera}>
              {!webCameraReady ? <View style={styles.previewLoading}><ActivityIndicator color="#fff" /><Text style={styles.previewLoadingText}>Starting camera preview…</Text></View> : null}
            </View>
          ) : <CameraView ref={cameraRef} style={styles.camera} facing="back" onMountError={onCameraError} /> : (
            <View style={styles.permissionBox}>
              <Text style={styles.helper}>Camera access is needed to take this photo. No other image will be substituted.</Text>
              {permission?.canAskAgain === false ? <Text style={styles.helper}>Camera permission is blocked for this site. Enable it in browser settings, then reopen this page.</Text> : null}
              <Pressable disabled={permission?.canAskAgain === false} style={[styles.secondaryButton, permission?.canAskAgain === false && styles.disabled]} onPress={() => { setCameraError(""); void requestPermission(); }}><Text style={styles.secondaryText}>Allow camera access</Text></Pressable>
            </View>
          )
        ) : imageUri ? <Image source={{ uri: imageUri }} style={styles.preview} contentFit="contain" /> : (
          <View style={styles.permissionBox}><Text style={styles.helper}>Choose Take photo to open your camera, or Upload photo to choose an existing JPEG or PNG. Nothing uploads until you confirm.</Text></View>
        )}
        {cameraError ? <Text style={styles.error}>{cameraError}</Text> : null}
        {message ? <Text style={message.startsWith("Photo saved") || message.startsWith("Google Drive connected") ? styles.success : styles.error}>{message}</Text> : null}

        {customer && driveEmail && consent && !imageUri && !cameraOpen ? <View style={styles.actions}>
          <Pressable disabled={selectingPhoto} style={[styles.secondaryButton, styles.choiceButton]} onPress={() => {
            setMessage("");
            if (!permission?.granted) {
              if (permission?.canAskAgain === false) { setCameraError("Camera permission is blocked for this site. Enable it in browser settings, then reopen this page."); return; }
              void requestPermission().then((result) => { if (result.granted) setCameraOpen(true); });
            } else setCameraOpen(true);
          }}><Text style={styles.secondaryText}>Take photo</Text></Pressable>
          <Pressable disabled={selectingPhoto} style={[styles.primaryButton, styles.choiceButton, selectingPhoto && styles.disabled]} onPress={() => void choosePhoto()}>
            {selectingPhoto ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Upload photo</Text>}
          </Pressable>
        </View> : null}
        {customer && driveEmail && consent && cameraOpen ? <View style={styles.actions}>
          <Pressable disabled={uploading} style={styles.secondaryButton} onPress={() => setCameraOpen(false)}><Text style={styles.secondaryText}>Cancel</Text></Pressable>
          <Pressable disabled={!permission?.granted || (Platform.OS === "web" && !webCameraReady)} style={[styles.primaryButton, styles.uploadButton, (!permission?.granted || (Platform.OS === "web" && !webCameraReady)) && styles.disabled]} onPress={() => void capture()}><Text style={styles.primaryText}>Take picture</Text></Pressable>
        </View> : null}
        {imageUri ? <View style={styles.actions}>
          <Pressable disabled={uploading} style={styles.secondaryButton} onPress={() => { setImageUri(null); setImageBase64(null); setPhotoTakenAt(null); setCameraOpen(false); setMessage(""); }}><Text style={styles.secondaryText}>Choose another</Text></Pressable>
          <Pressable disabled={uploading || !consent} style={[styles.primaryButton, styles.uploadButton]} onPress={() => void confirmUpload()}>
            {uploading ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Confirm & upload</Text>}
          </Pressable>
        </View> : null}
        <Text style={styles.footer}>Your photo is watermarked with the verified customer name, book number, and capture date and time before it is stored. Uploaded photos use the date in their image details when available.</Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: "#F4F7FB" }, page: { width: "100%", maxWidth: 680, alignSelf: "center", padding: 20, paddingBottom: 36, gap: 16 },
  back: { paddingVertical: 8, alignSelf: "flex-start" }, backText: { color: "#1565C0", fontSize: 16, fontWeight: "700" },
  eyebrow: { color: "#546E7A", fontWeight: "800", letterSpacing: 1.5, fontSize: 12, marginTop: 8 }, title: { color: "#0D1B2A", fontSize: 28, fontWeight: "800", marginTop: -12 },
  identity: { backgroundColor: "#E3F2FD", borderRadius: 14, padding: 16, borderWidth: 1, borderColor: "#B9DAF7" }, customerName: { color: "#0D1B2A", fontSize: 20, fontWeight: "800" }, bookNumber: { color: "#1565C0", fontSize: 16, fontWeight: "700", marginTop: 4 },
  accountHeading: { color: "#0D1B2A", fontSize: 17, fontWeight: "800", textAlign: "center" }, accountBanner: { flexDirection: "row", alignItems: "center", gap: 12, backgroundColor: "#E8F5E9", borderWidth: 1, borderColor: "#B7D9BA", borderRadius: 14, padding: 14 }, accountLabel: { color: "#3F5C45", fontSize: 12, fontWeight: "600" }, accountEmail: { color: "#1B5E20", fontSize: 15, fontWeight: "800", marginTop: 3 }, changeAccount: { color: "#1565C0", fontSize: 14, fontWeight: "800", padding: 8 },
  consentRow: { flexDirection: "row", alignItems: "flex-start", gap: 12, backgroundColor: "#fff", borderRadius: 14, padding: 15, borderWidth: 1, borderColor: "#DCE4EB" }, checkbox: { width: 24, height: 24, borderRadius: 6, borderWidth: 2, borderColor: "#607D8B", alignItems: "center", justifyContent: "center" }, checkboxChecked: { borderColor: "#1565C0", backgroundColor: "#1565C0" }, check: { color: "#fff", fontWeight: "900" }, consentText: { flex: 1, color: "#263746", lineHeight: 21, fontSize: 14 },
  camera: { width: "100%", height: 420, borderRadius: 16, overflow: "hidden", backgroundColor: "#0D1B2A" }, preview: { width: "100%", height: 420, borderRadius: 16, backgroundColor: "#0D1B2A" }, previewLoading: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center", gap: 10, backgroundColor: "#0D1B2A" }, previewLoadingText: { color: "#fff", fontSize: 14, fontWeight: "700" },
  permissionBox: { minHeight: 180, backgroundColor: "#fff", borderRadius: 16, borderWidth: 1, borderColor: "#DCE4EB", alignItems: "center", justifyContent: "center", padding: 22, gap: 14 }, helper: { color: "#546E7A", textAlign: "center", lineHeight: 22 },
  primaryButton: { minHeight: 54, borderRadius: 13, backgroundColor: "#1565C0", alignItems: "center", justifyContent: "center", paddingHorizontal: 20 }, primaryText: { color: "#fff", fontWeight: "800", fontSize: 16 }, disabled: { opacity: 0.45 }, secondaryButton: { minHeight: 52, borderRadius: 13, borderWidth: 1, borderColor: "#1565C0", alignItems: "center", justifyContent: "center", paddingHorizontal: 20 }, secondaryText: { color: "#1565C0", fontWeight: "800", fontSize: 16 },
  actions: { flexDirection: "row", gap: 12 }, choiceButton: { flex: 1 }, uploadButton: { flex: 1 }, error: { color: "#B42318", backgroundColor: "#FEECEB", borderRadius: 10, padding: 12, lineHeight: 20 }, success: { color: "#1B5E20", backgroundColor: "#E8F5E9", borderRadius: 10, padding: 12 }, footer: { textAlign: "center", color: "#607D8B", fontSize: 12, lineHeight: 18, marginTop: 8 },
});
