# LARUA Android Companion (Bluetooth & BLE GATT)

Native Android Kotlin companion app that executes real BLE discovery and GATT operations (`scan`, `discover_services`, `read_characteristic`, `write_characteristic`) on your phone and connects results back into LARUA's authenticated `/api/comms/android/*` bridge.

## Build & Install

1. Open `/android_companion` in Android Studio (Arctic Fox / Koala+ with JDK 17, Android SDK 34).
2. Build and install onto your Android phone (`adb install` or Android Studio Run).
3. Grant **Nearby devices / Bluetooth Scan & Connect** permissions when prompted.
4. Generate a 6-digit Pairing PIN in LARUA (**Bounded Operations -> Android Companion & Bluetooth Bridge**).
5. Enter your LARUA HTTPS URL and 6-digit PIN in the app, tap **Pair Phone With LARUA**, then tap **Start Bridge Job Polling** or **Run Live BLE Scan & Sync to LARUA**.
