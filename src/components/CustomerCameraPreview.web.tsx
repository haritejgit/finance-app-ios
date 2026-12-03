import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import type { CapturedCustomerPhoto, CustomerCameraPreviewHandle } from "./CustomerCameraPreview";

type Props = { style?: any; onError: (message: string) => void; onReady: (ready: boolean) => void };

const CustomerCameraPreview = forwardRef<CustomerCameraPreviewHandle, Props>(function CustomerCameraPreview({ style, onError, onReady }, ref) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const callbacksRef = useRef({ onError, onReady });
  const [ready, setReady] = useState(false);
  callbacksRef.current = { onError, onReady };

  useImperativeHandle(ref, () => ({
    capture: (): CapturedCustomerPhoto | null => {
      const video = videoRef.current;
      if (!video || !video.videoWidth || !video.videoHeight) return null;
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, 2000 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const imageUri = canvas.toDataURL("image/jpeg", 0.82);
      if (!imageUri.startsWith("data:image/jpeg;base64,")) return null;
      return { imageUri, imageBase64: imageUri.slice("data:image/jpeg;base64,".length), capturedAt: Date.now() };
    },
  }), []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let active = true;
    const mount = document.createElement("div");
    Object.assign(mount.style, { position: "absolute", inset: "0", overflow: "hidden" });
    host.appendChild(mount);
    const root = createRoot(mount);
    const videoReady = new Promise<HTMLVideoElement>((resolve) => {
      root.render(<video ref={(video) => {
        videoRef.current = video;
        if (video) resolve(video);
      }} autoPlay muted playsInline style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />);
    });

    const startPreview = async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("Live camera preview is not available in this browser. Choose Upload photo instead.");
        const video = await videoReady;
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 960 } },
        });
        if (!active) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        video.srcObject = stream;
        video.onloadedmetadata = () => {
          if (!active) return;
          void video.play()
            .then(() => { setReady(true); callbacksRef.current.onReady(true); })
            .catch(() => callbacksRef.current.onError("Tap the preview or allow camera playback in Safari, then try again."));
        };
      } catch (error: any) {
        if (active) callbacksRef.current.onError(error?.name === "NotAllowedError" ? "Camera access is blocked. Allow camera access in Safari settings, then reopen this page." : error?.message || "Could not start the live camera preview.");
      }
    };
    void startPreview();

    return () => {
      active = false;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      videoRef.current = null;
      root.unmount();
      mount.remove();
    };
  }, []);

  return (
    <View style={[styles.camera, style]}>
      <View ref={(node: any) => { hostRef.current = node as HTMLDivElement | null; }} style={StyleSheet.absoluteFillObject} />
      {!ready ? <View pointerEvents="none" style={styles.loading}>
        <ActivityIndicator color="#fff" />
        <Text style={styles.loadingText}>Starting camera preview…</Text>
      </View> : null}
    </View>
  );
});

const styles = StyleSheet.create({
  camera: { position: "relative", overflow: "hidden", backgroundColor: "#0D1B2A" },
  loading: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center", gap: 10, backgroundColor: "#0D1B2A" },
  loadingText: { color: "#fff", fontSize: 14, fontWeight: "700" },
});

export default CustomerCameraPreview;
