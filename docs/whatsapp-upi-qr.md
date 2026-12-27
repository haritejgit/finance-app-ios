# WhatsApp Business UPI QR

The UPI QR action on the customer list and profile submits an image message through the WhatsApp Business Cloud API. It uses the primary phone number saved on the customer record. The bundled QR encodes `7032354284-2@ybl` and has no amount, so the payer can enter an amount in their UPI app.

## Setup

1. Connect the sending number to a WhatsApp Business Platform Cloud API account. The WhatsApp Business mobile app alone cannot send messages from this server.
2. In WhatsApp Manager, create and obtain approval for a template named `upi_payment_qr`, language `en_US`, with an **image header** and a static body such as “Please scan this QR code to make a payment. Enter the amount you wish to pay.” Use the bundled `functions/assets/upi-payment-qr.png` as the sample image. Select the appropriate category for the actual message and follow Meta’s messaging and consent requirements.
3. Set the Firebase Functions secrets from the project directory. Use a token with `whatsapp_business_messaging` access to the sending number.

   ```sh
   firebase functions:secrets:set WHATSAPP_ACCESS_TOKEN
   firebase functions:secrets:set WHATSAPP_PHONE_NUMBER_ID
   ```

   The second value is the numeric **Phone Number ID** from Meta, not the phone number itself.

4. Deploy the function and the updated app through your normal release process. To deploy just the function, run `firebase deploy --only functions:sendCustomerUpiQr`.

The app reports when WhatsApp accepts the message. Delivery can still fail later; use WhatsApp Manager or configure message-status webhooks to monitor delivery. No message is sent when building or testing the project.

See the [Meta WhatsApp Business Platform documentation](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview/) for account setup and template requirements.
