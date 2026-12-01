import * as admin from "firebase-admin";

admin.initializeApp();

export {
  getGoogleDriveConnection,
  beginGoogleDriveOAuth,
  googleDriveOAuthCallback,
  getCustomerPhotoContext,
  listCustomerPhotos,
  uploadCustomerPhoto,
  getCustomerPhoto,
} from "./customer-photos";
