# Customer photo capture and Google Drive setup

The first time an employee opens **Take customer photo**, the app asks them to choose a Google account and approve access. Google returns to the app, which creates (or reuses) a private `Customers` folder in that account's My Drive. The app remembers the connection for that signed-in Firebase user. Later photos upload to the same account without another sign-in. The employee can choose **Change** to connect a different account.

Photo bytes are sent from the app to Firebase Cloud Functions and then to Google Drive. Firebase Storage is not used. Firestore stores photo metadata and Drive file IDs, but never image bytes or Google refresh tokens. Each employee/account refresh token is held in Google Secret Manager and accessed only by the dedicated photo function identity.

## One-time administrator setup

1. In Google Cloud project `finance-for-ios`, enable the Google Drive API. Configure the OAuth consent screen with the app name, support contact, and privacy policy. For production use, publish the consent configuration and complete Google's verification requirements if prompted. While the app is in Testing, add each employee Google account as a test user.
2. Create an OAuth client with application type **Web application**. Add this exact authorized redirect URI:

   `https://us-central1-finance-for-ios.cloudfunctions.net/googleDriveOAuthCallback`

   Add your actual hosted app origin to the backend allowlist if it differs from the built-in Hosting domains listed below.
3. From the project root, set the OAuth client ID and secret using the Firebase CLI's interactive prompts. Do not commit them, put them in an Expo `EXPO_PUBLIC_*` variable, or paste them into chat:

   ```text
   firebase functions:secrets:set GOOGLE_DRIVE_OAUTH_CLIENT_ID
   firebase functions:secrets:set GOOGLE_DRIVE_OAUTH_CLIENT_SECRET
   ```

4. Create the dedicated runtime service account `customer-photo-runtime@finance-for-ios.iam.gserviceaccount.com`. Grant it `roles/datastore.user` and `roles/logging.logWriter`. Create two custom Secret Manager roles: one with only `secretmanager.secrets.create`; another with `secretmanager.versions.add` and `secretmanager.versions.access`. Assign the second role with this resource-name condition, using the project **number** (`67274569577`), because Secret Manager evaluates canonical resource names with the number:

   ```text
   resource.name.startsWith("projects/67274569577/secrets/customer-drive-") ||
   resource.name.startsWith("projects/67274569577/secrets/GOOGLE_DRIVE_OAUTH_CLIENT_ID") ||
   resource.name.startsWith("projects/67274569577/secrets/GOOGLE_DRIVE_OAUTH_CLIENT_SECRET")
   ```

   Do not grant broad project Editor, Owner, or Secret Manager Admin access. The Firebase deploy identity must also be allowed to deploy functions as this runtime account (`iam.serviceAccounts.actAs`).
5. The photo functions use a separate Firebase Functions codebase so their deployment doesn't require credentials for unrelated AI functions. The project-specific config file `functions-customer-photos/.env.finance-for-ios` contains the public allowed website origin. Add any additional HTTPS origin there as a comma-separated value (scheme and hostname, no path). Built-in origins also include `https://karthikeya-finance.firebaseapp.com` and the matching `finance-for-ios` Hosting domains. Native return links use the `financemanager:` scheme.

The app requests the `drive.file` scope, which lets it create and access the files it creates. On the first connection, it creates `My Drive/Customers`; each customer gets a separate folder beneath it. Google Drive's `drive.file` scope intentionally does not grant access to arbitrary existing Drive files. A pre-existing `Customers` folder that the app has never created or been granted may not be visible to the app, so in that case it creates its own app-accessible `Customers` folder.

## Build and deploy

After OAuth setup and runtime account permissions are in place:

```text
npm run build
npm --prefix functions-customer-photos ci
firebase deploy --only functions:customer-photos,firestore,hosting --project finance-for-ios
```

Firebase runs the photo codebase build as a deployment predeploy step. This photo-only deploy does not deploy the default AI functions codebase.

Deploy the Firestore rules and indexes with the feature. The client is denied direct access to photo metadata, upload state, audit data, OAuth state, and Drive connection records. Functions check the signed-in user against the customer owner or an active nested account before capture, listing, upload, and viewing.

Web camera access requires HTTPS and the user's camera permission. Native Android/iOS builds must be rebuilt and released through the existing Expo process to include the capture screen and camera permissions.

## Photo records

Each `customer_photos` record stores the verified customer and book number, Google Drive file ID, the Secret Manager reference needed to retrieve that photo from the account that created it, optional linked loan details, uploader, timestamps, consent, MIME type, and upload status. `customer_photo_uploads` supports safe retry/reconciliation; `customer_photo_audit` tracks connection, upload, retrieval, and failure events without image bytes or credentials. Old photos remain associated with the Google account that stored them if an employee later changes their connected account.

## Employee flow

1. Sign in to the finance app and open a customer's **Take photo** screen.
2. Choose **Choose Google account**, select the email/Drive, and approve access.
3. Review and capture the customer photo, then confirm the upload.
4. On later visits, the saved account is shown and used automatically. Use **Change** to connect another Drive account.

If Google sign-in returns an error, check that the redirect URI, OAuth client secrets, consent-screen test-user list, Hosting origin, and function runtime permissions are configured. A disconnected or revoked Google account must be connected again.
