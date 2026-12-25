/**
 * Which ABIs a device EXECUTES, as opposed to which it accepts (D128, ADR-0070).
 *
 * `ro.product.cpu.abilist` is what PackageManager matches an APK's `lib/<abi>/` against. On the
 * farm's x86_64 Cuttlefish image it reads `x86_64,arm64-v8a`, and the arm64 half is a promise
 * nothing keeps: `ro.dalvik.vm.native.bridge` is `0`, so an arm64-only build installs and dies at
 * `System.loadLibrary` (measured on the lab, 2026-12-25).
 *
 * The CPU's own family is read from `ro.product.cpu.abi`, the primary ABI, which is always native.
 * A translated ABI is never primary: the emulator's ARM-translating x86_64 images report
 * `x86_64` there and list the ARM ABIs after it.
 */

const FAMILIES: Record<string, string[]> = {
  x86_64: ['x86_64', 'x86'],
  x86: ['x86'],
  'arm64-v8a': ['arm64-v8a', 'armeabi-v7a', 'armeabi'],
  'armeabi-v7a': ['armeabi-v7a', 'armeabi'],
  riscv64: ['riscv64'],
};

/** The accepted ABIs the CPU runs natively, in the list's order; undefined when it cannot be told. */
export function nativeAbisOf(primaryAbi: string | undefined, accepted: string[]): string[] | undefined {
  const family = primaryAbi ? FAMILIES[primaryAbi.trim()] : undefined;
  if (!family) return undefined;
  const native = accepted.filter((a) => family.includes(a));
  return native.length ? native : undefined;
}

/**
 * The bridge library from `ro.dalvik.vm.native.bridge`, or null for none. Android itself reads
 * `0` (and the empty string) as "no bridge" — `0` is what the Cuttlefish image sets.
 */
export function abiBridgeOf(prop: string | undefined): string | null {
  const v = (prop ?? '').trim();
  return v === '' || v === '0' ? null : v;
}
