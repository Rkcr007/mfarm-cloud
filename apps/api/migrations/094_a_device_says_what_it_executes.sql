-- D128, ADR-0070: a device says which ABIs it EXECUTES, not only which it accepts.
--
-- The farm's x86_64 Cuttlefish image lists `x86_64,arm64-v8a` in ro.product.cpu.abilist, so an
-- arm64-only APK installs, and then crashes at System.loadLibrary: the image has no native bridge
-- (ro.dalvik.vm.native.bridge = 0). `devices.abis` (027) holds the accepted list and is left as it is.
--
--   native_abis  what the CPU runs without translation, derived by the worker from ro.product.cpu.abi.
--                NULL from a worker that predates this: the preflight then judges by `abis` alone.
--   abi_bridge   the native bridge library the guest loads for the other ABIs, or NULL for none.
BEGIN;

ALTER TABLE devices ADD COLUMN IF NOT EXISTS native_abis jsonb;
-- No CHECK: the previous release writes devices too (rollback.test.ts). The API trims it to 128.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS abi_bridge  text;

COMMENT ON COLUMN devices.native_abis IS
  'ABIs the device executes natively (D128). NULL = not reported; the install preflight then uses abis alone.';
COMMENT ON COLUMN devices.abi_bridge IS
  'Native bridge library (ro.dalvik.vm.native.bridge) that runs the other accepted ABIs, or NULL for none.';

COMMIT;
