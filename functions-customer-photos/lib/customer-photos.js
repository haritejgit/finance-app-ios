"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getCustomerPhoto = exports.uploadCustomerPhoto = exports.listCustomerPhotos = exports.getCustomerPhotoContext = exports.googleDriveOAuthCallback = exports.beginGoogleDriveOAuth = exports.getGoogleDriveConnection = void 0;
const admin = __importStar(require("firebase-admin"));
const node_crypto_1 = require("node:crypto");
const node_stream_1 = require("node:stream");
const secret_manager_1 = require("@google-cloud/secret-manager");
const googleapis_1 = require("googleapis");
const sharp_1 = __importDefault(require("sharp"));
const params_1 = require("firebase-functions/params");
const https_1 = require("firebase-functions/v2/https");
const oauthClientId = (0, params_1.defineSecret)("GOOGLE_DRIVE_OAUTH_CLIENT_ID");
const oauthClientSecret = (0, params_1.defineSecret)("GOOGLE_DRIVE_OAUTH_CLIENT_SECRET");
const extraAllowedOrigins = (0, params_1.defineString)("GOOGLE_DRIVE_ALLOWED_WEB_ORIGINS");
const secretManager = new secret_manager_1.SecretManagerServiceClient();
// Firebase Admin is initialized in the existing Functions entrypoint after imports run.
const firestore = () => admin.firestore();
const REGION = "us-central1";
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const PHOTO_SECRET_PREFIX = "customer-drive-";
const PHOTO_RUNTIME_SERVICE_ACCOUNT = "customer-photo-runtime@finance-for-ios.iam.gserviceaccount.com";
function projectId() {
    try {
        const config = JSON.parse(process.env.FIREBASE_CONFIG ?? "{}");
        if (typeof config.projectId === "string" && config.projectId)
            return config.projectId;
    }
    catch { /* use the Cloud Functions project environment */ }
    if (process.env.GCLOUD_PROJECT)
        return process.env.GCLOUD_PROJECT;
    throw new https_1.HttpsError("failed-precondition", "Google Drive connection is not configured for this project.");
}
function callbackUri() {
    return `https://${REGION}-${projectId()}.cloudfunctions.net/googleDriveOAuthCallback`;
}
function oauthClient(redirectUri = callbackUri()) {
    return new googleapis_1.google.auth.OAuth2(oauthClientId.value(), oauthClientSecret.value(), redirectUri);
}
function requireUid(request) {
    if (!request.auth?.uid)
        throw new https_1.HttpsError("unauthenticated", "Sign in again to use customer photos.");
    return request.auth.uid;
}
function requiredString(value, field, max = 160) {
    if (typeof value !== "string" || !value.trim() || value.length > max) {
        throw new https_1.HttpsError("invalid-argument", `Invalid ${field}.`);
    }
    return value.trim();
}
function cleanName(value) {
    return value.normalize("NFKD").replace(/[^\p{L}\p{N}_-]+/gu, "_").replace(/^_+|_+$/g, "").slice(0, 80) || "Customer";
}
async function getAuthorizedCustomer(uid, customerId) {
    const snap = await firestore().collection("customers").doc(customerId).get();
    if (!snap.exists)
        throw new https_1.HttpsError("not-found", "Customer record not found.");
    const customer = snap.data();
    if (customer.id != null && customer.id !== snap.id)
        throw new https_1.HttpsError("failed-precondition", "Customer record identity is inconsistent.");
    const ownerId = String(customer.userId ?? "");
    if (!ownerId)
        throw new https_1.HttpsError("permission-denied", "Customer access is not configured.");
    if (ownerId !== uid) {
        const [profileSnap, nestedSnap] = await Promise.all([
            firestore().collection("users").doc(uid).get(),
            firestore().collection("nestedAccounts").doc(uid).get(),
        ]);
        const profile = profileSnap.data();
        const nested = nestedSnap.data();
        const linkedOwner = profile?.role === "nested" && profile.active !== false && profile.parentUid === ownerId;
        const linkedNested = nestedSnap.exists && nested?.active !== false &&
            (nested?.ownerUid === ownerId || nested?.masterUserId === ownerId);
        if (!linkedOwner && !linkedNested)
            throw new https_1.HttpsError("permission-denied", "You cannot access this customer's photo.");
    }
    return { customer, ownerId };
}
function safeReturnUrl(returnUrl, customerId) {
    let url;
    try {
        url = new URL(returnUrl);
    }
    catch {
        throw new https_1.HttpsError("invalid-argument", "Invalid return page.");
    }
    const expectedPath = `/customer-photo/capture/${encodeURIComponent(customerId)}`;
    if (url.protocol === "https:") {
        const builtIn = [
            "https://karthikeya-finance.web.app",
            "https://karthikeya-finance.firebaseapp.com",
            `https://${projectId()}.web.app`,
            `https://${projectId()}.firebaseapp.com`,
        ];
        const configured = extraAllowedOrigins.value().split(",").map((origin) => origin.trim()).filter(Boolean);
        const allowed = new Set([...builtIn, ...configured]);
        if (!allowed.has(url.origin) || url.pathname !== expectedPath) {
            throw new https_1.HttpsError("permission-denied", "This app address is not approved for Google Drive sign-in.");
        }
        return url.toString();
    }
    if (url.protocol === "financemanager:") {
        const nativePath = `${url.host}${url.pathname}`.replace(/^\/+|\/+$/g, "");
        const expectedNativePath = `customer-photo/capture/${customerId}`;
        if (nativePath !== expectedNativePath)
            throw new https_1.HttpsError("permission-denied", "Invalid app return address.");
        return url.toString();
    }
    throw new https_1.HttpsError("invalid-argument", "Google Drive sign-in must return to Karthikeya Finance.");
}
function addReturnResult(returnUrl, result) {
    const url = new URL(returnUrl);
    url.searchParams.set("driveConnection", result);
    return url.toString();
}
function accountSecretId(uid, email) {
    const digest = (0, node_crypto_1.createHash)("sha256").update(`${uid}:${email.trim().toLowerCase()}`).digest("hex").slice(0, 32);
    return `${PHOTO_SECRET_PREFIX}${digest}`;
}
function secretResource(secretId) {
    return `projects/${projectId()}/secrets/${secretId}`;
}
async function createSecretIfMissing(secretId) {
    try {
        await secretManager.createSecret({
            parent: `projects/${projectId()}`,
            secretId,
            secret: { replication: { automatic: {} }, labels: { purpose: "customer-photo-drive" } },
        });
    }
    catch (error) {
        const code = Number(error?.code ?? 0);
        if (code !== 6 && !String(error?.message ?? "").includes("ALREADY_EXISTS"))
            throw error;
    }
}
async function saveDriveCredentials(secretId, value) {
    await createSecretIfMissing(secretId);
    await secretManager.addSecretVersion({
        parent: secretResource(secretId),
        payload: { data: Buffer.from(JSON.stringify(value), "utf8") },
    });
}
async function readDriveCredentials(secretId) {
    if (!new RegExp(`^${PHOTO_SECRET_PREFIX}[a-f0-9]{32}$`).test(secretId)) {
        throw new https_1.HttpsError("failed-precondition", "The saved Google Drive connection needs administrator review.");
    }
    try {
        const [version] = await secretManager.accessSecretVersion({ name: `${secretResource(secretId)}/versions/latest` });
        const payload = version.payload?.data;
        const value = JSON.parse(Buffer.from(payload).toString("utf8"));
        if (typeof value.refreshToken !== "string" || typeof value.googleEmail !== "string")
            throw new Error("Invalid saved credentials.");
        return value;
    }
    catch (error) {
        console.error("Google Drive credential retrieval failed", { secretId, code: error?.code ?? "unknown" });
        throw new https_1.HttpsError("failed-precondition", "Your Google Drive connection needs to be set up again.");
    }
}
async function driveClient(secretId) {
    const credentials = await readDriveCredentials(secretId);
    const auth = oauthClient();
    auth.setCredentials({ refresh_token: credentials.refreshToken });
    return { drive: googleapis_1.google.drive({ version: "v3", auth }), credentials };
}
async function getCurrentDriveIntegration(uid) {
    const snap = await firestore().collection("google_drive_integrations").doc(uid).get();
    if (!snap.exists || typeof snap.get("secretId") !== "string" || typeof snap.get("customersFolderId") !== "string") {
        throw new https_1.HttpsError("failed-precondition", "Connect a Google account before uploading customer photos.");
    }
    return { email: String(snap.get("googleEmail") ?? ""), secretId: snap.get("secretId"), customersFolderId: snap.get("customersFolderId") };
}
async function ensureCustomersFolder(drive) {
    const existing = await drive.files.list({
        q: `name = 'Customers' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
        fields: "files(id)", pageSize: 1,
    });
    if (existing.data.files?.[0]?.id)
        return existing.data.files[0].id;
    const created = await drive.files.create({
        // Without a parent, Drive creates the folder in the account's My Drive root.
        requestBody: { name: "Customers", mimeType: "application/vnd.google-apps.folder" },
        fields: "id",
    });
    if (!created.data.id)
        throw new https_1.HttpsError("internal", "Could not create the Customers folder in Google Drive.");
    return created.data.id;
}
async function ensureCustomerFolder(drive, parentId, book, customerId, name) {
    const folderName = `BOOK${cleanName(book)}_${cleanName(name)}_${cleanName(customerId)}`;
    const escaped = folderName.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const existing = await drive.files.list({
        q: `'${parentId}' in parents and name = '${escaped}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
        fields: "files(id)", pageSize: 1,
    });
    if (existing.data.files?.[0]?.id)
        return existing.data.files[0].id;
    const created = await drive.files.create({ requestBody: { name: folderName, mimeType: "application/vnd.google-apps.folder", parents: [parentId] }, fields: "id" });
    if (!created.data.id)
        throw new https_1.HttpsError("internal", "Could not prepare the customer photo folder.");
    return created.data.id;
}
async function addVerifiedWatermark(input, customerName, bookNumber, capturedAt) {
    const metadata = await (0, sharp_1.default)(input, { failOn: "error" }).metadata();
    if (!metadata.width || !metadata.height || metadata.width < 320 || metadata.height < 240)
        throw new https_1.HttpsError("invalid-argument", "The captured image is too small. Retake the photo with the camera.");
    const image = await (0, sharp_1.default)(input).rotate().resize({ width: Math.min(metadata.width, 2000), withoutEnlargement: true }).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
    const resized = await (0, sharp_1.default)(image).metadata();
    const w = resized.width;
    const h = resized.height;
    const fontSize = Math.max(16, Math.round(w * 0.018));
    const pad = Math.round(fontSize * 0.65);
    const badgeWidth = Math.min(Math.round(w * 0.68), 760);
    const maxChars = Math.max(12, Math.floor((badgeWidth - pad * 2) / (fontSize * 0.58)));
    const wrap = (value, limit) => {
        const result = [];
        let line = "";
        for (const word of value.trim().split(/\s+/)) {
            let remaining = word;
            while (remaining.length > limit) {
                if (line) {
                    result.push(line);
                    line = "";
                }
                result.push(remaining.slice(0, limit));
                remaining = remaining.slice(limit);
            }
            const next = line ? `${line} ${remaining}` : remaining;
            if (next.length > limit) {
                result.push(line);
                line = remaining;
            }
            else
                line = next;
        }
        if (line)
            result.push(line);
        return result.length ? result : [""];
    };
    const nameLines = wrap(customerName, maxChars);
    const captureDate = new Date(capturedAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "medium", hour12: true });
    const textLines = [...nameLines, `Book No. ${bookNumber}`, `Captured: ${captureDate}`];
    const lineSpacing = Math.round(fontSize * 1.3);
    const badgeHeight = lineSpacing * textLines.length + pad * 2;
    const margin = Math.max(10, Math.round(w * 0.012));
    if (badgeHeight + margin * 2 >= h)
        throw new https_1.HttpsError("invalid-argument", "The customer name needs a larger camera image for a readable watermark.");
    const safeXml = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const labels = textLines.map((line, index) => `<text x="${badgeWidth - pad}" y="${pad + fontSize + lineSpacing * index}" text-anchor="end" font-family="Arial, sans-serif" font-size="${fontSize}" font-weight="600" fill="#ffffff">${safeXml(line)}</text>`).join("");
    const svg = Buffer.from(`<svg width="${badgeWidth}" height="${badgeHeight}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" rx="${Math.round(fontSize * 0.45)}" fill="#101820" fill-opacity="0.78"/>${labels}</svg>`);
    return (0, sharp_1.default)(image).composite([{ input: svg, left: w - badgeWidth - margin, top: h - badgeHeight - margin }]).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
}
exports.getGoogleDriveConnection = (0, https_1.onCall)({ region: REGION, serviceAccount: PHOTO_RUNTIME_SERVICE_ACCOUNT }, async (request) => {
    const uid = requireUid(request);
    const snap = await firestore().collection("google_drive_integrations").doc(uid).get();
    return { connected: snap.exists && typeof snap.get("secretId") === "string", email: snap.exists ? String(snap.get("googleEmail") ?? "") : "" };
});
exports.beginGoogleDriveOAuth = (0, https_1.onCall)({ region: REGION, serviceAccount: PHOTO_RUNTIME_SERVICE_ACCOUNT, secrets: [oauthClientId, oauthClientSecret] }, async (request) => {
    const uid = requireUid(request);
    const customerId = requiredString(request.data?.customerId, "customer ID", 120);
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(customerId))
        throw new https_1.HttpsError("invalid-argument", "Invalid customer ID.");
    await getAuthorizedCustomer(uid, customerId);
    const returnUrl = safeReturnUrl(requiredString(request.data?.returnUrl, "return address", 1500), customerId);
    const state = (0, node_crypto_1.randomBytes)(32).toString("base64url");
    await firestore().collection("google_drive_oauth_states").doc(state).create({ uid, customerId, returnUrl, expiresAt: admin.firestore.Timestamp.fromMillis(Date.now() + 10 * 60 * 1000), createdAt: admin.firestore.FieldValue.serverTimestamp() });
    const url = oauthClient().generateAuthUrl({
        access_type: "offline",
        include_granted_scopes: true,
        prompt: "select_account consent",
        response_type: "code",
        scope: ["openid", "email", "https://www.googleapis.com/auth/drive.file"],
        state,
    });
    return { authorizationUrl: url };
});
exports.googleDriveOAuthCallback = (0, https_1.onRequest)({ region: REGION, serviceAccount: PHOTO_RUNTIME_SERVICE_ACCOUNT, timeoutSeconds: 120, secrets: [oauthClientId, oauthClientSecret] }, async (request, response) => {
    const stateValue = request.query.state;
    const state = typeof stateValue === "string" ? stateValue : "";
    if (!/^[A-Za-z0-9_-]{40,60}$/.test(state)) {
        response.status(400).send("Invalid Google sign-in state. Return to Karthikeya Finance and try again.");
        return;
    }
    const stateRef = firestore().collection("google_drive_oauth_states").doc(state);
    const stateData = await firestore().runTransaction(async (transaction) => {
        const snap = await transaction.get(stateRef);
        if (!snap.exists || (snap.get("expiresAt")?.toMillis?.() ?? 0) < Date.now())
            return null;
        transaction.delete(stateRef);
        return snap.data();
    });
    if (!stateData || typeof stateData.returnUrl !== "string") {
        response.status(400).send("This Google sign-in request expired. Return to Karthikeya Finance and try again.");
        return;
    }
    const returnUrl = stateData.returnUrl;
    if (typeof request.query.error === "string" || typeof request.query.code !== "string") {
        response.redirect(303, addReturnResult(returnUrl, "cancelled"));
        return;
    }
    const uid = String(stateData.uid ?? "");
    const customerId = String(stateData.customerId ?? "");
    let phase = "oauth_exchange";
    try {
        const client = oauthClient();
        const { tokens } = await client.getToken(request.query.code);
        if (!tokens.access_token)
            throw new Error("OAuth exchange returned no access token.");
        client.setCredentials(tokens);
        phase = "google_account_lookup";
        const userInfo = await googleapis_1.google.oauth2({ version: "v2", auth: client }).userinfo.get();
        const email = String(userInfo.data.email ?? "").trim().toLowerCase();
        if (!email)
            throw new Error("Google did not return an account email.");
        const secretId = accountSecretId(uid, email);
        phase = "existing_refresh_token_lookup";
        const existingSecret = tokens.refresh_token ? null : await readDriveCredentials(secretId).catch(() => null);
        const refreshToken = tokens.refresh_token ?? existingSecret?.refreshToken;
        if (!refreshToken)
            throw new Error("Google did not issue offline access for this account.");
        phase = "drive_api_authorization";
        const { drive } = await driveClientWithToken(refreshToken);
        phase = "customers_folder";
        const customersFolderId = await ensureCustomersFolder(drive);
        phase = "save_drive_credentials";
        await saveDriveCredentials(secretId, { refreshToken, googleEmail: email });
        phase = "save_connection";
        await firestore().collection("google_drive_integrations").doc(uid).set({ uid, googleEmail: email, secretId, customersFolderId, connectedAt: admin.firestore.FieldValue.serverTimestamp() });
        phase = "write_audit";
        await firestore().collection("customer_photo_audit").add({ event: "drive_connected", uid, customerId, createdAt: admin.firestore.FieldValue.serverTimestamp() });
        response.redirect(303, addReturnResult(returnUrl, "connected"));
    }
    catch (error) {
        const responseData = error?.response?.data;
        const apiReason = responseData?.error?.errors?.[0]?.reason ?? responseData?.error?.status ?? responseData?.error ?? undefined;
        console.error("Google Drive account connection failed", { uid, customerId, phase, code: error?.code ?? "unknown", status: error?.response?.status ?? null, apiReason: typeof apiReason === "string" ? apiReason.slice(0, 120) : undefined });
        response.redirect(303, addReturnResult(returnUrl, "failed"));
    }
});
async function driveClientWithToken(refreshToken) {
    const auth = oauthClient();
    auth.setCredentials({ refresh_token: refreshToken });
    const drive = googleapis_1.google.drive({ version: "v3", auth });
    await auth.getAccessToken();
    return { drive, auth };
}
exports.getCustomerPhotoContext = (0, https_1.onCall)({ region: REGION, serviceAccount: PHOTO_RUNTIME_SERVICE_ACCOUNT }, async (request) => {
    const uid = requireUid(request);
    const customerId = requiredString(request.data?.customerId, "customer ID", 120);
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(customerId))
        throw new https_1.HttpsError("invalid-argument", "Invalid customer ID.");
    const { customer } = await getAuthorizedCustomer(uid, customerId);
    if (!String(customer.name ?? "").trim() || customer.numericalId == null)
        throw new https_1.HttpsError("failed-precondition", "This customer is missing a name or book number.");
    const requestedBookNumber = request.data?.bookNumber;
    if (requestedBookNumber != null && String(requestedBookNumber) !== String(customer.numericalId)) {
        throw new https_1.HttpsError("failed-precondition", "The customer book number no longer matches this record.");
    }
    return { customerId, customerName: String(customer.name ?? ""), bookNumber: String(customer.numericalId ?? "") };
});
exports.listCustomerPhotos = (0, https_1.onCall)({ region: REGION, serviceAccount: PHOTO_RUNTIME_SERVICE_ACCOUNT }, async (request) => {
    const uid = requireUid(request);
    const customerId = requiredString(request.data?.customerId, "customer ID", 120);
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(customerId))
        throw new https_1.HttpsError("invalid-argument", "Invalid customer ID.");
    const { ownerId } = await getAuthorizedCustomer(uid, customerId);
    const photos = await firestore().collection("customer_photos").where("ownerId", "==", ownerId).where("customerId", "==", customerId).orderBy("uploadedAt", "desc").limit(25).get();
    return { photos: photos.docs.map((d) => ({ id: d.id, customerId: d.get("customerId"), bookNumber: d.get("bookNumber"), customerName: d.get("customerName"), transactionId: d.get("transactionId") ?? null, transactionType: d.get("transactionType") ?? null, loanPrincipalAmount: d.get("loanPrincipalAmount") ?? null, uploadedAt: d.get("uploadedAt")?.toMillis?.() ?? null })) };
});
exports.uploadCustomerPhoto = (0, https_1.onCall)({ region: REGION, serviceAccount: PHOTO_RUNTIME_SERVICE_ACCOUNT, timeoutSeconds: 120, memory: "1GiB", secrets: [oauthClientId, oauthClientSecret], maxInstances: 10 }, async (request) => {
    const uid = requireUid(request);
    const customerId = requiredString(request.data?.customerId, "customer ID", 120);
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(customerId))
        throw new https_1.HttpsError("invalid-argument", "Invalid customer ID.");
    const idempotencyKey = requiredString(request.data?.idempotencyKey, "upload reference", 80);
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(idempotencyKey))
        throw new https_1.HttpsError("invalid-argument", "Invalid upload reference.");
    const imageBase64 = requiredString(request.data?.imageBase64, "captured image", MAX_IMAGE_BYTES * 1.4);
    const requestedCaptureAt = Number(request.data?.capturedAt);
    const capturedAt = Number.isSafeInteger(requestedCaptureAt) && requestedCaptureAt >= Date.UTC(2000, 0, 1) && requestedCaptureAt <= Date.now() + 5 * 60_000
        ? requestedCaptureAt
        : Date.now();
    if (request.data?.consent !== true)
        throw new https_1.HttpsError("failed-precondition", "Customer consent is required before upload.");
    const { customer, ownerId } = await getAuthorizedCustomer(uid, customerId);
    const bookNumber = String(customer.numericalId ?? "");
    if (!bookNumber || (request.data?.bookNumber != null && String(request.data.bookNumber) !== bookNumber)) {
        throw new https_1.HttpsError("failed-precondition", "The customer book number does not match the record.");
    }
    const integration = await getCurrentDriveIntegration(uid);
    const transactionId = request.data?.transactionId == null ? null : requiredString(request.data.transactionId, "transaction ID", 120);
    const transactionType = transactionId ? "loan" : null;
    if (transactionId && !/^[A-Za-z0-9_-]{1,120}$/.test(transactionId))
        throw new https_1.HttpsError("invalid-argument", "Invalid transaction ID.");
    let loanPrincipalAmount = null;
    if (transactionId) {
        const txn = await firestore().collection("loans").doc(transactionId).get();
        if (!txn.exists || txn.get("customerId") !== customerId || txn.get("userId") !== ownerId) {
            throw new https_1.HttpsError("failed-precondition", "The selected loan is not linked to this customer.");
        }
        const principalAmount = txn.get("principalAmount");
        loanPrincipalAmount = typeof principalAmount === "number" && Number.isFinite(principalAmount) && principalAmount > 0 ? principalAmount : null;
    }
    // iOS Safari and image pickers can return HEIC/AVIF/WebP data URLs. Strip
    // their MIME header too; sharp below safely decodes and re-encodes to JPEG.
    const data = imageBase64.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "");
    const source = Buffer.from(data, "base64");
    if (!source.length)
        throw new https_1.HttpsError("invalid-argument", "Choose a JPEG or PNG photo up to 6 MB.");
    if (source.length > MAX_IMAGE_BYTES)
        throw new https_1.HttpsError("invalid-argument", "This photo is larger than 6 MB. Choose a smaller photo or retake it at a lower resolution.");
    try {
        const imageInfo = await (0, sharp_1.default)(source, { failOn: "error" }).metadata();
        if (!imageInfo.width || !imageInfo.height || !["jpeg", "png", "webp", "heif", "avif"].includes(imageInfo.format ?? "")) {
            throw new https_1.HttpsError("invalid-argument", `This photo format (${imageInfo.format ?? "unknown"}) is not supported. Choose JPEG, PNG, HEIC, or WebP.`);
        }
    }
    catch (error) {
        if (error instanceof https_1.HttpsError)
            throw error;
        // Keep image contents out of logs. These fields identify whether a client
        // sent a data URL or malformed/truncated base64 without exposing the photo.
        console.warn("Customer photo image decode failed", {
            byteLength: source.length,
            dataUrlMime: imageBase64.match(/^data:image\/([^;,]+)/i)?.[1] ?? null,
            headerHex: source.subarray(0, 8).toString("hex"),
            decoderError: error instanceof Error ? error.message : "unknown decoder error",
        });
        throw new https_1.HttpsError("invalid-argument", "This photo could not be decoded. Retake it or choose a JPEG, PNG, HEIC, or WebP photo.");
    }
    const uploadRef = firestore().collection("customer_photo_uploads").doc(`${uid}_${idempotencyKey}`);
    const photoRef = firestore().collection("customer_photos").doc((0, node_crypto_1.createHash)("sha256").update(`${uid}:${idempotencyKey}`).digest("hex"));
    const prior = await photoRef.get();
    if (prior.exists) {
        if (prior.get("customerId") !== customerId || prior.get("uploadedBy") !== uid || prior.get("ownerId") !== ownerId)
            throw new https_1.HttpsError("permission-denied", "This upload reference belongs to another customer record.");
        return { photoId: photoRef.id, uploadedAt: prior.get("uploadedAt")?.toMillis?.() ?? Date.now() };
    }
    let alreadyComplete = false;
    await firestore().runTransaction(async (transaction) => {
        const current = await transaction.get(uploadRef);
        if (current.exists) {
            if (current.get("uid") !== uid || current.get("customerId") !== customerId || current.get("ownerId") !== ownerId)
                throw new https_1.HttpsError("permission-denied", "This upload reference belongs to another customer record.");
            if (current.get("status") === "complete") {
                alreadyComplete = true;
                return;
            }
            if (current.get("status") === "processing" || current.get("status") === "drive_uploaded") {
                const updatedAt = current.get("updatedAt");
                const updatedMs = typeof updatedAt?.toMillis === "function" ? updatedAt.toMillis() : 0;
                if (updatedMs && Date.now() - updatedMs < 180_000)
                    throw new https_1.HttpsError("aborted", "This photo is still being saved. Wait a moment and try again.");
            }
            transaction.set(uploadRef, { status: "processing", updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
            return;
        }
        transaction.create(uploadRef, { uid, ownerId, customerId, idempotencyKey, status: "processing", updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    });
    if (alreadyComplete) {
        const saved = await photoRef.get();
        if (saved.exists && saved.get("customerId") === customerId && saved.get("uploadedBy") === uid)
            return { photoId: photoRef.id, uploadedAt: saved.get("uploadedAt")?.toMillis?.() ?? Date.now() };
        throw new https_1.HttpsError("internal", "The saved photo record needs administrator review.");
    }
    let uploadPhase = "watermark";
    try {
        const watermarked = await addVerifiedWatermark(source, String(customer.name ?? "Customer"), bookNumber, capturedAt);
        uploadPhase = "drive_credentials";
        const { drive } = await driveClient(integration.secretId);
        uploadPhase = "customer_folder";
        const parentId = await ensureCustomerFolder(drive, integration.customersFolderId, bookNumber, customerId, String(customer.name ?? "Customer"));
        uploadPhase = "find_existing_drive_file";
        const priorDrive = await drive.files.list({ q: `'${parentId}' in parents and appProperties has { key='idempotencyKey' and value='${idempotencyKey}' } and trashed = false`, fields: "files(id,name)", pageSize: 1 });
        let fileId = priorDrive.data.files?.[0]?.id;
        if (!fileId) {
            uploadPhase = "upload_to_drive";
            const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
            const name = `BOOK${cleanName(bookNumber)}_${cleanName(String(customer.name ?? "Customer"))}_${stamp}_${idempotencyKey.slice(0, 8)}.jpg`;
            const uploaded = await drive.files.create({
                requestBody: { name, mimeType: "image/jpeg", parents: [parentId], appProperties: { idempotencyKey, customerId, ownerId } },
                media: { mimeType: "image/jpeg", body: node_stream_1.Readable.from([watermarked]) }, fields: "id",
            });
            fileId = uploaded.data.id ?? undefined;
        }
        if (!fileId)
            throw new Error("Google Drive did not return a photo file ID.");
        uploadPhase = "save_photo_record";
        await uploadRef.set({ googleDriveFileId: fileId, status: "drive_uploaded", updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
        const now = admin.firestore.FieldValue.serverTimestamp();
        const batch = firestore().batch();
        batch.set(photoRef, { ownerId, customerId, bookNumber, customerName: String(customer.name ?? ""), googleDriveFileId: fileId, driveSecretId: integration.secretId, transactionId, transactionType, loanPrincipalAmount, uploadedBy: uid, capturedAt: admin.firestore.Timestamp.fromMillis(capturedAt), uploadedAt: now, mimeType: "image/jpeg", fileSize: watermarked.length, status: "complete", consentRecordedAt: now, idempotencyKey });
        batch.set(uploadRef, { status: "complete", photoId: photoRef.id, googleDriveFileId: fileId, updatedAt: now }, { merge: true });
        await batch.commit();
        uploadPhase = "write_audit_record";
        await firestore().collection("customer_photo_audit").add({ event: "upload_success", uid, ownerId, customerId, photoId: photoRef.id, createdAt: now });
        const saved = await photoRef.get();
        return { photoId: photoRef.id, uploadedAt: saved.get("uploadedAt")?.toMillis?.() ?? Date.now() };
    }
    catch (error) {
        const metadataSaved = (await photoRef.get().catch(() => null))?.exists === true;
        if (!metadataSaved)
            await uploadRef.set({ status: "failed_or_reconcilable", updatedAt: admin.firestore.FieldValue.serverTimestamp(), errorCode: error instanceof https_1.HttpsError ? error.code : "upload-failed" }, { merge: true }).catch(() => undefined);
        await firestore().collection("customer_photo_audit").add({ event: "upload_failure", uid, ownerId, customerId, createdAt: admin.firestore.FieldValue.serverTimestamp(), errorCode: error instanceof https_1.HttpsError ? error.code : "upload-failed" }).catch(() => undefined);
        if (error instanceof https_1.HttpsError)
            throw error;
        const driveStatus = Number(error?.response?.status ?? error?.code ?? 0);
        const driveReason = String(error?.response?.data?.error?.errors?.[0]?.reason ?? "");
        if (driveReason.toLowerCase().includes("quota") || driveStatus === 429)
            throw new https_1.HttpsError("resource-exhausted", "Google Drive is temporarily over quota. Contact your administrator before retrying.");
        if (driveStatus === 403 || driveStatus === 404)
            throw new https_1.HttpsError("failed-precondition", "Google Drive access is unavailable. Contact your administrator.");
        console.error("Customer photo upload failed", {
            phase: uploadPhase,
            errorName: error instanceof Error ? error.name : "unknown",
            code: String(error?.code ?? "unknown"),
            httpStatus: Number(error?.response?.status ?? 0) || null,
            apiReason: String(error?.response?.data?.error?.errors?.[0]?.reason ?? "") || null,
        });
        throw new https_1.HttpsError("unavailable", "Photo upload could not be completed. Retry when the connection is stable.");
    }
});
exports.getCustomerPhoto = (0, https_1.onCall)({ region: REGION, serviceAccount: PHOTO_RUNTIME_SERVICE_ACCOUNT, timeoutSeconds: 60, memory: "512MiB", secrets: [oauthClientId, oauthClientSecret] }, async (request) => {
    const uid = requireUid(request);
    const photoId = requiredString(request.data?.photoId, "photo ID", 128);
    const photoRef = firestore().collection("customer_photos").doc(photoId);
    const snap = await photoRef.get();
    if (!snap.exists)
        throw new https_1.HttpsError("not-found", "Photo not found for this customer.");
    const photo = snap.data();
    const { ownerId } = await getAuthorizedCustomer(uid, String(photo.customerId));
    if (ownerId !== photo.ownerId)
        throw new https_1.HttpsError("permission-denied", "You do not have access to this customer's photo.");
    try {
        const { drive } = await driveClient(String(photo.driveSecretId ?? ""));
        const result = await drive.files.get({ fileId: String(photo.googleDriveFileId), alt: "media" }, { responseType: "arraybuffer" });
        await firestore().collection("customer_photo_audit").add({ event: "photo_view", uid, ownerId: photo.ownerId, customerId: photo.customerId, photoId, createdAt: admin.firestore.FieldValue.serverTimestamp() });
        return { mimeType: "image/jpeg", imageBase64: Buffer.from(result.data).toString("base64"), customerName: photo.customerName, bookNumber: photo.bookNumber, uploadedAt: photo.uploadedAt?.toMillis?.() ?? null };
    }
    catch (error) {
        if (error instanceof https_1.HttpsError)
            throw error;
        const driveStatus = Number(error?.response?.status ?? error?.code ?? 0);
        if (driveStatus === 403 || driveStatus === 404)
            throw new https_1.HttpsError("failed-precondition", "The Google Drive account that stored this photo needs to reconnect.");
        console.error("Customer photo retrieval failed", { uid, photoId });
        throw new https_1.HttpsError("unavailable", "This photo is temporarily unavailable. Try again later.");
    }
});
//# sourceMappingURL=customer-photos.js.map