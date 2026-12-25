/**
 * Trusting the MFARM capture CA inside a Cuttlefish guest, as a SYSTEM CA (ADR-0079).
 *
 * WHY SYSTEM, NOT USER. An app that targets API 24+ ignores user-installed CAs unless its own
 * network security config opts in, so a user CA would capture almost nothing.
 *
 * WHY THIS SHAPE. Since Android 14 the system store is read from the Conscrypt APEX
 * (`/apex/com.android.conscrypt/cacerts`), which is read-only. The store is copied into a tmpfs with
 * our certificate added, and the tmpfs is bind-mounted over the APEX path in init's mount namespace.
 * That needs root, which a userdebug Cuttlefish image's `su` gives.
 *
 * THEN ZYGOTE IS RESTARTED, and that is not optional. Measured on the lab (Android 17, 2026-12-25):
 * with the CA bind-mounted into zygote's own namespace AND visible in the app's namespace, a freshly
 * started app still failed with "Trust anchor for certification path not found". After `ctl.restart
 * zygote` the same app's request went through the proxy and was captured. Zygote holds the system
 * store it loaded at boot, and every app it forks inherits that copy, so injecting into its namespace
 * (the Android 14 recipe) is not enough on this image. The restart kills every app, which is why
 * capture is applied before the automation session starts.
 *
 * NOTHING HERE SURVIVES A REBOOT. tmpfs and bind mounts live only in memory, so the reset (a
 * powerwash, or a snapshot restore) removes the CA. `caPresentArgs` reads that back.
 */

/** Where the CA file is pushed before the script runs. */
export const GUEST_CA_PUSH = '/data/local/tmp/mfarm-capture-ca.pem';
/** Where the install script is pushed: a multi-line script cannot ride `adb shell` arguments. */
export const GUEST_CA_SCRIPT = '/data/local/tmp/mfarm-capture-ca.sh';
export const APEX_CACERTS = '/apex/com.android.conscrypt/cacerts';
const SYS = '/system/etc/security/cacerts';

const checkName = (n: string) => {
  if (!/^[0-9a-f]{8}\.0$/.test(n)) throw new Error(`not an Android CA file name: ${n}`);
};

/** The install script, pushed to GUEST_CA_SCRIPT and run as `su 0 sh`. Prints the installed path. */
export function caInstallScript(androidName: string): string {
  checkName(androidName);
  return [
    'set -e',
    'T=/data/local/tmp/mfarm-cacerts',
    'rm -rf $T && mkdir -p $T',
    `cp ${APEX_CACERTS}/* $T/`,
    `cp ${GUEST_CA_PUSH} $T/${androidName}`,
    `mount -t tmpfs tmpfs ${SYS}`,
    `cp $T/* ${SYS}/`,
    `chown root:root ${SYS}/* && chmod 644 ${SYS}/* && chcon u:object_r:system_file:s0 ${SYS}/*`,
    `mount --bind ${SYS} ${APEX_CACERTS}`,
    'rm -rf $T',
    `ls ${APEX_CACERTS}/${androidName}`,
  ].join('\n') + '\n';
}

/** `adb shell` arguments that print the file if the CA is in the store, and fail if it is not. */
export function caPresentArgs(androidName: string): string[] {
  checkName(androidName);
  return ['su', '0', 'ls', `${APEX_CACERTS}/${androidName}`];
}
