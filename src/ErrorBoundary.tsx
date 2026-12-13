import React from "react";
import type { ErrorBoundaryProps } from "expo-router";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { colors } from "./theme";
import { reportAppError } from "./error-logging";

type State = { error: Error | null };

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error) {
    reportAppError(error, "root-boundary");
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <View style={styles.root}>
        <Text style={styles.title}>Something went wrong</Text>
        <Text style={styles.body}>The app hit an unexpected problem. You can retry without losing your saved data.</Text>
        <Pressable style={styles.button} onPress={() => {
          if (Platform.OS === "web" && typeof window !== "undefined") window.location.reload();
          else this.setState({ error: null });
        }}>
          <Text style={styles.buttonText}>Try again</Text>
        </Pressable>
      </View>
    );
  }
}

export function RouteErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  React.useEffect(() => {
    reportAppError(error, "route-boundary");
  }, [error]);

  return (
    <View style={styles.root}>
      <Text style={styles.title}>This screen hit a problem</Text>
      <Text style={styles.body}>Your saved data is safe. Retry this screen to continue.</Text>
      <Pressable style={styles.button} onPress={() => { void retry(); }}>
        <Text style={styles.buttonText}>Try again</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, backgroundColor: colors.background },
  title: { color: colors.text, fontSize: 24, fontWeight: "800", textAlign: "center", marginBottom: 8 },
  body: { color: colors.textSecondary, fontSize: 15, lineHeight: 22, textAlign: "center", marginBottom: 18 },
  button: { minHeight: 44, borderRadius: 12, backgroundColor: colors.primary, paddingHorizontal: 18, alignItems: "center", justifyContent: "center" },
  buttonText: { color: colors.white, fontSize: 15, fontWeight: "800" },
});

