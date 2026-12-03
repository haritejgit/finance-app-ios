import React, { forwardRef } from "react";

export type CapturedCustomerPhoto = { imageBase64: string; imageUri: string; capturedAt: number };
export type CustomerCameraPreviewHandle = { capture: () => CapturedCustomerPhoto | null };
type Props = { style?: any; onError: (message: string) => void; onReady: (ready: boolean) => void };

// The customer photo route uses the DOM preview only on web. Native uses Expo Camera.
const CustomerCameraPreview = forwardRef<CustomerCameraPreviewHandle, Props>(function CustomerCameraPreview(_props, _ref) {
  return null;
});

export default CustomerCameraPreview;
