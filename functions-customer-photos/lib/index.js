"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getCustomerPhoto = exports.uploadCustomerPhoto = exports.listCustomerPhotos = exports.getCustomerPhotoContext = exports.googleDriveOAuthCallback = exports.beginGoogleDriveOAuth = exports.getGoogleDriveConnection = void 0;
const admin = require("firebase-admin");
admin.initializeApp();
var customer_photos_1 = require("./customer-photos");
Object.defineProperty(exports, "getGoogleDriveConnection", { enumerable: true, get: function () { return customer_photos_1.getGoogleDriveConnection; } });
Object.defineProperty(exports, "beginGoogleDriveOAuth", { enumerable: true, get: function () { return customer_photos_1.beginGoogleDriveOAuth; } });
Object.defineProperty(exports, "googleDriveOAuthCallback", { enumerable: true, get: function () { return customer_photos_1.googleDriveOAuthCallback; } });
Object.defineProperty(exports, "getCustomerPhotoContext", { enumerable: true, get: function () { return customer_photos_1.getCustomerPhotoContext; } });
Object.defineProperty(exports, "listCustomerPhotos", { enumerable: true, get: function () { return customer_photos_1.listCustomerPhotos; } });
Object.defineProperty(exports, "uploadCustomerPhoto", { enumerable: true, get: function () { return customer_photos_1.uploadCustomerPhoto; } });
Object.defineProperty(exports, "getCustomerPhoto", { enumerable: true, get: function () { return customer_photos_1.getCustomerPhoto; } });
//# sourceMappingURL=index.js.map